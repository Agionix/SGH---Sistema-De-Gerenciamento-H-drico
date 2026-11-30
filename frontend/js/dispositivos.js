import { SghApi } from './api.js';
import {
  initSupabaseClient,
  subscribeSupabaseRealtime,
  unsubscribeSupabaseRealtime
} from './supabaseClient.js';

document.addEventListener('DOMContentLoaded', async () => {
  // Header & Realtime status
  const realtimeDot = document.getElementById('realtimeDot');
  const realtimeText = document.getElementById('realtimeText');
  const btnLogout = document.getElementById('btnLogout');

  // Hero elements
  const heroDeviceIcon = document.getElementById('heroDeviceIcon');
  const heroDeviceTitle = document.getElementById('heroDeviceTitle');
  const heroDeviceSub = document.getElementById('heroDeviceSub');
  const heroStatusBadge = document.getElementById('heroStatusBadge');
  const btnRefreshDevices = document.getElementById('btnRefreshDevices');

  // Live metrics
  const liveFlowVal = document.getElementById('liveFlowVal');
  const livePulseText = document.getElementById('livePulseText');
  const liveWifiVal = document.getElementById('liveWifiVal');
  const liveIpVal = document.getElementById('liveIpVal');
  const liveTotalVal = document.getElementById('liveTotalVal');
  const liveLastTimeText = document.getElementById('liveLastTimeText');
  const liveCostVal = document.getElementById('liveCostVal');
  const liveTariffText = document.getElementById('liveTariffText');

  // Error callout
  const connectionErrorBanner = document.getElementById('connectionErrorBanner');
  const errorBannerTitle = document.getElementById('errorBannerTitle');
  const errorBannerDesc = document.getElementById('errorBannerDesc');

  // Devices & Token
  const tokenStatusBadge = document.getElementById('tokenStatusBadge');
  const btnRotateToken = document.getElementById('btnRotateToken');
  const generatedTokenBox = document.getElementById('generatedTokenBox');
  const generatedTokenValue = document.getElementById('generatedTokenValue');
  const btnCopyToken = document.getElementById('btnCopyToken');
  const devicesCountLabel = document.getElementById('devicesCountLabel');
  const registeredDevicesList = document.getElementById('registeredDevicesList');

  // Stream Realtime
  const wifiStreamBody = document.getElementById('wifiStreamBody');
  const chkAutoScroll = document.getElementById('chkAutoScroll');
  const btnClearStream = document.getElementById('btnClearStream');

  // Tabs
  const tabNavDevices = document.getElementById('tabNavDevices');
  const tabNavFirmware = document.getElementById('tabNavFirmware');
  const tabNavGuide = document.getElementById('tabNavGuide');
  const panelDevices = document.getElementById('panelDevices');
  const panelFirmware = document.getElementById('panelFirmware');
  const panelGuide = document.getElementById('panelGuide');

  // Firmware snippets
  const snippetConfigH = document.getElementById('snippetConfigH');
  const btnCopyConfigH = document.getElementById('btnCopyConfigH');
  const btnCopyInoSnippet = document.getElementById('btnCopyInoSnippet');
  const rpcEndpointPreview = document.getElementById('rpcEndpointPreview');
  const expressEndpointPreview = document.getElementById('expressEndpointPreview');

  let publicSupabaseConfig = { url: '', anonKey: '' };
  let generatedPlaintextToken = '';
  let currentUserRole = 'operador';

  function showToast(message, type = 'info') {
    let container = document.getElementById('toastContainer');
    if (!container) {
      container = document.createElement('div');
      container.id = 'toastContainer';
      container.style.cssText =
        'position: fixed; bottom: 20px; right: 20px; z-index: 9999; display: flex; flex-direction: column; gap: 8px; max-width: 420px;';
      document.body.appendChild(container);
    }

    const toast = document.createElement('div');
    const bgColors = {
      success: '#065f46',
      danger: '#991b1b',
      warning: '#92400e',
      info: '#0f172a'
    };
    const borders = {
      success: '#10b981',
      danger: '#ef4444',
      warning: '#f59e0b',
      info: '#38bdf8'
    };

    toast.style.cssText = `background: ${bgColors[type] || '#1e293b'}; border: 1px solid ${borders[type] || '#475569'}; color: #fff; padding: 12px 16px; border-radius: 6px; font-size: 0.85rem; font-weight: 500; box-shadow: 0 10px 25px rgba(0,0,0,0.4); opacity: 0; transform: translateY(10px); transition: all 0.25s ease;`;
    toast.textContent = message;
    container.appendChild(toast);

    requestAnimationFrame(() => {
      toast.style.opacity = '1';
      toast.style.transform = 'translateY(0)';
    });

    setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transform = 'translateY(10px)';
      setTimeout(() => toast.remove(), 300);
    }, 4500);
  }

  function showErrorBanner(title, description) {
    if (connectionErrorBanner && errorBannerTitle && errorBannerDesc) {
      errorBannerTitle.textContent = title;
      errorBannerDesc.textContent = description;
      connectionErrorBanner.style.display = 'flex';
    }
  }

  function hideErrorBanner() {
    if (connectionErrorBanner) {
      connectionErrorBanner.style.display = 'none';
    }
  }

  function appendStreamLine(text, kind = 'info') {
    if (!wifiStreamBody) return;
    const line = document.createElement('div');
    line.className = 'terminal-line';

    const timeSpan = document.createElement('span');
    timeSpan.className = 't-time';
    timeSpan.textContent = `${new Date().toLocaleTimeString('pt-BR')} -> `;

    const contentSpan = document.createElement('span');
    contentSpan.className = kind === 'err' ? 't-err' : kind === 'json' ? 't-json' : 't-info';
    contentSpan.textContent = text;

    line.append(timeSpan, contentSpan);
    wifiStreamBody.appendChild(line);

    while (wifiStreamBody.children.length > 200) {
      wifiStreamBody.removeChild(wifiStreamBody.firstChild);
    }

    if (chkAutoScroll && chkAutoScroll.checked) {
      wifiStreamBody.scrollTop = wifiStreamBody.scrollHeight;
    }
  }

  function updateConfigHPreview() {
    const urlVal = publicSupabaseConfig.url || 'https://SEU_PROJETO.supabase.co';
    const anonVal = publicSupabaseConfig.anonKey || 'SUA_SUPABASE_ANON_KEY';
    const tokenVal = generatedPlaintextToken || 'TOKEN_GERADO_NA_CENTRAL_WIFI';

    if (snippetConfigH) {
      snippetConfigH.textContent = `#ifndef SGH_CONFIG_H
#define SGH_CONFIG_H

#define WIFI_SSID "SEU_SSID_WIFI"
#define WIFI_PASS "SUA_SENHA_WIFI"

#define SUPABASE_URL "${urlVal}"
#define SUPABASE_ANON_KEY "${anonVal}"
#define DEVICE_INGEST_TOKEN "${tokenVal}"

#define DEVICE_NAME "Sensor Principal SGH"
#define FIRMWARE_VERSION "2.0.0-wifi"
#define SENSOR_PIN 4
#define CALIBRATION_FACTOR 7.5f
#define MAX_FLOW_ALERT_LMIN 30.0f
#define SEND_INTERVAL_MS 2000UL
#define HEARTBEAT_INTERVAL_MS 5000UL

#endif`;
    }

    if (rpcEndpointPreview) {
      rpcEndpointPreview.textContent = `${urlVal}/rest/v1/rpc/ingest_telemetria_wifi`;
    }
    if (expressEndpointPreview) {
      expressEndpointPreview.textContent = `${window.location.origin}/api/telemetria/leitura`;
    }
  }

  function renderRegisteredDevices(devices) {
    if (!registeredDevicesList) return;
    const list = Array.isArray(devices) ? devices : [];
    if (devicesCountLabel) {
      devicesCountLabel.textContent = `${list.length} dispositivo(s)`;
    }

    if (list.length === 0) {
      registeredDevicesList.innerHTML =
        '<div style="padding: 1.25rem; border: 1px dashed var(--border-color); border-radius: var(--radius-sm); text-align: center; color: var(--text-muted); font-size: 0.85rem;">Nenhum ESP32 enviou leituras via Wi-Fi ainda. Configure o <code>firmware/config.h</code> e ligue seu dispositivo.</div>';
      return;
    }

    registeredDevicesList.innerHTML = '';
    for (const dev of list) {
      const card = document.createElement('div');
      card.style.cssText =
        'display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 0.75rem; padding: 0.85rem 1rem; border: 1px solid var(--border-color); border-radius: var(--radius-sm); background: var(--bg-subtle);';

      const left = document.createElement('div');
      const titleRow = document.createElement('div');
      titleRow.style.cssText = 'display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap;';

      const nameEl = document.createElement('strong');
      nameEl.style.color = 'var(--text-main)';
      nameEl.textContent = dev.nome || dev.device_id;

      const badgeEl = document.createElement('span');
      badgeEl.className = `state-badge ${dev.conectado ? 'badge-normal' : 'badge-danger'}`;
      badgeEl.textContent = dev.conectado ? 'Conectado (Wi-Fi)' : 'Desconectado';

      titleRow.append(nameEl, badgeEl);

      const metaEl = document.createElement('div');
      metaEl.style.cssText = 'font-size: 0.775rem; color: var(--text-muted); margin-top: 0.35rem; font-family: var(--font-mono);';
      const lastComm = dev.ultima_comunicacao_em
        ? new Date(dev.ultima_comunicacao_em).toLocaleString('pt-BR')
        : 'Nunca';
      const rssiText = dev.rssi_dbm !== null && dev.rssi_dbm !== undefined ? `${dev.rssi_dbm} dBm` : '--';
      metaEl.textContent = `ID: ${dev.device_id} | SSID: ${dev.ssid_wifi || '--'} (${rssiText}) | IP: ${dev.ip_local || '--'} | Última com.: ${lastComm}`;

      left.append(titleRow, metaEl);

      const actions = document.createElement('div');
      actions.style.cssText = 'display: flex; align-items: center; gap: 0.45rem;';

      const renameInput = document.createElement('input');
      renameInput.type = 'text';
      renameInput.className = 'form-input';
      renameInput.value = dev.nome || '';
      renameInput.placeholder = 'Novo nome...';
      renameInput.style.cssText = 'width: 175px; padding: 0.35rem 0.55rem; font-size: 0.8rem;';

      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = 'btn-secondary';
      saveBtn.textContent = 'Renomear';
      saveBtn.style.cssText = 'font-size: 0.75rem; padding: 0.35rem 0.65rem;';
      saveBtn.addEventListener('click', async () => {
        const novoNome = renameInput.value.trim();
        if (novoNome.length < 2) {
          showToast('Informe pelo menos 2 caracteres para o nome.', 'warning');
          return;
        }
        try {
          await SghApi.renameDispositivo(dev.id, novoNome);
          showToast('Dispositivo renomeado com sucesso!', 'success');
          await refreshAll();
        } catch (err) {
          showToast(`Erro ao renomear: ${err.message}`, 'danger');
        }
      });

      actions.append(renameInput, saveBtn);

      if (currentUserRole === 'admin') {
        const deleteBtn = document.createElement('button');
        deleteBtn.type = 'button';
        deleteBtn.className = 'btn-secondary';
        deleteBtn.textContent = 'Remover';
        deleteBtn.style.cssText = 'font-size: 0.75rem; padding: 0.35rem 0.65rem; color: var(--danger);';
        deleteBtn.addEventListener('click', async () => {
          try {
            await SghApi.deleteDispositivo(dev.id);
            showToast('Dispositivo removido do cadastro.', 'info');
            await refreshAll();
          } catch (err) {
            showToast(`Erro ao remover: ${err.message}`, 'danger');
          }
        });
        actions.appendChild(deleteBtn);
      }

      card.append(left, actions);
      registeredDevicesList.appendChild(card);
    }
  }

  async function refreshAll() {
    try {
      const [statusRes, devicesRes] = await Promise.all([
        SghApi.getStatus(),
        SghApi.getDispositivos()
      ]);

      hideErrorBanner();

      if (statusRes && statusRes.sucesso && statusRes.dados) {
        const d = statusRes.dados;
        const connected = Boolean(d.esp32_conectado);

        if (heroStatusBadge) {
          heroStatusBadge.textContent = connected ? 'ESP32 Conectado via Wi-Fi' : 'ESP32 Desconectado';
          heroStatusBadge.className = `state-badge ${connected ? 'badge-normal' : 'badge-danger'}`;
        }

        if (heroDeviceIcon) {
          heroDeviceIcon.className = connected ? 'device-avatar-icon esp32' : 'device-avatar-icon disconnected';
        }

        if (heroDeviceTitle) {
          heroDeviceTitle.textContent = d.dispositivo_nome || (d.device_id ? `ESP32 (${d.device_id})` : 'Nenhum ESP32 conectado');
        }

        if (heroDeviceSub) {
          heroDeviceSub.textContent = d.device_id
            ? `MAC ID: ${d.device_id} • Firmware: ${d.firmware_versao || '--'} • Sync Supabase ativa`
            : 'Configure seu ESP32 com Wi-Fi + Supabase para iniciar a telemetria.';
        }

        if (liveFlowVal) {
          liveFlowVal.innerHTML = `${Number(d.vazao_lmin || 0).toFixed(2)} <span style="font-size: 0.85rem; color: var(--text-muted); font-weight: 500;">L/min</span>`;
        }
        if (livePulseText) {
          livePulseText.textContent = connected
            ? Number(d.vazao_lmin || 0) > 0
              ? 'Fluxo ativo via Wi-Fi'
              : 'Conectado em repouso'
            : 'Sem comunicação Wi-Fi recente';
        }

        if (liveWifiVal) {
          const rssiStr = d.rssi_dbm !== null && d.rssi_dbm !== undefined ? ` (${d.rssi_dbm} dBm)` : '';
          liveWifiVal.textContent = d.ssid_wifi ? `${d.ssid_wifi}${rssiStr}` : connected ? 'Conectado' : '--';
        }
        if (liveIpVal) {
          liveIpVal.textContent = `IP: ${d.ip_local || '--'}`;
        }

        if (liveTotalVal) {
          liveTotalVal.innerHTML = `${Number(d.consumo_total_litros || 0).toFixed(2)} <span style="font-size: 0.85rem; color: var(--text-muted); font-weight: 500;">L</span>`;
        }
        if (liveLastTimeText) {
          liveLastTimeText.textContent = d.ultima_comunicacao_em
            ? `Última com.: ${new Date(d.ultima_comunicacao_em).toLocaleString('pt-BR')}`
            : 'Sem leituras recebidas';
        }

        if (liveCostVal) {
          liveCostVal.textContent = `R$ ${Number(d.custo_total_reais || 0).toFixed(2).replace('.', ',')}`;
        }
        if (liveTariffText) {
          const tariff = Number(d.tarifa_aplicada_m3);
          liveTariffText.textContent = Number.isFinite(tariff)
            ? `Tarifa: R$ ${tariff.toFixed(2).replace('.', ',')}/m³`
            : 'Tarifa: --';
        }
      }

      if (devicesRes && devicesRes.sucesso) {
        renderRegisteredDevices(devicesRes.dados || []);
        if (tokenStatusBadge) {
          if (devicesRes.token_configurado) {
            tokenStatusBadge.textContent = 'Token Configurado (SHA-256)';
            tokenStatusBadge.className = 'state-badge badge-normal';
          } else {
            tokenStatusBadge.textContent = 'Token Pendente';
            tokenStatusBadge.className = 'state-badge badge-warning';
          }
        }
      }
    } catch (err) {
      showErrorBanner('Falha ao consultar Supabase', err.message);
    }
  }

  // Tabs
  function activateTab(tab) {
    tabNavDevices?.classList.toggle('active', tab === 'devices');
    tabNavFirmware?.classList.toggle('active', tab === 'firmware');
    tabNavGuide?.classList.toggle('active', tab === 'guide');
    if (panelDevices) panelDevices.style.display = tab === 'devices' ? 'block' : 'none';
    if (panelFirmware) panelFirmware.style.display = tab === 'firmware' ? 'block' : 'none';
    if (panelGuide) panelGuide.style.display = tab === 'guide' ? 'block' : 'none';
  }

  tabNavDevices?.addEventListener('click', () => activateTab('devices'));
  tabNavFirmware?.addEventListener('click', () => activateTab('firmware'));
  tabNavGuide?.addEventListener('click', () => activateTab('guide'));

  btnRefreshDevices?.addEventListener('click', refreshAll);

  btnRotateToken?.addEventListener('click', async () => {
    try {
      btnRotateToken.disabled = true;
      const res = await SghApi.rotateDeviceToken();
      if (res && res.sucesso && res.token) {
        generatedPlaintextToken = res.token;
        if (generatedTokenValue) generatedTokenValue.textContent = res.token;
        if (generatedTokenBox) generatedTokenBox.style.display = 'block';
        updateConfigHPreview();
        await refreshAll();
        showToast('Token de dispositivo gerado com sucesso! Copie-o para o config.h.', 'success');
      }
    } catch (err) {
      showToast(`Erro ao gerar token: ${err.message}`, 'danger');
    } finally {
      btnRotateToken.disabled = false;
    }
  });

  btnCopyToken?.addEventListener('click', async () => {
    if (!generatedPlaintextToken) return;
    try {
      await navigator.clipboard.writeText(generatedPlaintextToken);
      showToast('Token copiado para a área de transferência!', 'success');
    } catch {
      showToast('Copie o token manualmente.', 'warning');
    }
  });

  btnCopyConfigH?.addEventListener('click', async () => {
    const text = snippetConfigH?.textContent || '';
    try {
      await navigator.clipboard.writeText(text);
      showToast('config.h copiado com sucesso!', 'success');
    } catch {
      showToast('Selecione e copie o conteúdo manualmente.', 'warning');
    }
  });

  btnCopyInoSnippet?.addEventListener('click', async () => {
    const text = `Endpoint RPC: ${rpcEndpointPreview?.textContent || ''}\nArquivo firmware: firmware/sgh_esp32.ino`;
    try {
      await navigator.clipboard.writeText(text);
      showToast('Referência copiada!', 'success');
    } catch {
      showToast('Copie manualmente.', 'warning');
    }
  });

  btnClearStream?.addEventListener('click', () => {
    if (wifiStreamBody) {
      wifiStreamBody.innerHTML = '<div class="terminal-line" style="color: #94a3b8;">[SUPABASE] Stream limpo.</div>';
    }
  });

  btnLogout?.addEventListener('click', async () => {
    try {
      unsubscribeSupabaseRealtime();
      await SghApi.logout();
    } finally {
      window.location.replace('/login.html');
    }
  });

  // ============================================================================
  // INICIALIZAÇÃO AUTENTICADA + SUPABASE REALTIME
  // ============================================================================
  try {
    const sess = await SghApi.checkSession();
    if (!sess || !sess.autenticado) {
      window.location.replace('/login.html');
      return;
    }

    currentUserRole = sess.usuario?.role || 'operador';
    if (btnRotateToken && currentUserRole !== 'admin') {
      btnRotateToken.style.display = 'none';
    }

    publicSupabaseConfig = sess.supabaseConfig || { url: '', anonKey: '' };
    updateConfigHPreview();

    const rt = await initSupabaseClient(publicSupabaseConfig, sess.supabaseSession);
    if (rt.enabled) {
      subscribeSupabaseRealtime({
        onChannelStatus: (status) => {
          if (realtimeDot && realtimeText) {
            const ok = status === 'SUBSCRIBED';
            realtimeDot.className = `status-dot ${ok ? 'connected' : 'disconnected'}`;
            realtimeText.textContent = ok ? 'Supabase Realtime Ativo' : `Realtime: ${status}`;
          }
        },
        onReading: async (row) => {
          appendStreamLine(
            `[LEITURA WI-FI] Vazão: ${Number(row.vazao_lmin || 0).toFixed(2)} L/min | Acumulado: ${Number(row.litros_acumulados || 0).toFixed(2)} L | Status: ${row.status}`,
            'json'
          );
          await refreshAll();
        },
        onDevice: async (row, eventType) => {
          appendStreamLine(
            `[DISPOSITIVO ${eventType}] ${row?.device_id || ''} (${row?.nome || ''}) -> ${row?.status_conexao || 'atualizado'}`,
            'info'
          );
          await refreshAll();
        }
      });
    } else if (realtimeDot && realtimeText) {
      realtimeDot.className = 'status-dot connected';
      realtimeText.textContent = 'Sync via Supabase API';
    }

    await refreshAll();
    setInterval(refreshAll, 5000);
  } catch (err) {
    showErrorBanner('Falha ao inicializar Central Wi-Fi', err.message);
  }
});
