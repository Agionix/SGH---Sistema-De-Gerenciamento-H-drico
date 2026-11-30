import { createClient } from '../vendor/supabase.esm.js';

let supabase = null;
let realtimeChannel = null;
let currentSupabaseUrl = '';
let currentSupabaseAnonKey = '';

export function isSupabaseRealtimeReady() {
  return Boolean(supabase && currentSupabaseUrl && currentSupabaseAnonKey);
}

export function getPublicSupabaseConfig() {
  return {
    supabaseUrl: currentSupabaseUrl,
    supabaseAnonKey: currentSupabaseAnonKey
  };
}

/**
 * Inicializa o cliente Supabase do navegador usando APENAS a chave pública (anon)
 * e a sessão autenticada emitida pelo backend (RLS TO authenticated).
 * Nunca utiliza service_role no frontend.
 */
export async function initSupabaseClient(supabaseConfig, supabaseSession) {
  const url = (supabaseConfig?.url || supabaseConfig?.supabaseUrl || '').trim();
  const anonKey = (supabaseConfig?.anonKey || supabaseConfig?.supabaseAnonKey || '').trim();

  if (!url || !anonKey) {
    supabase = null;
    currentSupabaseUrl = '';
    currentSupabaseAnonKey = '';
    return { enabled: false, reason: 'SUPABASE_ANON_KEY não configurada no servidor.' };
  }

  if (!supabaseSession?.access_token || !supabaseSession?.refresh_token) {
    supabase = null;
    currentSupabaseUrl = url;
    currentSupabaseAnonKey = anonKey;
    return { enabled: false, reason: 'Sessão Supabase Auth indisponível; usando consultas via API.' };
  }

  try {
    currentSupabaseUrl = url;
    currentSupabaseAnonKey = anonKey;

    supabase = createClient(url, anonKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false
      }
    });

    const { error } = await supabase.auth.setSession({
      access_token: supabaseSession.access_token,
      refresh_token: supabaseSession.refresh_token
    });

    if (error) {
      supabase = null;
      return { enabled: false, reason: error.message };
    }

    return { enabled: true };
  } catch (err) {
    supabase = null;
    return { enabled: false, reason: err?.message || 'Erro ao iniciar Supabase Client.' };
  }
}

export async function queryDevicesDirect() {
  if (!supabase) return null;
  const { data, error } = await supabase
    .from('dispositivos')
    .select(
      'id, device_id, nome, modelo, ssid_wifi, rssi_dbm, ip_local, firmware_versao, status_conexao, ultimo_total_reportado, ultima_comunicacao_em, ultima_sincronizacao_em, created_at, updated_at'
    )
    .order('ultima_comunicacao_em', { ascending: false });

  if (error) throw new Error(error.message);
  return data || [];
}

export async function queryLatestReadingsDirect(limit = 30) {
  if (!supabase) return null;
  const { data, error } = await supabase
    .from('leituras')
    .select('id, timestamp, vazao_lmin, litros_incrementais, litros_acumulados, custo_incremental, custo_acumulado, status, origem, dispositivo_id')
    .order('id', { ascending: false })
    .limit(limit);

  if (error) throw new Error(error.message);
  return data || [];
}

export async function queryActiveAlertsDirect() {
  if (!supabase) return null;
  const { data, error } = await supabase
    .from('alertas')
    .select('id, timestamp, tipo, severidade, descricao, status, valor_detectado, resolvido_em, dispositivo_id')
    .eq('status', 'ativo')
    .order('id', { ascending: false });

  if (error) throw new Error(error.message);
  return data || [];
}

export async function queryConfigsDirect() {
  if (!supabase) return null;
  const { data, error } = await supabase
    .from('configuracoes')
    .select('chave, valor, updated_at');

  if (error) throw new Error(error.message);
  const map = {};
  for (const row of data || []) {
    map[row.chave] = row.valor;
  }
  return map;
}

/**
 * Inscreve em atualizações em tempo real via Supabase Realtime (postgres_changes)
 */
export function subscribeSupabaseRealtime(handlers = {}) {
  if (!supabase) {
    handlers.onChannelStatus?.('INDISPONIVEL');
    return null;
  }

  unsubscribeSupabaseRealtime();

  realtimeChannel = supabase
    .channel('sgh-wifi-realtime')
    .on(
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'leituras' },
      (payload) => {
        handlers.onReading?.(payload.new);
      }
    )
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'dispositivos' },
      (payload) => {
        handlers.onDevice?.(payload.new || payload.old, payload.eventType);
      }
    )
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'alertas' },
      (payload) => {
        handlers.onAlert?.(payload.new || payload.old, payload.eventType);
      }
    )
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'configuracoes' },
      (payload) => {
        handlers.onConfig?.(payload.new || payload.old, payload.eventType);
      }
    )
    .subscribe((status) => {
      handlers.onChannelStatus?.(status);
    });

  return realtimeChannel;
}

export function unsubscribeSupabaseRealtime() {
  if (supabase && realtimeChannel) {
    supabase.removeChannel(realtimeChannel);
    realtimeChannel = null;
  }
}
