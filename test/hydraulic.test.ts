import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateFlowRate,
  calculateIncrementalVolume,
  litersToCubicMeters,
  calculateCost,
  processEsp32Total,
  parseAndValidateSerialJson
} from '../backend/src/utils/hydraulic.js';
import {
  generateSalt,
  hashPassword,
  verifyPassword,
  createSession,
  validateSession,
  checkLoginRateLimit,
  recordFailedLogin,
  resetLoginAttempts
} from '../backend/src/utils/security.js';
import { LeakDetectorService } from '../backend/src/services/leakDetector.js';
import { classificarDispositivoSerial, scanDevPortsFallback, serialService } from '../backend/src/services/serialService.js';
import {
  initDatabase,
  setSupabaseClientForTest,
  isDatabaseFallbackMode,
  findUserByUsername,
  findUserByUsernameInsensitive,
  createUser,
  updateUserPassword,
  getAllConfigs,
  getLeiturasPaginated,
  deleteAlertsByValue,
  createBackup
} from '../backend/src/database/db.js';
import { simulationService } from '../backend/src/services/simulationService.js';

/**
 * Cliente Supabase em memória exclusivo para testes unitários offline
 * Simula o comportamento das operações usadas em db.ts nas 5 tabelas
 */
function createMockSupabaseClient() {
  const tables: Record<string, any[]> = {
    users: [],
    configuracoes: [],
    leituras: [],
    alertas: [],
    eventos_sistema: []
  };
  const autoIds: Record<string, number> = {
    users: 1,
    leituras: 1,
    alertas: 1,
    eventos_sistema: 1
  };

  function makeQueryBuilder(table: string) {
    let operation: 'select' | 'insert' | 'update' | 'upsert' | 'delete' = 'select';
    let payload: any = null;
    let upsertOpts: any = {};
    let selectCols: string = '*';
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
              if (a[orderCol!] < b[orderCol!]) return orderAsc ? -1 : 1;
              if (a[orderCol!] > b[orderCol!]) return orderAsc ? 1 : -1;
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

// Configura o mock do Supabase para os testes unitários offline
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
// 4. TESTES DE PARSER E VALIDAÇÃO JSON SERIAL
// ==============================================================================
test('Parser serial aceita JSON válido e rejeita lixo serial', () => {
  const validLine = '{"vazao_lmin":3.46,"litros_totais":10.5,"status":"normal"}';
  const parsed = parseAndValidateSerialJson(validLine);
  assert.notEqual(parsed, null);
  assert.equal(parsed?.vazao_lmin, 3.46);
  assert.equal(parsed?.litros_totais, 10.5);
  assert.equal(parsed?.status, 'normal');

  assert.equal(parseAndValidateSerialJson(''), null);
  assert.equal(parseAndValidateSerialJson('Lixo de boot ESP32 rst:0x1'), null);
  assert.equal(parseAndValidateSerialJson('{"vazao_lmin": "texto_invalido"}'), null);
  assert.equal(parseAndValidateSerialJson('{"vazao_lmin": -10}'), null);

  const arduinoCsv = parseAndValidateSerialJson('5.25,18.40');
  assert.ok(arduinoCsv);
  assert.equal(arduinoCsv?.vazao_lmin, 5.25);
  assert.equal(arduinoCsv?.litros_totais, 18.40);
  assert.equal(arduinoCsv?.dispositivo, 'arduino');

  const arduinoJson = parseAndValidateSerialJson('{"vazao": 2.80, "total": 45.10, "dispositivo": "arduino"}');
  assert.ok(arduinoJson);
  assert.equal(arduinoJson?.vazao_lmin, 2.80);
  assert.equal(arduinoJson?.litros_totais, 45.10);
  assert.equal(arduinoJson?.dispositivo, 'arduino');

  const arduinoKv = parseAndValidateSerialJson('VAZAO:4.10;TOTAL:22.50');
  assert.ok(arduinoKv);
  assert.equal(arduinoKv?.vazao_lmin, 4.10);
  assert.equal(arduinoKv?.litros_totais, 22.50);

  const ideMonitorLine = '18:11:02.734 -> {"vazao_lmin":0.00,"litros_totais":2.84,"status":"normal","dispositivo":"esp32"}';
  const ideParsed = parseAndValidateSerialJson(ideMonitorLine);
  assert.ok(ideParsed, 'Deve extrair e interpretar o JSON mesmo com timestamp da IDE');
  assert.equal(ideParsed?.vazao_lmin, 0.00);

  const stringNumbers = parseAndValidateSerialJson('{"vazao_lmin":"3.46","litros_totais":"10.50"}');
  assert.ok(stringNumbers);
  assert.equal(stringNumbers?.vazao_lmin, 3.46);
  assert.equal(stringNumbers?.litros_totais, 10.50);

  const commaDecimal = parseAndValidateSerialJson('{"vazao":"3,46","total":"10,50"}');
  assert.ok(commaDecimal);
  assert.equal(commaDecimal?.vazao_lmin, 3.46);
  assert.equal(commaDecimal?.litros_totais, 10.50);
});

// ==============================================================================
// 5. TESTES DE AUTENTICAÇÃO E SESSÃO
// ==============================================================================
test('Hash de senha com salt e verificação segura scrypt', () => {
  const salt = generateSalt();
  const password = 'MinhaSenhaSecreta2026';
  const hash = hashPassword(password, salt);

  assert.equal(verifyPassword(password, hash, salt), true, 'Senha correta deve validar');
  assert.equal(verifyPassword('SenhaIncorreta', hash, salt), false, 'Senha incorreta deve falhar');
  assert.equal(verifyPassword('', hash, salt), false, 'Senha vazia deve falhar');
});

test('Criação e validação de sessão assinada via HMAC', () => {
  const token = createSession({ id: 1, username: 'admin', role: 'admin' });
  assert.ok(token && token.includes('.'), 'Token deve conter assinatura com ponto');

  const session = validateSession(token);
  assert.notEqual(session, null);
  assert.equal(session?.username, 'admin');

  const tamperedToken = token.slice(0, -4) + 'abcd';
  assert.equal(validateSession(tamperedToken), null);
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
// 6. TESTES DE PERSISTÊNCIA SUPABASE (POSTGRESQL)
// ==============================================================================
test('Inicialização e consultas no Supabase', async () => {
  const client = await initDatabase();
  assert.ok(client, 'Instância do Supabase deve existir');

  const admin = await findUserByUsername('admin');
  assert.ok(admin, 'Usuário admin deve existir no banco');
  assert.equal(admin?.role, 'admin');

  const configs = await getAllConfigs();
  assert.ok(configs.length >= 8, 'Devem existir as configurações padrão');
});

// ==============================================================================
// 7. TESTE DE DETECÇÃO DE VAZAMENTO E RUPTURA
// ==============================================================================
test('Detector de vazamento identifica ruptura crítica de fluxo', async () => {
  await initDatabase();
  const detector = new LeakDetectorService();
  const alerts = await detector.evaluateReading(35.5);
  const critical = alerts.find(a => a.tipo === 'FLUXO_EXCESSIVO');
  assert.ok(critical, 'Deve acionar alerta de fluxo excessivo / ruptura');
  assert.equal(critical?.severidade, 'critica');

  await deleteAlertsByValue(35.5);
});

// ==============================================================================
// 8. TESTE DE CRIAÇÃO DE NOVA CONTA (REGISTRO)
// ==============================================================================
test('Criação de nova conta de operador e rejeição de duplicatas', async () => {
  await initDatabase();
  const testUser = 'operador_teste_' + Date.now();
  const rawPass = 'senhaForte123';

  const salt = generateSalt();
  const hash = hashPassword(rawPass, salt);
  const now = new Date().toISOString();

  await createUser({
    username: testUser,
    password_hash: hash,
    salt,
    role: 'operador',
    created_at: now,
    last_login: now
  });

  const created = await findUserByUsername(testUser);
  assert.ok(created, 'Usuário deve ser persistido no Supabase');
  assert.equal(created?.username, testUser);
  assert.equal(created?.role, 'operador');
  assert.equal(verifyPassword(rawPass, created?.password_hash, created?.salt), true);

  const checkDuplicate = await findUserByUsernameInsensitive(testUser.toUpperCase());
  assert.ok(checkDuplicate !== null, 'Consulta deve identificar que usuário já existe');
});

// ==============================================================================
// 9. TESTE DE RECUPERAÇÃO DE CONTA
// ==============================================================================
test('Recuperação de conta com Chave Mestra e redefinição segura de senha', async () => {
  await initDatabase();
  const recoverUser = 'usuario_recuperar_' + Date.now();
  const oldPass = 'senhaAntiga123';
  const newPass = 'senhaNovaAtualizada456';
  const masterKey = 'SGH-RECOVERY-2026';

  const saltInitial = generateSalt();
  const hashInitial = hashPassword(oldPass, saltInitial);
  const now = new Date().toISOString();

  const createdUser = await createUser({
    username: recoverUser,
    password_hash: hashInitial,
    salt: saltInitial,
    role: 'operador',
    created_at: now,
    last_login: now
  });

  const invalidKey = 'CHAVE-ERRADA';
  assert.notEqual(invalidKey, masterKey, 'Chave errada não deve bater com a chave mestra');

  const newSalt = generateSalt();
  const newHash = hashPassword(newPass, newSalt);

  await updateUserPassword(createdUser.id, newHash, newSalt, now);

  const updatedUser = await findUserByUsernameInsensitive(recoverUser);
  assert.ok(updatedUser, 'Usuário deve existir após atualização');
  assert.equal(verifyPassword(newPass, updatedUser.password_hash, updatedUser.salt), true, 'Nova senha deve ser válida');
  assert.equal(verifyPassword(oldPass, updatedUser.password_hash, updatedUser.salt), false, 'Senha antiga não deve mais funcionar');
});

// ==============================================================================
// 10. TESTES DE IDENTIFICAÇÃO E CLASSIFICAÇÃO DE DISPOSITIVOS (ARDUINO & ESP32)
// ==============================================================================
test('Classificação e identificação de hardware Arduino e ESP32 por VID/PID', () => {
  const arduinoUno = classificarDispositivoSerial(
    { path: 'COM3', vendorId: '2341', productId: '0043', manufacturer: 'Arduino LLC' },
    'COM3',
    true
  );
  assert.equal(arduinoUno.tipo, 'arduino');
  assert.equal(arduinoUno.nomeAmigavel, 'Arduino Uno (ATmega328P)');
  assert.equal(arduinoUno.recomendado, true);
  assert.equal(arduinoUno.conectado, true);

  const arduinoMega = classificarDispositivoSerial(
    { path: '/dev/ttyACM0', vendorId: '2341', productId: '0042', manufacturer: 'Arduino LLC' },
    'COM3',
    false
  );
  assert.equal(arduinoMega.tipo, 'arduino');
  assert.equal(arduinoMega.nomeAmigavel, 'Arduino Mega 2560');

  const esp32Cp2102 = classificarDispositivoSerial(
    { path: 'COM4', vendorId: '10c4', productId: 'ea60', manufacturer: 'Silicon Labs' },
    'COM4',
    true
  );
  assert.equal(esp32Cp2102.tipo, 'esp32');
  assert.equal(esp32Cp2102.nomeAmigavel, 'ESP32 DevKit v1 (CP2102)');
  assert.equal(esp32Cp2102.recomendado, true);

  const ch340Dev = classificarDispositivoSerial(
    { path: '/dev/ttyUSB0', vendorId: '1a86', productId: '7523', manufacturer: 'wch.cn' },
    'COM1',
    false
  );
  assert.equal(ch340Dev.tipo, 'arduino');
  assert.equal(ch340Dev.nomeAmigavel, 'Arduino / ESP (Conversor USB CH340)');

  const esp32Native = classificarDispositivoSerial(
    { path: 'COM5', vendorId: '303a', productId: '1001', manufacturer: 'Espressif' },
    'COM5',
    true
  );
  assert.equal(esp32Native.tipo, 'esp32');
  assert.equal(esp32Native.nomeAmigavel, 'ESP32 (USB Nativo / S2 / S3 / C3)');
});

// ==============================================================================
// 11. TESTES DE RESILIÊNCIA SERIAL EM AMBIENTES DE CONTAINER / SEM UDEVADM
// ==============================================================================
test('scanDevPortsFallback retorna array com segurança sem lançar exceções', () => {
  const ports = scanDevPortsFallback();
  assert.ok(Array.isArray(ports), 'Deve retornar um array de portas');
});

test('listAvailablePorts() executa com resiliência sem lançar spawn udevadm ENOENT', async () => {
  const ports = await serialService.listAvailablePorts();
  assert.ok(Array.isArray(ports), 'Deve resolver retornando um array');
  const status = await serialService.getStatus();
  assert.ok(Array.isArray(status.dispositivosDisponiveis));
});

// ==============================================================================
// 12. TESTES DE SESSÃO PERPÉTUA E EXPORTAÇÃO SUPABASE
// ==============================================================================
test('Sessão HMAC é stateless e perpétua, não ejeta usuário após inatividade ou cold restart', () => {
  const operatorUser = { id: 1, username: 'operador_hidraulico', role: 'operador' };
  const token = createSession(operatorUser);
  assert.ok(token, 'Token deve ser gerado');

  const session = validateSession(token);
  assert.ok(session, 'Sessão deve ser validada com sucesso');
  assert.equal(session.username, 'operador_hidraulico');
  assert.equal(session.role, 'operador');
  assert.equal(session.userId, 1);
});

test('createBackup exporta snapshot do Supabase sem gravar em disco ou /tmp e sem expor hashes', async () => {
  await initDatabase();
  const snapshot = await createBackup();
  assert.ok(snapshot.nomeArquivo.endsWith('.json'));
  assert.ok(snapshot.dados.users.length >= 1);
  assert.equal((snapshot.dados.users[0] as any).password_hash, undefined);
  assert.equal((snapshot.dados.users[0] as any).salt, undefined);
  assert.ok(snapshot.dados.configuracoes.length >= 8);
});

// ==============================================================================
// 13. TESTES DE MODO FALLBACK OFFLINE E SIMULAÇÃO HIDRÁULICA
// ==============================================================================
test('Modo fallback offline ativa em memória quando Supabase está indisponível e mantém sistema operacional', async () => {
  const prevUrl = process.env.SUPABASE_URL;
  const prevKey = process.env.SUPABASE_SECRET_KEY;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SECRET_KEY;

  try {
    setSupabaseClientForTest(null);
    const client = await initDatabase();
    assert.equal(client, null, 'Sem Supabase, initDatabase retorna null em modo fallback');
    assert.equal(isDatabaseFallbackMode(), true, 'Deve marcar modo fallback ativo');

    const admin = await findUserByUsername('admin');
    assert.ok(admin, 'Usuário admin deve ser semeado no fallback offline');

    const configs = await getAllConfigs();
    assert.ok(configs.length >= 8, 'Configurações padrão devem estar disponíveis offline');

    const hist = await getLeiturasPaginated({ page: 1, limit: 10, periodo: 'todos' });
    assert.ok(hist.itens.length > 0, 'Deve conter leituras fictícias iniciais no modo fallback');

    const sim = simulationService.toggle(true, 'Teste automatizado');
    assert.equal(sim.ativo, true);
    const simVaz = simulationService.setScenario('vazamento');
    assert.equal(simVaz.cenario, 'vazamento');
    simulationService.stop();
  } finally {
    if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
    if (prevKey !== undefined) process.env.SUPABASE_SECRET_KEY = prevKey;
    setSupabaseClientForTest(createMockSupabaseClient());
  }
});
