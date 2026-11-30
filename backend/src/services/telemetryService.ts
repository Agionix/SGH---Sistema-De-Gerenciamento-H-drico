import { config } from '../config/index.js';
import {
  DispositivoRow,
  getAllDispositivos,
  getConfigValue,
  getLastLeitura,
  getLatestDispositivo,
  insertLeitura,
  insertSystemEvent,
  upsertDispositivoWifi
} from '../database/db.js';
import {
  calculateCost,
  litersToCubicMeters,
  parseAndValidateWifiTelemetry,
  processEsp32Total,
  WifiTelemetryPayload
} from '../utils/hydraulic.js';
import { leakDetector } from './leakDetector.js';

export interface DeviceLiveStatus {
  id: number;
  device_id: string;
  nome: string;
  modelo: string;
  ssid_wifi: string | null;
  rssi_dbm: number | null;
  ip_local: string | null;
  firmware_versao: string | null;
  conectado: boolean;
  status_conexao: 'conectado' | 'desconectado';
  ultima_comunicacao_em: string | null;
  ultima_sincronizacao_em: string | null;
}

export interface WifiTelemetrySummary {
  conectado: boolean;
  status_conexao: 'conectado' | 'desconectado';
  sensor_saude: 'normal' | 'atencao' | 'desconectado';
  ultima_comunicacao_em: string | null;
  ultima_sincronizacao_em: string | null;
  ultimo_fluxo_lmin: number;
  consumo_total_litros: number;
  custo_total_reais: number;
  tarifa_aplicada_m3: number;
  dispositivo: DeviceLiveStatus | null;
  dispositivos: DeviceLiveStatus[];
  supabase_sincronizado: boolean;
}

export function computeDeviceConnectionState(
  device: DispositivoRow,
  offlineTimeoutSec: number
): DeviceLiveStatus {
  const lastComm = device.ultima_comunicacao_em;
  const lastMs = lastComm ? Date.parse(lastComm) : NaN;
  const conectado = !Number.isNaN(lastMs) && (Date.now() - lastMs) / 1000 <= offlineTimeoutSec;

  return {
    id: device.id,
    device_id: device.device_id,
    nome: device.nome,
    modelo: device.modelo,
    ssid_wifi: device.ssid_wifi,
    rssi_dbm: device.rssi_dbm,
    ip_local: device.ip_local,
    firmware_versao: device.firmware_versao,
    conectado,
    status_conexao: conectado ? 'conectado' : 'desconectado',
    ultima_comunicacao_em: device.ultima_comunicacao_em,
    ultima_sincronizacao_em: device.ultima_sincronizacao_em
  };
}

export class WifiTelemetryService {
  /**
   * Processa uma leitura de telemetria enviada via Wi-Fi pelo ESP32 e persiste no Supabase
   */
  public async ingestWifiPayload(rawInput: unknown): Promise<{
    sucesso: boolean;
    erro?: string;
    payload?: WifiTelemetryPayload;
    dispositivo?: DeviceLiveStatus;
    vazao_lmin?: number;
    litros_acumulados?: number;
    custo_acumulado?: number;
    timestamp?: string;
  }> {
    const payload = parseAndValidateWifiTelemetry(rawInput);
    if (!payload) {
      return {
        sucesso: false,
        erro: 'Payload Wi-Fi inválido. Envie JSON com { device_id, vazao_lmin, litros_totais } válidos.'
      };
    }

    const nowIso = payload.timestamp || new Date().toISOString();

    const [lastReading, tariffStr, timeoutStr] = await Promise.all([
      getLastLeitura(),
      getConfigValue('tarifa_m3'),
      getConfigValue('device_offline_timeout_sec')
    ]);

    const currentSystemCumulative = lastReading ? Number(lastReading.litros_acumulados || 0) : 0;
    const tariffM3 = tariffStr !== null && Number.isFinite(Number(tariffStr))
      ? Number(tariffStr)
      : config.defaultTariffM3;
    const offlineTimeoutSec = timeoutStr !== null && Number.isFinite(Number(timeoutStr))
      ? Number(timeoutStr)
      : config.deviceOfflineTimeoutSec;

    const { dispositivo, previousTotalReported } = await upsertDispositivoWifi({
      device_id: payload.device_id,
      nome: payload.device_name,
      ssid_wifi: payload.ssid_wifi,
      rssi_dbm: payload.rssi_dbm,
      ip_local: payload.ip_local,
      firmware_versao: payload.firmware_versao,
      ultimo_total_reportado: payload.litros_totais,
      ultima_comunicacao_em: nowIso
    });

    const accumulation = processEsp32Total(
      payload.litros_totais,
      previousTotalReported,
      currentSystemCumulative
    );

    if (accumulation.isReset) {
      await insertSystemEvent({
        timestamp: nowIso,
        tipo: 'HARDWARE',
        mensagem: 'REINICIALIZACAO_DISPOSITIVO',
        detalhe: `ESP32 (${payload.device_id}) reiniciou contador. Base acumulada mantida em ${accumulation.newCumulativeLiters.toFixed(2)} L`,
        dispositivo_id: dispositivo.id
      });
    }

    const m3Incremental = litersToCubicMeters(accumulation.incrementalLiters);
    const custoIncremental = calculateCost(m3Incremental, tariffM3);
    const m3Total = litersToCubicMeters(accumulation.newCumulativeLiters);
    const custoAcumulado = calculateCost(m3Total, tariffM3);

    await leakDetector.evaluateReading(payload.vazao_lmin, nowIso, dispositivo.id);

    await insertLeitura({
      timestamp: nowIso,
      vazao_lmin: payload.vazao_lmin,
      litros_incrementais: accumulation.incrementalLiters,
      litros_acumulados: accumulation.newCumulativeLiters,
      custo_incremental: custoIncremental,
      custo_acumulado: custoAcumulado,
      status: payload.status,
      origem: 'esp32_wifi',
      dispositivo_id: dispositivo.id
    });

    return {
      sucesso: true,
      payload,
      dispositivo: computeDeviceConnectionState(dispositivo, offlineTimeoutSec),
      vazao_lmin: payload.vazao_lmin,
      litros_acumulados: accumulation.newCumulativeLiters,
      custo_acumulado: custoAcumulado,
      timestamp: nowIso
    };
  }

  /**
   * Consulta o estado real consolidado do ESP32 Wi-Fi e da sincronização com o Supabase
   */
  public async getLiveSummary(): Promise<WifiTelemetrySummary> {
    const [dispositivosRows, lastLeitura, tariffStr, timeoutStr] = await Promise.all([
      getAllDispositivos(),
      getLastLeitura(),
      getConfigValue('tarifa_m3'),
      getConfigValue('device_offline_timeout_sec')
    ]);

    const tariffM3 = tariffStr !== null && Number.isFinite(Number(tariffStr))
      ? Number(tariffStr)
      : config.defaultTariffM3;
    const offlineTimeoutSec = timeoutStr !== null && Number.isFinite(Number(timeoutStr))
      ? Number(timeoutStr)
      : config.deviceOfflineTimeoutSec;

    const dispositivos = dispositivosRows.map((d) => computeDeviceConnectionState(d, offlineTimeoutSec));
    const activeDevice = dispositivos.find((d) => d.conectado) || dispositivos[0] || null;
    const anyConnected = dispositivos.some((d) => d.conectado);
    const lastComm = activeDevice?.ultima_comunicacao_em || lastLeitura?.timestamp || null;
    const lastSync = activeDevice?.ultima_sincronizacao_em || lastLeitura?.timestamp || null;
    const sensorHealth = leakDetector.evaluateConnectionHealth(lastComm, offlineTimeoutSec);

    const totalLiters = lastLeitura ? Number(lastLeitura.litros_acumulados || 0) : 0;
    const currentFlow = anyConnected && lastLeitura ? Number(lastLeitura.vazao_lmin || 0) : 0;
    const totalCost = calculateCost(litersToCubicMeters(totalLiters), tariffM3);

    return {
      conectado: anyConnected,
      status_conexao: anyConnected ? 'conectado' : 'desconectado',
      sensor_saude: sensorHealth,
      ultima_comunicacao_em: lastComm,
      ultima_sincronizacao_em: lastSync,
      ultimo_fluxo_lmin: currentFlow,
      consumo_total_litros: Number(totalLiters.toFixed(2)),
      custo_total_reais: totalCost,
      tarifa_aplicada_m3: tariffM3,
      dispositivo: activeDevice,
      dispositivos,
      supabase_sincronizado: true
    };
  }

  public async getPrimaryDevice(): Promise<DeviceLiveStatus | null> {
    const [latest, timeoutStr] = await Promise.all([
      getLatestDispositivo(),
      getConfigValue('device_offline_timeout_sec')
    ]);
    if (!latest) return null;
    const timeout = timeoutStr !== null && Number.isFinite(Number(timeoutStr))
      ? Number(timeoutStr)
      : config.deviceOfflineTimeoutSec;
    return computeDeviceConnectionState(latest, timeout);
  }
}

export const telemetryService = new WifiTelemetryService();
