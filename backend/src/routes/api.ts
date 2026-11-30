import crypto from 'node:crypto';
import { Router, Request, Response } from 'express';
import {
  countUsers,
  findUserByUsername,
  findUserByUsernameInsensitive,
  createUser,
  updateUserLastLogin,
  updateUserPassword,
  getConfigValue,
  getAllConfigs,
  updateConfigValues,
  getTodayLitersSum,
  getLeiturasPaginated,
  getActiveAlertsCount,
  getActiveAlerts,
  getAlertHistory,
  updateAlertStatus,
  resolveAllActiveAlerts,
  deleteAllAlerts,
  insertSystemEvent,
  createBackup,
  deleteDispositivo,
  updateDispositivoNome,
  verifyDeviceIngestToken,
  rotateDeviceIngestToken,
  getPublicSupabaseCredentials,
  mintSupabaseAuthSession
} from '../database/db.js';
import {
  generateSalt,
  hashPassword,
  verifyPassword,
  createSession,
  resolveValidSession,
  extractCandidateSessionTokens,
  destroySession,
  checkLoginRateLimit,
  recordFailedLogin,
  resetLoginAttempts
} from '../utils/security.js';
import { config } from '../config/index.js';
import { requireAuth } from '../middleware/auth.js';
import { telemetryService } from '../services/telemetryService.js';
import { litersToCubicMeters, calculateCost } from '../utils/hydraulic.js';

export const apiRouter = Router();

function isHttpsRequest(req: Request): boolean {
  return (
    req.secure ||
    req.headers['x-forwarded-proto'] === 'https' ||
    Boolean(process.env.VERCEL)
  );
}

function setSessionCookie(req: Request, res: Response, token: string): void {
  const isHttps = isHttpsRequest(req);
  const isCrossSite = req.headers['sec-fetch-site'] === 'cross-site';
  const usePartitioned = isHttps && isCrossSite;

  res.cookie('sgh_session', token, {
    httpOnly: true,
    secure: isHttps,
    sameSite: usePartitioned ? 'none' : 'lax',
    ...(usePartitioned ? { partitioned: true } : {}),
    path: '/',
    maxAge: 365 * 24 * 60 * 60 * 1000
  } as Record<string, unknown>);
}

function clearSessionCookie(req: Request, res: Response): void {
  const isHttps = isHttpsRequest(req);

  res.clearCookie('sgh_session', {
    path: '/',
    secure: isHttps,
    sameSite: 'lax'
  } as Record<string, unknown>);

  if (isHttps) {
    res.clearCookie('sgh_session', {
      path: '/',
      secure: true,
      sameSite: 'none',
      partitioned: true
    } as Record<string, unknown>);
  }
}

function safeCompareSecret(supplied: string, expected: string): boolean {
  const a = Buffer.from(supplied, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

// ==============================================================================
// ENDPOINTS PÚBLICOS
// ==============================================================================

/**
 * GET /api/saude — Diagnóstico real do servidor, Wi-Fi e Supabase
 */
apiRouter.get('/saude', async (_req: Request, res: Response) => {
  try {
    const summary = await telemetryService.getLiveSummary();
    const publicCreds = getPublicSupabaseCredentials();

    res.json({
      sucesso: true,
      sistema: 'SGH — Sistema de Gerenciamento Hidráulico',
      status: 'operacional',
      bancoDados: 'supabase',
      modoComunicacao: 'wifi',
      esp32Conectado: summary.conectado,
      dispositivosRegistrados: summary.dispositivos.length,
      realtimeConfigurado: Boolean(publicCreds.supabaseUrl && publicCreds.supabaseAnonKey),
      ultimaComunicacao: summary.ultima_comunicacao_em,
      ultimaSincronizacao: summary.ultima_sincronizacao_em,
      timestamp: new Date().toISOString(),
      uptimeSegundos: Math.floor(process.uptime()),
      memoriaMb: Math.round(process.memoryUsage().heapUsed / 1024 / 1024)
    });
  } catch (err: any) {
    res.status(503).json({
      sucesso: false,
      status: 'indisponivel',
      bancoDados: 'supabase',
      erro: `Falha ao validar conexão com o Supabase: ${err.message}`
    });
  }
});

/**
 * GET /api/sessao — Verifica se o usuário possui sessão ativa válida e fornece sessão Supabase RLS
 */
apiRouter.get('/sessao', async (req: Request, res: Response) => {
  const resolved = resolveValidSession({
    authorizationHeader: req.headers.authorization,
    cookieToken: req.cookies?.sgh_session,
    rawCookieHeader: req.headers.cookie
  });

  if (!resolved) {
    res.json({ autenticado: false });
    return;
  }

  const { session } = resolved;

  const publicCreds = getPublicSupabaseCredentials();
  const supabaseSession = await mintSupabaseAuthSession(session.username, session.role);

  res.json({
    autenticado: true,
    usuario: {
      id: session.userId,
      username: session.username,
      role: session.role
    },
    supabaseConfig: {
      url: publicCreds.supabaseUrl,
      anonKey: publicCreds.supabaseAnonKey,
      realtimeEnabled: Boolean(publicCreds.supabaseUrl && publicCreds.supabaseAnonKey)
    },
    supabaseSession
  });
});

/**
 * POST /api/login — Autenticação com scrypt, proteção contra força bruta e sessão HMAC + Supabase Auth
 */
apiRouter.post('/login', async (req: Request, res: Response): Promise<void> => {
  try {
    const { username, password } = req.body || {};
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown_ip';
    const rateLimitKey = `${clientIp}_${typeof username === 'string' ? username.trim() : ''}`;

    if (!username || !password || typeof username !== 'string' || typeof password !== 'string') {
      res.status(400).json({
        sucesso: false,
        erro: 'Nome de usuário e senha são obrigatórios.'
      });
      return;
    }

    const rateCheck = checkLoginRateLimit(rateLimitKey);
    if (!rateCheck.allowed) {
      res.status(429).json({
        sucesso: false,
        erro: `Muitas tentativas incorretas. Acesso bloqueado por segurança por mais ${rateCheck.waitMinutes} minuto(s).`
      });
      return;
    }

    const cleanUsername = username.trim();
    const user = await findUserByUsername(cleanUsername);

    if (!user || !verifyPassword(password, user.password_hash, user.salt)) {
      const attempt = recordFailedLogin(rateLimitKey);
      const msg = attempt.blocked
        ? 'Senha incorreta. Limite excedido! Acesso bloqueado temporariamente por 5 minutos.'
        : `Credenciais inválidas. Tentativas restantes antes do bloqueio: ${attempt.remainingAttempts}`;

      await insertSystemEvent({
        timestamp: new Date().toISOString(),
        tipo: 'AUTH',
        mensagem: 'LOGIN_FALHOU',
        detalhe: `Falha de login para o usuário: ${cleanUsername}`
      });

      res.status(401).json({
        sucesso: false,
        erro: msg
      });
      return;
    }

    resetLoginAttempts(rateLimitKey);

    const nowIso = new Date().toISOString();
    await updateUserLastLogin(user.id, nowIso);

    const token = createSession({
      id: user.id,
      username: user.username,
      role: user.role
    });

    setSessionCookie(req, res, token);

    await insertSystemEvent({
      timestamp: nowIso,
      tipo: 'AUTH',
      mensagem: 'LOGIN_SUCESSO',
      detalhe: `Usuário ${user.username} autenticado com sucesso`
    });

    const publicCreds = getPublicSupabaseCredentials();
    const supabaseSession = await mintSupabaseAuthSession(user.username, user.role);

    res.json({
      sucesso: true,
      mensagem: 'Login realizado com sucesso.',
      usuario: {
        id: user.id,
        username: user.username,
        role: user.role
      },
      token,
      supabaseConfig: {
        url: publicCreds.supabaseUrl,
        anonKey: publicCreds.supabaseAnonKey,
        realtimeEnabled: Boolean(publicCreds.supabaseUrl && publicCreds.supabaseAnonKey)
      },
      supabaseSession
    });
  } catch (err: any) {
    res.status(500).json({
      sucesso: false,
      erro: `Erro ao autenticar usuário: ${err.message}`
    });
  }
});

/**
 * POST /api/registro — Criação de conta no Supabase
 */
apiRouter.post('/registro', async (req: Request, res: Response): Promise<void> => {
  try {
    const { username, password, confirmPassword } = req.body || {};

    if (!username || typeof username !== 'string' || !username.trim()) {
      res.status(400).json({ sucesso: false, erro: 'Nome de usuário é obrigatório.' });
      return;
    }

    const cleanUsername = username.trim();

    if (cleanUsername.length < 3 || cleanUsername.length > 48) {
      res.status(400).json({
        sucesso: false,
        erro: 'O nome de usuário deve conter entre 3 e 48 caracteres.'
      });
      return;
    }

    if (!/^[a-zA-Z0-9_.-]+$/.test(cleanUsername)) {
      res.status(400).json({
        sucesso: false,
        erro: 'Nome de usuário deve conter apenas letras, números, ponto, hífen ou underline.'
      });
      return;
    }

    if (!password || typeof password !== 'string' || password.length < 6) {
      res.status(400).json({
        sucesso: false,
        erro: 'A senha deve conter no mínimo 6 caracteres.'
      });
      return;
    }

    if (confirmPassword !== undefined && password !== confirmPassword) {
      res.status(400).json({
        sucesso: false,
        erro: 'A confirmação de senha não confere com a senha digitada.'
      });
      return;
    }

    const existingUser = await findUserByUsernameInsensitive(cleanUsername);
    if (existingUser) {
      res.status(409).json({
        sucesso: false,
        erro: 'Este nome de usuário já está em uso. Escolha outro.'
      });
      return;
    }

    // O primeiro usuário cadastrado sem seed automático assume o papel de administrador
    const existingUsersCount = await countUsers();
    const assignedRole = existingUsersCount === 0 ? 'admin' : 'operador';

    const salt = generateSalt();
    const passwordHash = hashPassword(password, salt);
    const now = new Date().toISOString();

    const newUser = await createUser({
      username: cleanUsername,
      password_hash: passwordHash,
      salt,
      role: assignedRole,
      created_at: now,
      last_login: now
    });

    const token = createSession({
      id: newUser.id,
      username: newUser.username,
      role: newUser.role
    });

    setSessionCookie(req, res, token);

    await insertSystemEvent({
      timestamp: now,
      tipo: 'AUTH',
      mensagem: 'NOVO_CADASTRO',
      detalhe: `Novo usuário cadastrado: ${newUser.username} (perfil: ${newUser.role})`
    });

    const publicCreds = getPublicSupabaseCredentials();
    const supabaseSession = await mintSupabaseAuthSession(newUser.username, newUser.role);

    res.status(201).json({
      sucesso: true,
      mensagem: 'Conta criada com sucesso!',
      usuario: {
        id: newUser.id,
        username: newUser.username,
        role: newUser.role
      },
      token,
      supabaseConfig: {
        url: publicCreds.supabaseUrl,
        anonKey: publicCreds.supabaseAnonKey,
        realtimeEnabled: Boolean(publicCreds.supabaseUrl && publicCreds.supabaseAnonKey)
      },
      supabaseSession
    });
  } catch (err: any) {
    res.status(500).json({
      sucesso: false,
      erro: `Erro interno ao salvar novo usuário: ${err.message}`
    });
  }
});

/**
 * POST /api/recuperar-conta — Redefinição de senha validada exclusivamente por MASTER_RECOVERY_KEY do servidor
 */
apiRouter.post('/recuperar-conta', async (req: Request, res: Response): Promise<void> => {
  try {
    if (!config.masterRecoveryKey) {
      res.status(503).json({
        sucesso: false,
        erro: 'Recuperação via chave mestra desabilitada. Configure MASTER_RECOVERY_KEY nas variáveis de ambiente do servidor.'
      });
      return;
    }

    const clientIp = req.ip || req.socket.remoteAddress || 'unknown_ip';
    const rateLimitKey = `recover_${clientIp}`;
    const rateCheck = checkLoginRateLimit(rateLimitKey);
    if (!rateCheck.allowed) {
      res.status(429).json({
        sucesso: false,
        erro: `Muitas tentativas inválidas de recuperação. Aguarde ${rateCheck.waitMinutes} minuto(s).`
      });
      return;
    }

    const { username, recoveryKey, newPassword, confirmPassword } = req.body || {};
    const suppliedKey = typeof recoveryKey === 'string' ? recoveryKey.trim() : '';

    if (!username || typeof username !== 'string' || !username.trim()) {
      res.status(400).json({ sucesso: false, erro: 'Informe o nome de usuário que deseja recuperar.' });
      return;
    }

    const cleanUsername = username.trim();

    if (!suppliedKey) {
      res.status(400).json({ sucesso: false, erro: 'Informe a Chave Mestra de Recuperação do servidor.' });
      return;
    }

    if (!safeCompareSecret(suppliedKey, config.masterRecoveryKey)) {
      const attempt = recordFailedLogin(rateLimitKey);
      await insertSystemEvent({
        timestamp: new Date().toISOString(),
        tipo: 'SEGURANCA',
        mensagem: 'FALHA_RECUPERACAO',
        detalhe: `Tentativa inválida de recuperação para o usuário: ${cleanUsername}`
      });
      res.status(401).json({
        sucesso: false,
        erro: attempt.blocked
          ? 'Chave incorreta. Limite excedido! Bloqueado por 5 minutos.'
          : `Chave Mestra de Recuperação inválida. Tentativas restantes: ${attempt.remainingAttempts}`
      });
      return;
    }

    resetLoginAttempts(rateLimitKey);

    if (!newPassword || typeof newPassword !== 'string' || newPassword.length < 6) {
      res.status(400).json({ sucesso: false, erro: 'A nova senha deve conter no mínimo 6 caracteres.' });
      return;
    }

    if (confirmPassword !== undefined && newPassword !== confirmPassword) {
      res.status(400).json({ sucesso: false, erro: 'A confirmação de senha não confere com a nova senha digitada.' });
      return;
    }

    const user = await findUserByUsernameInsensitive(cleanUsername);
    if (!user) {
      res.status(404).json({
        sucesso: false,
        erro: `Usuário '${cleanUsername}' não encontrado no banco de dados.`
      });
      return;
    }

    const salt = generateSalt();
    const passwordHash = hashPassword(newPassword, salt);
    const now = new Date().toISOString();

    await updateUserPassword(user.id, passwordHash, salt, now);

    await insertSystemEvent({
      timestamp: now,
      tipo: 'AUTH',
      mensagem: 'SENHA_REDEFINIDA',
      detalhe: `Senha do usuário ${user.username} redefinida via Chave Mestra de Recuperação`
    });

    const token = createSession({
      id: user.id,
      username: user.username,
      role: user.role
    });

    setSessionCookie(req, res, token);

    const publicCreds = getPublicSupabaseCredentials();
    const supabaseSession = await mintSupabaseAuthSession(user.username, user.role);

    res.json({
      sucesso: true,
      mensagem: 'Senha redefinida com sucesso! Você já está autenticado.',
      usuario: {
        id: user.id,
        username: user.username,
        role: user.role
      },
      token,
      supabaseConfig: {
        url: publicCreds.supabaseUrl,
        anonKey: publicCreds.supabaseAnonKey,
        realtimeEnabled: Boolean(publicCreds.supabaseUrl && publicCreds.supabaseAnonKey)
      },
      supabaseSession
    });
  } catch (err: any) {
    res.status(500).json({
      sucesso: false,
      erro: `Erro ao recuperar conta: ${err.message}`
    });
  }
});

/**
 * POST /api/logout — Encerramento da sessão
 */
apiRouter.post('/logout', (req: Request, res: Response) => {
  const tokens = extractCandidateSessionTokens({
    authorizationHeader: req.headers.authorization,
    cookieToken: req.cookies?.sgh_session,
    rawCookieHeader: req.headers.cookie
  });

  for (const token of tokens) {
    destroySession(token);
  }

  clearSessionCookie(req, res);

  res.json({
    sucesso: true,
    mensagem: 'Sessão encerrada com sucesso.'
  });
});

/**
 * OPTIONS /api/telemetria/leitura — Suporte preflight para ESP32 HTTP POST
 */
apiRouter.options('/telemetria/leitura', (_req: Request, res: Response) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Device-Token');
  res.sendStatus(204);
});

/**
 * POST /api/telemetria/leitura — Ingestão Wi-Fi autenticada via token do ESP32
 */
apiRouter.post('/telemetria/leitura', async (req: Request, res: Response): Promise<void> => {
  try {
    const headerToken = typeof req.headers['x-device-token'] === 'string'
      ? req.headers['x-device-token']
      : '';
    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const suppliedDeviceToken = (headerToken || bearerToken).trim();

    const isTokenAuthorized = await verifyDeviceIngestToken(suppliedDeviceToken);
    if (!isTokenAuthorized) {
      res.status(401).json({
        sucesso: false,
        erro: 'Token de dispositivo ausente, inválido ou não configurado (X-Device-Token).'
      });
      return;
    }

    const result = await telemetryService.ingestWifiPayload(req.body);
    if (!result.sucesso) {
      res.status(400).json({
        sucesso: false,
        erro: result.erro || 'Dados de telemetria Wi-Fi inválidos.'
      });
      return;
    }

    res.status(201).json({
      sucesso: true,
      mensagem: 'Telemetria Wi-Fi gravada no Supabase com sucesso.',
      dados: {
        device_id: result.dispositivo?.device_id,
        vazao_lmin: result.vazao_lmin,
        litros_acumulados: result.litros_acumulados,
        custo_acumulado: result.custo_acumulado,
        ultima_comunicacao_em: result.timestamp,
        conectado: true
      }
    });
  } catch (err: any) {
    res.status(500).json({
      sucesso: false,
      erro: `Erro ao gravar telemetria Wi-Fi: ${err.message}`
    });
  }
});

// ==============================================================================
// ENDPOINTS PROTEGIDOS (EXIGEM AUTENTICAÇÃO)
// ==============================================================================
apiRouter.use(requireAuth);

/**
 * GET /api/config/public — Credenciais públicas para Supabase Realtime no navegador (nunca expõe service_role)
 */
apiRouter.get('/config/public', (_req: Request, res: Response) => {
  const { supabaseUrl, supabaseAnonKey } = getPublicSupabaseCredentials();
  res.json({
    sucesso: true,
    dados: {
      supabaseUrl,
      supabaseAnonKey,
      realtimeEnabled: Boolean(supabaseUrl && supabaseAnonKey)
    }
  });
});

/**
 * GET /api/status — Estado em tempo real da telemetria Wi-Fi, dispositivo ESP32 e sincronização Supabase
 */
apiRouter.get('/status', async (req: Request, res: Response) => {
  try {
    const [summary, activeAlertsCount, todayLiters] = await Promise.all([
      telemetryService.getLiveSummary(),
      getActiveAlertsCount(),
      getTodayLitersSum(new Date().toISOString().slice(0, 10))
    ]);

    const todayM3 = litersToCubicMeters(todayLiters);
    const todayCost = calculateCost(todayM3, summary.tarifa_aplicada_m3);

    let statusBadge = 'Normal';
    if (summary.sensor_saude === 'desconectado') {
      statusBadge = 'Desconectado';
    } else if (activeAlertsCount > 0) {
      statusBadge = 'Atenção';
    } else if (summary.ultimo_fluxo_lmin > 25) {
      statusBadge = 'Fluxo Elevado';
    }

    res.json({
      sucesso: true,
      dados: {
        vazao_lmin: summary.ultimo_fluxo_lmin,
        consumo_total_litros: summary.consumo_total_litros,
        consumo_total_m3: litersToCubicMeters(summary.consumo_total_litros),
        custo_total_reais: summary.custo_total_reais,
        consumo_hoje_litros: Number(todayLiters.toFixed(2)),
        consumo_hoje_m3: todayM3,
        custo_hoje_reais: todayCost,
        tarifa_aplicada_m3: summary.tarifa_aplicada_m3,
        conexao_wifi: summary.status_conexao,
        esp32_conectado: summary.conectado,
        device_id: summary.dispositivo?.device_id || null,
        dispositivo_nome: summary.dispositivo?.nome || null,
        ssid_wifi: summary.dispositivo?.ssid_wifi || null,
        rssi_dbm: summary.dispositivo?.rssi_dbm ?? null,
        ip_local: summary.dispositivo?.ip_local || null,
        firmware_versao: summary.dispositivo?.firmware_versao || null,
        ultima_leitura: summary.ultima_comunicacao_em,
        ultima_comunicacao_em: summary.ultima_comunicacao_em,
        ultima_sincronizacao_em: summary.ultima_sincronizacao_em,
        supabase_sincronizado: summary.supabase_sincronizado,
        sensor_saude: summary.sensor_saude,
        status_badge: statusBadge,
        alertas_ativos_count: activeAlertsCount,
        usuario_conectado: req.user?.username,
        usuario_role: req.user?.role,
        dispositivos_count: summary.dispositivos.length,
        dispositivos: summary.dispositivos
      }
    });
  } catch (err: any) {
    res.status(500).json({
      sucesso: false,
      erro: `Erro ao consultar status no Supabase: ${err.message}`
    });
  }
});

/**
 * GET /api/dispositivos — Lista dispositivos ESP32 Wi-Fi registrados no Supabase
 */
apiRouter.get('/dispositivos', async (_req: Request, res: Response) => {
  try {
    const [summary, storedTokenHash] = await Promise.all([
      telemetryService.getLiveSummary(),
      getConfigValue('device_ingest_token_hash')
    ]);

    res.json({
      sucesso: true,
      dados: summary.dispositivos,
      ultima_sincronizacao_em: summary.ultima_sincronizacao_em,
      token_configurado: Boolean(storedTokenHash || config.deviceIngestToken)
    });
  } catch (err: any) {
    res.status(500).json({
      sucesso: false,
      erro: `Erro ao listar dispositivos ESP32: ${err.message}`
    });
  }
});

/**
 * PATCH /api/dispositivos/:id — Renomeia um dispositivo ESP32 cadastrado
 */
apiRouter.patch('/dispositivos/:id', async (req: Request, res: Response): Promise<void> => {
  try {
    const id = parseInt(req.params.id, 10);
    const nome = typeof req.body?.nome === 'string' ? req.body.nome.trim() : '';

    if (Number.isNaN(id) || id <= 0) {
      res.status(400).json({ sucesso: false, erro: 'ID de dispositivo inválido.' });
      return;
    }

    if (nome.length < 2 || nome.length > 80) {
      res.status(400).json({ sucesso: false, erro: 'O nome do dispositivo deve ter entre 2 e 80 caracteres.' });
      return;
    }

    const updated = await updateDispositivoNome(id, nome);
    if (!updated) {
      res.status(404).json({ sucesso: false, erro: 'Dispositivo não encontrado.' });
      return;
    }

    await insertSystemEvent({
      timestamp: new Date().toISOString(),
      tipo: 'DISPOSITIVO',
      mensagem: 'DISPOSITIVO_RENOMEADO',
      detalhe: `Dispositivo ${updated.device_id} renomeado para "${updated.nome}" por ${req.user?.username}`,
      dispositivo_id: updated.id
    });

    res.json({
      sucesso: true,
      mensagem: 'Nome do dispositivo atualizado com sucesso.',
      dados: updated
    });
  } catch (err: any) {
    res.status(500).json({
      sucesso: false,
      erro: `Erro ao atualizar dispositivo: ${err.message}`
    });
  }
});

/**
 * DELETE /api/dispositivos/:id — Remove um dispositivo ESP32 cadastrado (somente administrador)
 */
apiRouter.delete('/dispositivos/:id', async (req: Request, res: Response): Promise<void> => {
  try {
    if (req.user?.role !== 'admin') {
      res.status(403).json({ sucesso: false, erro: 'Apenas administradores podem remover dispositivos.' });
      return;
    }

    const id = parseInt(req.params.id, 10);
    if (Number.isNaN(id) || id <= 0) {
      res.status(400).json({ sucesso: false, erro: 'ID de dispositivo inválido.' });
      return;
    }

    await deleteDispositivo(id);
    await insertSystemEvent({
      timestamp: new Date().toISOString(),
      tipo: 'DISPOSITIVO',
      mensagem: 'DISPOSITIVO_REMOVIDO',
      detalhe: `Dispositivo ID ${id} removido por ${req.user?.username}`
    });

    res.json({
      sucesso: true,
      mensagem: 'Dispositivo removido com sucesso.'
    });
  } catch (err: any) {
    res.status(500).json({
      sucesso: false,
      erro: `Erro ao remover dispositivo: ${err.message}`
    });
  }
});

/**
 * POST /api/dispositivos/token — Gera/rotaciona token de autenticação Wi-Fi para o firmware do ESP32 (somente admin)
 */
apiRouter.post('/dispositivos/token', async (req: Request, res: Response): Promise<void> => {
  try {
    if (req.user?.role !== 'admin') {
      res.status(403).json({
        sucesso: false,
        erro: 'Apenas administradores podem gerar ou rotacionar o token dos dispositivos ESP32.'
      });
      return;
    }

    const token = await rotateDeviceIngestToken();
    await insertSystemEvent({
      timestamp: new Date().toISOString(),
      tipo: 'SEGURANCA',
      mensagem: 'TOKEN_DISPOSITIVO_ROTACIONADO',
      detalhe: `Novo token de ingestão Wi-Fi gerado por ${req.user?.username}`
    });

    res.json({
      sucesso: true,
      token,
      mensagem: 'Novo token de dispositivo gerado com sucesso. Copie-o agora para o config.h do ESP32.'
    });
  } catch (err: any) {
    res.status(500).json({
      sucesso: false,
      erro: `Erro ao rotacionar token do dispositivo: ${err.message}`
    });
  }
});

/**
 * GET /api/historico — Consulta leituras históricas com filtros e paginação
 */
apiRouter.get('/historico', async (req: Request, res: Response) => {
  try {
    const page = Math.max(1, parseInt((req.query.page as string) || '1', 10));
    const limit = Math.min(100, Math.max(5, parseInt((req.query.limit as string) || '20', 10)));
    const periodo = (req.query.periodo as string) || 'hoje';

    const { itens: rows, totalRegistros: totalRows } = await getLeiturasPaginated({
      page,
      limit,
      periodo
    });

    const itens = rows.map((r) => ({
      id: r.id,
      timestamp: r.timestamp,
      vazao_lmin: r.vazao_lmin,
      litros_incrementais: Number(Number(r.litros_incrementais).toFixed(3)),
      m3_incrementais: litersToCubicMeters(Number(r.litros_incrementais)),
      litros_acumulados: Number(Number(r.litros_acumulados).toFixed(2)),
      m3_acumulados: litersToCubicMeters(Number(r.litros_acumulados)),
      custo_estimado: Number(Number(r.custo_acumulado).toFixed(2)),
      status: r.status,
      origem: r.origem,
      dispositivo_id: r.dispositivo_id ?? null
    }));

    res.json({
      sucesso: true,
      dados: {
        itens,
        paginacao: {
          paginaAtual: page,
          totalPaginas: Math.ceil(totalRows / limit) || 1,
          totalRegistros: totalRows,
          limitePorPagina: limit
        }
      }
    });
  } catch (err: any) {
    res.status(500).json({
      sucesso: false,
      erro: `Erro ao consultar histórico: ${err.message}`
    });
  }
});

/**
 * GET /api/alertas — Consulta alertas ativos e histórico de incidentes
 */
apiRouter.get('/alertas', async (_req: Request, res: Response) => {
  try {
    const [alertasAtivos, historicoAlertas] = await Promise.all([
      getActiveAlerts(),
      getAlertHistory(50)
    ]);

    res.json({
      sucesso: true,
      dados: {
        ativos: alertasAtivos,
        historico: historicoAlertas
      }
    });
  } catch (err: any) {
    res.status(500).json({
      sucesso: false,
      erro: `Erro ao consultar alertas: ${err.message}`
    });
  }
});

/**
 * POST /api/alertas/:id/reconhecer — Atualiza o estado de um alerta
 */
apiRouter.post('/alertas/:id/reconhecer', async (req: Request, res: Response): Promise<void> => {
  try {
    const id = parseInt(req.params.id, 10);
    const { acao } = req.body || {};

    if (Number.isNaN(id) || id <= 0) {
      res.status(400).json({ sucesso: false, erro: 'ID de alerta inválido.' });
      return;
    }

    const novoStatus = acao === 'resolvido' ? 'resolvido' : 'reconhecido';
    const nowIso = new Date().toISOString();

    await updateAlertStatus(id, novoStatus, novoStatus === 'resolvido' ? nowIso : null);

    res.json({
      sucesso: true,
      mensagem: `Alerta marcado como ${novoStatus}.`
    });
  } catch (err: any) {
    res.status(500).json({
      sucesso: false,
      erro: `Erro ao atualizar alerta: ${err.message}`
    });
  }
});

/**
 * POST /api/alertas/limpar-todos — Resolve ou exclui alertas
 */
apiRouter.post('/alertas/limpar-todos', async (req: Request, res: Response): Promise<void> => {
  try {
    const { excluir } = req.body || {};
    const nowIso = new Date().toISOString();

    if (excluir) {
      await deleteAllAlerts();
    } else {
      await resolveAllActiveAlerts(nowIso);
    }

    res.json({
      sucesso: true,
      mensagem: excluir
        ? 'Todos os alertas foram excluídos do histórico.'
        : 'Todos os alertas ativos foram marcados como resolvidos.'
    });
  } catch (err: any) {
    res.status(500).json({
      sucesso: false,
      erro: `Erro ao limpar alertas: ${err.message}`
    });
  }
});

/**
 * GET /api/configuracoes — Consulta parâmetros do sistema
 */
apiRouter.get('/configuracoes', async (_req: Request, res: Response) => {
  try {
    const rows = await getAllConfigs();
    const configs: Record<string, string> = {};
    for (const row of rows) {
      configs[row.chave] = row.valor;
    }

    res.json({
      sucesso: true,
      dados: configs
    });
  } catch (err: any) {
    res.status(500).json({
      sucesso: false,
      erro: `Erro ao consultar configurações: ${err.message}`
    });
  }
});

/**
 * PUT /api/configuracoes — Atualiza tarifa, calibração e parâmetros Wi-Fi/monitoramento
 */
apiRouter.put('/configuracoes', async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      tarifa_m3,
      tipo_cobranca,
      fator_calibracao,
      vazao_maxima_lmin,
      tempo_fluxo_continuo_min,
      horario_inativo_inicio,
      horario_inativo_fim,
      intervalo_leitura_ms,
      device_offline_timeout_sec
    } = req.body || {};

    if (tarifa_m3 !== undefined && (!Number.isFinite(Number(tarifa_m3)) || Number(tarifa_m3) < 0)) {
      res.status(400).json({ sucesso: false, erro: 'Tarifa em R$/m³ deve ser um número não-negativo.' });
      return;
    }

    if (tipo_cobranca !== undefined && !['m3', 'litro'].includes(String(tipo_cobranca))) {
      res.status(400).json({ sucesso: false, erro: 'Tipo de cobrança inválido. Utilize "m3" ou "litro".' });
      return;
    }

    if (fator_calibracao !== undefined && (!Number.isFinite(Number(fator_calibracao)) || Number(fator_calibracao) <= 0)) {
      res.status(400).json({ sucesso: false, erro: 'Fator de calibração deve ser maior que zero.' });
      return;
    }

    if (vazao_maxima_lmin !== undefined && (!Number.isFinite(Number(vazao_maxima_lmin)) || Number(vazao_maxima_lmin) <= 0)) {
      res.status(400).json({ sucesso: false, erro: 'Vazão máxima deve ser maior que zero.' });
      return;
    }

    if (
      tempo_fluxo_continuo_min !== undefined &&
      (!Number.isFinite(Number(tempo_fluxo_continuo_min)) ||
        Number(tempo_fluxo_continuo_min) < 1 ||
        Number(tempo_fluxo_continuo_min) > 1440)
    ) {
      res.status(400).json({
        sucesso: false,
        erro: 'Tempo de fluxo contínuo deve ficar entre 1 e 1440 minutos.'
      });
      return;
    }

    const hhmmRegex = /^([01]\d|2[0-3]):[0-5]\d$/;
    if (horario_inativo_inicio !== undefined && !hhmmRegex.test(String(horario_inativo_inicio))) {
      res.status(400).json({ sucesso: false, erro: 'Horário inicial inválido. Utilize o formato HH:MM.' });
      return;
    }
    if (horario_inativo_fim !== undefined && !hhmmRegex.test(String(horario_inativo_fim))) {
      res.status(400).json({ sucesso: false, erro: 'Horário final inválido. Utilize o formato HH:MM.' });
      return;
    }

    if (
      intervalo_leitura_ms !== undefined &&
      (!Number.isFinite(Number(intervalo_leitura_ms)) ||
        Number(intervalo_leitura_ms) < 1000 ||
        Number(intervalo_leitura_ms) > 300000)
    ) {
      res.status(400).json({
        sucesso: false,
        erro: 'Intervalo de sincronização deve ficar entre 1000 e 300000 ms.'
      });
      return;
    }

    if (
      device_offline_timeout_sec !== undefined &&
      (!Number.isFinite(Number(device_offline_timeout_sec)) ||
        Number(device_offline_timeout_sec) < 5 ||
        Number(device_offline_timeout_sec) > 3600)
    ) {
      res.status(400).json({
        sucesso: false,
        erro: 'Timeout offline do ESP32 deve ficar entre 5 e 3600 segundos.'
      });
      return;
    }

    const updates: Record<string, string> = {};
    if (tarifa_m3 !== undefined) {
      updates['tarifa_m3'] = String(Number(tarifa_m3));
      updates['tarifa_litro'] = (Number(tarifa_m3) / 1000).toFixed(5);
    }
    if (tipo_cobranca !== undefined) updates['tipo_cobranca'] = String(tipo_cobranca);
    if (fator_calibracao !== undefined) updates['fator_calibracao'] = String(Number(fator_calibracao));
    if (vazao_maxima_lmin !== undefined) updates['vazao_maxima_lmin'] = String(Number(vazao_maxima_lmin));
    if (tempo_fluxo_continuo_min !== undefined) {
      updates['tempo_fluxo_continuo_min'] = String(Math.round(Number(tempo_fluxo_continuo_min)));
    }
    if (horario_inativo_inicio !== undefined) updates['horario_inativo_inicio'] = String(horario_inativo_inicio);
    if (horario_inativo_fim !== undefined) updates['horario_inativo_fim'] = String(horario_inativo_fim);
    if (intervalo_leitura_ms !== undefined) {
      updates['intervalo_leitura_ms'] = String(Math.round(Number(intervalo_leitura_ms)));
    }
    if (device_offline_timeout_sec !== undefined) {
      updates['device_offline_timeout_sec'] = String(Math.round(Number(device_offline_timeout_sec)));
    }

    if (Object.keys(updates).length === 0) {
      res.status(400).json({ sucesso: false, erro: 'Nenhum parâmetro válido informado para atualização.' });
      return;
    }

    const now = new Date().toISOString();
    await updateConfigValues(updates, now);

    await insertSystemEvent({
      timestamp: now,
      tipo: 'CONFIG',
      mensagem: 'PARAMETROS_ATUALIZADOS',
      detalhe: `Configurações atualizadas pelo usuário ${req.user?.username}`
    });

    res.json({
      sucesso: true,
      mensagem: 'Configurações atualizadas com sucesso.',
      dados: updates
    });
  } catch (err: any) {
    res.status(500).json({
      sucesso: false,
      erro: `Erro ao atualizar configurações: ${err.message}`
    });
  }
});

/**
 * POST /api/backup — Exporta snapshot lógico dos dados no Supabase
 */
apiRouter.post('/backup', async (_req: Request, res: Response) => {
  try {
    const snapshot = await createBackup();
    res.json({
      sucesso: true,
      mensagem: 'Backup dos dados no Supabase gerado com sucesso.',
      caminho: snapshot.nomeArquivo,
      snapshot
    });
  } catch (err: any) {
    res.status(500).json({
      sucesso: false,
      erro: `Erro ao gerar backup: ${err.message}`
    });
  }
});
