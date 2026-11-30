import crypto from 'node:crypto';
import dotenv from 'dotenv';

// Carrega variáveis do arquivo .env
dotenv.config();

export interface AppConfig {
  port: number;
  nodeEnv: string;
  sessionSecret: string;
  hasExplicitSessionSecret: boolean;
  adminUsername: string;
  adminPasswordDefault: string;
  supabaseUrl: string;
  supabaseAnonKey: string;
  supabaseSecretKey: string;
  deviceIngestToken: string;
  deviceOfflineTimeoutSec: number;
  defaultTariffM3: number;
  defaultCalibrationFactor: number;
  defaultMaxFlowLmin: number;
  defaultContinuousFlowLimitMin: number;
  defaultPollingIntervalMs: number;
  masterRecoveryKey: string;
}

const parsedPort = parseInt(process.env.PORT || process.env.DEV_PORT || '3000', 10);
const explicitSessionSecret = (process.env.SESSION_SECRET || '').trim();
const serverSeedKey = (
  process.env.SUPABASE_SECRET_KEY ||
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  ''
).trim();
const serverSeedUrl = (
  process.env.SUPABASE_URL ||
  process.env.NEXT_PUBLIC_SUPABASE_URL ||
  ''
).trim();

const resolvedSessionSecret = explicitSessionSecret
  ? explicitSessionSecret
  : serverSeedKey
    ? crypto
        .createHmac('sha256', serverSeedKey)
        .update(`sgh-session-signing-v1:${serverSeedUrl}`)
        .digest('hex')
    : crypto.randomBytes(32).toString('hex');

function parsePositiveFloat(raw: string | undefined, fallback: number): number {
  const num = raw !== undefined ? parseFloat(raw) : NaN;
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const num = raw !== undefined ? parseInt(raw, 10) : NaN;
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

export const config: AppConfig = {
  port: Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 3000,
  nodeEnv: (process.env.NODE_ENV || 'development').trim(),
  sessionSecret: resolvedSessionSecret,
  hasExplicitSessionSecret: explicitSessionSecret.length > 0,
  adminUsername: (process.env.ADMIN_USERNAME || '').trim(),
  adminPasswordDefault: (process.env.ADMIN_PASSWORD || '').trim(),
  supabaseUrl: (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim(),
  supabaseAnonKey: (
    process.env.SUPABASE_ANON_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    process.env.VITE_SUPABASE_ANON_KEY ||
    ''
  ).trim(),
  supabaseSecretKey: (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim(),
  deviceIngestToken: (process.env.DEVICE_INGEST_TOKEN || '').trim(),
  deviceOfflineTimeoutSec: parsePositiveInt(process.env.DEVICE_OFFLINE_TIMEOUT_SEC, 15),
  defaultTariffM3: parsePositiveFloat(process.env.DEFAULT_TARIFF_M3, 4.50),
  defaultCalibrationFactor: parsePositiveFloat(process.env.DEFAULT_CALIBRATION_FACTOR, 7.5),
  defaultMaxFlowLmin: parsePositiveFloat(process.env.DEFAULT_MAX_FLOW_LMIN, 30.0),
  defaultContinuousFlowLimitMin: parsePositiveInt(process.env.DEFAULT_CONTINUOUS_FLOW_LIMIT_MIN, 45),
  defaultPollingIntervalMs: parsePositiveInt(process.env.DEFAULT_POLLING_INTERVAL_MS, 5000),
  masterRecoveryKey: (process.env.MASTER_RECOVERY_KEY || '').trim()
};
