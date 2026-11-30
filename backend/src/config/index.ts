import dotenv from 'dotenv';

// Carrega variáveis do arquivo .env
dotenv.config();

export interface AppConfig {
  port: number;
  nodeEnv: string;
  sessionSecret: string;
  adminUsername: string;
  adminPasswordDefault: string;
  serialPort: string;
  serialBaudrate: number;
  serialAutoConnect: boolean;
  supabaseUrl: string;
  supabaseSecretKey: string;
  defaultTariffM3: number;
  defaultCalibrationFactor: number;
  defaultMaxFlowLmin: number;
  defaultContinuousFlowLimitMin: number;
  defaultPollingIntervalMs: number;
  masterRecoveryKey: string;
  simulationMode: boolean;
  simulationAutoFallback: boolean;
}

const parsedPort = parseInt(process.env.PORT || process.env.DEV_PORT || '3000', 10);

export const config: AppConfig = {
  port: Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 3000,
  nodeEnv: process.env.NODE_ENV || 'development',
  sessionSecret: process.env.SESSION_SECRET || 'sgh_offline_secret_key_2026_hydraulic',
  adminUsername: process.env.ADMIN_USERNAME || 'admin',
  adminPasswordDefault: process.env.ADMIN_PASSWORD || 'admin123',
  serialPort: process.env.SERIAL_PORT || 'COM3',
  serialBaudrate: parseInt(process.env.SERIAL_BAUDRATE || '115200', 10) || 115200,
  serialAutoConnect: process.env.SERIAL_AUTO_CONNECT !== 'false',
  supabaseUrl: (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim(),
  supabaseSecretKey: (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim(),
  defaultTariffM3: parseFloat(process.env.DEFAULT_TARIFF_M3 || '4.50') || 4.50,
  defaultCalibrationFactor: parseFloat(process.env.DEFAULT_CALIBRATION_FACTOR || '7.5') || 7.5,
  defaultMaxFlowLmin: parseFloat(process.env.DEFAULT_MAX_FLOW_LMIN || '30.0') || 30.0,
  defaultContinuousFlowLimitMin: parseInt(process.env.DEFAULT_CONTINUOUS_FLOW_LIMIT_MIN || '45', 10) || 45,
  defaultPollingIntervalMs: parseInt(process.env.DEFAULT_POLLING_INTERVAL_MS || '1500', 10) || 1500,
  masterRecoveryKey: process.env.MASTER_RECOVERY_KEY || 'SGH-RECOVERY-2026',
  simulationMode: process.env.SIMULATION_MODE === 'true',
  simulationAutoFallback: process.env.SIMULATION_AUTO_FALLBACK !== 'false'
};
