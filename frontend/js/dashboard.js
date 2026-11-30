import { SghApi } from './api.js';
import {
  initSupabaseClient,
  isSupabaseRealtimeReady,
  queryLatestReadingsDirect,
  subscribeSupabaseRealtime,
  unsubscribeSupabaseRealtime
} from './supabaseClient.js';

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

document.addEventListener('DOMContentLoaded', async () => {
  // Cabeçalho e Relógio
  const clockDisplay = document.getElementById('clockDisplay');
  const wifiStatusDot = document.getElementById('wifiStatusDot');
  const wifiStatusText = document.getElementById('wifiStatusText');
  const userNameBadge = document.getElementById('userNameBadge');
  const btnLogout = document.getElementById('btnLogout');
  const btnBackup = document.getElementById('btnBackup');
  const btnOpenSettings = document.getElementById('btnOpenSettings');

  // Cards Principais
  const valFlow = document.getElementById('valFlow');
  const badgeFlowStatus = document.getElementById('badgeFlowStatus');
  const flowPulseIndicator = document.getElementById('flowPulseIndicator');
  const valTotalLiters = document.getElementById('valTotalLiters');
  const valTotalM3 = document.getElementById('valTotalM3');
  const valTodayLiters = document.getElementById('valTodayLiters');
  const valTotalCost = document.getElementById('valTotalCost');
  const valTariffApplied = document.getElementById('valTariffApplied');
  const valWifiDeviceState = document.getElementById('valWifiDeviceState');
  const valSensorHealth = document.getElementById('valSensorHealth');
  const valLastReadingTime = document.getElementById('valLastReadingTime');

  // Gráfico
  const flowChartCanvas = document.getElementById('flowChart');
  const btnPauseChart = document.getElementById('btnPauseChart');
  const windowButtons = document.querySelectorAll('.btn-toggle[data-window]');

  // Alertas
  const alertsContainer = document.getElementById('alertsContainer');
  const badgeActiveAlertsCount = document.getElementById('badgeActiveAlertsCount');
  const btnResolveAllAlerts = document.getElementById('btnResolveAllAlerts');

  // Tabela Histórica
  const historyPeriodSelect = document.getElementById('historyPeriodSelect');
  const btnRefreshHistory = document.getElementById('btnRefreshHistory');
  const historyTableBody = document.getElementById('historyTableBody');
  const paginationInfo = document.getElementById('paginationInfo');
  const btnPrevPage = document.getElementById('btnPrevPage');
  const btnNextPage = document.getElementById('btnNextPage');

  // Hub Wi-Fi & Supabase
  const deviceAvatarIcon = document.getElementById('deviceAvatarIcon');
  const deviceHubName = document.getElementById('deviceHubName');
  const deviceHubBadge = document.getElementById('deviceHubBadge');
  const deviceHubMeta = document.getElementById('deviceHubMeta');
  const hubWifiSignal = document.getElementById('hubWifiSignal');
  const hubLastCommunication = document.getElementById('hubLastCommunication');
  const hubSupabaseSync = document.getElementById('hubSupabaseSync');
  const deviceChipsContainer = document.getElementById('deviceChipsContainer');
  const btnRefreshNow = document.getElementById('btnRefreshNow');
  const btnOpenFirmwareModal = document.getElementById('btnOpenFirmwareModal');

  // Modal Firmware Wi-Fi
  const firmwareModal = document.getElementById('firmwareModal');
  const btnCloseFirmwareModal = document.getElementById('btnCloseFirmwareModal');
  const btnCloseFirmwareGuide = document.getElementById('btnCloseFirmwareGuide');
  const tabFirmwareEsp32 = document.getElementById('tabFirmwareEsp32');
  const tabFirmwareFaq = document.getElementById('tabFirmwareFaq');
  const firmwarePanelEsp32 = document.getElementById('firmwarePanelEsp32');
  const firmwarePanelFaq = document.getElementById('firmwarePanelFaq');
  const btnCopyEsp32Code = document.getElementById('btnCopyEsp32Code');
  const codeEsp32Snippet = document.getElementById('codeEsp32Snippet');

  // Modal Configurações
  const settingsModal = document.getElementById('settingsModal');
  const btnCloseSettings = document.getElementById('btnCloseSettings');
  const btnCancelSettings = document.getElementById('btnCancelSettings');
  const settingsForm = document.getElementById('settingsForm');
  const cfgTarifaM3 = document.getElementById('cfgTarifaM3');
  const cfgCalibracao = document.getElementById('cfgCalibracao');
  const cfgMaxVazao = document.getElementById('cfgMaxVazao');
  const cfgTempoContinuo = document.getElementById('cfgTempoContinuo');
  const cfgHoraInicio = document.getElementById('cfgHoraInicio');
  const cfgHoraFim = document.getElementById('cfgHoraFim');
  const cfgOfflineTimeoutSec = document.getElementById('cfgOfflineTimeoutSec');
  const cfgIntervaloLeituraMs = document.getElementById('cfgIntervaloLeituraMs');

  // Estado Real da Aplicação (Sem Valores Simulados)
  let syncIntervalMs = 5000;
  let offlineTimeoutSec = 15;
  let pollingTimer = null;
  let isChartPaused = false;
  let chartMaxPoints = 30;
  let chartInstance = null;
  let historyCurrentPage = 1;
  let historyTotalPages = 1;
  let isFetchingStatus = false;
  let realtimeStatusLabel = 'Conectando...';
  let latestStatusSnapshot = null;

  // ============================================================================
  // 1. RELÓGIO DIGITAL & MONITOR DE TIMEOUT OFFLINE EM TEMPO REAL
  // ============================================================================
  function updateClockAndFreshness() {
    const now = new Date();
    if (clockDisplay) {
      clockDisplay.textContent = now.toLocaleTimeString('pt-BR');
    }

    if (latestStatusSnapshot && latestStatusSnapshot.ultima_comunicacao_em) {
      const lastMs = Date.parse(latestStatusSnapshot.ultima_comunicacao_em);
      if (!Number.isNaN(lastMs)) {
        const diffSec = Math.max(0, Math.floor((Date.now() - lastMs) / 1000));
        const shouldBeConnected = diffSec <= offlineTimeoutSec;
        if (latestStatusSnapshot.esp32_conectado && !shouldBeConnected) {
          latestStatusSnapshot.esp32_conectado = false;
          latestStatusSnapshot.conexao_wifi = 'desconectado';
          latestStatusSnapshot.sensor_saude = 'desconectado';
          latestStatusSnapshot.vazao_lmin = 0;
          applyStatusToUi(latestStatusSnapshot, false);
        } else if (hubLastCommunication) {
          const dtStr = new Date(lastMs).toLocaleString('pt-BR');
          hubLastCommunication.textContent = `${dtStr} (há ${diffSec}s)`;
        }
      }
    }
  }
  setInterval(updateClockAndFreshness, 1000);
  updateClockAndFreshness();

  // ============================================================================
  // 2. GRÁFICO CHART.JS LOCAL
  // ============================================================================
  function initChart() {
    if (typeof window.Chart === 'undefined' || !flowChartCanvas) return;
    const ctx = flowChartCanvas.getContext('2d');
    if (!ctx) return;

    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    const gridColor = isDark ? '#1e293b' : '#f1f5f9';
    const tickColor = isDark ? '#94a3b8' : '#64748b';
    const lineColor = isDark ? '#38bdf8' : '#0f172a';

    const gradient = ctx.createLinearGradient(0, 0, 0, 280);
    if (isDark) {
      gradient.addColorStop(0, 'rgba(56, 189, 248, 0.12)');
      gradient.addColorStop(1, 'rgba(56, 189, 248, 0.0)');
    } else {
      gradient.addColorStop(0, 'rgba(15, 23, 42, 0.06)');
      gradient.addColorStop(1, 'rgba(15, 23, 42, 0.0)');
    }

    chartInstance = new window.Chart(ctx, {
      type: 'line',
      data: {
        labels: [],
        datasets: [
          {
            label: 'Vazão Instantânea (L/min)',
            data: [],
            borderColor: lineColor,
            backgroundColor: gradient,
            borderWidth: 2,
            tension: 0.25,
            fill: true,
            pointRadius: 2,
            pointHoverRadius: 4,
            pointBackgroundColor: lineColor
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: { duration: 200 },
        scales: {
          x: {
            grid: { color: gridColor, drawBorder: false },
            ticks: {
              color: tickColor,
              maxTicksLimit: 8,
              font: { family: 'ui-monospace, monospace', size: 11 }
            }
          },
          y: {
            beginAtZero: true,
            suggestedMax: 15,
            grid: { color: gridColor, drawBorder: false },
            ticks: {
              color: tickColor,
              font: { family: 'ui-monospace, monospace', size: 11 },
              callback: (val) => `${val} L/m`
            }
          }
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: '#0f172a',
            titleColor: '#94a3b8',
            bodyColor: '#ffffff',
            borderColor: '#334155',
            borderWidth: 1,
            padding: 8,
            boxPadding: 4,
            callbacks: {
              label: (context) => `Vazão: ${Number(context.raw).toFixed(2)} L/min`
            }
          }
        }
      }
    });
  }

  function updateChartTheme() {
    if (!chartInstance || !flowChartCanvas) return;
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    const gridColor = isDark ? '#1e293b' : '#f1f5f9';
    const tickColor = isDark ? '#94a3b8' : '#64748b';
    const lineColor = isDark ? '#38bdf8' : '#0f172a';

    const ctx = flowChartCanvas.getContext('2d');
    if (ctx) {
      const gradient = ctx.createLinearGradient(0, 0, 0, 280);
      if (isDark) {
        gradient.addColorStop(0, 'rgba(56, 189, 248, 0.12)');
        gradient.addColorStop(1, 'rgba(56, 189, 248, 0.0)');
      } else {
        gradient.addColorStop(0, 'rgba(15, 23, 42, 0.06)');
        gradient.addColorStop(1, 'rgba(15, 23, 42, 0.0)');
      }
      chartInstance.data.datasets[0].backgroundColor = gradient;
    }

    chartInstance.data.datasets[0].borderColor = lineColor;
    chartInstance.data.datasets[0].pointBackgroundColor = lineColor;
    if (chartInstance.options.scales?.x) {
      chartInstance.options.scales.x.grid.color = gridColor;
      chartInstance.options.scales.x.ticks.color = tickColor;
    }
    if (chartInstance.options.scales?.y) {
      chartInstance.options.scales.y.grid.color = gridColor;
      chartInstance.options.scales.y.ticks.color = tickColor;
    }
    chartInstance.update();
  }

  window.addEventListener('sgh:themechange', updateChartTheme);

  windowButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      windowButtons.forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      const seconds = parseInt(btn.getAttribute('data-window') || '30', 10);
      chartMaxPoints = Math.max(15, Math.round(seconds / 2));

      if (chartInstance && chartInstance.data.labels.length > chartMaxPoints) {
        chartInstance.data.labels = chartInstance.data.labels.slice(-chartMaxPoints);
        chartInstance.data.datasets[0].data = chartInstance.data.datasets[0].data.slice(-chartMaxPoints);
        chartInstance.update();
      }
    });
  });

  btnPauseChart?.addEventListener('click', () => {
    isChartPaused = !isChartPaused;
    btnPauseChart.textContent = isChartPaused ? 'Retomar Fluxo' : 'Pausar Fluxo';
    btnPauseChart.classList.toggle('active', isChartPaused);
  });

  function addChartPoint(timeLabel, flowValue) {
    if (!chartInstance || isChartPaused) return;

    chartInstance.data.labels.push(timeLabel);
    chartInstance.data.datasets[0].data.push(flowValue);

    if (chartInstance.data.labels.length > chartMaxPoints) {
      chartInstance.data.labels.shift();
      chartInstance.data.datasets[0].data.shift();
    }

    chartInstance.update('none');
  }

  async function seedInitialChartFromSupabase() {
    if (!chartInstance) return;
    try {
      let rows = null;
      if (isSupabaseRealtimeReady()) {
        rows = await queryLatestReadingsDirect(chartMaxPoints);
      } else {
        const res = await SghApi.getHistory(1, Math.min(30, chartMaxPoints), 'todos');
        rows = res?.dados?.itens || [];
      }

      if (!rows || rows.length === 0) return;

      const ordered = [...rows].reverse();
      chartInstance.data.labels = ordered.map((r) => new Date(r.timestamp).toLocaleTimeString('pt-BR'));
      chartInstance.data.datasets[0].data = ordered.map((r) => Number(r.vazao_lmin || 0));
      chartInstance.update();
    } catch (err) {
      console.warn('Falha ao carregar série inicial do gráfico:', err);
    }
  }

  // ============================================================================
  // 3. ATUALIZAÇÃO DE INTERFACE COM DADOS REAIS DO SUPABASE
  // ============================================================================
  function renderDeviceChips(devices) {
    if (!deviceChipsContainer) return;

    if (!Array.isArray(devices) || devices.length === 0) {
      deviceChipsContainer.innerHTML =
        '<span style="color: var(--text-dim); font-size: 0.75rem;">Nenhum ESP32 Wi-Fi registrado no Supabase ainda.</span>';
      return;
    }

    deviceChipsContainer.innerHTML = '';
    for (const dev of devices) {
      const chip = document.createElement('a');
      chip.href = '/dispositivos.html';
      chip.className = `device-chip ${dev.conectado ? 'active' : ''}`;
      chip.title = `MAC: ${dev.device_id} | SSID: ${dev.ssid_wifi || '--'} | IP: ${dev.ip_local || '--'}`;

      const nameStrong = document.createElement('strong');
      nameStrong.textContent = dev.nome || dev.device_id;

      const macSpan = document.createElement('span');
      macSpan.style.fontFamily = 'var(--font-mono)';
      macSpan.style.fontSize = '0.7rem';
      macSpan.style.color = 'var(--text-muted)';
      macSpan.textContent = dev.device_id;

      const stateSpan = document.createElement('span');
      stateSpan.style.fontSize = '0.7rem';
      stateSpan.style.fontWeight = '600';
      stateSpan.style.color = dev.conectado ? 'var(--success)' : 'var(--danger)';
      stateSpan.textContent = dev.conectado ? '● Online' : '● Offline';

      chip.append(nameStrong, macSpan, stateSpan);
      deviceChipsContainer.appendChild(chip);
    }
  }

  function updateFlowBadge(flow, connected) {
    if (!badgeFlowStatus || !flowPulseIndicator) return;

    if (!connected) {
      badgeFlowStatus.className = 'state-badge badge-danger';
      badgeFlowStatus.textContent = 'Desconectado';
      flowPulseIndicator.textContent = 'Sem comunicação Wi-Fi';
      flowPulseIndicator.style.color = 'var(--danger)';
    } else if (flow > 30) {
      badgeFlowStatus.className = 'state-badge badge-danger';
      badgeFlowStatus.textContent = 'Ruptura / Fluxo Crítico';
      flowPulseIndicator.textContent = 'Fluxo severo!';
      flowPulseIndicator.style.color = 'var(--danger)';
    } else if (flow > 18) {
      badgeFlowStatus.className = 'state-badge badge-warning';
      badgeFlowStatus.textContent = 'Fluxo Alto';
      flowPulseIndicator.textContent = 'Uso intenso';
      flowPulseIndicator.style.color = 'var(--warning)';
    } else if (flow > 0.1) {
      badgeFlowStatus.className = 'state-badge badge-info';
      badgeFlowStatus.textContent = 'Em Consumo';
      flowPulseIndicator.textContent = 'Fluxo ativo';
      flowPulseIndicator.style.color = 'var(--brand-blue)';
    } else {
      badgeFlowStatus.className = 'state-badge badge-normal';
      badgeFlowStatus.textContent = 'Repouso (Normal)';
      flowPulseIndicator.textContent = 'Sem fluxo';
      flowPulseIndicator.style.color = 'var(--text-dim)';
    }
  }

  function applyStatusToUi(d, appendChart = true) {
    latestStatusSnapshot = d;

    if (d.usuario_conectado && userNameBadge) {
      userNameBadge.textContent = d.usuario_conectado;
    }

    const connected = Boolean(d.esp32_conectado || d.conexao_wifi === 'conectado');
    const flow = Number(d.vazao_lmin || 0);

    // Card 1: Vazão
    if (valFlow) valFlow.textContent = flow.toFixed(2);
    updateFlowBadge(flow, connected);

    // Card 2: Consumo
    if (valTotalLiters) {
      valTotalLiters.textContent = Number(d.consumo_total_litros || 0).toLocaleString('pt-BR', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
      });
    }
    if (valTotalM3) {
      valTotalM3.textContent = `${Number(d.consumo_total_m3 || 0).toFixed(4)} m³`;
    }
    if (valTodayLiters) {
      valTodayLiters.textContent = `${Number(d.consumo_hoje_litros || 0).toFixed(1)} L`;
    }

    // Card 3: Financeiro
    if (valTotalCost) {
      valTotalCost.textContent = Number(d.custo_total_reais || 0).toLocaleString('pt-BR', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
      });
    }
    if (valTariffApplied) {
      const tariff = Number(d.tarifa_aplicada_m3);
      valTariffApplied.textContent = Number.isFinite(tariff)
        ? `R$ ${tariff.toFixed(2).replace('.', ',')} / m³`
        : '--';
    }

    // Card 4: Estado Wi-Fi & Supabase
    if (valWifiDeviceState) {
      if (connected) {
        valWifiDeviceState.textContent = d.dispositivo_nome || d.device_id || 'ESP32 Online';
      } else if (d.dispositivo_nome || d.device_id) {
        valWifiDeviceState.textContent = `${d.dispositivo_nome || d.device_id} (Offline)`;
      } else {
        valWifiDeviceState.textContent = 'Sem ESP32 Wi-Fi';
      }
    }

    if (valSensorHealth) {
      valSensorHealth.textContent =
        d.sensor_saude === 'normal'
          ? 'Operacional'
          : d.sensor_saude === 'atencao'
            ? 'Atenção'
            : 'Desconectado';
      valSensorHealth.style.color =
        d.sensor_saude === 'normal'
          ? 'var(--success)'
          : d.sensor_saude === 'atencao'
            ? 'var(--warning)'
            : 'var(--danger)';
    }

    if (valLastReadingTime) {
      valLastReadingTime.textContent = d.ultima_comunicacao_em
        ? new Date(d.ultima_comunicacao_em).toLocaleTimeString('pt-BR')
        : '--:--:--';
    }

    // Hub Wi-Fi & Supabase
    if (deviceHubName) {
      deviceHubName.textContent = d.dispositivo_nome || (d.device_id ? `ESP32 (${d.device_id})` : 'Aguardando ESP32 Wi-Fi');
    }

    if (deviceHubBadge) {
      if (connected) {
        deviceHubBadge.textContent = 'ESP32 Conectado (Wi-Fi)';
        deviceHubBadge.className = 'state-badge badge-normal';
      } else {
        deviceHubBadge.textContent = 'ESP32 Desconectado';
        deviceHubBadge.className = 'state-badge badge-danger';
      }
    }

    if (deviceAvatarIcon) {
      deviceAvatarIcon.className = connected ? 'device-avatar-icon esp32' : 'device-avatar-icon disconnected';
    }

    if (deviceHubMeta) {
      if (connected) {
        const parts = [];
        if (d.device_id) parts.push(`ID: ${d.device_id}`);
        if (d.ssid_wifi) parts.push(`Rede: ${d.ssid_wifi}`);
        if (d.ip_local) parts.push(`IP: ${d.ip_local}`);
        if (d.firmware_versao) parts.push(`FW: ${d.firmware_versao}`);
        deviceHubMeta.textContent = parts.join(' • ') || 'ESP32 conectado via Wi-Fi enviando telemetria ao Supabase.';
      } else if (d.device_id) {
        deviceHubMeta.textContent = `Dispositivo ${d.device_id} sem comunicação recente dentro do limite de ${offlineTimeoutSec}s.`;
      } else {
        deviceHubMeta.textContent = 'Configure seu ESP32 com credenciais Wi-Fi e envie leituras para o Supabase.';
      }
    }

    if (hubWifiSignal) {
      if (d.ssid_wifi || d.rssi_dbm !== null && d.rssi_dbm !== undefined) {
        const rssiPart = d.rssi_dbm !== null && d.rssi_dbm !== undefined ? ` (${d.rssi_dbm} dBm)` : '';
        const ipPart = d.ip_local ? ` • ${d.ip_local}` : '';
        hubWifiSignal.textContent = `${d.ssid_wifi || 'Wi-Fi'}${rssiPart}${ipPart}`;
      } else {
        hubWifiSignal.textContent = connected ? 'Conectado' : 'Sem sinal';
      }
    }

    if (hubLastCommunication) {
      if (d.ultima_comunicacao_em) {
        const lastMs = Date.parse(d.ultima_comunicacao_em);
        const diffSec = Number.isNaN(lastMs) ? 0 : Math.max(0, Math.floor((Date.now() - lastMs) / 1000));
        hubLastCommunication.textContent = `${new Date(d.ultima_comunicacao_em).toLocaleString('pt-BR')} (há ${diffSec}s)`;
      } else {
        hubLastCommunication.textContent = 'Nenhuma comunicação recebida';
      }
    }

    if (hubSupabaseSync) {
      hubSupabaseSync.textContent = realtimeStatusLabel;
      hubSupabaseSync.style.color = realtimeStatusLabel.includes('Erro') ? 'var(--danger)' : 'var(--success)';
    }

    // Status Pill do Header
    if (wifiStatusDot && wifiStatusText) {
      if (connected) {
        wifiStatusDot.className = 'status-dot connected';
        const ssidSuffix = d.ssid_wifi ? ` (${d.ssid_wifi})` : '';
        wifiStatusText.textContent = `ESP32 Wi-Fi Online${ssidSuffix}`;
      } else {
        wifiStatusDot.className = 'status-dot disconnected';
        wifiStatusText.textContent = 'ESP32 Desconectado';
      }
    }

    renderDeviceChips(d.dispositivos || []);

    if (badgeActiveAlertsCount) {
      const count = Number(d.alertas_ativos_count || 0);
      badgeActiveAlertsCount.textContent = `${count} Ativos`;
      badgeActiveAlertsCount.className = count > 0 ? 'state-badge badge-danger' : 'state-badge badge-normal';
    }

    if (appendChart && d.ultima_comunicacao_em) {
      addChartPoint(new Date(d.ultima_comunicacao_em).toLocaleTimeString('pt-BR'), flow);
    }
  }

  async function fetchStatus(appendChart = false) {
    if (isFetchingStatus) return;
    isFetchingStatus = true;

    try {
      const response = await SghApi.getStatus();
      if (!response || !response.sucesso) return;
      applyStatusToUi(response.dados, appendChart);
    } catch (err) {
      console.warn('Erro ao sincronizar status com o Supabase:', err);
      if (wifiStatusDot && wifiStatusText) {
        wifiStatusDot.className = 'status-dot disconnected';
        wifiStatusText.textContent = 'Erro de Sincronização';
      }
      if (hubSupabaseSync) {
        hubSupabaseSync.textContent = 'Falha na consulta ao Supabase';
        hubSupabaseSync.style.color = 'var(--danger)';
      }
    } finally {
      isFetchingStatus = false;
    }
  }

  btnRefreshNow?.addEventListener('click', async () => {
    await Promise.all([fetchStatus(false), loadAlerts(), loadHistory(historyCurrentPage)]);
    showToast('Dados sincronizados com o Supabase.', 'success');
  });

  // ============================================================================
  // 4. CENTRAL DE ALERTAS (DADOS REAIS DO SUPABASE)
  // ============================================================================
  async function loadAlerts() {
    if (!alertsContainer) return;
    try {
      const response = await SghApi.getAlerts();
      if (!response || !response.sucesso) return;

      const ativos = response.dados.ativos || [];
      if (ativos.length === 0) {
        if (btnResolveAllAlerts) btnResolveAllAlerts.style.display = 'none';
        alertsContainer.innerHTML = `
          <div style="text-align: center; color: var(--text-dim); padding: 2.2rem 1rem; font-size: 0.85rem; display: flex; flex-direction: column; align-items: center; gap: 0.5rem;">
            <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#10b981" stroke-width="2">
              <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path>
              <polyline points="22 4 12 14.01 9 11.01"></polyline>
            </svg>
            <span style="color: var(--text-muted); font-weight: 500;">Nenhum alerta ativo. Sistema hidráulico operando normalmente.</span>
          </div>
        `;
        return;
      }

      if (btnResolveAllAlerts) btnResolveAllAlerts.style.display = 'inline-block';

      alertsContainer.innerHTML = ativos
        .map((a) => {
          const timeStr = new Date(a.timestamp).toLocaleString('pt-BR');
          const sev = ['critica', 'alta', 'media', 'baixa'].includes(a.severidade) ? a.severidade : 'alta';
          const tipoLabel = escapeHtml(String(a.tipo || '').replace(/_/g, ' '));
          const descLabel = escapeHtml(a.descricao);
          const idNum = parseInt(a.id, 10);
          return `
            <div class="alert-item ${sev}">
              <div class="alert-item-header">
                <span class="alert-item-title">[${escapeHtml(sev.toUpperCase())}] ${tipoLabel}</span>
                <span class="alert-item-time">${escapeHtml(timeStr)}</span>
              </div>
              <p class="alert-item-desc">${descLabel}</p>
              <div class="alert-actions-row">
                <button class="btn-secondary btn-resolve-alert" data-id="${idNum}" style="font-size: 0.75rem; padding: 0.25rem 0.6rem;">
                  Resolver & Finalizar
                </button>
              </div>
            </div>
          `;
        })
        .join('');

      alertsContainer.querySelectorAll('.btn-resolve-alert').forEach((btn) => {
        btn.addEventListener('click', async (e) => {
          const id = e.currentTarget.getAttribute('data-id');
          if (id) {
            await SghApi.acknowledgeAlert(parseInt(id, 10), 'resolvido');
            await loadAlerts();
            await fetchStatus(false);
          }
        });
      });
    } catch (err) {
      console.warn('Erro ao carregar alertas:', err);
    }
  }

  btnResolveAllAlerts?.addEventListener('click', async () => {
    btnResolveAllAlerts.disabled = true;
    try {
      await SghApi.clearAllAlerts(false);
      showToast('Todos os alertas foram marcados como resolvidos.', 'success');
      await loadAlerts();
      await fetchStatus(false);
    } catch {
      showToast('Erro ao resolver alertas.', 'danger');
    } finally {
      btnResolveAllAlerts.disabled = false;
    }
  });

  // ============================================================================
  // 5. HISTÓRICO DE CONSUMO COM PAGINAÇÃO
  // ============================================================================
  async function loadHistory(page = 1) {
    if (!historyTableBody) return;
    historyCurrentPage = page;
    const periodo = historyPeriodSelect ? historyPeriodSelect.value : 'hoje';

    try {
      const response = await SghApi.getHistory(page, 10, periodo);
      if (!response || !response.sucesso) return;

      const itens = response.dados.itens;
      const paginacao = response.dados.paginacao;
      historyTotalPages = paginacao.totalPaginas;

      if (!itens || itens.length === 0) {
        historyTableBody.innerHTML = `
          <tr>
            <td colspan="6" style="text-align: center; color: var(--text-dim); padding: 1.5rem;">
              Nenhuma medição registrada para o período selecionado.
            </td>
          </tr>
        `;
      } else {
        historyTableBody.innerHTML = itens
          .map((item) => {
            const dt = new Date(item.timestamp);
            const time = dt.toLocaleTimeString('pt-BR');
            const date = dt.toLocaleDateString('pt-BR');
            const origemLabel = escapeHtml(String(item.origem || 'esp32_wifi').toUpperCase());
            return `
              <tr>
                <td><strong>${escapeHtml(time)}</strong> <span style="color: var(--text-dim); font-size: 0.75rem;">${escapeHtml(date)}</span></td>
                <td>${Number(item.vazao_lmin).toFixed(2)}</td>
                <td>+${Number(item.litros_incrementais).toFixed(3)} L</td>
                <td>${Number(item.m3_acumulados).toFixed(4)} m³</td>
                <td>R$ ${Number(item.custo_estimado).toFixed(2).replace('.', ',')}</td>
                <td><span class="state-badge badge-normal">${origemLabel}</span></td>
              </tr>
            `;
          })
          .join('');
      }

      if (paginationInfo) {
        paginationInfo.textContent = `Página ${paginacao.paginaAtual} de ${paginacao.totalPaginas} (${paginacao.totalRegistros} leituras)`;
      }
      if (btnPrevPage) btnPrevPage.disabled = historyCurrentPage <= 1;
      if (btnNextPage) btnNextPage.disabled = historyCurrentPage >= historyTotalPages;
    } catch (err) {
      console.warn('Erro ao carregar histórico:', err);
    }
  }

  historyPeriodSelect?.addEventListener('change', () => loadHistory(1));
  btnRefreshHistory?.addEventListener('click', () => loadHistory(historyCurrentPage));

  btnPrevPage?.addEventListener('click', () => {
    if (historyCurrentPage > 1) loadHistory(historyCurrentPage - 1);
  });

  btnNextPage?.addEventListener('click', () => {
    if (historyCurrentPage < historyTotalPages) loadHistory(historyCurrentPage + 1);
  });

  // ============================================================================
  // 6. TOASTS, BACKUP E LOGOUT
  // ============================================================================
  function showToast(message, type = 'info') {
    let toast = document.getElementById('sghToast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'sghToast';
      toast.style.cssText = `
        position: fixed;
        bottom: 24px;
        right: 24px;
        background: #1e293b;
        color: #f8fafc;
        padding: 12px 20px;
        border-radius: 6px;
        border: 1px solid #334155;
        box-shadow: 0 10px 25px rgba(0,0,0,0.4);
        font-size: 0.875rem;
        z-index: 9999;
        transition: all 0.25s ease;
        opacity: 0;
        transform: translateY(10px);
      `;
      document.body.appendChild(toast);
    }

    if (type === 'success') {
      toast.style.borderColor = 'var(--success)';
      toast.style.background = '#064e3b';
      toast.style.color = '#a7f3d0';
    } else if (type === 'danger') {
      toast.style.borderColor = 'var(--danger)';
      toast.style.background = '#7f1d1d';
      toast.style.color = '#fecaca';
    } else {
      toast.style.borderColor = 'var(--brand-blue)';
      toast.style.background = '#0f172a';
      toast.style.color = '#e0f2fe';
    }

    toast.textContent = message;
    toast.style.opacity = '1';
    toast.style.transform = 'translateY(0)';

    clearTimeout(toast.dismissTimer);
    toast.dismissTimer = setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transform = 'translateY(10px)';
    }, 4000);
  }

  btnBackup?.addEventListener('click', async () => {
    try {
      btnBackup.setAttribute('disabled', 'true');
      const res = await SghApi.createBackup();
      if (res && res.snapshot) {
        const blob = new Blob([JSON.stringify(res.snapshot, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = res.snapshot.nomeArquivo || 'sgh_supabase_backup.json';
        document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(url);
      }
      showToast(res?.mensagem || 'Backup exportado com sucesso!', 'success');
    } catch (err) {
      showToast(`Falha ao gerar backup: ${err.message}`, 'danger');
    } finally {
      btnBackup.removeAttribute('disabled');
    }
  });

  btnLogout?.addEventListener('click', async () => {
    try {
      btnLogout.setAttribute('disabled', 'true');
      btnLogout.style.opacity = '0.5';
      unsubscribeSupabaseRealtime();
      await SghApi.logout();
    } catch (err) {
      console.warn('Erro na requisição de logout:', err);
    } finally {
      window.location.replace('/login.html');
    }
  });

  // ============================================================================
  // 7. MODAL DE FIRMWARE WI-FI & CONFIGURAÇÕES
  // ============================================================================
  btnOpenFirmwareModal?.addEventListener('click', () => firmwareModal?.classList.add('active'));
  btnCloseFirmwareModal?.addEventListener('click', () => firmwareModal?.classList.remove('active'));
  btnCloseFirmwareGuide?.addEventListener('click', () => firmwareModal?.classList.remove('active'));

  tabFirmwareEsp32?.addEventListener('click', () => {
    tabFirmwareEsp32.classList.add('active');
    tabFirmwareFaq?.classList.remove('active');
    if (firmwarePanelEsp32) firmwarePanelEsp32.style.display = 'block';
    if (firmwarePanelFaq) firmwarePanelFaq.style.display = 'none';
  });

  tabFirmwareFaq?.addEventListener('click', () => {
    tabFirmwareFaq.classList.add('active');
    tabFirmwareEsp32?.classList.remove('active');
    if (firmwarePanelEsp32) firmwarePanelEsp32.style.display = 'none';
    if (firmwarePanelFaq) firmwarePanelFaq.style.display = 'block';
  });

  btnCopyEsp32Code?.addEventListener('click', async () => {
    const code = codeEsp32Snippet?.textContent || '';
    try {
      await navigator.clipboard.writeText(code);
      showToast('Modelo de config.h copiado!', 'success');
    } catch {
      showToast('Selecione e copie o código manualmente.', 'info');
    }
  });

  btnOpenSettings?.addEventListener('click', async () => {
    try {
      const res = await SghApi.getConfig();
      if (res && res.sucesso) {
        const c = res.dados || {};
        if (cfgTarifaM3 && c.tarifa_m3 !== undefined) cfgTarifaM3.value = c.tarifa_m3;
        if (cfgCalibracao && c.fator_calibracao !== undefined) cfgCalibracao.value = c.fator_calibracao;
        if (cfgMaxVazao && c.vazao_maxima_lmin !== undefined) cfgMaxVazao.value = c.vazao_maxima_lmin;
        if (cfgTempoContinuo && c.tempo_fluxo_continuo_min !== undefined) cfgTempoContinuo.value = c.tempo_fluxo_continuo_min;
        if (cfgHoraInicio && c.horario_inativo_inicio !== undefined) cfgHoraInicio.value = c.horario_inativo_inicio;
        if (cfgHoraFim && c.horario_inativo_fim !== undefined) cfgHoraFim.value = c.horario_inativo_fim;
        if (cfgOfflineTimeoutSec && c.device_offline_timeout_sec !== undefined) {
          cfgOfflineTimeoutSec.value = c.device_offline_timeout_sec;
        }
        if (cfgIntervaloLeituraMs && c.intervalo_leitura_ms !== undefined) {
          cfgIntervaloLeituraMs.value = c.intervalo_leitura_ms;
        }
      }
      settingsModal?.classList.add('active');
    } catch (err) {
      showToast(`Erro ao carregar configurações: ${err.message}`, 'danger');
    }
  });

  btnCloseSettings?.addEventListener('click', () => settingsModal?.classList.remove('active'));
  btnCancelSettings?.addEventListener('click', () => settingsModal?.classList.remove('active'));

  settingsForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      tarifa_m3: parseFloat(cfgTarifaM3.value),
      fator_calibracao: parseFloat(cfgCalibracao.value),
      vazao_maxima_lmin: parseFloat(cfgMaxVazao.value),
      tempo_fluxo_continuo_min: parseInt(cfgTempoContinuo.value, 10),
      horario_inativo_inicio: cfgHoraInicio.value,
      horario_inativo_fim: cfgHoraFim.value,
      device_offline_timeout_sec: parseInt(cfgOfflineTimeoutSec.value, 10),
      intervalo_leitura_ms: parseInt(cfgIntervaloLeituraMs.value, 10)
    };

    try {
      await SghApi.updateConfig(payload);
      offlineTimeoutSec = Math.max(5, payload.device_offline_timeout_sec || offlineTimeoutSec);
      restartPollingTimer(payload.intervalo_leitura_ms);
      settingsModal?.classList.remove('active');
      await fetchStatus(false);
      showToast('Configurações salvas no Supabase com sucesso!', 'success');
    } catch (err) {
      showToast(`Erro ao salvar configurações: ${err.message}`, 'danger');
    }
  });

  function restartPollingTimer(newIntervalMs) {
    const parsed = Number(newIntervalMs);
    if (Number.isFinite(parsed) && parsed >= 1000) {
      syncIntervalMs = parsed;
    }
    if (pollingTimer) clearInterval(pollingTimer);
    pollingTimer = setInterval(() => fetchStatus(false), syncIntervalMs);
  }

  // ============================================================================
  // 8. INICIALIZAÇÃO: SESSÃO, SUPABASE REALTIME & DADOS INICIAIS
  // ============================================================================
  try {
    const sess = await SghApi.checkSession();
    if (!sess || !sess.autenticado) {
      window.location.replace('/login.html');
      return;
    }

    if (userNameBadge && sess.usuario?.username) {
      userNameBadge.textContent = sess.usuario.username;
    }

    // Injeta SUPABASE_URL e SUPABASE_ANON_KEY públicos no snippet do modal se disponíveis
    if (codeEsp32Snippet && sess.supabaseConfig?.url) {
      codeEsp32Snippet.textContent = `// Copie para firmware/config.h na Arduino IDE
#ifndef SGH_CONFIG_H
#define SGH_CONFIG_H

#define WIFI_SSID "SEU_SSID_WIFI"
#define WIFI_PASS "SUA_SENHA_WIFI"
#define SUPABASE_URL "${sess.supabaseConfig.url}"
#define SUPABASE_ANON_KEY "${sess.supabaseConfig.anonKey || 'SUA_SUPABASE_ANON_KEY'}"
#define DEVICE_INGEST_TOKEN "TOKEN_GERADO_NA_CENTRAL_WIFI"
#define DEVICE_NAME "Sensor Principal SGH"
#define FIRMWARE_VERSION "2.0.0-wifi"
#define SENSOR_PIN 4
#define CALIBRATION_FACTOR 7.5f
#define MAX_FLOW_ALERT_LMIN 30.0f
#define SEND_INTERVAL_MS 2000UL
#define HEARTBEAT_INTERVAL_MS 5000UL

#endif`;
    }

    // Carrega parâmetros de polling/timeout configurados no Supabase
    try {
      const cfgRes = await SghApi.getConfig();
      const cfgData = cfgRes?.dados || {};
      const parsedTimeout = Number(cfgData.device_offline_timeout_sec);
      if (Number.isFinite(parsedTimeout) && parsedTimeout >= 5) {
        offlineTimeoutSec = parsedTimeout;
      }
      const parsedInterval = Number(cfgData.intervalo_leitura_ms);
      if (Number.isFinite(parsedInterval) && parsedInterval >= 1000) {
        syncIntervalMs = parsedInterval;
      }
    } catch {
      // Mantém intervalo padrão até carregar configurações
    }

    initChart();

    const rtInit = await initSupabaseClient(sess.supabaseConfig, sess.supabaseSession);
    if (rtInit.enabled) {
      realtimeStatusLabel = 'Conectando Realtime...';
      subscribeSupabaseRealtime({
        onChannelStatus: (status) => {
          if (status === 'SUBSCRIBED') {
            realtimeStatusLabel = 'Realtime Ativo (WebSocket)';
          } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
            realtimeStatusLabel = 'Realtime Instável (Sync HTTP)';
          } else {
            realtimeStatusLabel = `Supabase (${status})`;
          }
          if (hubSupabaseSync) {
            hubSupabaseSync.textContent = realtimeStatusLabel;
            hubSupabaseSync.style.color = status === 'CHANNEL_ERROR' ? 'var(--warning)' : 'var(--success)';
          }
        },
        onReading: async (newReading) => {
          if (newReading && newReading.timestamp) {
            addChartPoint(
              new Date(newReading.timestamp).toLocaleTimeString('pt-BR'),
              Number(newReading.vazao_lmin || 0)
            );
          }
          await fetchStatus(false);
          if (historyCurrentPage === 1) {
            await loadHistory(1);
          }
        },
        onDevice: async () => {
          await fetchStatus(false);
        },
        onAlert: async () => {
          await Promise.all([loadAlerts(), fetchStatus(false)]);
        },
        onConfig: async () => {
          await fetchStatus(false);
        }
      });
    } else {
      realtimeStatusLabel = 'Sincronizado via Supabase API';
    }

    await Promise.all([
      seedInitialChartFromSupabase(),
      fetchStatus(false),
      loadAlerts(),
      loadHistory(1)
    ]);

    restartPollingTimer(syncIntervalMs);
    setInterval(loadAlerts, 10000);
  } catch (err) {
    console.error('Erro na inicialização do painel:', err);
    showToast(`Falha ao inicializar painel: ${err.message}`, 'danger');
  }
});
