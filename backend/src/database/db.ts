import crypto from 'node:crypto';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { config } from '../config/index.js';
import { generateSalt, hashPassword } from '../utils/security.js';

/**
 * ==============================================================================
 * SGH — Camada Exclusiva de Banco de Dados Supabase (PostgreSQL + RLS + Realtime)
 * Sem armazenamento local em disco, sem fallback fictício e sem simulações.
 * ==============================================================================
 */

export interface UserRow {
  id: number;
  username: string;
  password_hash: string;
  salt: string;
  role: string;
  created_at: string;
  last_login: string | null;
}

export interface ConfiguracaoRow {
  chave: string;
  valor: string;
  descricao: string | null;
  updated_at: string;
}

export interface DispositivoRow {
  id: number;
  device_id: string;
  nome: string;
  modelo: string;
  ssid_wifi: string | null;
  rssi_dbm: number | null;
  ip_local: string | null;
  firmware_versao: string | null;
  status_conexao: string;
  ultimo_total_reportado: number;
  ultima_comunicacao_em: string | null;
  ultima_sincronizacao_em: string | null;
  created_at: string;
  updated_at: string;
}

export interface LeituraRow {
  id: number;
  timestamp: string;
  vazao_lmin: number;
  litros_incrementais: number;
  litros_acumulados: number;
  custo_incremental: number;
  custo_acumulado: number;
  status: string;
  origem: string;
  dispositivo_id?: number | null;
}

export interface AlertaRow {
  id: number;
  timestamp: string;
  tipo: string;
  severidade: string;
  descricao: string;
  status: string;
  valor_detectado: number | null;
  resolvido_em: string | null;
  dispositivo_id?: number | null;
}

export interface EventoSistemaRow {
  id: number;
  timestamp: string;
  tipo: string;
  mensagem: string;
  detalhe: string | null;
  dispositivo_id?: number | null;
}

export interface SupabaseAuthTokens {
  access_token: string;
  refresh_token: string;
  expires_at?: number;
}

export interface BackupSnapshot {
  nomeArquivo: string;
  timestamp: string;
  contagens: {
    users: number;
    configuracoes: number;
    dispositivos: number;
    leituras: number;
    alertas: number;
    eventos_sistema: number;
  };
  dados: {
    users: Array<Omit<UserRow, 'password_hash' | 'salt'>>;
    configuracoes: ConfiguracaoRow[];
    dispositivos: DispositivoRow[];
    leituras: LeituraRow[];
    alertas: AlertaRow[];
    eventos_sistema: EventoSistemaRow[];
  };
}

let supabaseInstance: SupabaseClient | null = null;
let hasInjectedTestClient = false;
let initDbPromise: Promise<SupabaseClient> | null = null;
let isDbInitialized = false;

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function escapeIlike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function buildDefaultConfigRows(now: string): ConfiguracaoRow[] {
  const rows: ConfiguracaoRow[] = [
    { chave: 'tarifa_m3', valor: config.defaultTariffM3.toString(), descricao: 'Tarifa de água em R$/m³', updated_at: now },
    { chave: 'tipo_cobranca', valor: 'm3', descricao: 'Método de cobrança: m3 (R$/m³) ou litro (R$/L)', updated_at: now },
    { chave: 'tarifa_litro', valor: (config.defaultTariffM3 / 1000).toFixed(5), descricao: 'Custo equivalente por litro em R$', updated_at: now },
    { chave: 'fator_calibracao', valor: config.defaultCalibrationFactor.toString(), descricao: 'Fator de calibração do sensor (ex: 7.5)', updated_at: now },
    { chave: 'vazao_maxima_lmin', valor: config.defaultMaxFlowLmin.toString(), descricao: 'Vazão máxima esperada antes de alerta de ruptura', updated_at: now },
    { chave: 'tempo_fluxo_continuo_min', valor: config.defaultContinuousFlowLimitMin.toString(), descricao: 'Tempo contínuo limite em minutos para alerta de vazamento', updated_at: now },
    { chave: 'horario_inativo_inicio', valor: '01:00', descricao: 'Início do período noturno de baixo consumo', updated_at: now },
    { chave: 'horario_inativo_fim', valor: '05:00', descricao: 'Fim do período noturno de baixo consumo', updated_at: now },
    { chave: 'intervalo_leitura_ms', valor: config.defaultPollingIntervalMs.toString(), descricao: 'Intervalo auxiliar de sincronização do painel em ms', updated_at: now },
    { chave: 'device_offline_timeout_sec', valor: config.deviceOfflineTimeoutSec.toString(), descricao: 'Tempo limite sem comunicação Wi-Fi (s) para marcar ESP32 desconectado', updated_at: now }
  ];

  if (config.deviceIngestToken) {
    rows.push({
      chave: 'device_ingest_token_hash',
      valor: sha256Hex(config.deviceIngestToken),
      descricao: 'Hash SHA-256 do token de autenticação dos dispositivos ESP32',
      updated_at: now
    });
  }

  return rows;
}

/**
 * Permite injeção de cliente Supabase mockado exclusivamente em testes unitários
 */
export function setSupabaseClientForTest(client: SupabaseClient | null): void {
  supabaseInstance = client;
  hasInjectedTestClient = client !== null;
  initDbPromise = null;
  isDbInitialized = false;
}

export function getPublicSupabaseCredentials(): { supabaseUrl: string; supabaseAnonKey: string } {
  const supabaseUrl = (
    process.env.SUPABASE_URL ||
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    config.supabaseUrl ||
    ''
  ).trim();
  const supabaseAnonKey = (
    process.env.SUPABASE_ANON_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    process.env.VITE_SUPABASE_ANON_KEY ||
    config.supabaseAnonKey ||
    ''
  ).trim();
  return { supabaseUrl, supabaseAnonKey };
}

/**
 * Obtém o cliente singleton do Supabase configurado apenas com credenciais server-side
 */
export function getSupabaseClient(): SupabaseClient {
  if (supabaseInstance) return supabaseInstance;

  const supabaseUrl = (
    process.env.SUPABASE_URL ||
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    config.supabaseUrl ||
    ''
  ).trim();
  const supabaseSecretKey = (
    process.env.SUPABASE_SECRET_KEY ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    config.supabaseSecretKey ||
    ''
  ).trim();

  const missing: string[] = [];
  if (!supabaseUrl) missing.push('SUPABASE_URL');
  if (!supabaseSecretKey) missing.push('SUPABASE_SECRET_KEY');

  if (missing.length > 0) {
    const ambiente = process.env.VERCEL
      ? `Vercel (${process.env.VERCEL_ENV || 'production'})`
      : 'servidor atual';
    throw new Error(
      `Variável(is) de ambiente Supabase não configurada(s) no ${ambiente}: ${missing.join(' e ')}.`
    );
  }

  supabaseInstance = createClient(supabaseUrl, supabaseSecretKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false
    }
  });

  return supabaseInstance;
}

function throwIfSupabaseError(context: string, error: { message?: string; code?: string } | null): void {
  if (error) {
    throw new Error(`[SUPABASE:${context}] ${error.message || 'Erro desconhecido'}`);
  }
}

/**
 * Inicializa e valida a conexão real com o Supabase PostgreSQL.
 */
export async function initDatabase(): Promise<SupabaseClient> {
  if (isDbInitialized && supabaseInstance) {
    return supabaseInstance;
  }
  if (initDbPromise) return initDbPromise;

  initDbPromise = (async () => {
    const client = getSupabaseClient();

    const probes = await Promise.all([
      {
        table: 'users',
        res: await client.from('users').select('id, username, password_hash, salt, role').limit(1)
      },
      {
        table: 'configuracoes',
        res: await client.from('configuracoes').select('chave, valor, descricao, updated_at').limit(1)
      },
      {
        table: 'dispositivos',
        res: await client
          .from('dispositivos')
          .select('id, device_id, nome, status_conexao, ultimo_total_reportado, ultima_comunicacao_em')
          .limit(1)
      },
      {
        table: 'leituras',
        res: await client
          .from('leituras')
          .select('id, timestamp, vazao_lmin, litros_incrementais, litros_acumulados, custo_acumulado, origem, dispositivo_id')
          .limit(1)
      },
      {
        table: 'alertas',
        res: await client
          .from('alertas')
          .select('id, timestamp, tipo, severidade, status, dispositivo_id')
          .limit(1)
      },
      {
        table: 'eventos_sistema',
        res: await client
          .from('eventos_sistema')
          .select('id, timestamp, tipo, mensagem, dispositivo_id')
          .limit(1)
      }
    ]);

    for (const probe of probes) {
      if (probe.res.error) {
        throw new Error(
          `Falha ao consultar tabela '${probe.table}' no Supabase (${probe.res.error.message}). Execute o script supabase/schema.sql completo no SQL Editor do Supabase.`
        );
      }
    }

    await seedDefaultConfig(client);
    await seedAdminUserIfConfigured(client);

    isDbInitialized = true;
    return client;
  })();

  try {
    return await initDbPromise;
  } catch (err) {
    initDbPromise = null;
    isDbInitialized = false;
    throw err;
  }
}

async function seedDefaultConfig(client: SupabaseClient): Promise<void> {
  const now = new Date().toISOString();
  const defaults = buildDefaultConfigRows(now);

  const { error } = await client
    .from('configuracoes')
    .upsert(defaults, { onConflict: 'chave', ignoreDuplicates: true });

  throwIfSupabaseError('seedDefaultConfig', error);

  // Se DEVICE_INGEST_TOKEN estiver definido no ambiente, garante sincronização do hash caso ausente
  if (config.deviceIngestToken) {
    const existingHash = await getConfigValue('device_ingest_token_hash');
    if (!existingHash) {
      await updateConfigValues({ device_ingest_token_hash: sha256Hex(config.deviceIngestToken) }, now);
    }
  }
}

async function seedAdminUserIfConfigured(client: SupabaseClient): Promise<void> {
  if (!config.adminUsername || !config.adminPasswordDefault) {
    return;
  }

  const { data: existing, error: selectError } = await client
    .from('users')
    .select('id')
    .eq('username', config.adminUsername)
    .maybeSingle();

  throwIfSupabaseError('seedAdminUser.select', selectError);

  if (!existing) {
    const salt = generateSalt();
    const hash = hashPassword(config.adminPasswordDefault, salt);
    const now = new Date().toISOString();

    const { error: insertUserError } = await client
      .from('users')
      .insert({
        username: config.adminUsername,
        password_hash: hash,
        salt,
        role: 'admin',
        created_at: now
      });

    if (insertUserError && insertUserError.code !== '23505') {
      throwIfSupabaseError('seedAdminUser.insert', insertUserError);
    }

    if (!insertUserError) {
      const { error: eventError } = await client
        .from('eventos_sistema')
        .insert({
          timestamp: now,
          tipo: 'SEGURANCA',
          mensagem: 'Administrador inicial criado a partir das variáveis de ambiente',
          detalhe: `Usuário: ${config.adminUsername}`
        });

      throwIfSupabaseError('seedAdminUser.event', eventError);
    }
  }
}

/**
 * Emite sessão autenticada no Supabase Auth para que o navegador acesse dados via RLS
 * sem nunca expor a chave service_role no frontend.
 */
export async function mintSupabaseAuthSession(
  username: string,
  role: string
): Promise<SupabaseAuthTokens | null> {
  if (hasInjectedTestClient) return null;

  const { supabaseUrl, supabaseAnonKey } = getPublicSupabaseCredentials();
  if (!supabaseUrl || !supabaseAnonKey) {
    return null;
  }

  try {
    const adminClient = getSupabaseClient();
    const cleanLocal = username.toLowerCase().replace(/[^a-z0-9._-]/g, '_');
    const internalEmail = `${cleanLocal}@sgh.internal`;

    let linkRes = await adminClient.auth.admin.generateLink({
      type: 'magiclink',
      email: internalEmail
    });

    if (linkRes.error) {
      const created = await adminClient.auth.admin.createUser({
        email: internalEmail,
        email_confirm: true,
        user_metadata: { sgh_username: username, sgh_role: role }
      });

      if (created.error && !String(created.error.message || '').toLowerCase().includes('already')) {
        return null;
      }

      linkRes = await adminClient.auth.admin.generateLink({
        type: 'magiclink',
        email: internalEmail
      });
    }

    const hashedToken = linkRes.data?.properties?.hashed_token;
    if (!hashedToken) {
      return null;
    }

    const anonClient = createClient(supabaseUrl, supabaseAnonKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false
      }
    });

    const verified = await anonClient.auth.verifyOtp({
      token_hash: hashedToken,
      type: 'magiclink'
    });

    if (verified.error || !verified.data?.session) {
      return null;
    }

    return {
      access_token: verified.data.session.access_token,
      refresh_token: verified.data.session.refresh_token,
      expires_at: verified.data.session.expires_at
    };
  } catch (err: any) {
    console.warn('[SUPABASE-AUTH] Não foi possível emitir sessão Supabase Realtime para o navegador:', err?.message || err);
    return null;
  }
}

// ==============================================================================
// OPERAÇÕES NA TABELA: users
// ==============================================================================

export async function countUsers(): Promise<number> {
  const client = getSupabaseClient();
  const { count, error } = await client
    .from('users')
    .select('id', { count: 'exact', head: true });

  throwIfSupabaseError('countUsers', error);
  return count ?? 0;
}

export async function findUserByUsername(username: string): Promise<UserRow | null> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('users')
    .select('id, username, password_hash, salt, role, created_at, last_login')
    .eq('username', username)
    .maybeSingle();

  throwIfSupabaseError('findUserByUsername', error);
  return (data as UserRow | null) ?? null;
}

export async function findUserByUsernameInsensitive(username: string): Promise<UserRow | null> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('users')
    .select('id, username, password_hash, salt, role, created_at, last_login')
    .ilike('username', escapeIlike(username))
    .limit(5);

  throwIfSupabaseError('findUserByUsernameInsensitive', error);
  const rows = (data as UserRow[]) || [];
  const lower = username.toLowerCase();
  return rows.find((r) => r.username.toLowerCase() === lower) ?? null;
}

export async function createUser(input: {
  username: string;
  password_hash: string;
  salt: string;
  role: string;
  created_at: string;
  last_login?: string | null;
}): Promise<UserRow> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('users')
    .insert({
      username: input.username,
      password_hash: input.password_hash,
      salt: input.salt,
      role: input.role,
      created_at: input.created_at,
      last_login: input.last_login ?? null
    })
    .select('id, username, password_hash, salt, role, created_at, last_login')
    .single();

  throwIfSupabaseError('createUser', error);
  return data as UserRow;
}

export async function updateUserLastLogin(id: number, lastLogin: string): Promise<void> {
  const client = getSupabaseClient();
  const { error } = await client
    .from('users')
    .update({ last_login: lastLogin })
    .eq('id', id);

  throwIfSupabaseError('updateUserLastLogin', error);
}

export async function updateUserPassword(
  id: number,
  passwordHash: string,
  salt: string,
  lastLogin: string
): Promise<void> {
  const client = getSupabaseClient();
  const { error } = await client
    .from('users')
    .update({
      password_hash: passwordHash,
      salt,
      last_login: lastLogin
    })
    .eq('id', id);

  throwIfSupabaseError('updateUserPassword', error);
}

// ==============================================================================
// OPERAÇÕES NA TABELA: configuracoes
// ==============================================================================

export async function getConfigValue(chave: string): Promise<string | null> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('configuracoes')
    .select('valor')
    .eq('chave', chave)
    .maybeSingle();

  throwIfSupabaseError('getConfigValue', error);
  return data ? String((data as { valor: string }).valor) : null;
}

export async function getAllConfigs(includeSensitive = false): Promise<ConfiguracaoRow[]> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('configuracoes')
    .select('chave, valor, descricao, updated_at')
    .order('chave', { ascending: true });

  throwIfSupabaseError('getAllConfigs', error);
  const rows = (data as ConfiguracaoRow[]) || [];
  if (includeSensitive) return rows;
  return rows.filter((r) => r.chave !== 'device_ingest_token_hash');
}

export async function updateConfigValues(
  updates: Record<string, string>,
  updatedAt: string = new Date().toISOString()
): Promise<void> {
  const client = getSupabaseClient();

  for (const [chave, valor] of Object.entries(updates)) {
    const { data: updatedRows, error: updateError } = await client
      .from('configuracoes')
      .update({ valor, updated_at: updatedAt })
      .eq('chave', chave)
      .select('chave');

    throwIfSupabaseError('updateConfigValues.update', updateError);

    if (!updatedRows || updatedRows.length === 0) {
      const { error: insertError } = await client
        .from('configuracoes')
        .insert({
          chave,
          valor,
          descricao: null,
          updated_at: updatedAt
        });

      throwIfSupabaseError('updateConfigValues.insert', insertError);
    }
  }
}

export async function verifyDeviceIngestToken(suppliedToken: string): Promise<boolean> {
  const clean = suppliedToken.trim();
  if (!clean) return false;

  const storedHash = await getConfigValue('device_ingest_token_hash');
  const effectiveExpectedHash = storedHash || (config.deviceIngestToken ? sha256Hex(config.deviceIngestToken) : '');
  if (!effectiveExpectedHash) return false;

  const suppliedHash = sha256Hex(clean);
  const a = Buffer.from(suppliedHash, 'hex');
  const b = Buffer.from(effectiveExpectedHash, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export async function rotateDeviceIngestToken(): Promise<string> {
  const rawToken = `sgh_dev_${crypto.randomBytes(24).toString('hex')}`;
  const hash = sha256Hex(rawToken);
  await updateConfigValues({ device_ingest_token_hash: hash }, new Date().toISOString());
  return rawToken;
}

// ==============================================================================
// OPERAÇÕES NA TABELA: dispositivos (ESP32 Wi-Fi)
// ==============================================================================

export async function getAllDispositivos(): Promise<DispositivoRow[]> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('dispositivos')
    .select(
      'id, device_id, nome, modelo, ssid_wifi, rssi_dbm, ip_local, firmware_versao, status_conexao, ultimo_total_reportado, ultima_comunicacao_em, ultima_sincronizacao_em, created_at, updated_at'
    )
    .order('ultima_comunicacao_em', { ascending: false });

  throwIfSupabaseError('getAllDispositivos', error);
  return (data as DispositivoRow[]) || [];
}

export async function getDispositivoByDeviceId(deviceId: string): Promise<DispositivoRow | null> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('dispositivos')
    .select(
      'id, device_id, nome, modelo, ssid_wifi, rssi_dbm, ip_local, firmware_versao, status_conexao, ultimo_total_reportado, ultima_comunicacao_em, ultima_sincronizacao_em, created_at, updated_at'
    )
    .eq('device_id', deviceId)
    .maybeSingle();

  throwIfSupabaseError('getDispositivoByDeviceId', error);
  return (data as DispositivoRow | null) ?? null;
}

export async function getLatestDispositivo(): Promise<DispositivoRow | null> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('dispositivos')
    .select(
      'id, device_id, nome, modelo, ssid_wifi, rssi_dbm, ip_local, firmware_versao, status_conexao, ultimo_total_reportado, ultima_comunicacao_em, ultima_sincronizacao_em, created_at, updated_at'
    )
    .order('ultima_comunicacao_em', { ascending: false })
    .limit(1)
    .maybeSingle();

  throwIfSupabaseError('getLatestDispositivo', error);
  return (data as DispositivoRow | null) ?? null;
}

export async function upsertDispositivoWifi(input: {
  device_id: string;
  nome?: string | null;
  ssid_wifi?: string | null;
  rssi_dbm?: number | null;
  ip_local?: string | null;
  firmware_versao?: string | null;
  ultimo_total_reportado: number;
  ultima_comunicacao_em: string;
}): Promise<{ dispositivo: DispositivoRow; previousTotalReported: number }> {
  const client = getSupabaseClient();
  const existing = await getDispositivoByDeviceId(input.device_id);
  const nowIso = new Date().toISOString();

  if (!existing) {
    const { data, error } = await client
      .from('dispositivos')
      .insert({
        device_id: input.device_id,
        nome: input.nome || `ESP32 (${input.device_id})`,
        modelo: 'ESP32',
        ssid_wifi: input.ssid_wifi ?? null,
        rssi_dbm: input.rssi_dbm ?? null,
        ip_local: input.ip_local ?? null,
        firmware_versao: input.firmware_versao ?? null,
        status_conexao: 'conectado',
        ultimo_total_reportado: input.ultimo_total_reportado,
        ultima_comunicacao_em: input.ultima_comunicacao_em,
        ultima_sincronizacao_em: nowIso,
        created_at: nowIso,
        updated_at: nowIso
      })
      .select(
        'id, device_id, nome, modelo, ssid_wifi, rssi_dbm, ip_local, firmware_versao, status_conexao, ultimo_total_reportado, ultima_comunicacao_em, ultima_sincronizacao_em, created_at, updated_at'
      )
      .single();

    throwIfSupabaseError('upsertDispositivoWifi.insert', error);
    return {
      dispositivo: data as DispositivoRow,
      previousTotalReported: -1
    };
  }

  const previousTotalReported = Number(existing.ultimo_total_reportado ?? -1);
  const { data, error } = await client
    .from('dispositivos')
    .update({
      ssid_wifi: input.ssid_wifi ?? existing.ssid_wifi,
      rssi_dbm: input.rssi_dbm ?? existing.rssi_dbm,
      ip_local: input.ip_local ?? existing.ip_local,
      firmware_versao: input.firmware_versao ?? existing.firmware_versao,
      status_conexao: 'conectado',
      ultimo_total_reportado: input.ultimo_total_reportado,
      ultima_comunicacao_em: input.ultima_comunicacao_em,
      ultima_sincronizacao_em: nowIso,
      updated_at: nowIso
    })
    .eq('id', existing.id)
    .select(
      'id, device_id, nome, modelo, ssid_wifi, rssi_dbm, ip_local, firmware_versao, status_conexao, ultimo_total_reportado, ultima_comunicacao_em, ultima_sincronizacao_em, created_at, updated_at'
    )
    .single();

  throwIfSupabaseError('upsertDispositivoWifi.update', error);
  return {
    dispositivo: data as DispositivoRow,
    previousTotalReported
  };
}

export async function updateDispositivoNome(id: number, nome: string): Promise<DispositivoRow | null> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('dispositivos')
    .update({ nome: nome.trim().slice(0, 80), updated_at: new Date().toISOString() })
    .eq('id', id)
    .select(
      'id, device_id, nome, modelo, ssid_wifi, rssi_dbm, ip_local, firmware_versao, status_conexao, ultimo_total_reportado, ultima_comunicacao_em, ultima_sincronizacao_em, created_at, updated_at'
    )
    .maybeSingle();

  throwIfSupabaseError('updateDispositivoNome', error);
  return (data as DispositivoRow | null) ?? null;
}

export async function deleteDispositivo(id: number): Promise<void> {
  const client = getSupabaseClient();
  const { error } = await client
    .from('dispositivos')
    .delete()
    .eq('id', id);

  throwIfSupabaseError('deleteDispositivo', error);
}

// ==============================================================================
// OPERAÇÕES NA TABELA: leituras
// ==============================================================================

export async function getLastLeitura(): Promise<LeituraRow | null> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('leituras')
    .select('id, timestamp, vazao_lmin, litros_incrementais, litros_acumulados, custo_incremental, custo_acumulado, status, origem, dispositivo_id')
    .order('id', { ascending: false })
    .limit(1)
    .maybeSingle();

  throwIfSupabaseError('getLastLeitura', error);
  return (data as LeituraRow | null) ?? null;
}

export async function insertLeitura(leitura: Omit<LeituraRow, 'id'>): Promise<void> {
  const client = getSupabaseClient();
  const { error } = await client
    .from('leituras')
    .insert(leitura);

  throwIfSupabaseError('insertLeitura', error);
}

export async function getTodayLitersSum(todayIsoPrefix: string): Promise<number> {
  const startIso = `${todayIsoPrefix}T00:00:00.000Z`;
  const startMs = Date.parse(startIso);
  const endIso = Number.isNaN(startMs)
    ? `${todayIsoPrefix}T23:59:59.999Z`
    : new Date(startMs + 24 * 60 * 60 * 1000).toISOString();

  const client = getSupabaseClient();
  let total = 0;
  let offset = 0;
  const batchSize = 1000;

  while (true) {
    const { data, error } = await client
      .from('leituras')
      .select('litros_incrementais')
      .gte('timestamp', startIso)
      .lt('timestamp', endIso)
      .order('id', { ascending: true })
      .range(offset, offset + batchSize - 1);

    throwIfSupabaseError('getTodayLitersSum', error);
    const rows = (data as Array<{ litros_incrementais: number }>) || [];
    for (const row of rows) {
      total += Number(row.litros_incrementais) || 0;
    }

    if (rows.length < batchSize) break;
    offset += batchSize;
  }

  return total;
}

export async function getLeiturasPaginated(params: {
  page: number;
  limit: number;
  periodo: string;
}): Promise<{ itens: LeituraRow[]; totalRegistros: number }> {
  const { page, limit, periodo } = params;
  const offset = (page - 1) * limit;

  const client = getSupabaseClient();
  let query = client
    .from('leituras')
    .select(
      'id, timestamp, vazao_lmin, litros_incrementais, litros_acumulados, custo_incremental, custo_acumulado, status, origem, dispositivo_id',
      { count: 'exact' }
    );

  if (periodo === 'hoje') {
    const today = new Date().toISOString().slice(0, 10);
    const startIso = `${today}T00:00:00.000Z`;
    const endIso = new Date(Date.parse(startIso) + 24 * 60 * 60 * 1000).toISOString();
    query = query.gte('timestamp', startIso).lt('timestamp', endIso);
  } else if (periodo === '7dias') {
    const sevenDaysAgoIso = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    query = query.gte('timestamp', sevenDaysAgoIso);
  }

  const { data, count, error } = await query
    .order('id', { ascending: false })
    .range(offset, offset + limit - 1);

  throwIfSupabaseError('getLeiturasPaginated', error);

  return {
    itens: (data as LeituraRow[]) || [],
    totalRegistros: count ?? 0
  };
}

// ==============================================================================
// OPERAÇÕES NA TABELA: alertas
// ==============================================================================

export async function getActiveAlertsCount(): Promise<number> {
  const client = getSupabaseClient();
  const { count, error } = await client
    .from('alertas')
    .select('id', { count: 'exact', head: true })
    .eq('status', 'ativo');

  throwIfSupabaseError('getActiveAlertsCount', error);
  return count ?? 0;
}

export async function getActiveAlerts(): Promise<AlertaRow[]> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('alertas')
    .select('id, timestamp, tipo, severidade, descricao, status, valor_detectado, resolvido_em, dispositivo_id')
    .eq('status', 'ativo')
    .order('id', { ascending: false });

  throwIfSupabaseError('getActiveAlerts', error);
  return (data as AlertaRow[]) || [];
}

export async function getAlertHistory(limit: number = 50): Promise<AlertaRow[]> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('alertas')
    .select('id, timestamp, tipo, severidade, descricao, status, valor_detectado, resolvido_em, dispositivo_id')
    .neq('status', 'ativo')
    .order('id', { ascending: false })
    .limit(limit);

  throwIfSupabaseError('getAlertHistory', error);
  return (data as AlertaRow[]) || [];
}

export async function findRecentActiveAlert(
  tipo: string,
  sinceIso: string
): Promise<{ id: number } | null> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('alertas')
    .select('id')
    .eq('tipo', tipo)
    .eq('status', 'ativo')
    .gte('timestamp', sinceIso)
    .order('id', { ascending: false })
    .limit(1)
    .maybeSingle();

  throwIfSupabaseError('findRecentActiveAlert', error);
  return (data as { id: number } | null) ?? null;
}

export async function insertAlert(
  alerta: Omit<AlertaRow, 'id' | 'resolvido_em'>
): Promise<void> {
  const client = getSupabaseClient();
  const { error } = await client
    .from('alertas')
    .insert({
      timestamp: alerta.timestamp,
      tipo: alerta.tipo,
      severidade: alerta.severidade,
      descricao: alerta.descricao,
      status: alerta.status,
      valor_detectado: alerta.valor_detectado,
      dispositivo_id: alerta.dispositivo_id ?? null
    });

  throwIfSupabaseError('insertAlert', error);
}

export async function updateAlertStatus(
  id: number,
  status: string,
  resolvidoEm: string | null
): Promise<void> {
  const client = getSupabaseClient();
  const { error } = await client
    .from('alertas')
    .update({ status, resolvido_em: resolvidoEm })
    .eq('id', id);

  throwIfSupabaseError('updateAlertStatus', error);
}

export async function resolveAllActiveAlerts(resolvidoEm: string): Promise<void> {
  const client = getSupabaseClient();
  const { error } = await client
    .from('alertas')
    .update({ status: 'resolvido', resolvido_em: resolvidoEm })
    .eq('status', 'ativo');

  throwIfSupabaseError('resolveAllActiveAlerts', error);
}

export async function deleteAllAlerts(): Promise<void> {
  const client = getSupabaseClient();
  const { error } = await client
    .from('alertas')
    .delete()
    .gte('id', 0);

  throwIfSupabaseError('deleteAllAlerts', error);
}

export async function deleteAlertsByValue(valorDetectado: number): Promise<void> {
  const client = getSupabaseClient();
  const { error } = await client
    .from('alertas')
    .delete()
    .eq('valor_detectado', valorDetectado);

  throwIfSupabaseError('deleteAlertsByValue', error);
}

// ==============================================================================
// OPERAÇÕES NA TABELA: eventos_sistema
// ==============================================================================

export async function insertSystemEvent(evento: Omit<EventoSistemaRow, 'id'>): Promise<void> {
  const client = getSupabaseClient();
  const { error } = await client
    .from('eventos_sistema')
    .insert(evento);

  throwIfSupabaseError('insertSystemEvent', error);
}

// ==============================================================================
// EXPORTAÇÃO / SNAPSHOT DOS DADOS NO SUPABASE
// ==============================================================================

export async function createBackup(): Promise<BackupSnapshot> {
  const nowIso = new Date().toISOString();
  const timestampSlug = nowIso.replace(/[:.]/g, '-');
  const client = getSupabaseClient();

  const [usersRes, configsRes, dispositivosRes, leiturasRes, alertasRes, eventosRes] = await Promise.all([
    client.from('users').select('id, username, role, created_at, last_login').order('id', { ascending: true }),
    client.from('configuracoes').select('chave, valor, descricao, updated_at').order('chave', { ascending: true }),
    client
      .from('dispositivos')
      .select(
        'id, device_id, nome, modelo, ssid_wifi, rssi_dbm, ip_local, firmware_versao, status_conexao, ultimo_total_reportado, ultima_comunicacao_em, ultima_sincronizacao_em, created_at, updated_at'
      )
      .order('id', { ascending: true }),
    client
      .from('leituras')
      .select('id, timestamp, vazao_lmin, litros_incrementais, litros_acumulados, custo_incremental, custo_acumulado, status, origem, dispositivo_id')
      .order('id', { ascending: false })
      .limit(5000),
    client
      .from('alertas')
      .select('id, timestamp, tipo, severidade, descricao, status, valor_detectado, resolvido_em, dispositivo_id')
      .order('id', { ascending: false })
      .limit(1000),
    client
      .from('eventos_sistema')
      .select('id, timestamp, tipo, mensagem, detalhe, dispositivo_id')
      .order('id', { ascending: false })
      .limit(1000)
  ]);

  throwIfSupabaseError('createBackup.users', usersRes.error);
  throwIfSupabaseError('createBackup.configuracoes', configsRes.error);
  throwIfSupabaseError('createBackup.dispositivos', dispositivosRes.error);
  throwIfSupabaseError('createBackup.leituras', leiturasRes.error);
  throwIfSupabaseError('createBackup.alertas', alertasRes.error);
  throwIfSupabaseError('createBackup.eventos_sistema', eventosRes.error);

  const users = (usersRes.data as Array<Omit<UserRow, 'password_hash' | 'salt'>>) || [];
  const configuracoes = ((configsRes.data as ConfiguracaoRow[]) || []).filter(
    (c) => c.chave !== 'device_ingest_token_hash'
  );
  const dispositivos = (dispositivosRes.data as DispositivoRow[]) || [];
  const leituras = (leiturasRes.data as LeituraRow[]) || [];
  const alertas = (alertasRes.data as AlertaRow[]) || [];
  const eventos_sistema = (eventosRes.data as EventoSistemaRow[]) || [];

  return {
    nomeArquivo: `sgh_supabase_backup_${timestampSlug}.json`,
    timestamp: nowIso,
    contagens: {
      users: users.length,
      configuracoes: configuracoes.length,
      dispositivos: dispositivos.length,
      leituras: leituras.length,
      alertas: alertas.length,
      eventos_sistema: eventos_sistema.length
    },
    dados: {
      users,
      configuracoes,
      dispositivos,
      leituras,
      alertas,
      eventos_sistema
    }
  };
}
