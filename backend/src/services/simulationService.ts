import { config } from '../config/index.js';
import { isDatabaseFallbackMode, insertSystemEvent } from '../database/db.js';
import { serialService } from './serialService.js';

export type SimulationScenario = 'normal' | 'pico' | 'vazamento' | 'repouso';

export interface SimulationStatus {
  ativo: boolean;
  cenario: SimulationScenario;
  motivo: string | null;
  modoFallbackDb: boolean;
}

const SCENARIO_LABELS: Record<SimulationScenario, string> = {
  normal: 'Consumo Residencial Normal (2–8 L/min)',
  pico: 'Fluxo Elevado / Uso Intenso (18–25 L/min)',
  vazamento: 'Vazamento / Ruptura Crítica (>32 L/min)',
  repouso: 'Rede Hidráulica em Repouso (0 L/min)'
};

class SimulationService {
  private active = false;
  private scenario: SimulationScenario = 'normal';
  private reason: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private tickCount = 0;
  private readonly intervalMs = 2000;

  constructor() {
    serialService.onRealTelemetry(() => {
      if (this.active) {
        console.log('[SIMULACAO] Telemetria real recebida do hardware. Pausando modo simulação.');
        this.stop();
      }
    });
  }

  private generateFlowForScenario(): { flow: number; status: string } {
    this.tickCount += 1;

    switch (this.scenario) {
      case 'repouso':
        return { flow: 0.0, status: 'normal' };

      case 'pico': {
        const wave = Math.sin(this.tickCount * 0.6) * 2.4;
        const noise = (Math.random() - 0.5) * 1.2;
        const flow = Math.max(17.5, Math.min(25.5, 21.5 + wave + noise));
        return { flow: Number(flow.toFixed(2)), status: 'fluxo_elevado' };
      }

      case 'vazamento': {
        const wave = Math.sin(this.tickCount * 0.7) * 2.2;
        const noise = (Math.random() - 0.5) * 1.5;
        const flow = Math.max(32.0, Math.min(39.0, 35.2 + wave + noise));
        return { flow: Number(flow.toFixed(2)), status: 'alerta_fluxo_alto' };
      }

      case 'normal':
      default: {
        // Alterna realisticamente entre consumo ativo e breves pausas de repouso
        const cycle = this.tickCount % 16;
        if (cycle >= 13) {
          return { flow: 0.0, status: 'normal' };
        }
        const wave = Math.sin(this.tickCount * 0.45) * 2.3;
        const noise = (Math.random() - 0.5) * 0.9;
        const flow = Math.max(1.2, Math.min(9.5, 4.8 + wave + noise));
        return { flow: Number(flow.toFixed(2)), status: 'normal' };
      }
    }
  }

  private async runTick(): Promise<void> {
    if (!this.active) return;
    const { flow, status } = this.generateFlowForScenario();
    try {
      await serialService.recordSimulatedReading(flow, this.intervalMs / 1000, status);
    } catch (err: any) {
      console.warn('[SIMULACAO] Erro ao gerar leitura simulada:', err?.message || err);
    }
  }

  public start(reason: string = 'Modo demonstração ativado'): SimulationStatus {
    this.reason = reason;
    if (!this.active) {
      this.active = true;
      console.log(`[SIMULACAO] Modo simulação iniciado (${this.scenario}) — ${reason}`);
      void this.runTick();
      this.timer = setInterval(() => {
        void this.runTick();
      }, this.intervalMs);
      this.timer.unref?.();

      void insertSystemEvent({
        timestamp: new Date().toISOString(),
        tipo: 'SIMULACAO',
        mensagem: 'SIMULACAO_INICIADA',
        detalhe: `${SCENARIO_LABELS[this.scenario]} (${reason})`
      }).catch(() => {});
    }
    return this.getStatus();
  }

  public stop(): SimulationStatus {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.active) {
      this.active = false;
      this.reason = null;
      console.log('[SIMULACAO] Modo simulação encerrado.');
    }
    return this.getStatus();
  }

  public toggle(forceState?: boolean, reason: string = 'Alternado pelo usuário no painel'): SimulationStatus {
    const shouldActivate = typeof forceState === 'boolean' ? forceState : !this.active;
    return shouldActivate ? this.start(reason) : this.stop();
  }

  public setScenario(cenario: SimulationScenario): SimulationStatus {
    this.scenario = cenario;
    if (!this.active) {
      return this.start(`Cenário ${cenario} selecionado`);
    }
    void this.runTick();
    return this.getStatus();
  }

  public maybeStartFallback(): void {
    const isFallback = isDatabaseFallbackMode();
    if (config.simulationMode) {
      this.start('Variável SIMULATION_MODE=true');
    } else if (config.simulationAutoFallback && isFallback) {
      this.start('Fallback automático (Supabase/internet offline)');
    }
  }

  public getStatus(): SimulationStatus {
    return {
      ativo: this.active,
      cenario: this.scenario,
      motivo: this.reason,
      modoFallbackDb: isDatabaseFallbackMode()
    };
  }
}

export const simulationService = new SimulationService();
