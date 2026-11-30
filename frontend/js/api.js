/**
 * ==============================================================================
 * SGH — Sistema de Gerenciamento Hidráulico
 * Cliente HTTP REST (Wi-Fi + Supabase, Sem Serial e Sem Simulação)
 * ==============================================================================
 */

const API_BASE = '/api';

// Token mantido em memória e sincronizado entre storages para suportar Vercel e iframes com restrição de cookies 3P
let inMemorySessionToken = '';

function getAuthToken() {
  if (inMemorySessionToken) return inMemorySessionToken;
  try {
    const fromSession = sessionStorage.getItem('sgh_session_token') || '';
    if (fromSession) {
      inMemorySessionToken = fromSession;
      return fromSession;
    }
  } catch {
    // Ignora se sessionStorage não estiver disponível
  }
  try {
    const fromLocal = localStorage.getItem('sgh_session_token') || '';
    if (fromLocal) {
      inMemorySessionToken = fromLocal;
      return fromLocal;
    }
  } catch {
    // Ignora se localStorage não estiver disponível
  }
  return '';
}

function setAuthToken(token) {
  inMemorySessionToken = token || '';
  try {
    if (token) {
      sessionStorage.setItem('sgh_session_token', token);
    } else {
      sessionStorage.removeItem('sgh_session_token');
    }
  } catch {
    // Ignora se sessionStorage não estiver disponível
  }
  try {
    if (token) {
      localStorage.setItem('sgh_session_token', token);
    } else {
      localStorage.removeItem('sgh_session_token');
    }
  } catch {
    // Ignora se localStorage não estiver disponível
  }
}

export async function request(endpoint, options = {}) {
  const defaultHeaders = {
    'Content-Type': 'application/json',
    'Accept': 'application/json'
  };

  const savedToken = getAuthToken();
  if (savedToken) {
    defaultHeaders['Authorization'] = `Bearer ${savedToken}`;
  }

  const fetchConfig = {
    ...options,
    headers: {
      ...defaultHeaders,
      ...(options.headers || {})
    },
    credentials: 'include'
  };

  try {
    const res = await fetch(`${API_BASE}${endpoint}`, fetchConfig);
    const data = await res.json().catch(() => ({}));

    if (
      res.status === 401 &&
      !window.location.pathname.includes('login') &&
      window.location.pathname !== '/'
    ) {
      setAuthToken('');
      window.location.href = '/login.html';
      return null;
    }

    if (!res.ok) {
      const err = new Error(data.erro || `Erro HTTP ${res.status}: ${res.statusText}`);
      err.status = res.status;
      err.data = data;
      throw err;
    }

    return data;
  } catch (err) {
    if (!options.silent && err.status !== 401) {
      console.warn(`[API] ${endpoint}:`, err.message);
    }
    throw err;
  }
}

export const SghApi = {
  // Autenticação e Sessão
  checkSession: () => request('/sessao', { silent: true }),

  login: async (username, password) => {
    const res = await request('/login', {
      method: 'POST',
      body: JSON.stringify({ username, password })
    });
    if (res && res.sucesso && res.token) {
      setAuthToken(res.token);
    }
    return res;
  },

  register: async (username, password, confirmPassword) => {
    const res = await request('/registro', {
      method: 'POST',
      body: JSON.stringify({ username, password, confirmPassword })
    });
    if (res && res.sucesso && res.token) {
      setAuthToken(res.token);
    }
    return res;
  },

  recoverAccount: async (username, recoveryKey, newPassword, confirmPassword) => {
    const res = await request('/recuperar-conta', {
      method: 'POST',
      body: JSON.stringify({
        username,
        recoveryKey,
        newPassword,
        confirmPassword
      })
    });
    if (res && res.sucesso && res.token) {
      setAuthToken(res.token);
    }
    return res;
  },

  logout: async () => {
    setAuthToken('');
    return request('/logout', {
      method: 'POST'
    });
  },

  // Configuração Pública Supabase (URL + Anon Key para Realtime)
  getPublicConfig: () => request('/config/public'),

  // Status e Métricas Reais (Wi-Fi + Supabase)
  getStatus: () => request('/status'),

  // Dispositivos ESP32 Wi-Fi
  getDispositivos: () => request('/dispositivos'),

  renameDispositivo: (id, nome) =>
    request(`/dispositivos/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ nome })
    }),

  deleteDispositivo: (id) =>
    request(`/dispositivos/${id}`, {
      method: 'DELETE'
    }),

  rotateDeviceToken: () =>
    request('/dispositivos/token', {
      method: 'POST'
    }),

  // Histórico Paginado
  getHistory: (page = 1, limit = 15, periodo = 'hoje') =>
    request(`/historico?page=${encodeURIComponent(page)}&limit=${encodeURIComponent(limit)}&periodo=${encodeURIComponent(periodo)}`),

  // Alertas
  getAlerts: () => request('/alertas'),

  acknowledgeAlert: (id, acao = 'resolvido') =>
    request(`/alertas/${id}/reconhecer`, {
      method: 'POST',
      body: JSON.stringify({ acao })
    }),

  clearAllAlerts: (excluir = false) =>
    request('/alertas/limpar-todos', {
      method: 'POST',
      body: JSON.stringify({ excluir })
    }),

  // Configurações
  getConfig: () => request('/configuracoes'),

  updateConfig: (settings) =>
    request('/configuracoes', {
      method: 'PUT',
      body: JSON.stringify(settings)
    }),

  // Backup Supabase
  createBackup: () =>
    request('/backup', {
      method: 'POST'
    }),

  // Diagnóstico
  getHealth: () => request('/saude')
};
