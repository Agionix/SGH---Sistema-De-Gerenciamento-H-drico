import {
  getConfigValue,
  findRecentActiveAlert,
  insertAlert,
  insertSystemEvent
} from '../database/db.js';
import { config } from '../config/index.js';

export interface AlertNotification {
  tipo: string;
  severidade: 'baixa' | 'media' | 'alta' | 'critica';
  descricao: string;
  valor_detectado: number;
}

export class LeakDetectorService {
  private flowStartTimeMs: number | null = null;
  private continuousFlowAlertFired: boolean = false;
  private inactiveHoursAlertFired: boolean = false;
  private lastFlowRate: number = 0;

  /**
   * Avalia a leitura recebida via Wi-Fi e identifica anomalias ou vazamentos
   */
  public async evaluateReading(
    vazaoLmin: number,
    timestampIso: string = new Date().toISOString(),
    dispositivoId: number | null = null
  ): Promise<AlertNotification[]> {
    const alertsToTrigger: AlertNotification[] = [];
    const nowMs = Date.now();
    const currentDate = new Date(timestampIso);

    const [rawMaxVazao, rawLimiteMin, rawHoraIni, rawHoraFim] = await Promise.all([
      getConfigValue('vazao_maxima_lmin'),
      getConfigValue('tempo_fluxo_continuo_min'),
      getConfigValue('horario_inativo_inicio'),
      getConfigValue('horario_inativo_fim')
    ]);

    const parsedMaxVazao = Number(rawMaxVazao);
    const parsedLimiteMin = Number(rawLimiteMin);
    const cfgMaxVazao = Number.isFinite(parsedMaxVazao) && parsedMaxVazao > 0 ? parsedMaxVazao : config.defaultMaxFlowLmin;
    const cfgLimiteMin = Number.isFinite(parsedLimiteMin) && parsedLimiteMin > 0 ? parsedLimiteMin : config.defaultContinuousFlowLimitMin;
    const cfgHoraIni = rawHoraIni && /^\d{2}:\d{2}$/.test(rawHoraIni) ? rawHoraIni : '01:00';
    const cfgHoraFim = rawHoraFim && /^\d{2}:\d{2}$/.test(rawHoraFim) ? rawHoraFim : '05:00';

    // 1. REGRA: Vazão excessiva / Ruptura de tubulação
    if (vazaoLmin > cfgMaxVazao) {
      alertsToTrigger.push({
        tipo: 'FLUXO_EXCESSIVO',
        severidade: 'critica',
        descricao: `Vazão crítica de ${vazaoLmin.toFixed(2)} L/min ultrapassou o limite seguro de ${cfgMaxVazao} L/min. Possível rompimento na tubulação!`,
        valor_detectado: vazaoLmin
      });
    }

    // 2. REGRA: Vazão contínua prolongada
    const thresholdFlow = 0.3;
    if (vazaoLmin >= thresholdFlow) {
      if (this.flowStartTimeMs === null) {
        this.flowStartTimeMs = nowMs;
        this.continuousFlowAlertFired = false;
      } else {
        const continuousMinutes = (nowMs - this.flowStartTimeMs) / (1000 * 60);
        if (continuousMinutes >= cfgLimiteMin && !this.continuousFlowAlertFired) {
          alertsToTrigger.push({
            tipo: 'VAZAMENTO_CONTINUO',
            severidade: 'alta',
            descricao: `Fluxo de água ininterrupto há mais de ${Math.round(continuousMinutes)} minutos (vazão atual: ${vazaoLmin.toFixed(2)} L/min). Verifique torneiras, descargas ou tubulações embutidas.`,
            valor_detectado: vazaoLmin
          });
          this.continuousFlowAlertFired = true;
        }
      }
    } else {
      this.flowStartTimeMs = null;
      this.continuousFlowAlertFired = false;
    }

    // 3. REGRA: Consumo em período noturno / inativo
    const currentHours = currentDate.getHours();
    const currentMinutes = currentDate.getMinutes();
    const [iniH, iniM] = cfgHoraIni.split(':').map(Number);
    const [fimH, fimM] = cfgHoraFim.split(':').map(Number);

    const currentMinutesOfDay = currentHours * 60 + currentMinutes;
    const startMinutesOfDay = iniH * 60 + iniM;
    const endMinutesOfDay = fimH * 60 + fimM;

    let isInactiveWindow = false;
    if (startMinutesOfDay <= endMinutesOfDay) {
      isInactiveWindow = currentMinutesOfDay >= startMinutesOfDay && currentMinutesOfDay <= endMinutesOfDay;
    } else {
      isInactiveWindow = currentMinutesOfDay >= startMinutesOfDay || currentMinutesOfDay <= endMinutesOfDay;
    }

    if (isInactiveWindow && vazaoLmin > 0.5) {
      if (!this.inactiveHoursAlertFired) {
        alertsToTrigger.push({
          tipo: 'CONSUMO_NOTURNO_ATIPICO',
          severidade: 'media',
          descricao: `Consumo detectado no horário de inatividade (${cfgHoraIni} às ${cfgHoraFim}): ${vazaoLmin.toFixed(2)} L/min.`,
          valor_detectado: vazaoLmin
        });
        this.inactiveHoursAlertFired = true;
      }
    } else if (!isInactiveWindow || vazaoLmin === 0) {
      this.inactiveHoursAlertFired = false;
    }

    // 4. REGRA: Queda brusca atípica após pico
    if (this.lastFlowRate > 22.0 && vazaoLmin === 0.0) {
      alertsToTrigger.push({
        tipo: 'QUEDA_BRUSCA_FLUXO',
        severidade: 'baixa',
        descricao: `Queda abrupta de fluxo detectada (de ${this.lastFlowRate.toFixed(2)} L/min para 0 L/min). Pode indicar fechamento violento de registro ou golpe de aríete.`,
        valor_detectado: this.lastFlowRate
      });
    }

    this.lastFlowRate = vazaoLmin;

    for (const alert of alertsToTrigger) {
      await this.recordAlertInDatabase(alert, dispositivoId);
    }

    return alertsToTrigger;
  }

  private async recordAlertInDatabase(alert: AlertNotification, dispositivoId: number | null): Promise<void> {
    const nowIso = new Date().toISOString();
    const fiveMinAgoIso = new Date(Date.now() - 5 * 60 * 1000).toISOString();

    const recent = await findRecentActiveAlert(alert.tipo, fiveMinAgoIso);

    if (!recent) {
      await insertAlert({
        timestamp: nowIso,
        tipo: alert.tipo,
        severidade: alert.severidade,
        descricao: alert.descricao,
        status: 'ativo',
        valor_detectado: alert.valor_detectado,
        dispositivo_id: dispositivoId
      });

      await insertSystemEvent({
        timestamp: nowIso,
        tipo: 'ALERTA',
        mensagem: `[${alert.severidade.toUpperCase()}] ${alert.tipo}`,
        detalhe: alert.descricao,
        dispositivo_id: dispositivoId
      });
    }
  }

  /**
   * Avalia a saúde da conexão do sensor com base no timestamp real da última comunicação Wi-Fi
   */
  public evaluateConnectionHealth(
    lastCommunicationIso: string | null,
    offlineTimeoutSec: number = config.deviceOfflineTimeoutSec
  ): 'normal' | 'atencao' | 'desconectado' {
    if (!lastCommunicationIso) {
      return 'desconectado';
    }
    const lastMs = Date.parse(lastCommunicationIso);
    if (Number.isNaN(lastMs)) {
      return 'desconectado';
    }
    const elapsedSec = (Date.now() - lastMs) / 1000;
    if (elapsedSec > offlineTimeoutSec) {
      return 'desconectado';
    }
    if (elapsedSec > Math.max(5, offlineTimeoutSec * 0.6)) {
      return 'atencao';
    }
    return 'normal';
  }
}

export const leakDetector = new LeakDetectorService();
