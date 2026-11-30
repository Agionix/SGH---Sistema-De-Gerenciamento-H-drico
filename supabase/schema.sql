-- ==============================================================================
-- SGH — SISTEMA DE GERENCIAMENTO HIDRÁULICO
-- Esquema Completo PostgreSQL / Supabase (Wi-Fi + Realtime + RLS)
-- ==============================================================================

-- 1. Usuários da Plataforma Web (Acesso restrito exclusivamente ao backend service_role)
CREATE TABLE IF NOT EXISTS public.users (
  id BIGSERIAL PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'admin',
  created_at TEXT NOT NULL,
  last_login TEXT
);

-- 2. Configurações Operacionais e Tarifárias
CREATE TABLE IF NOT EXISTS public.configuracoes (
  chave TEXT PRIMARY KEY,
  valor TEXT NOT NULL,
  descricao TEXT,
  updated_at TEXT NOT NULL
);

-- 3. Dispositivos ESP32 Conectados via Wi-Fi (ID dinâmico via MAC Address)
CREATE TABLE IF NOT EXISTS public.dispositivos (
  id BIGSERIAL PRIMARY KEY,
  device_id TEXT UNIQUE NOT NULL,
  nome TEXT NOT NULL,
  modelo TEXT NOT NULL DEFAULT 'ESP32',
  ssid_wifi TEXT,
  rssi_dbm INTEGER,
  ip_local TEXT,
  firmware_versao TEXT,
  status_conexao TEXT NOT NULL DEFAULT 'desconectado',
  ultimo_total_reportado DOUBLE PRECISION NOT NULL DEFAULT -1,
  ultima_comunicacao_em TIMESTAMPTZ,
  ultima_sincronizacao_em TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_dispositivos_device_id ON public.dispositivos(device_id);
CREATE INDEX IF NOT EXISTS idx_dispositivos_ultima_comunicacao ON public.dispositivos(ultima_comunicacao_em DESC);

-- 4. Leituras Hidráulicas (Telemetria recebida via Wi-Fi)
CREATE TABLE IF NOT EXISTS public.leituras (
  id BIGSERIAL PRIMARY KEY,
  timestamp TEXT NOT NULL,
  vazao_lmin DOUBLE PRECISION NOT NULL,
  litros_incrementais DOUBLE PRECISION NOT NULL,
  litros_acumulados DOUBLE PRECISION NOT NULL,
  custo_incremental DOUBLE PRECISION NOT NULL,
  custo_acumulado DOUBLE PRECISION NOT NULL,
  status TEXT NOT NULL,
  origem TEXT NOT NULL DEFAULT 'esp32_wifi',
  dispositivo_id BIGINT REFERENCES public.dispositivos(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Garante compatibilidade caso a tabela já exista sem as colunas novas
ALTER TABLE public.leituras ADD COLUMN IF NOT EXISTS dispositivo_id BIGINT REFERENCES public.dispositivos(id) ON DELETE SET NULL;
ALTER TABLE public.leituras ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
CREATE INDEX IF NOT EXISTS idx_leituras_timestamp ON public.leituras(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_leituras_dispositivo_id ON public.leituras(dispositivo_id);

-- 5. Alertas Hidráulicos e Vazamentos
CREATE TABLE IF NOT EXISTS public.alertas (
  id BIGSERIAL PRIMARY KEY,
  timestamp TEXT NOT NULL,
  tipo TEXT NOT NULL,
  severidade TEXT NOT NULL,
  descricao TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ativo',
  valor_detectado DOUBLE PRECISION,
  resolvido_em TEXT,
  dispositivo_id BIGINT REFERENCES public.dispositivos(id) ON DELETE SET NULL
);

ALTER TABLE public.alertas ADD COLUMN IF NOT EXISTS dispositivo_id BIGINT REFERENCES public.dispositivos(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_alertas_status ON public.alertas(status);

-- 6. Eventos de Auditoria e Segurança
CREATE TABLE IF NOT EXISTS public.eventos_sistema (
  id BIGSERIAL PRIMARY KEY,
  timestamp TEXT NOT NULL,
  tipo TEXT NOT NULL,
  mensagem TEXT NOT NULL,
  detalhe TEXT,
  dispositivo_id BIGINT REFERENCES public.dispositivos(id) ON DELETE SET NULL
);

ALTER TABLE public.eventos_sistema ADD COLUMN IF NOT EXISTS dispositivo_id BIGINT REFERENCES public.dispositivos(id) ON DELETE SET NULL;

-- ==============================================================================
-- ROW LEVEL SECURITY (RLS) — SEGURANÇA ESTRITA
-- ==============================================================================
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.configuracoes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.dispositivos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.leituras ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.alertas ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.eventos_sistema ENABLE ROW LEVEL SECURITY;

-- Nota: A tabela public.users não possui políticas para anon/authenticated.
-- Apenas a chave server-side (service_role) pode acessar hashes e salts de usuários.

-- Dispositivos: somente usuários autenticados podem consultar e renomear dispositivos
DROP POLICY IF EXISTS "Authenticated read dispositivos" ON public.dispositivos;
CREATE POLICY "Authenticated read dispositivos"
  ON public.dispositivos FOR SELECT
  TO authenticated
  USING (true);

DROP POLICY IF EXISTS "Authenticated update dispositivos" ON public.dispositivos;
CREATE POLICY "Authenticated update dispositivos"
  ON public.dispositivos FOR UPDATE
  TO authenticated
  USING (true)
  WITH CHECK (true);

-- Leituras: somente usuários autenticados podem consultar leituras em tempo real
DROP POLICY IF EXISTS "Authenticated read leituras" ON public.leituras;
CREATE POLICY "Authenticated read leituras"
  ON public.leituras FOR SELECT
  TO authenticated
  USING (true);

-- Alertas: somente usuários autenticados podem consultar e atualizar status de alertas
DROP POLICY IF EXISTS "Authenticated read alertas" ON public.alertas;
CREATE POLICY "Authenticated read alertas"
  ON public.alertas FOR SELECT
  TO authenticated
  USING (true);

DROP POLICY IF EXISTS "Authenticated update alertas" ON public.alertas;
CREATE POLICY "Authenticated update alertas"
  ON public.alertas FOR UPDATE
  TO authenticated
  USING (true)
  WITH CHECK (true);

-- Configurações: somente usuários autenticados podem consultar (ocultando hash do token do dispositivo)
DROP POLICY IF EXISTS "Authenticated read configuracoes" ON public.configuracoes;
CREATE POLICY "Authenticated read configuracoes"
  ON public.configuracoes FOR SELECT
  TO authenticated
  USING (chave <> 'device_ingest_token_hash');

-- Eventos do sistema: somente usuários autenticados podem consultar
DROP POLICY IF EXISTS "Authenticated read eventos" ON public.eventos_sistema;
CREATE POLICY "Authenticated read eventos"
  ON public.eventos_sistema FOR SELECT
  TO authenticated
  USING (true);

-- ==============================================================================
-- FUNÇÃO RPC SEGURA PARA INGESTÃO DIRETA DO ESP32 VIA WI-FI -> SUPABASE
-- Nunca expõe service_role no ESP32: valida p_device_token contra hash SHA-256
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.ingest_telemetria_wifi(
  p_device_token TEXT,
  p_device_id TEXT,
  p_device_name TEXT DEFAULT NULL,
  p_vazao_lmin DOUBLE PRECISION DEFAULT 0,
  p_litros_totais DOUBLE PRECISION DEFAULT 0,
  p_status TEXT DEFAULT 'normal',
  p_ssid TEXT DEFAULT NULL,
  p_rssi INTEGER DEFAULT NULL,
  p_ip_local TEXT DEFAULT NULL,
  p_firmware TEXT DEFAULT NULL,
  p_timestamp TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_expected_hash TEXT;
  v_supplied_hash TEXT;
  v_now TIMESTAMPTZ := NOW();
  v_ts_text TEXT;
  v_disp_id BIGINT;
  v_prev_total DOUBLE PRECISION := -1;
  v_last_cum DOUBLE PRECISION := 0;
  v_inc_liters DOUBLE PRECISION := 0;
  v_new_cum DOUBLE PRECISION := 0;
  v_is_reset BOOLEAN := FALSE;
  v_tariff DOUBLE PRECISION := 4.50;
  v_max_flow DOUBLE PRECISION := 30.0;
  v_cost_inc DOUBLE PRECISION := 0;
  v_cost_total DOUBLE PRECISION := 0;
  v_clean_device_id TEXT;
  v_clean_name TEXT;
  v_safe_flow DOUBLE PRECISION;
  v_safe_total DOUBLE PRECISION;
  v_recent_alert_id BIGINT;
BEGIN
  -- 1. Valida token criptográfico do dispositivo (SHA-256)
  SELECT valor INTO v_expected_hash
  FROM public.configuracoes
  WHERE chave = 'device_ingest_token_hash';

  IF v_expected_hash IS NULL OR length(trim(COALESCE(p_device_token, ''))) = 0 THEN
    RAISE EXCEPTION 'Token de dispositivo não autorizado ou não configurado.' USING ERRCODE = '42501';
  END IF;

  v_supplied_hash := encode(sha256(convert_to(p_device_token, 'UTF8')), 'hex');
  IF v_supplied_hash <> v_expected_hash THEN
    RAISE EXCEPTION 'Token de dispositivo inválido.' USING ERRCODE = '42501';
  END IF;

  -- 2. Valida parâmetros numéricos e identificadores
  v_clean_device_id := left(trim(COALESCE(p_device_id, '')), 64);
  IF length(v_clean_device_id) = 0 THEN
    RAISE EXCEPTION 'device_id obrigatório.' USING ERRCODE = '22023';
  END IF;

  v_safe_flow := round(GREATEST(0, COALESCE(p_vazao_lmin, 0))::numeric, 2)::double precision;
  v_safe_total := round(GREATEST(0, COALESCE(p_litros_totais, 0))::numeric, 2)::double precision;
  v_clean_name := COALESCE(NULLIF(left(trim(COALESCE(p_device_name, '')), 80), ''), 'ESP32 (' || v_clean_device_id || ')');

  IF p_timestamp IS NOT NULL AND length(trim(p_timestamp)) > 0 THEN
    BEGIN
      v_ts_text := (p_timestamp::timestamptz AT TIME ZONE 'UTC')::text;
      v_ts_text := to_char(p_timestamp::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
    EXCEPTION WHEN OTHERS THEN
      v_ts_text := to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
    END;
  ELSE
    v_ts_text := to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  END IF;

  -- 3. Carrega parâmetros hidráulicos configurados no banco
  SELECT COALESCE(NULLIF(valor, '')::double precision, 4.50) INTO v_tariff
  FROM public.configuracoes WHERE chave = 'tarifa_m3';
  v_tariff := COALESCE(v_tariff, 4.50);

  SELECT COALESCE(NULLIF(valor, '')::double precision, 30.0) INTO v_max_flow
  FROM public.configuracoes WHERE chave = 'vazao_maxima_lmin';
  v_max_flow := COALESCE(v_max_flow, 30.0);

  -- 4. Busca último acumulado global registrado
  SELECT COALESCE(litros_acumulados, 0) INTO v_last_cum
  FROM public.leituras
  ORDER BY id DESC
  LIMIT 1;
  v_last_cum := COALESCE(v_last_cum, 0);

  -- 5. Upsert do dispositivo Wi-Fi
  SELECT id, ultimo_total_reportado INTO v_disp_id, v_prev_total
  FROM public.dispositivos
  WHERE device_id = v_clean_device_id;

  IF v_disp_id IS NULL THEN
    INSERT INTO public.dispositivos (
      device_id, nome, modelo, ssid_wifi, rssi_dbm, ip_local, firmware_versao,
      status_conexao, ultimo_total_reportado, ultima_comunicacao_em, ultima_sincronizacao_em, updated_at
    ) VALUES (
      v_clean_device_id, v_clean_name, 'ESP32', NULLIF(trim(p_ssid), ''), p_rssi, NULLIF(trim(p_ip_local), ''),
      NULLIF(trim(p_firmware), ''), 'conectado', v_safe_total, v_now, v_now, v_now
    )
    RETURNING id INTO v_disp_id;
    v_prev_total := -1;
  ELSE
    IF v_prev_total < 0 THEN
      v_inc_liters := 0;
      v_new_cum := v_last_cum;
    ELSIF v_safe_total < (v_prev_total - 0.2) THEN
      v_is_reset := TRUE;
      v_inc_liters := v_safe_total;
      v_new_cum := round((v_last_cum + v_inc_liters)::numeric, 3)::double precision;
    ELSE
      v_inc_liters := round(GREATEST(0, v_safe_total - v_prev_total)::numeric, 4)::double precision;
      v_new_cum := round((v_last_cum + v_inc_liters)::numeric, 3)::double precision;
    END IF;

    UPDATE public.dispositivos
    SET
      ssid_wifi = COALESCE(NULLIF(trim(p_ssid), ''), ssid_wifi),
      rssi_dbm = COALESCE(p_rssi, rssi_dbm),
      ip_local = COALESCE(NULLIF(trim(p_ip_local), ''), ip_local),
      firmware_versao = COALESCE(NULLIF(trim(p_firmware), ''), firmware_versao),
      status_conexao = 'conectado',
      ultimo_total_reportado = v_safe_total,
      ultima_comunicacao_em = v_now,
      ultima_sincronizacao_em = v_now,
      updated_at = v_now
    WHERE id = v_disp_id;
  END IF;

  IF v_prev_total < 0 THEN
    v_inc_liters := 0;
    v_new_cum := v_last_cum;
  END IF;

  IF v_is_reset THEN
    INSERT INTO public.eventos_sistema (timestamp, tipo, mensagem, detalhe, dispositivo_id)
    VALUES (
      v_ts_text,
      'HARDWARE',
      'REINICIALIZACAO_DISPOSITIVO',
      'ESP32 (' || v_clean_device_id || ') reiniciou contador. Base acumulada mantida em ' || v_new_cum || ' L',
      v_disp_id
    );
  END IF;

  -- 6. Calcula custos financeiros
  v_cost_inc := round(((v_inc_liters / 1000.0) * v_tariff)::numeric, 2)::double precision;
  v_cost_total := round(((v_new_cum / 1000.0) * v_tariff)::numeric, 2)::double precision;

  -- 7. Registra leitura hidráulica
  INSERT INTO public.leituras (
    timestamp, vazao_lmin, litros_incrementais, litros_acumulados,
    custo_incremental, custo_acumulado, status, origem, dispositivo_id
  ) VALUES (
    v_ts_text, v_safe_flow, v_inc_liters, v_new_cum,
    v_cost_inc, v_cost_total, COALESCE(NULLIF(left(trim(p_status), 50), ''), 'normal'), 'esp32_wifi', v_disp_id
  );

  -- 8. Verifica alerta de fluxo excessivo / ruptura
  IF v_safe_flow > v_max_flow THEN
    SELECT id INTO v_recent_alert_id
    FROM public.alertas
    WHERE tipo = 'FLUXO_EXCESSIVO'
      AND status = 'ativo'
      AND timestamp >= to_char((v_now - INTERVAL '5 minutes') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    LIMIT 1;

    IF v_recent_alert_id IS NULL THEN
      INSERT INTO public.alertas (timestamp, tipo, severidade, descricao, status, valor_detectado, dispositivo_id)
      VALUES (
        v_ts_text,
        'FLUXO_EXCESSIVO',
        'critica',
        'Vazão crítica de ' || to_char(v_safe_flow, 'FM999990.00') || ' L/min ultrapassou o limite seguro de ' || to_char(v_max_flow, 'FM999990.0') || ' L/min.',
        'ativo',
        v_safe_flow,
        v_disp_id
      );
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'sucesso', true,
    'dispositivo_id', v_disp_id,
    'device_id', v_clean_device_id,
    'vazao_lmin', v_safe_flow,
    'litros_acumulados', v_new_cum,
    'custo_acumulado', v_cost_total,
    'timestamp', v_ts_text
  );
END;
$$;

REVOKE ALL ON FUNCTION public.ingest_telemetria_wifi(TEXT, TEXT, TEXT, DOUBLE PRECISION, DOUBLE PRECISION, TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.ingest_telemetria_wifi(TEXT, TEXT, TEXT, DOUBLE PRECISION, DOUBLE PRECISION, TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT) TO anon, authenticated, service_role;

-- ==============================================================================
-- SUPABASE REALTIME — PUBLICAÇÃO DE TABELAS EM TEMPO REAL
-- ==============================================================================
DO $$
BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE public.dispositivos;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE public.leituras;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE public.alertas;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE public.configuracoes;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
