/**
 * ==============================================================================
 * SGH — Sistema de Gerenciamento Hidráulico
 * Módulo de Lógica Hidráulica, Cálculos Financeiros e Validação de Telemetria Wi-Fi
 * ==============================================================================
 */

/**
 * Calcula a vazão em Litros por Minuto (L/min)
 * Fórmula: Q = (frequência de pulsos [Hz] * 60) / fator de calibração
 */
export function calculateFlowRate(
  pulses: number,
  deltaSeconds: number,
  calibrationFactor: number
): number {
  if (deltaSeconds <= 0 || calibrationFactor <= 0 || pulses <= 0) {
    return 0.0;
  }
  const frequencyHz = pulses / deltaSeconds;
  const flowLmin = (frequencyHz * 60.0) / calibrationFactor;
  return Number(Math.max(0, flowLmin).toFixed(2));
}

/**
 * Calcula o volume incremental em litros escoado no intervalo
 */
export function calculateIncrementalVolume(
  flowLmin: number,
  deltaSeconds: number
): number {
  if (flowLmin <= 0 || deltaSeconds <= 0) {
    return 0.0;
  }
  const liters = (flowLmin / 60.0) * deltaSeconds;
  return Number(Math.max(0, liters).toFixed(4));
}

/**
 * Converte litros para metros cúbicos (1 m³ = 1000 L)
 */
export function litersToCubicMeters(liters: number): number {
  if (liters <= 0) return 0.0;
  return Number((liters / 1000.0).toFixed(4));
}

/**
 * Calcula o custo estimado em Reais (R$) com base no volume em m³ e tarifa configurada
 */
export function calculateCost(volumeM3: number, tariffPerM3: number): number {
  if (volumeM3 <= 0 || tariffPerM3 <= 0) {
    return 0.0;
  }
  const cost = volumeM3 * tariffPerM3;
  return Number(Math.max(0, cost).toFixed(2));
}

/**
 * Resultado do processamento de leitura do ESP32 com proteção contra reinicialização
 */
export interface Esp32AccumulationResult {
  isReset: boolean;
  incrementalLiters: number;
  newCumulativeLiters: number;
}

/**
 * Trata o contador total recebido do ESP32 para evitar perda ou duplicação de dados,
 * mesmo se o microcontrolador reiniciar e o seu contador local zerar.
 */
export function processEsp32Total(
  incomingEsp32Total: number,
  lastEsp32Total: number,
  currentSystemCumulative: number
): Esp32AccumulationResult {
  const safeIncoming = Math.max(0, Number(incomingEsp32Total) || 0);

  // Primeira leitura do dispositivo registrado
  if (lastEsp32Total < 0) {
    return {
      isReset: false,
      incrementalLiters: 0,
      newCumulativeLiters: currentSystemCumulative
    };
  }

  // Detecta reinicialização do ESP32: valor recebido menor que o anterior (margem 0.2L)
  if (safeIncoming < (lastEsp32Total - 0.2)) {
    const incremental = safeIncoming;
    const newCumulative = Number((currentSystemCumulative + incremental).toFixed(3));
    return {
      isReset: true,
      incrementalLiters: incremental,
      newCumulativeLiters: newCumulative
    };
  }

  const incremental = Math.max(0, Number((safeIncoming - lastEsp32Total).toFixed(4)));
  const newCumulative = Number((currentSystemCumulative + incremental).toFixed(3));

  return {
    isReset: false,
    incrementalLiters: incremental,
    newCumulativeLiters: newCumulative
  };
}

/**
 * Payload validado recebido via Wi-Fi do ESP32
 */
export interface WifiTelemetryPayload {
  device_id: string;
  device_name: string | null;
  vazao_lmin: number;
  litros_totais: number;
  status: string;
  ssid_wifi: string | null;
  rssi_dbm: number | null;
  ip_local: string | null;
  firmware_versao: string | null;
  timestamp: string | null;
}

function parseLocaleFloat(raw: unknown): number {
  if (typeof raw === 'number') return raw;
  if (typeof raw === 'string') {
    return parseFloat(raw.replace(',', '.').trim());
  }
  return NaN;
}

/**
 * Valida e normaliza o payload JSON enviado pelo ESP32 via Wi-Fi
 */
export function parseAndValidateWifiTelemetry(rawInput: unknown): WifiTelemetryPayload | null {
  if (!rawInput) return null;

  let data: Record<string, any> | null = null;
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim();
    const jsonStart = trimmed.indexOf('{');
    const jsonEnd = trimmed.lastIndexOf('}');
    if (jsonStart === -1 || jsonEnd <= jsonStart) return null;
    try {
      data = JSON.parse(trimmed.slice(jsonStart, jsonEnd + 1));
    } catch {
      return null;
    }
  } else if (typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    data = rawInput as Record<string, any>;
  }

  if (!data) return null;

  const rawFlow = data.vazao_lmin ?? data.vazao ?? data.flow ?? data.flow_rate ?? data.q;
  const rawTotal = data.litros_totais ?? data.litros ?? data.total ?? data.total_liters ?? data.volume;
  const rawDeviceId = data.device_id ?? data.dispositivo_id ?? data.mac ?? data.chip_id ?? '';
  const rawDeviceName = data.device_name ?? data.nome_dispositivo ?? data.nome ?? null;
  const rawStatus = data.status ?? 'normal';
  const rawSsid = data.ssid_wifi ?? data.ssid ?? null;
  const rawRssi = data.rssi_dbm ?? data.rssi ?? null;
  const rawIp = data.ip_local ?? data.ip ?? null;
  const rawFirmware = data.firmware_versao ?? data.firmware ?? null;
  const rawTimestamp = data.timestamp ?? null;

  const parsedFlow = parseLocaleFloat(rawFlow);
  const parsedTotal = parseLocaleFloat(rawTotal);
  const cleanDeviceId = typeof rawDeviceId === 'string' ? rawDeviceId.trim().slice(0, 64) : '';

  if (
    !cleanDeviceId ||
    !Number.isFinite(parsedFlow) ||
    !Number.isFinite(parsedTotal) ||
    parsedFlow < 0 ||
    parsedTotal < 0
  ) {
    return null;
  }

  let parsedRssi: number | null = null;
  if (rawRssi !== null && rawRssi !== undefined && rawRssi !== '') {
    const rssiNum = Number(rawRssi);
    if (Number.isFinite(rssiNum) && rssiNum >= -120 && rssiNum <= 0) {
      parsedRssi = Math.round(rssiNum);
    }
  }

  let parsedTimestamp: string | null = null;
  if (typeof rawTimestamp === 'string' && rawTimestamp.trim()) {
    const ms = Date.parse(rawTimestamp.trim());
    if (!Number.isNaN(ms)) {
      parsedTimestamp = new Date(ms).toISOString();
    }
  }

  return {
    device_id: cleanDeviceId,
    device_name: typeof rawDeviceName === 'string' && rawDeviceName.trim() ? rawDeviceName.trim().slice(0, 80) : null,
    vazao_lmin: Number(parsedFlow.toFixed(2)),
    litros_totais: Number(parsedTotal.toFixed(2)),
    status: String(rawStatus).trim().slice(0, 50) || 'normal',
    ssid_wifi: typeof rawSsid === 'string' && rawSsid.trim() ? rawSsid.trim().slice(0, 64) : null,
    rssi_dbm: parsedRssi,
    ip_local: typeof rawIp === 'string' && rawIp.trim() ? rawIp.trim().slice(0, 45) : null,
    firmware_versao: typeof rawFirmware === 'string' && rawFirmware.trim() ? rawFirmware.trim().slice(0, 32) : null,
    timestamp: parsedTimestamp
  };
}
