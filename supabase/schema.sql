-- ==============================================================================
-- SGH — SISTEMA DE GERENCIAMENTO HIDRÁULICO
-- Script Completo e Idempotente para PostgreSQL / Supabase (Wi-Fi + Realtime + RLS)
-- Pronto para copiar e executar em: Supabase -> SQL Editor -> New Query -> Run
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. TABELA: public.users (Acesso restrito exclusivamente ao backend service_role)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.users (
  id BIGSERIAL PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'operador',
  created_at TEXT NOT NULL DEFAULT to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  last_login TEXT
);

ALTER TABLE public.users ADD COLUMN IF NOT EXISTS username TEXT;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS password_hash TEXT;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS salt TEXT;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'operador';
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS created_at TEXT NOT NULL DEFAULT to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS last_login TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_users_username ON public.users(username);

-- ------------------------------------------------------------------------------
-- 2. TABELA: public.configuracoes (Chave-Valor usada pelo Backend, Frontend e RPC)
--    Inclui migração automática segura caso a tabela já exista com outra estrutura
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.configuracoes (
  chave TEXT PRIMARY KEY,
  valor TEXT NOT NULL DEFAULT '',
  descricao TEXT,
  updated_at TEXT NOT NULL DEFAULT to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
);

DO $$
BEGIN
  -- Caso exista uma tabela legada sem a coluna 'chave', tenta migrar nomes comuns antes de criar
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'configuracoes' AND column_name = 'chave'
  ) THEN
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'configuracoes' AND column_name = 'key'
    ) THEN
      ALTER TABLE public.configuracoes RENAME COLUMN "key" TO chave;
    ELSIF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'configuracoes' AND column_name = 'parametro'
    ) THEN
      ALTER TABLE public.configuracoes RENAME COLUMN parametro TO chave;
    ELSIF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'configuracoes' AND column_name = 'nome'
    ) THEN
      ALTER TABLE public.configuracoes RENAME COLUMN nome TO chave;
    ELSIF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'configuracoes' AND column_name = 'config_key'
    ) THEN
      ALTER TABLE public.configuracoes RENAME COLUMN config_key TO chave;
    ELSE
      ALTER TABLE public.configuracoes ADD COLUMN chave TEXT;
    END IF;
  END IF;

  -- Caso exista uma tabela legada sem a coluna 'valor', migra nomes comuns ou adiciona
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'configuracoes' AND column_name = 'valor'
  ) THEN
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'configuracoes' AND column_name = 'value'
    ) THEN
      ALTER TABLE public.configuracoes RENAME COLUMN "value" TO valor;
    ELSIF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'configuracoes' AND column_name = 'config_value'
    ) THEN
      ALTER TABLE public.configuracoes RENAME COLUMN config_value TO valor;
    ELSE
      ALTER TABLE public.configuracoes ADD COLUMN valor TEXT;
    END IF;
  END IF;
END $$;

ALTER TABLE public.configuracoes ADD COLUMN IF NOT EXISTS descricao TEXT;
ALTER TABLE public.configuracoes ADD COLUMN IF NOT EXISTS updated_at TEXT;

UPDATE public.configuracoes
SET
  valor = COALESCE(valor, ''),
  updated_at = COALESCE(updated_at, to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
WHERE valor IS NULL OR updated_at IS NULL;

ALTER TABLE public.configuracoes ALTER COLUMN valor SET DEFAULT '';
ALTER TABLE public.configuracoes ALTER COLUMN updated_at SET DEFAULT to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');

-- Garante índice único em 'chave' mesmo se a tabela legada tiver 'id' como PRIMARY KEY
CREATE UNIQUE INDEX IF NOT EXISTS uq_configuracoes_chave ON public.configuracoes(chave);

-- Semeia parâmetros operacionais padrão caso ainda não existam (não sobrescreve valores reais)
INSERT INTO public.configuracoes (chave, valor, descricao, updated_at)
VALUES
  ('tarifa_m3', '4.5', 'Tarifa de água em R$/m³', to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('tipo_cobranca', 'm3', 'Método de cobrança: m3 (R$/m³) ou litro (R$/L)', to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('tarifa_litro', '0.00450', 'Custo equivalente por litro em R$', to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('fator_calibracao', '7.5', 'Fator de calibração do sensor (ex: 7.5)', to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('vazao_maxima_lmin', '30', 'Vazão máxima esperada antes de alerta de ruptura', to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('tempo_fluxo_continuo_min', '45', 'Tempo contínuo limite em minutos para alerta de vazamento', to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('horario_inativo_inicio', '01:00', 'Início do período noturno de baixo consumo', to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('horario_inativo_fim', '05:00', 'Fim do período noturno de baixo consumo', to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('intervalo_leitura_ms', '5000', 'Intervalo auxiliar de sincronização do painel em ms', to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  ('device_offline_timeout_sec', '15', 'Tempo limite sem comunicação Wi-Fi (s) para marcar ESP32 desconectado', to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
ON CONFLICT (chave) DO NOTHING;

-- ------------------------------------------------------------------------------
-- 3. TABELA: public.dispositivos (ESP32 Wi-Fi identificados por MAC Address)
-- ------------------------------------------------------------------------------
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

ALTER TABLE public.dispositivos ADD COLUMN IF NOT EXISTS device_id TEXT;
ALTER TABLE public.dispositivos ADD COLUMN IF NOT EXISTS nome TEXT;
ALTER TABLE public.dispositivos ADD COLUMN IF NOT EXISTS modelo TEXT NOT NULL DEFAULT 'ESP32';
ALTER TABLE public.dispositivos ADD COLUMN IF NOT EXISTS ssid_wifi TEXT;
ALTER TABLE public.dispositivos ADD COLUMN IF NOT EXISTS rssi_dbm INTEGER;
ALTER TABLE public.dispositivos ADD COLUMN IF NOT EXISTS ip_local TEXT;
ALTER TABLE public.dispositivos ADD COLUMN IF NOT EXISTS firmware_versao TEXT;
ALTER TABLE public.dispositivos ADD COLUMN IF NOT EXISTS status_conexao TEXT NOT NULL DEFAULT 'desconectado';
ALTER TABLE public.dispositivos ADD COLUMN IF NOT EXISTS ultimo_total_reportado DOUBLE PRECISION NOT NULL DEFAULT -1;
ALTER TABLE public.dispositivos ADD COLUMN IF NOT EXISTS ultima_comunicacao_em TIMESTAMPTZ;
ALTER TABLE public.dispositivos ADD COLUMN IF NOT EXISTS ultima_sincronizacao_em TIMESTAMPTZ;
ALTER TABLE public.dispositivos ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE public.dispositivos ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE UNIQUE INDEX IF NOT EXISTS uq_dispositivos_device_id ON public.dispositivos(device_id);
CREATE INDEX IF NOT EXISTS idx_dispositivos_ultima_comunicacao ON public.dispositivos(ultima_comunicacao_em DESC);

-- Trigger automática de updated_at para public.dispositivos
CREATE OR REPLACE FUNCTION public.fn_set_dispositivos_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at := NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_dispositivos_updated_at ON public.dispositivos;
CREATE TRIGGER trg_dispositivos_updated_at
  BEFORE UPDATE ON public.dispositivos
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_set_dispositivos_updated_at();

-- ------------------------------------------------------------------------------
-- 4. TABELA: public.leituras (Telemetria hidráulica via Wi-Fi)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.leituras (
  id BIGSERIAL PRIMARY KEY,
  timestamp TEXT NOT NULL,
  vazao_lmin DOUBLE PRECISION NOT NULL DEFAULT 0,
  litros_incrementais DOUBLE PRECISION NOT NULL DEFAULT 0,
  litros_acumulados DOUBLE PRECISION NOT NULL DEFAULT 0,
  custo_incremental DOUBLE PRECISION NOT NULL DEFAULT 0,
  custo_acumulado DOUBLE PRECISION NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'normal',
  origem TEXT NOT NULL DEFAULT 'esp32_wifi',
  dispositivo_id BIGINT REFERENCES public.dispositivos(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.leituras ADD COLUMN IF NOT EXISTS timestamp TEXT;
ALTER TABLE public.leituras ADD COLUMN IF NOT EXISTS vazao_lmin DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE public.leituras ADD COLUMN IF NOT EXISTS litros_incrementais DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE public.leituras ADD COLUMN IF NOT EXISTS litros_acumulados DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE public.leituras ADD COLUMN IF NOT EXISTS custo_incremental DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE public.leituras ADD COLUMN IF NOT EXISTS custo_acumulado DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE public.leituras ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'normal';
ALTER TABLE public.leituras ADD COLUMN IF NOT EXISTS origem TEXT NOT NULL DEFAULT 'esp32_wifi';
ALTER TABLE public.leituras ADD COLUMN IF NOT EXISTS dispositivo_id BIGINT REFERENCES public.dispositivos(id) ON DELETE SET NULL;
ALTER TABLE public.leituras ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_leituras_timestamp ON public.leituras(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_leituras_dispositivo_id ON public.leituras(dispositivo_id);

-- ------------------------------------------------------------------------------
-- 5. TABELA: public.alertas (Alertas hidráulicos e detecção de vazamentos)
-- ------------------------------------------------------------------------------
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

ALTER TABLE public.alertas ADD COLUMN IF NOT EXISTS timestamp TEXT;
ALTER TABLE public.alertas ADD COLUMN IF NOT EXISTS tipo TEXT;
ALTER TABLE public.alertas ADD COLUMN IF NOT EXISTS severidade TEXT;
ALTER TABLE public.alertas ADD COLUMN IF NOT EXISTS descricao TEXT;
ALTER TABLE public.alertas ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'ativo';
ALTER TABLE public.alertas ADD COLUMN IF NOT EXISTS valor_detectado DOUBLE PRECISION;
ALTER TABLE public.alertas ADD COLUMN IF NOT EXISTS resolvido_em TEXT;
ALTER TABLE public.alertas ADD COLUMN IF NOT EXISTS dispositivo_id BIGINT REFERENCES public.dispositivos(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_alertas_status ON public.alertas(status);
CREATE INDEX IF NOT EXISTS idx_alertas_tipo_status ON public.alertas(tipo, status);

-- ------------------------------------------------------------------------------
-- 6. TABELA: public.eventos_sistema (Logs de auditoria, hardware e segurança)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.eventos_sistema (
  id BIGSERIAL PRIMARY KEY,
  timestamp TEXT NOT NULL,
  tipo TEXT NOT NULL,
  mensagem TEXT NOT NULL,
  detalhe TEXT,
  dispositivo_id BIGINT REFERENCES public.dispositivos(id) ON DELETE SET NULL
);

ALTER TABLE public.eventos_sistema ADD COLUMN IF NOT EXISTS timestamp TEXT;
ALTER TABLE public.eventos_sistema ADD COLUMN IF NOT EXISTS tipo TEXT;
ALTER TABLE public.eventos_sistema ADD COLUMN IF NOT EXISTS mensagem TEXT;
ALTER TABLE public.eventos_sistema ADD COLUMN IF NOT EXISTS detalhe TEXT;
ALTER TABLE public.eventos_sistema ADD COLUMN IF NOT EXISTS dispositivo_id BIGINT REFERENCES public.dispositivos(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_eventos_timestamp ON public.eventos_sistema(timestamp DESC);

-- ------------------------------------------------------------------------------
-- 6B. MIGRAÇÃO SEGURA DE COLUNAS LEGADAS E REMOÇÃO DE NOT NULL INCOMPATÍVEIS
--     Evita erros como: null value in column "evento" violates not-null constraint
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_col RECORD;
  v_keep_not_null TEXT[];
BEGIN
  -- 1) Preserva dados de colunas legadas em public.eventos_sistema (ex: "evento", "detalhes")
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'eventos_sistema' AND column_name = 'evento'
  ) THEN
    EXECUTE '
      UPDATE public.eventos_sistema
      SET
        mensagem = COALESCE(NULLIF(mensagem, ''''), evento::text, ''EVENTO_SISTEMA''),
        tipo = COALESCE(NULLIF(tipo, ''''), ''SISTEMA'')
      WHERE mensagem IS NULL OR mensagem = '''' OR tipo IS NULL OR tipo = ''''
    ';
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'eventos_sistema' AND column_name = 'detalhes'
  ) THEN
    EXECUTE '
      UPDATE public.eventos_sistema
      SET detalhe = COALESCE(detalhe, detalhes::text)
      WHERE detalhe IS NULL
    ';
  END IF;

  -- 2) Preserva dados de colunas legadas em public.alertas (ex: "mensagem")
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'alertas' AND column_name = 'mensagem'
  ) THEN
    EXECUTE '
      UPDATE public.alertas
      SET descricao = COALESCE(NULLIF(descricao, ''''), mensagem::text, ''Alerta hidráulico'')
      WHERE descricao IS NULL OR descricao = ''''
    ';
  END IF;

  -- 3) Preserva dados de colunas legadas em public.users (ex: "senha_hash")
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'senha_hash'
  ) THEN
    EXECUTE '
      UPDATE public.users
      SET password_hash = COALESCE(password_hash, senha_hash::text)
      WHERE password_hash IS NULL
    ';
  END IF;

  -- 4) Remove NOT NULL de quaisquer colunas legadas/extras não utilizadas pelos INSERTs atuais
  FOR v_col IN
    SELECT table_name, column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name IN ('users', 'configuracoes', 'dispositivos', 'leituras', 'alertas', 'eventos_sistema')
      AND is_nullable = 'NO'
      AND column_name <> 'id'
  LOOP
    v_keep_not_null := CASE v_col.table_name
      WHEN 'users' THEN ARRAY['username', 'password_hash', 'salt', 'role', 'created_at']
      WHEN 'configuracoes' THEN ARRAY['chave', 'valor', 'updated_at']
      WHEN 'dispositivos' THEN ARRAY['device_id', 'nome', 'modelo', 'status_conexao', 'ultimo_total_reportado', 'created_at', 'updated_at']
      WHEN 'leituras' THEN ARRAY['timestamp', 'vazao_lmin', 'litros_incrementais', 'litros_acumulados', 'custo_incremental', 'custo_acumulado', 'status', 'origem', 'created_at']
      WHEN 'alertas' THEN ARRAY['timestamp', 'tipo', 'severidade', 'descricao', 'status']
      WHEN 'eventos_sistema' THEN ARRAY['timestamp', 'tipo', 'mensagem']
      ELSE ARRAY[]::TEXT[]
    END;

    IF NOT (v_col.column_name = ANY(v_keep_not_null)) THEN
      EXECUTE format('ALTER TABLE public.%I ALTER COLUMN %I DROP NOT NULL', v_col.table_name, v_col.column_name);
    END IF;
  END LOOP;
END $$;

-- ------------------------------------------------------------------------------
-- 7. ROW LEVEL SECURITY (RLS) E PERMISSÕES DE ACESSO
-- ------------------------------------------------------------------------------
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.configuracoes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.dispositivos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.leituras ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.alertas ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.eventos_sistema ENABLE ROW LEVEL SECURITY;

-- Garante isolamento total da tabela users para clientes anon e authenticated
REVOKE ALL ON TABLE public.users FROM anon, authenticated;

-- Remove políticas legadas ou permissivas antes de recriar as políticas corretas
DROP POLICY IF EXISTS "Authenticated read dispositivos" ON public.dispositivos;
DROP POLICY IF EXISTS "Authenticated update dispositivos" ON public.dispositivos;
DROP POLICY IF EXISTS "Authenticated read leituras" ON public.leituras;
DROP POLICY IF EXISTS "Authenticated read alertas" ON public.alertas;
DROP POLICY IF EXISTS "Authenticated update alertas" ON public.alertas;
DROP POLICY IF EXISTS "Authenticated read configuracoes" ON public.configuracoes;
DROP POLICY IF EXISTS "Authenticated read eventos" ON public.eventos_sistema;

-- Dispositivos: somente usuários autenticados podem consultar em tempo real (mutações passam pela API autenticada)
CREATE POLICY "Authenticated read dispositivos"
  ON public.dispositivos FOR SELECT
  TO authenticated
  USING (true);

-- Leituras: somente usuários autenticados podem consultar em tempo real
CREATE POLICY "Authenticated read leituras"
  ON public.leituras FOR SELECT
  TO authenticated
  USING (true);

-- Alertas: somente usuários autenticados podem consultar
CREATE POLICY "Authenticated read alertas"
  ON public.alertas FOR SELECT
  TO authenticated
  USING (true);

-- Configurações: somente usuários autenticados podem consultar (ocultando o hash do token do dispositivo)
CREATE POLICY "Authenticated read configuracoes"
  ON public.configuracoes FOR SELECT
  TO authenticated
  USING (chave <> 'device_ingest_token_hash');

-- Eventos do sistema: somente usuários autenticados podem consultar
CREATE POLICY "Authenticated read eventos"
  ON public.eventos_sistema FOR SELECT
  TO authenticated
  USING (true);

-- Concede permissões mínimas necessárias aos papéis do Supabase
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
GRANT SELECT ON public.dispositivos, public.leituras, public.alertas, public.eventos_sistema, public.configuracoes TO authenticated;
GRANT ALL ON public.users, public.configuracoes, public.dispositivos, public.leituras, public.alertas, public.eventos_sistema TO service_role;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO service_role;

-- ------------------------------------------------------------------------------
-- 8. FUNÇÃO RPC SEGURA PARA INGESTÃO DIRETA DO ESP32 VIA WI-FI -> SUPABASE
--    Nunca expõe service_role no ESP32: valida p_device_token contra hash SHA-256
-- ------------------------------------------------------------------------------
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
  v_supplied_token TEXT;
  v_supplied_hash TEXT;
  v_now TIMESTAMPTZ := NOW();
  v_ts_text TEXT;
  v_disp_id BIGINT;
  v_prev_total DOUBLE PRECISION := -1;
  v_last_cum DOUBLE PRECISION := 0;
  v_inc_liters DOUBLE PRECISION := 0;
  v_new_cum DOUBLE PRECISION := 0;
  v_is_reset BOOLEAN := FALSE;
  v_tariff_str TEXT;
  v_max_flow_str TEXT;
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
  WHERE chave = 'device_ingest_token_hash'
  LIMIT 1;

  v_supplied_token := btrim(COALESCE(p_device_token, ''));
  IF v_expected_hash IS NULL OR length(v_supplied_token) = 0 THEN
    RAISE EXCEPTION 'Token de dispositivo não autorizado ou não configurado.' USING ERRCODE = '42501';
  END IF;

  v_supplied_hash := encode(sha256(convert_to(v_supplied_token, 'UTF8')), 'hex');
  IF v_supplied_hash <> v_expected_hash THEN
    RAISE EXCEPTION 'Token de dispositivo inválido.' USING ERRCODE = '42501';
  END IF;

  -- 2. Valida parâmetros numéricos e identificadores
  v_clean_device_id := left(btrim(COALESCE(p_device_id, '')), 64);
  IF length(v_clean_device_id) = 0 THEN
    RAISE EXCEPTION 'device_id obrigatório.' USING ERRCODE = '22023';
  END IF;

  v_safe_flow := round(GREATEST(0, COALESCE(p_vazao_lmin, 0))::numeric, 2)::double precision;
  v_safe_total := round(GREATEST(0, COALESCE(p_litros_totais, 0))::numeric, 2)::double precision;
  v_clean_name := COALESCE(NULLIF(left(btrim(COALESCE(p_device_name, '')), 80), ''), 'ESP32 (' || v_clean_device_id || ')');

  IF p_timestamp IS NOT NULL AND length(btrim(p_timestamp)) > 0 THEN
    BEGIN
      v_ts_text := to_char(p_timestamp::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
    EXCEPTION WHEN OTHERS THEN
      v_ts_text := to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
    END;
  ELSE
    v_ts_text := to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  END IF;

  -- 3. Carrega parâmetros hidráulicos configurados no banco com proteção contra formatos inválidos
  SELECT replace(btrim(valor), ',', '.') INTO v_tariff_str
  FROM public.configuracoes WHERE chave = 'tarifa_m3' LIMIT 1;
  IF v_tariff_str ~ '^[0-9]+(\.[0-9]+)?$' THEN
    v_tariff := v_tariff_str::double precision;
  END IF;

  SELECT replace(btrim(valor), ',', '.') INTO v_max_flow_str
  FROM public.configuracoes WHERE chave = 'vazao_maxima_lmin' LIMIT 1;
  IF v_max_flow_str ~ '^[0-9]+(\.[0-9]+)?$' THEN
    v_max_flow := v_max_flow_str::double precision;
  END IF;

  -- 4. Busca último acumulado global registrado
  SELECT COALESCE(litros_acumulados, 0) INTO v_last_cum
  FROM public.leituras
  ORDER BY id DESC
  LIMIT 1;
  v_last_cum := COALESCE(v_last_cum, 0);

  -- 5. Upsert do dispositivo Wi-Fi
  SELECT id, ultimo_total_reportado INTO v_disp_id, v_prev_total
  FROM public.dispositivos
  WHERE device_id = v_clean_device_id
  LIMIT 1;

  IF v_disp_id IS NULL THEN
    INSERT INTO public.dispositivos (
      device_id, nome, modelo, ssid_wifi, rssi_dbm, ip_local, firmware_versao,
      status_conexao, ultimo_total_reportado, ultima_comunicacao_em, ultima_sincronizacao_em, created_at, updated_at
    ) VALUES (
      v_clean_device_id, v_clean_name, 'ESP32', NULLIF(btrim(p_ssid), ''), p_rssi, NULLIF(btrim(p_ip_local), ''),
      NULLIF(btrim(p_firmware), ''), 'conectado', v_safe_total, v_now, v_now, v_now, v_now
    )
    RETURNING id INTO v_disp_id;
    v_prev_total := -1;
    v_inc_liters := 0;
    v_new_cum := v_last_cum;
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
      ssid_wifi = COALESCE(NULLIF(btrim(p_ssid), ''), ssid_wifi),
      rssi_dbm = COALESCE(p_rssi, rssi_dbm),
      ip_local = COALESCE(NULLIF(btrim(p_ip_local), ''), ip_local),
      firmware_versao = COALESCE(NULLIF(btrim(p_firmware), ''), firmware_versao),
      status_conexao = 'conectado',
      ultimo_total_reportado = v_safe_total,
      ultima_comunicacao_em = v_now,
      ultima_sincronizacao_em = v_now,
      updated_at = v_now
    WHERE id = v_disp_id;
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
    v_cost_inc, v_cost_total, COALESCE(NULLIF(left(btrim(p_status), 50), ''), 'normal'), 'esp32_wifi', v_disp_id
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

-- ------------------------------------------------------------------------------
-- 9. SUPABASE REALTIME — PUBLICAÇÃO IDEMPOTENTE DAS TABELAS
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_table TEXT;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    FOREACH v_table IN ARRAY ARRAY['dispositivos', 'leituras', 'alertas', 'configuracoes']
    LOOP
      IF NOT EXISTS (
        SELECT 1 FROM pg_publication_tables
        WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = v_table
      ) THEN
        EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', v_table);
      END IF;
    END LOOP;
  END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 10. RECARREGA O CACHE DE SCHEMA DO POSTGREST / SUPABASE IMEDIATAMENTE
-- ------------------------------------------------------------------------------
NOTIFY pgrst, 'reload schema';
