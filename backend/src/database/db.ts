import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { config } from '../config/index.js';
import { generateSalt, hashPassword } from '../utils/security.js';
import { calculateCost, litersToCubicMeters } from '../utils/hydraulic.js';

/**
 * ==============================================================================
 * SGH — Camada de Banco de Dados Supabase (PostgreSQL) com Fallback Offline
 * Esquema exato das 5 tabelas alinhado ao projeto original:
 *
 * 1. users (id, username, password_hash, salt, role, created_at, last_login)
 * 2. configuracoes (chave, valor, descricao, updated_at)
 * 3. leituras (id, timestamp, vazao_lmin, litros_incrementais, litros_acumulados,
 *              custo_incremental, custo_acumulado, status, origem)
 * 4. alertas (id, timestamp, tipo, severidade, descricao, status, valor_detectado, resolvido_em)
 * 5. eventos_sistema (id, timestamp, tipo, mensagem, detalhe)
 * ==============================================================================
 */

export const POSTGRES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id BIGSERIAL PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'admin',
  created_at TEXT NOT NULL,
  last_login TEXT
);

CREATE TABLE IF NOT EXISTS configuracoes (
  chave TEXT PRIMARY KEY,
  valor TEXT NOT NULL,
  descricao TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS leituras (
  id BIGSERIAL PRIMARY KEY,
  timestamp TEXT NOT NULL,
  vazao_lmin DOUBLE PRECISION NOT NULL,
  litros_incrementais DOUBLE PRECISION NOT NULL,
  litros_acumulados DOUBLE PRECISION NOT NULL,
  custo_incremental DOUBLE PRECISION NOT NULL,
  custo_acumulado DOUBLE PRECISION NOT NULL,
  status TEXT NOT NULL,
  origem TEXT NOT NULL DEFAULT 'real'
);

CREATE INDEX IF NOT EXISTS idx_leituras_timestamp ON leituras(timestamp);

CREATE TABLE IF NOT EXISTS alertas (
  id BIGSERIAL PRIMARY KEY,
  timestamp TEXT NOT NULL,
  tipo TEXT NOT NULL,
  severidade TEXT NOT NULL,
  descricao TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ativo',
  valor_detectado DOUBLE PRECISION,
  resolvido_em TEXT
);

CREATE INDEX IF NOT EXISTS idx_alertas_status ON alertas(status);

CREATE TABLE IF NOT EXISTS eventos_sistema (
  id BIGSERIAL PRIMARY KEY,
  timestamp TEXT NOT NULL,
  tipo TEXT NOT NULL,
  mensagem TEXT NOT NULL,
  detalhe TEXT
);
`;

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
}

export interface EventoSistemaRow {
  id: number;
  timestamp: string;
  tipo: string;
  mensagem: string;
  detalhe: string | null;
}

export interface BackupSnapshot {
  nomeArquivo: string;
  timestamp: string;
  contagens: {
    users: number;
    configuracoes: number;
    leituras: number;
    alertas: number;
    eventos_sistema: number;
  };
  dados: {
    users: Array<Omit<UserRow, 'password_hash' | 'salt'>>;
    configuracoes: ConfiguracaoRow[];
    leituras: LeituraRow[];
    alertas: AlertaRow[];
    eventos_sistema: EventoSistemaRow[];
  };
}

let supabaseInstance: SupabaseClient | null = null;
let hasInjectedTestClient = false;
let initDbPromise: Promise<SupabaseClient | null> | null = null;
let isDbInitialized = false;
let fallbackMode = false;
let fallbackReason: string | null = null;

interface FallbackStore {
  users: UserRow[];
  configuracoes: ConfiguracaoRow[];
  leituras: LeituraRow[];
  alertas: AlertaRow[];
  eventos_sistema: EventoSistemaRow[];
  autoIds: {
    users: number;
    leituras: number;
    alertas: number;
    eventos_sistema: number;
  };
}

function createEmptyFallbackStore(): FallbackStore {
  return {
    users: [],
    configuracoes: [],
    leituras: [],
    alertas: [],
    eventos_sistema: [],
    autoIds: {
      users: 1,
      leituras: 1,
      alertas: 1,
      eventos_sistema: 1
    }
  };
}

let fallbackStore: FallbackStore = createEmptyFallbackStore();

function buildDefaultConfigRows(now: string): ConfiguracaoRow[] {
  return [
    { chave: 'tarifa_m3', valor: config.defaultTariffM3.toString(), descricao: 'Tarifa de água em R$/m³', updated_at: now },
    { chave: 'tipo_cobranca', valor: 'm3', descricao: 'Método de cobrança: m3 (R$/m³) ou litro (R$/L)', updated_at: now },
    { chave: 'tarifa_litro', valor: (config.defaultTariffM3 / 1000).toFixed(5), descricao: 'Custo equivalente por litro em R$', updated_at: now },
    { chave: 'fator_calibracao', valor: config.defaultCalibrationFactor.toString(), descricao: 'Fator de calibração do sensor (ex: 7.5)', updated_at: now },
    { chave: 'vazao_maxima_lmin', valor: config.defaultMaxFlowLmin.toString(), descricao: 'Vazão máxima esperada antes de alerta de ruptura', updated_at: now },
    { chave: 'tempo_fluxo_continuo_min', valor: config.defaultContinuousFlowLimitMin.toString(), descricao: 'Tempo contínuo limite em minutos para alerta de vazamento', updated_at: now },
    { chave: 'horario_inativo_inicio', valor: '01:00', descricao: 'Início do período noturno de baixo consumo', updated_at: now },
    { chave: 'horario_inativo_fim', valor: '05:00', descricao: 'Fim do período noturno de baixo consumo', updated_at: now },
    { chave: 'intervalo_leitura_ms', valor: config.defaultPollingIntervalMs.toString(), descricao: 'Frequência recomendada de polling do frontend', updated_at: now },
    { chave: 'porta_serial', valor: config.serialPort, descricao: 'Porta serial configurada', updated_at: now },
    { chave: 'taxa_transmissao', valor: config.serialBaudrate.toString(), descricao: 'Taxa em bps da porta serial', updated_at: now }
  ];
}

function seedFallbackStore(reason: string): void {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  if (fallbackStore.configuracoes.length === 0) {
    fallbackStore.configuracoes = buildDefaultConfigRows(nowIso);
  }

  if (!fallbackStore.users.some((u) => u.username === config.adminUsername)) {
    const salt = generateSalt();
    const passwordHash = hashPassword(config.adminPasswordDefault, salt);
    fallbackStore.users.push({
      id: fallbackStore.autoIds.users++,
      username: config.adminUsername,
      password_hash: passwordHash,
      salt,
      role: 'admin',
      created_at: nowIso,
      last_login: null
    });
  }

  if (fallbackStore.leituras.length === 0) {
    const sampleFlows = [2.4, 3.8, 4.5, 6.2, 5.1, 3.2, 0.0, 4.8, 7.4, 5.6, 4.1, 3.5];
    let cumulativeLiters = 118.4;
    const tariffM3 = config.defaultTariffM3;

    sampleFlows.forEach((flow, idx) => {
      const ts = new Date(nowMs - (sampleFlows.length - idx) * 60_000).toISOString();
      const incremental = Number(((flow / 60) * 60).toFixed(3));
      cumulativeLiters = Number((cumulativeLiters + incremental).toFixed(3));
      const costInc = calculateCost(litersToCubicMeters(incremental), tariffM3);
      const costTotal = calculateCost(litersToCubicMeters(cumulativeLiters), tariffM3);

      fallbackStore.leituras.push({
        id: fallbackStore.autoIds.leituras++,
        timestamp: ts,
        vazao_lmin: flow,
        litros_incrementais: incremental,
        litros_acumulados: cumulativeLiters,
        custo_incremental: costInc,
        custo_acumulado: costTotal,
        status: 'normal',
        origem: 'simulado'
      });
    });
  }

  if (fallbackStore.alertas.length === 0) {
    const pastIso = new Date(nowMs - 45 * 60_000).toISOString();
    const resolvedIso = new Date(nowMs - 30 * 60_000).toISOString();
    fallbackStore.alertas.push({
      id: fallbackStore.autoIds.alertas++,
      timestamp: pastIso,
      tipo: 'CONSUMO_NOTURNO_ATIPICO',
      severidade: 'media',
      descricao: 'Registro de demonstração: fluxo atípico detectado e encerrado automaticamente.',
      status: 'resolvido',
      valor_detectado: 2.1,
      resolvido_em: resolvedIso
    });
  }

  fallbackStore.eventos_sistema.push({
    id: fallbackStore.autoIds.eventos_sistema++,
    timestamp: nowIso,
    tipo: 'SISTEMA',
    mensagem: 'MODO_FALLBACK_ATIVADO',
    detalhe: reason
  });
}

export function activateFallbackMode(reason: string): void {
  const firstActivation = !fallbackMode;
  fallbackMode = true;
  fallbackReason = reason;
  isDbInitialized = true;
  seedFallbackStore(reason);
  if (firstActivation) {
    console.warn(`[SGH-FALLBACK] Banco Supabase indisponível (${reason}). Modo offline em memória ativado com dados fictícios.`);
  }
}

export function isDatabaseFallbackMode(): boolean {
  return fallbackMode;
}

export function getDatabaseFallbackReason(): string | null {
  return fallbackReason;
}

function isNetworkOrUnavailableError(err: unknown): boolean {
  const msg = String((err as any)?.message || err || '').toLowerCase();
  return (
    msg.includes('fetch failed') ||
    msg.includes('enotfound') ||
    msg.includes('econnrefused') ||
    msg.includes('etimedout') ||
    msg.includes('econnreset') ||
    msg.includes('network') ||
    msg.includes('não configurada') ||
    msg.includes('invalid url') ||
    msg.includes('supabase')
  );
}

async function withDbFallback<T>(
  supabaseFn: () => Promise<T>,
  fallbackFn: () => T | Promise<T>
): Promise<T> {
  if (fallbackMode) {
    return await fallbackFn();
  }
  try {
    return await supabaseFn();
  } catch (err) {
    if (!hasInjectedTestClient && isNetworkOrUnavailableError(err)) {
      activateFallbackMode((err as Error).message);
      return await fallbackFn();
    }
    throw err;
  }
}

function escapeIlike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * Permite injeção de cliente Supabase mockado exclusivamente em testes automatizados
 */
export function setSupabaseClientForTest(client: SupabaseClient | null): void {
  supabaseInstance = client;
  hasInjectedTestClient = client !== null;
  initDbPromise = null;
  isDbInitialized = false;
  fallbackMode = false;
  fallbackReason = null;
  fallbackStore = createEmptyFallbackStore();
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
    const ambiente = process.env.RAILWAY_ENVIRONMENT
      ? `Railway (${process.env.RAILWAY_ENVIRONMENT})`
      : process.env.VERCEL
        ? `Vercel (${process.env.VERCEL_ENV || 'production'})`
        : 'servidor atual';
    throw new Error(
      `Variável(is) não configurada(s) no ${ambiente}: ${missing.join(' e ')}.`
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
 * Inicializa a conexão com o Supabase, valida as tabelas e executa seeding idempotente.
 * Caso o Supabase ou a internet estejam indisponíveis, ativa o modo fallback em memória.
 */
export async function initDatabase(): Promise<SupabaseClient | null> {
  if (isDbInitialized) {
    return fallbackMode ? null : supabaseInstance;
  }
  if (initDbPromise) return initDbPromise;

  initDbPromise = (async () => {
    try {
      const client = getSupabaseClient();

      // Verifica acessibilidade da tabela principal
      const { error: probeError } = await client
        .from('configuracoes')
        .select('chave')
        .limit(1);

      if (probeError) {
        throw new Error(
          `Falha ao consultar tabelas no Supabase PostgreSQL (${probeError.message}). Certifique-se de que as 5 tabelas (users, configuracoes, leituras, alertas, eventos_sistema) existem no schema public.`
        );
      }

      await seedDefaultConfig(client);
      await seedAdminUser(client);

      isDbInitialized = true;
      fallbackMode = false;
      fallbackReason = null;
      return client;
    } catch (err: any) {
      if (!hasInjectedTestClient) {
        activateFallbackMode(err?.message || 'Erro de conexão com Supabase');
        return null;
      }
      throw err;
    }
  })();

  try {
    return await initDbPromise;
  } catch (err) {
    initDbPromise = null;
    throw err;
  }
}

/**
 * Insere configurações padrão sem sobrescrever parâmetros já ajustados pelo usuário
 */
async function seedDefaultConfig(client: SupabaseClient): Promise<void> {
  const now = new Date().toISOString();
  const defaults = buildDefaultConfigRows(now);

  const { error } = await client
    .from('configuracoes')
    .upsert(defaults, { onConflict: 'chave', ignoreDuplicates: true });

  throwIfSupabaseError('seedDefaultConfig', error);
}

/**
 * Cria o usuário administrador inicial se ainda não existir
 */
async function seedAdminUser(client: SupabaseClient): Promise<void> {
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

    // Ignora violação de unicidade (23505) caso duas instâncias serverless inicializem juntas
    if (insertUserError && insertUserError.code !== '23505') {
      throwIfSupabaseError('seedAdminUser.insert', insertUserError);
    }

    if (!insertUserError) {
      const { error: eventError } = await client
        .from('eventos_sistema')
        .insert({
          timestamp: now,
          tipo: 'SEGURANCA',
          mensagem: 'Administrador inicial criado com sucesso',
          detalhe: `Usuário: ${config.adminUsername}`
        });

      throwIfSupabaseError('seedAdminUser.event', eventError);
    }
  }
}

// ==============================================================================
// OPERAÇÕES NA TABELA: users
// ==============================================================================

export async function findUserByUsername(username: string): Promise<UserRow | null> {
  return withDbFallback(
    async () => {
      const client = getSupabaseClient();
      const { data, error } = await client
        .from('users')
        .select('id, username, password_hash, salt, role, created_at, last_login')
        .eq('username', username)
        .maybeSingle();

      throwIfSupabaseError('findUserByUsername', error);
      return (data as UserRow | null) ?? null;
    },
    () => fallbackStore.users.find((u) => u.username === username) ?? null
  );
}

export async function findUserByUsernameInsensitive(username: string): Promise<UserRow | null> {
  return withDbFallback(
    async () => {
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
    },
    () => {
      const lower = username.toLowerCase();
      return fallbackStore.users.find((u) => u.username.toLowerCase() === lower) ?? null;
    }
  );
}

export async function createUser(input: {
  username: string;
  password_hash: string;
  salt: string;
  role: string;
  created_at: string;
  last_login?: string | null;
}): Promise<UserRow> {
  return withDbFallback(
    async () => {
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
    },
    () => {
      const created: UserRow = {
        id: fallbackStore.autoIds.users++,
        username: input.username,
        password_hash: input.password_hash,
        salt: input.salt,
        role: input.role,
        created_at: input.created_at,
        last_login: input.last_login ?? null
      };
      fallbackStore.users.push(created);
      return created;
    }
  );
}

export async function updateUserLastLogin(id: number, lastLogin: string): Promise<void> {
  return withDbFallback(
    async () => {
      const client = getSupabaseClient();
      const { error } = await client
        .from('users')
        .update({ last_login: lastLogin })
        .eq('id', id);

      throwIfSupabaseError('updateUserLastLogin', error);
    },
    () => {
      const user = fallbackStore.users.find((u) => u.id === id);
      if (user) user.last_login = lastLogin;
    }
  );
}

export async function updateUserPassword(
  id: number,
  passwordHash: string,
  salt: string,
  lastLogin: string
): Promise<void> {
  return withDbFallback(
    async () => {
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
    },
    () => {
      const user = fallbackStore.users.find((u) => u.id === id);
      if (user) {
        user.password_hash = passwordHash;
        user.salt = salt;
        user.last_login = lastLogin;
      }
    }
  );
}

// ==============================================================================
// OPERAÇÕES NA TABELA: configuracoes
// ==============================================================================

export async function getConfigValue(chave: string): Promise<string | null> {
  return withDbFallback(
    async () => {
      const client = getSupabaseClient();
      const { data, error } = await client
        .from('configuracoes')
        .select('valor')
        .eq('chave', chave)
        .maybeSingle();

      throwIfSupabaseError('getConfigValue', error);
      return data ? String((data as { valor: string }).valor) : null;
    },
    () => {
      const row = fallbackStore.configuracoes.find((c) => c.chave === chave);
      return row ? String(row.valor) : null;
    }
  );
}

export async function getAllConfigs(): Promise<ConfiguracaoRow[]> {
  return withDbFallback(
    async () => {
      const client = getSupabaseClient();
      const { data, error } = await client
        .from('configuracoes')
        .select('chave, valor, descricao, updated_at')
        .order('chave', { ascending: true });

      throwIfSupabaseError('getAllConfigs', error);
      return (data as ConfiguracaoRow[]) || [];
    },
    () => [...fallbackStore.configuracoes].sort((a, b) => a.chave.localeCompare(b.chave))
  );
}

export async function updateConfigValues(
  updates: Record<string, string>,
  updatedAt: string = new Date().toISOString()
): Promise<void> {
  return withDbFallback(
    async () => {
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
    },
    () => {
      for (const [chave, valor] of Object.entries(updates)) {
        const existing = fallbackStore.configuracoes.find((c) => c.chave === chave);
        if (existing) {
          existing.valor = valor;
          existing.updated_at = updatedAt;
        } else {
          fallbackStore.configuracoes.push({
            chave,
            valor,
            descricao: null,
            updated_at: updatedAt
          });
        }
      }
    }
  );
}

// ==============================================================================
// OPERAÇÕES NA TABELA: leituras
// ==============================================================================

export async function getLastLeitura(): Promise<LeituraRow | null> {
  return withDbFallback(
    async () => {
      const client = getSupabaseClient();
      const { data, error } = await client
        .from('leituras')
        .select('id, timestamp, vazao_lmin, litros_incrementais, litros_acumulados, custo_incremental, custo_acumulado, status, origem')
        .order('id', { ascending: false })
        .limit(1)
        .maybeSingle();

      throwIfSupabaseError('getLastLeitura', error);
      return (data as LeituraRow | null) ?? null;
    },
    () => {
      if (fallbackStore.leituras.length === 0) return null;
      return fallbackStore.leituras[fallbackStore.leituras.length - 1];
    }
  );
}

export async function insertLeitura(leitura: Omit<LeituraRow, 'id'>): Promise<void> {
  return withDbFallback(
    async () => {
      const client = getSupabaseClient();
      const { error } = await client
        .from('leituras')
        .insert(leitura);

      throwIfSupabaseError('insertLeitura', error);
    },
    () => {
      fallbackStore.leituras.push({
        id: fallbackStore.autoIds.leituras++,
        ...leitura
      });
      if (fallbackStore.leituras.length > 5000) {
        fallbackStore.leituras.splice(0, fallbackStore.leituras.length - 5000);
      }
    }
  );
}

export async function getTodayLitersSum(todayIsoPrefix: string): Promise<number> {
  const startIso = `${todayIsoPrefix}T00:00:00.000Z`;
  const startMs = Date.parse(startIso);
  const endIso = Number.isNaN(startMs)
    ? `${todayIsoPrefix}T23:59:59.999Z`
    : new Date(startMs + 24 * 60 * 60 * 1000).toISOString();

  return withDbFallback(
    async () => {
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
    },
    () => {
      return fallbackStore.leituras
        .filter((r) => r.timestamp >= startIso && r.timestamp < endIso)
        .reduce((acc, r) => acc + (Number(r.litros_incrementais) || 0), 0);
    }
  );
}

export async function getLeiturasPaginated(params: {
  page: number;
  limit: number;
  periodo: string;
}): Promise<{ itens: LeituraRow[]; totalRegistros: number }> {
  const { page, limit, periodo } = params;
  const offset = (page - 1) * limit;

  return withDbFallback(
    async () => {
      const client = getSupabaseClient();
      let query = client
        .from('leituras')
        .select(
          'id, timestamp, vazao_lmin, litros_incrementais, litros_acumulados, custo_incremental, custo_acumulado, status, origem',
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
    },
    () => {
      let filtered = [...fallbackStore.leituras];
      if (periodo === 'hoje') {
        const today = new Date().toISOString().slice(0, 10);
        const startIso = `${today}T00:00:00.000Z`;
        const endIso = new Date(Date.parse(startIso) + 24 * 60 * 60 * 1000).toISOString();
        filtered = filtered.filter((r) => r.timestamp >= startIso && r.timestamp < endIso);
      } else if (periodo === '7dias') {
        const sevenDaysAgoIso = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
        filtered = filtered.filter((r) => r.timestamp >= sevenDaysAgoIso);
      }
      filtered.sort((a, b) => b.id - a.id);
      return {
        itens: filtered.slice(offset, offset + limit),
        totalRegistros: filtered.length
      };
    }
  );
}

// ==============================================================================
// OPERAÇÕES NA TABELA: alertas
// ==============================================================================

export async function getActiveAlertsCount(): Promise<number> {
  return withDbFallback(
    async () => {
      const client = getSupabaseClient();
      const { count, error } = await client
        .from('alertas')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'ativo');

      throwIfSupabaseError('getActiveAlertsCount', error);
      return count ?? 0;
    },
    () => fallbackStore.alertas.filter((a) => a.status === 'ativo').length
  );
}

export async function getActiveAlerts(): Promise<AlertaRow[]> {
  return withDbFallback(
    async () => {
      const client = getSupabaseClient();
      const { data, error } = await client
        .from('alertas')
        .select('id, timestamp, tipo, severidade, descricao, status, valor_detectado, resolvido_em')
        .eq('status', 'ativo')
        .order('id', { ascending: false });

      throwIfSupabaseError('getActiveAlerts', error);
      return (data as AlertaRow[]) || [];
    },
    () =>
      fallbackStore.alertas
        .filter((a) => a.status === 'ativo')
        .sort((a, b) => b.id - a.id)
  );
}

export async function getAlertHistory(limit: number = 50): Promise<AlertaRow[]> {
  return withDbFallback(
    async () => {
      const client = getSupabaseClient();
      const { data, error } = await client
        .from('alertas')
        .select('id, timestamp, tipo, severidade, descricao, status, valor_detectado, resolvido_em')
        .neq('status', 'ativo')
        .order('id', { ascending: false })
        .limit(limit);

      throwIfSupabaseError('getAlertHistory', error);
      return (data as AlertaRow[]) || [];
    },
    () =>
      fallbackStore.alertas
        .filter((a) => a.status !== 'ativo')
        .sort((a, b) => b.id - a.id)
        .slice(0, limit)
  );
}

export async function findRecentActiveAlert(
  tipo: string,
  sinceIso: string
): Promise<{ id: number } | null> {
  return withDbFallback(
    async () => {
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
    },
    () => {
      const match = [...fallbackStore.alertas]
        .sort((a, b) => b.id - a.id)
        .find((a) => a.tipo === tipo && a.status === 'ativo' && a.timestamp >= sinceIso);
      return match ? { id: match.id } : null;
    }
  );
}

export async function insertAlert(
  alerta: Omit<AlertaRow, 'id' | 'resolvido_em'>
): Promise<void> {
  return withDbFallback(
    async () => {
      const client = getSupabaseClient();
      const { error } = await client
        .from('alertas')
        .insert({
          timestamp: alerta.timestamp,
          tipo: alerta.tipo,
          severidade: alerta.severidade,
          descricao: alerta.descricao,
          status: alerta.status,
          valor_detectado: alerta.valor_detectado
        });

      throwIfSupabaseError('insertAlert', error);
    },
    () => {
      fallbackStore.alertas.push({
        id: fallbackStore.autoIds.alertas++,
        timestamp: alerta.timestamp,
        tipo: alerta.tipo,
        severidade: alerta.severidade,
        descricao: alerta.descricao,
        status: alerta.status,
        valor_detectado: alerta.valor_detectado,
        resolvido_em: null
      });
    }
  );
}

export async function updateAlertStatus(
  id: number,
  status: string,
  resolvidoEm: string | null
): Promise<void> {
  return withDbFallback(
    async () => {
      const client = getSupabaseClient();
      const { error } = await client
        .from('alertas')
        .update({ status, resolvido_em: resolvidoEm })
        .eq('id', id);

      throwIfSupabaseError('updateAlertStatus', error);
    },
    () => {
      const item = fallbackStore.alertas.find((a) => a.id === id);
      if (item) {
        item.status = status;
        item.resolvido_em = resolvidoEm;
      }
    }
  );
}

export async function resolveAllActiveAlerts(resolvidoEm: string): Promise<void> {
  return withDbFallback(
    async () => {
      const client = getSupabaseClient();
      const { error } = await client
        .from('alertas')
        .update({ status: 'resolvido', resolvido_em: resolvidoEm })
        .eq('status', 'ativo');

      throwIfSupabaseError('resolveAllActiveAlerts', error);
    },
    () => {
      for (const a of fallbackStore.alertas) {
        if (a.status === 'ativo') {
          a.status = 'resolvido';
          a.resolvido_em = resolvidoEm;
        }
      }
    }
  );
}

export async function deleteAllAlerts(): Promise<void> {
  return withDbFallback(
    async () => {
      const client = getSupabaseClient();
      const { error } = await client
        .from('alertas')
        .delete()
        .gte('id', 0);

      throwIfSupabaseError('deleteAllAlerts', error);
    },
    () => {
      fallbackStore.alertas = [];
    }
  );
}

export async function deleteAlertsByValue(valorDetectado: number): Promise<void> {
  return withDbFallback(
    async () => {
      const client = getSupabaseClient();
      const { error } = await client
        .from('alertas')
        .delete()
        .eq('valor_detectado', valorDetectado);

      throwIfSupabaseError('deleteAlertsByValue', error);
    },
    () => {
      fallbackStore.alertas = fallbackStore.alertas.filter((a) => a.valor_detectado !== valorDetectado);
    }
  );
}

// ==============================================================================
// OPERAÇÕES NA TABELA: eventos_sistema
// ==============================================================================

export async function insertSystemEvent(evento: Omit<EventoSistemaRow, 'id'>): Promise<void> {
  return withDbFallback(
    async () => {
      const client = getSupabaseClient();
      const { error } = await client
        .from('eventos_sistema')
        .insert(evento);

      throwIfSupabaseError('insertSystemEvent', error);
    },
    () => {
      fallbackStore.eventos_sistema.push({
        id: fallbackStore.autoIds.eventos_sistema++,
        ...evento
      });
      if (fallbackStore.eventos_sistema.length > 1000) {
        fallbackStore.eventos_sistema.splice(0, fallbackStore.eventos_sistema.length - 1000);
      }
    }
  );
}

// ==============================================================================
// EXPORTAÇÃO / SNAPSHOT DOS DADOS (SUPABASE OU FALLBACK OFFLINE)
// ==============================================================================

export async function createBackup(): Promise<BackupSnapshot> {
  const nowIso = new Date().toISOString();
  const timestampSlug = nowIso.replace(/[:.]/g, '-');

  return withDbFallback(
    async () => {
      const client = getSupabaseClient();

      const [usersRes, configsRes, leiturasRes, alertasRes, eventosRes] = await Promise.all([
        client.from('users').select('id, username, role, created_at, last_login').order('id', { ascending: true }),
        client.from('configuracoes').select('chave, valor, descricao, updated_at').order('chave', { ascending: true }),
        client.from('leituras').select('id, timestamp, vazao_lmin, litros_incrementais, litros_acumulados, custo_incremental, custo_acumulado, status, origem').order('id', { ascending: false }).limit(5000),
        client.from('alertas').select('id, timestamp, tipo, severidade, descricao, status, valor_detectado, resolvido_em').order('id', { ascending: false }).limit(1000),
        client.from('eventos_sistema').select('id, timestamp, tipo, mensagem, detalhe').order('id', { ascending: false }).limit(1000)
      ]);

      throwIfSupabaseError('createBackup.users', usersRes.error);
      throwIfSupabaseError('createBackup.configuracoes', configsRes.error);
      throwIfSupabaseError('createBackup.leituras', leiturasRes.error);
      throwIfSupabaseError('createBackup.alertas', alertasRes.error);
      throwIfSupabaseError('createBackup.eventos_sistema', eventosRes.error);

      const users = (usersRes.data as Array<Omit<UserRow, 'password_hash' | 'salt'>>) || [];
      const configuracoes = (configsRes.data as ConfiguracaoRow[]) || [];
      const leituras = (leiturasRes.data as LeituraRow[]) || [];
      const alertas = (alertasRes.data as AlertaRow[]) || [];
      const eventos_sistema = (eventosRes.data as EventoSistemaRow[]) || [];

      return {
        nomeArquivo: `sgh_supabase_backup_${timestampSlug}.json`,
        timestamp: nowIso,
        contagens: {
          users: users.length,
          configuracoes: configuracoes.length,
          leituras: leituras.length,
          alertas: alertas.length,
          eventos_sistema: eventos_sistema.length
        },
        dados: {
          users,
          configuracoes,
          leituras,
          alertas,
          eventos_sistema
        }
      };
    },
    () => {
      const users = fallbackStore.users.map(({ password_hash: _ph, salt: _s, ...safe }) => safe);
      const configuracoes = [...fallbackStore.configuracoes].sort((a, b) => a.chave.localeCompare(b.chave));
      const leituras = [...fallbackStore.leituras].sort((a, b) => b.id - a.id).slice(0, 5000);
      const alertas = [...fallbackStore.alertas].sort((a, b) => b.id - a.id).slice(0, 1000);
      const eventos_sistema = [...fallbackStore.eventos_sistema].sort((a, b) => b.id - a.id).slice(0, 1000);

      return {
        nomeArquivo: `sgh_fallback_backup_${timestampSlug}.json`,
        timestamp: nowIso,
        contagens: {
          users: users.length,
          configuracoes: configuracoes.length,
          leituras: leituras.length,
          alertas: alertas.length,
          eventos_sistema: eventos_sistema.length
        },
        dados: {
          users,
          configuracoes,
          leituras,
          alertas,
          eventos_sistema
        }
      };
    }
  );
}
