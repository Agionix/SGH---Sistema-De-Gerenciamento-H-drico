import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateFlowRate,
  calculateIncrementalVolume,
  litersToCubicMeters,
  calculateCost,
  processEsp32Total,
  parseAndValidateWifiTelemetry
} from '../backend/src/utils/hydraulic.js';
import {
  generateSalt,
  hashPassword,
  verifyPassword,
  createSession,
  validateSession,
  resolveValidSession,
  destroySession,
  checkLoginRateLimit,
  recordFailedLogin,
  resetLoginAttempts
} from '../backend/src/utils/security.js';
import { LeakDetectorService } from '../backend/src/services/leakDetector.js';
import { WifiTelemetryService, computeDeviceConnectionState } from '../backend/src/services/telemetryService.js';
import {
  initDatabase,
  setSupabaseClientForTest,
  findUserByUsername,
  findUserByUsernameInsensitive,
  createUser,
  countUsers,
  updateUserPassword,
  getAllConfigs,
  getAllDispositivos,
  updateDispositivoNome,
  deleteDispositivo,
  getLeiturasPaginated,
  deleteAlertsByValue,
  rotateDeviceIngestToken,
  verifyDeviceIngestToken,
  createBackup
} from '../backend/src/database/db.js';

/**
 * Cliente Supabase em memória exclusivo para testes unitários locais
 * Simula o comportamento das operações usadas em db.ts nas 6 tabelas do esquema
 */
function createMockSupabaseClient() {
  const tables: Record<string, any[]> = {
    users: [],
    configuracoes: [],
    dispositivos: [],
    leituras: [],
    alertas: [],
    eventos_sistema: []
  };
  const autoIds: Record<string, number> = {
    users: 1,
    dispositivos: 1,
    leituras: 1,
    alertas: 1,
    eventos_sistema: 1
  };

  function makeQueryBuilder(table: string) {
    let operation: 'select' | 'insert' | 'update' | 'upsert' | 'delete' = 'select';
    let payload: any = null;
    let upsertOpts: any = {};
    let selectCols = '*';
    let selectOpts: any = {};
    const filters: Array<(row: any) => boolean> = [];
    let orderCol: string | null = null;
    let orderAsc = true;
    let limitNum: number | null = null;
    let rangeBounds: [number, number] | null = null;
    let expectSingle = false;
    let expectMaybeSingle = false;

    const builder: any = {
      select(cols = '*', opts: any = {}) {
        if (operation === 'select') {
          selectCols = cols;
          selectOpts = opts;
        } else {
          selectCols = cols;
          selectOpts = { ...opts, returnRows: true };
        }
        return builder;
      },
      insert(data: any) {
        operation = 'insert';
        payload = Array.isArray(data) ? data : [data];
        return builder;
      },
      update(data: any) {
        operation = 'update';
        payload = data;
        return builder;
      },
      upsert(data: any, opts: any = {}) {
        operation = 'upsert';
        payload = Array.isArray(data) ? data : [data];
        upsertOpts = opts;
        return builder;
      },
      delete() {
        operation = 'delete';
        return builder;
      },
      eq(col: string, val: any) {
        filters.push((r) => r[col] === val);
        return builder;
      },
      neq(col: string, val: any) {
        filters.push((r) => r[col] !== val);
        return builder;
      },
      gte(col: string, val: any) {
        filters.push((r) => r[col] >= val);
        return builder;
      },
      lt(col: string, val: any) {
        filters.push((r) => r[col] < val);
        return builder;
      },
      ilike(col: string, pattern: string) {
        const unescaped = pattern.replace(/\\([%_\\])/g, '$1').toLowerCase();
        filters.push((r) => String(r[col] ?? '').toLowerCase() === unescaped);
        return builder;
      },
      order(col: string, opts: { ascending?: boolean } = {}) {
        orderCol = col;
        orderAsc = opts.ascending !== false;
        return builder;
      },
      limit(n: number) {
        limitNum = n;
        return builder;
      },
      range(from: number, to: number) {
        rangeBounds = [from, to];
        return builder;
      },
      single() {
        expectSingle = true;
        return builder;
      },
      maybeSingle() {
        expectMaybeSingle = true;
        return builder;
      },
      then(resolve: any, reject: any) {
        try {
          const rows = tables[table];
          const match = (r: any) => filters.every((fn) => fn(r));

          if (operation === 'insert') {
            const inserted: any[] = [];
            for (const item of payload) {
              if (table === 'users' && rows.some((u) => u.username === item.username)) {
                return resolve({ data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } });
              }
              if (table === 'dispositivos' && rows.some((d) => d.device_id === item.device_id)) {
                return resolve({ data: null, error: { code: '23505', message: 'duplicate device_id' } });
              }
              const row = { ...item };
              if (autoIds[table] !== undefined && row.id === undefined) {
                row.id = autoIds[table]++;
              }
              rows.push(row);
              inserted.push({ ...row });
            }
            if (expectSingle) return resolve({ data: inserted[0], error: null });
            if (expectMaybeSingle) return resolve({ data: inserted[0] ?? null, error: null });
            return resolve({ data: selectOpts.returnRows ? inserted : null, error: null });
          }

          if (operation === 'upsert') {
            const conflictKey = upsertOpts.onConflict || 'id';
            for (const item of payload) {
              const existingIdx = rows.findIndex((r) => r[conflictKey] === item[conflictKey]);
              if (existingIdx >= 0) {
                if (!upsertOpts.ignoreDuplicates) {
                  rows[existingIdx] = { ...rows[existingIdx], ...item };
                }
              } else {
                const row = { ...item };
                if (autoIds[table] !== undefined && row.id === undefined) {
                  row.id = autoIds[table]++;
                }
                rows.push(row);
              }
            }
            return resolve({ data: null, error: null });
          }

          if (operation === 'update') {
            const updated: any[] = [];
            for (let i = 0; i < rows.length; i++) {
              if (match(rows[i])) {
                rows[i] = { ...rows[i], ...payload };
                updated.push({ ...rows[i] });
              }
            }
            if (expectSingle) {
              if (updated.length === 0) return resolve({ data: null, error: { message: 'No rows found' } });
              return resolve({ data: updated[0], error: null });
            }
            if (expectMaybeSingle) {
              return resolve({ data: updated[0] ?? null, error: null });
            }
            return resolve({ data: selectOpts.returnRows ? updated : null, error: null });
          }

          if (operation === 'delete') {
            tables[table] = rows.filter((r) => !match(r));
            return resolve({ data: null, error: null });
          }

          // SELECT
          let matched = rows.filter(match).map((r) => ({ ...r }));
          const totalCount = matched.length;

          if (orderCol) {
            matched.sort((a, b) => {
              const av = a[orderCol!] ?? '';
              const bv = b[orderCol!] ?? '';
              if (av < bv) return orderAsc ? -1 : 1;
              if (av > bv) return orderAsc ? 1 : -1;
              return 0;
            });
          }

          if (rangeBounds) {
            matched = matched.slice(rangeBounds[0], rangeBounds[1] + 1);
          } else if (limitNum !== null) {
            matched = matched.slice(0, limitNum);
          }

          if (selectCols !== '*') {
            const wanted = selectCols.split(',').map((c) => c.trim());
            matched = matched.map((r) => {
              const out: any = {};
              for (const k of wanted) out[k] = r[k];
              return out;
            });
          }

          if (selectOpts.head) {
            return resolve({ data: null, count: totalCount, error: null });
          }
          if (expectSingle) {
            if (matched.length === 0) return resolve({ data: null, error: { message: 'No rows found' } });
            return resolve({ data: matched[0], count: totalCount, error: null });
          }
          if (expectMaybeSingle) {
            return resolve({ data: matched[0] ?? null, count: totalCount, error: null });
          }
          return resolve({ data: matched, count: totalCount, error: null });
        } catch (err) {
          reject(err);
        }
      }
    };

    return builder;
  }

  return {
    from(table: string) {
      return makeQueryBuilder(table);
    }
  } as any;
}

setSupabaseClientForTest(createMockSupabaseClient());

// ==============================================================================
// 1. TESTES DE CÁLCULO DE VAZÃO E HIDRÁULICA
// ==============================================================================
test('Cálculo de vazão Q (L/min) com fator YF-S201 (7.5)', () => {
  const flow = calculateFlowRate(45, 1.0, 450);
  assert.equal(flow, 6.0);
});

test('Tratamento de zero pulsos ou intervalos nulos', () => {
  assert.equal(calculateFlowRate(0, 1.0, 7.5), 0.0);
  assert.equal(calculateFlowRate(10, 0, 7.5), 0.0);
  assert.equal(calculateFlowRate(-5, 1.0, 7.5), 0.0);
});

test('Cálculo de volume incremental e conversão para m³', () => {
  const liters = calculateIncrementalVolume(6.0, 10.0);
  assert.equal(liters, 1.0);

  const m3 = litersToCubicMeters(1500);
  assert.equal(m3, 1.5);
});

// ==============================================================================
// 2. TESTES DE CÁLCULO FINANCEIRO
// ==============================================================================
test('Cálculo de custo financeiro em Reais (R$)', () => {
  const cost = calculateCost(2.0, 4.50);
  assert.equal(cost, 9.00);

  assert.equal(calculateCost(0, 4.50), 0.0);
  assert.equal(calculateCost(2.0, 0), 0.0);
});

// ==============================================================================
// 3. TESTES DE REINICIALIZAÇÃO DO CONTADOR ESP32
// ==============================================================================
test('Proteção contra reinicialização (reboot) do ESP32', () => {
  const result = processEsp32Total(0.2, 50.0, 100.0);

  assert.equal(result.isReset, true, 'Deve identificar reinicialização');
  assert.equal(result.incrementalLiters, 0.2, 'Consumo incremental após boot');
  assert.equal(result.newCumulativeLiters, 100.2, 'Acumulado permanente não perde os 100L anteriores');
});

test('Incremento contínuo sem reinicialização do ESP32', () => {
  const result = processEsp32Total(12.5, 10.0, 50.0);
  assert.equal(result.isReset, false);
  assert.equal(result.incrementalLiters, 2.5);
  assert.equal(result.newCumulativeLiters, 52.5);
});

// ==============================================================================
// 4. TESTES DE VALIDAÇÃO DE PAYLOAD WI-FI DO ESP32
// ==============================================================================
test('parseAndValidateWifiTelemetry aceita JSON Wi-Fi válido com MAC dinâmico e rejeita inválidos', () => {
  const validObj = {
    device_id: '24:6F:28:AB:CD:EF',
    device_name: 'Hidrômetro Principal',
    vazao_lmin: 4.35,
    litros_totais: 128.4,
    status: 'normal',
    ssid_wifi: 'Rede_Hidraulica',
    rssi_dbm: -58,
    ip_local: '192.168.1.42',
    firmware_versao: '3.0.0-wifi',
    timestamp: '2026-11-30T10:15:00.000Z'
  };

  const parsed = parseAndValidateWifiTelemetry(validObj);
  assert.notEqual(parsed, null);
  assert.equal(parsed?.device_id, '24:6F:28:AB:CD:EF');
  assert.equal(parsed?.vazao_lmin, 4.35);
  assert.equal(parsed?.litros_totais, 128.4);
  assert.equal(parsed?.ssid_wifi, 'Rede_Hidraulica');
  assert.equal(parsed?.rssi_dbm, -58);
  assert.equal(parsed?.ip_local, '192.168.1.42');

  const localeParsed = parseAndValidateWifiTelemetry(
    JSON.stringify({ mac: 'AA:BB:CC:11:22:33', vazao: '3,46', total: '10,50', rssi: -64 })
  );
  assert.ok(localeParsed);
  assert.equal(localeParsed?.device_id, 'AA:BB:CC:11:22:33');
  assert.equal(localeParsed?.vazao_lmin, 3.46);
  assert.equal(localeParsed?.litros_totais, 10.5);

  // Sem device_id deve rejeitar (proibido ID fixo)
  assert.equal(parseAndValidateWifiTelemetry({ vazao_lmin: 2.5, litros_totais: 10 }), null);
  // Valores negativos ou corrompidos devem rejeitar
  assert.equal(parseAndValidateWifiTelemetry({ device_id: 'AA:BB:CC:11:22:33', vazao_lmin: -1, litros_totais: 10 }), null);
  assert.equal(parseAndValidateWifiTelemetry('texto inválido'), null);
  assert.equal(parseAndValidateWifiTelemetry(null), null);
});

// ==============================================================================
// 5. TESTES DE AUTENTICAÇÃO E SESSÃO (SCRYPT + HMAC COM PAPEL REAL)
// ==============================================================================
test('Hash de senha com salt e verificação segura scrypt', () => {
  const salt = generateSalt();
  const password = 'MinhaSenhaSecreta2026';
  const hash = hashPassword(password, salt);

  assert.equal(verifyPassword(password, hash, salt), true, 'Senha correta deve validar');
  assert.equal(verifyPassword('SenhaIncorreta', hash, salt), false, 'Senha incorreta deve falhar');
  assert.equal(verifyPassword('', hash, salt), false, 'Senha vazia deve falhar');
});

test('Criação e validação de sessão HMAC preserva role exata do usuário', () => {
  const adminToken = createSession({ id: 1, username: 'admin_sgh', role: 'admin' });
  assert.ok(adminToken && adminToken.includes('.'));
  const adminSession = validateSession(adminToken);
  assert.equal(adminSession?.username, 'admin_sgh');
  assert.equal(adminSession?.role, 'admin');

  const opToken = createSession({ id: 2, username: 'operador_hidraulico', role: 'operador' });
  const opSession = validateSession(opToken);
  assert.equal(opSession?.username, 'operador_hidraulico');
  assert.equal(opSession?.role, 'operador');
  assert.equal(opSession?.userId, 2);
  assert.equal((opSession as any).expiresAt, undefined);

  // Simula nova instância serverless na Vercel sem cache em memória
  destroySession(opToken);
  const coldReconstructed = validateSession(opToken);
  assert.equal(coldReconstructed?.username, 'operador_hidraulico');
  assert.equal(coldReconstructed?.role, 'operador');

  // Simula userId UUID vindo de tabela preexistente e reconstrução cold-start
  const uuidId = 'c8a1f3b2-9c2d-4e7a-8b11-1234567890ab';
  const uuidToken = createSession({ id: uuidId, username: 'uuid_user', role: 'admin' });
  destroySession(uuidToken);
  const uuidSession = validateSession(uuidToken);
  assert.equal(uuidSession?.userId, uuidId);
  assert.equal(uuidSession?.username, 'uuid_user');

  // Token Bearer válido ou segundo cookie válido prevalecem sobre cookie antigo inválido
  const tamperedToken = adminToken.slice(0, -4) + 'abcd';
  assert.equal(validateSession(tamperedToken), null);
  const resolvedWithStaleCookie = resolveValidSession({
    authorizationHeader: `Bearer ${uuidToken}`,
    cookieToken: tamperedToken,
    rawCookieHeader: `sgh_session=${tamperedToken}; sgh_session=${adminToken}`
  });
  assert.equal(resolvedWithStaleCookie?.session.username, 'uuid_user');

  const resolvedWithDuplicateCookies = resolveValidSession({
    cookieToken: tamperedToken,
    rawCookieHeader: `sgh_session=${tamperedToken}; sgh_session=${encodeURIComponent(adminToken)}`
  });
  assert.equal(resolvedWithDuplicateCookies?.session.username, 'admin_sgh');
});

test('Rate limiting de tentativas de login contra força bruta', () => {
  const ipTest = '192.168.1.100_testuser';
  resetLoginAttempts(ipTest);

  for (let i = 1; i <= 4; i++) {
    const res = recordFailedLogin(ipTest);
    assert.equal(res.blocked, false);
  }

  const fifth = recordFailedLogin(ipTest);
  assert.equal(fifth.blocked, true);

  const check = checkLoginRateLimit(ipTest);
  assert.equal(check.allowed, false, 'IP deve estar bloqueado');

  resetLoginAttempts(ipTest);
  assert.equal(checkLoginRateLimit(ipTest).allowed, true);
});

// ==============================================================================
// 6. TESTES DE PERSISTÊNCIA SUPABASE E TOKEN DE DISPOSITIVO
// ==============================================================================
test('Inicialização no Supabase sem usuários hardcoded e validação do token de dispositivo SHA-256', async () => {
  const client = await initDatabase();
  assert.ok(client, 'Instância do Supabase deve existir');

  const configs = await getAllConfigs();
  assert.ok(configs.length >= 10, 'Devem existir as configurações hidráulicas padrão');
  assert.equal(configs.some((c) => c.chave === 'device_ingest_token_hash'), false, 'Hash sensível não deve vazar para UI');

  const rotatedToken = await rotateDeviceIngestToken();
  assert.ok(rotatedToken.startsWith('sgh_dev_'));
  assert.equal(await verifyDeviceIngestToken(rotatedToken), true);
  assert.equal(await verifyDeviceIngestToken('token_invalido'), false);
});

// ==============================================================================
// 7. TESTES DE TELEMETRIA WI-FI, ESTADO CONECTADO/DESCONECTADO E DETECÇÃO DE VAZAMENTO
// ==============================================================================
test('WifiTelemetryService ingere dados reais do ESP32, atualiza dispositivos e detecta ruptura', async () => {
  await initDatabase();
  const telemetry = new WifiTelemetryService();
  const deviceMac = 'A4:CF:12:98:76:54';
  const nowIso = new Date().toISOString();

  const ingest1 = await telemetry.ingestWifiPayload({
    device_id: deviceMac,
    device_name: 'Reservatório Superior',
    vazao_lmin: 5.2,
    litros_totais: 10.0,
    status: 'normal',
    ssid_wifi: 'Planta_WiFi',
    rssi_dbm: -52,
    ip_local: '10.0.0.88',
    firmware_versao: '3.0.0-wifi',
    timestamp: nowIso
  });

  assert.equal(ingest1.sucesso, true);
  assert.equal(ingest1.dispositivo?.device_id, deviceMac);
  assert.equal(ingest1.dispositivo?.conectado, true);

  // Segunda leitura com incremento real e ruptura > limite padrão (25 L/min)
  const laterIso = new Date().toISOString();
  const ingest2 = await telemetry.ingestWifiPayload({
    device_id: deviceMac,
    vazao_lmin: 35.5,
    litros_totais: 14.5,
    status: 'vazamento',
    ssid_wifi: 'Planta_WiFi',
    rssi_dbm: -54,
    ip_local: '10.0.0.88',
    timestamp: laterIso
  });

  assert.equal(ingest2.sucesso, true);
  assert.equal(ingest2.litros_acumulados, 4.5);

  const summary = await telemetry.getLiveSummary();
  assert.equal(summary.conectado, true);
  assert.equal(summary.status_conexao, 'conectado');
  assert.equal(summary.supabase_sincronizado, true);
  assert.equal(summary.ultimo_fluxo_lmin, 35.5);

  const hist = await getLeiturasPaginated({ page: 1, limit: 10, periodo: 'todos' });
  assert.ok(hist.itens.length >= 2);
  assert.equal(hist.itens[0].origem, 'esp32_wifi');

  const dispositivos = await getAllDispositivos();
  const target = dispositivos.find((d) => d.device_id === deviceMac);
  assert.ok(target);
  const renamed = await updateDispositivoNome(target!.id, 'Bloco B - Tubulação');
  assert.equal(renamed?.nome, 'Bloco B - Tubulação');

  // Teste de expiração de conexão por timeout
  const staleState = computeDeviceConnectionState(
    {
      ...target!,
      ultima_comunicacao_em: new Date(Date.now() - 120_000).toISOString()
    },
    20
  );
  assert.equal(staleState.conectado, false);
  assert.equal(staleState.status_conexao, 'desconectado');

  await deleteDispositivo(target!.id);
  await deleteAlertsByValue(35.5);
});

test('Detector de vazamento identifica ruptura crítica e avalia saúde da conexão Wi-Fi', async () => {
  await initDatabase();
  const detector = new LeakDetectorService();

  assert.equal(detector.evaluateConnectionHealth(null, 20), 'desconectado');
  assert.equal(detector.evaluateConnectionHealth(new Date(Date.now() - 30_000).toISOString(), 20), 'desconectado');
  assert.equal(detector.evaluateConnectionHealth(new Date().toISOString(), 20), 'normal');

  const alerts = await detector.evaluateReading(35.5);
  const critical = alerts.find((a) => a.tipo === 'FLUXO_EXCESSIVO');
  assert.ok(critical, 'Deve acionar alerta de fluxo excessivo / ruptura');
  assert.equal(critical?.severidade, 'critica');

  await deleteAlertsByValue(35.5);
});

// ==============================================================================
// 8. TESTES DE USUÁRIOS, RECUPERAÇÃO E SNAPSHOT SANITIZADO
// ==============================================================================
test('Criação de usuário, recuperação de senha e exportação sanitizada sem segredos', async () => {
  await initDatabase();
  const testUser = 'operador_teste_' + Date.now();
  const oldPass = 'senhaAntiga123';
  const newPass = 'senhaNovaAtualizada456';

  const salt = generateSalt();
  const hash = hashPassword(oldPass, salt);
  const now = new Date().toISOString();

  const created = await createUser({
    username: testUser,
    password_hash: hash,
    salt,
    role: 'operador',
    created_at: now,
    last_login: now
  });

  assert.ok((await countUsers()) >= 1);
  const byExact = await findUserByUsername(testUser);
  assert.equal(byExact?.role, 'operador');

  const byInsensitive = await findUserByUsernameInsensitive(testUser.toUpperCase());
  assert.ok(byInsensitive !== null);

  const newSalt = generateSalt();
  const newHash = hashPassword(newPass, newSalt);
  await updateUserPassword(created.id, newHash, newSalt, now);

  const updated = await findUserByUsername(testUser);
  assert.ok(updated, 'Usuário atualizado deve existir');
  assert.equal(verifyPassword(newPass, updated.password_hash, updated.salt), true);
  assert.equal(verifyPassword(oldPass, updated.password_hash, updated.salt), false);

  const snapshot = await createBackup();
  assert.ok(snapshot.nomeArquivo.endsWith('.json'));
  assert.ok(snapshot.dados.users.length >= 1);
  assert.equal((snapshot.dados.users[0] as any).password_hash, undefined);
  assert.equal((snapshot.dados.users[0] as any).salt, undefined);
  assert.equal(
    snapshot.dados.configuracoes.some((c) => c.chave === 'device_ingest_token_hash'),
    false
  );
});

// ==============================================================================
// 9. TESTE DE EXIGÊNCIA REAL DO SUPABASE (SEM MODO FALLBACK FICTÍCIO)
// ==============================================================================
test('initDatabase falha explicitamente quando variáveis do Supabase estão ausentes (zero fallback simulado)', async () => {
  const prevUrl = process.env.SUPABASE_URL;
  const prevKey = process.env.SUPABASE_SECRET_KEY;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SECRET_KEY;

  try {
    setSupabaseClientForTest(null);
    await assert.rejects(
      async () => initDatabase(),
      /Variável\(is\) de ambiente Supabase não configurada\(s\)/
    );
  } finally {
    if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
    if (prevKey !== undefined) process.env.SUPABASE_SECRET_KEY = prevKey;
    setSupabaseClientForTest(createMockSupabaseClient());
  }
});
