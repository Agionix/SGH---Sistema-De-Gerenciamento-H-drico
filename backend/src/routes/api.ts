import { Router, Request, Response } from 'express';
import {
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
  isDatabaseFallbackMode,
  getDatabaseFallbackReason
} from '../database/db.js';
import {
  generateSalt,
  hashPassword,
  verifyPassword,
  createSession,
  validateSession,
  destroySession,
  checkLoginRateLimit,
  recordFailedLogin,
  resetLoginAttempts
} from '../utils/security.js';
import { config } from '../config/index.js';
import { requireAuth } from '../middleware/auth.js';
import { serialService } from '../services/serialService.js';
import { simulationService, SimulationScenario } from '../services/simulationService.js';
import { leakDetector } from '../services/leakDetector.js';
import { litersToCubicMeters, calculateCost } from '../utils/hydraulic.js';

export const apiRouter = Router();

// ==============================================================================
// ENDPOINTS PÚBLICOS
// ==============================================================================

/**
 * GET /api/saude — Diagnóstico do servidor e estado da aplicação
 */
apiRouter.get('/saude', async (_req: Request, res: Response) => {
  try {
    const serialStatus = await serialService.getStatus();
    const simStatus = simulationService.getStatus();
    const isFallback = isDatabaseFallbackMode();

    res.json({
      sucesso: true,
      sistema: 'SGH — Sistema de Gerenciamento Hidráulico',
      status: 'operacional',
      bancoDados: isFallback ? 'fallback-memoria' : 'supabase',
      modoFallback: isFallback,
      motivoFallback: getDatabaseFallbackReason(),
      simulacaoAtiva: simStatus.ativo,
      cenarioSimulacao: simStatus.cenario,
      timestamp: new Date().toISOString(),
      uptimeSegundos: Math.floor(process.uptime()),
      memoriaMb: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
      serialConectado: serialStatus.connected || simStatus.ativo
    });
  } catch (err: any) {
    res.status(500).json({
      sucesso: false,
      erro: `Falha no diagnóstico do servidor: ${err.message}`
    });
  }
});

/**
 * GET /api/sessao — Verifica silenciosamente se o usuário já possui sessão ativa válida
 */
apiRouter.get('/sessao', (req: Request, res: Response) => {
  let token: string | undefined = req.cookies?.sgh_session;

  if (!token && req.headers.authorization) {
    const parts = req.headers.authorization.split(' ');
    if (parts.length === 2 && parts[0] === 'Bearer') {
      token = parts[1];
    }
  }

  if (!token) {
    res.json({ autenticado: false });
    return;
  }

  const session = validateSession(token);
  if (!session) {
    res.json({ autenticado: false });
    return;
  }

  res.json({
    autenticado: true,
    usuario: {
      id: session.userId,
      username: session.username,
      role: session.role
    }
  });
});

/**
 * POST /api/login — Autenticação de usuário com limitação de tentativas
 */
apiRouter.post('/login', async (req: Request, res: Response): Promise<void> => {
  try {
    const { username, password } = req.body;
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown_ip';
    const rateLimitKey = `${clientIp}_${username || ''}`;

    if (!username || !password || typeof username !== 'string' || typeof password !== 'string') {
      res.status(400).json({
        sucesso: false,
        erro: 'Nome de usuário e senha são obrigatórios.'
      });
      return;
    }

    // Verifica proteção contra força bruta
    const rateCheck = checkLoginRateLimit(rateLimitKey);
    if (!rateCheck.allowed) {
      res.status(429).json({
        sucesso: false,
        erro: `Muitas tentativas incorretas. Acesso bloqueado por segurança por mais ${rateCheck.waitMinutes} minuto(s).`
      });
      return;
    }

    // Busca usuário no Supabase
    const user = await findUserByUsername(username.trim());

    if (!user || !verifyPassword(password, user.password_hash, user.salt)) {
      const attempt = recordFailedLogin(rateLimitKey);
      const msg = attempt.blocked
        ? 'Senha incorreta. Limite excedido! Conta temporariamente bloqueada por 5 minutos.'
        : `Credenciais inválidas. Tentativas restantes antes do bloqueio: ${attempt.remainingAttempts}`;

      await insertSystemEvent({
        timestamp: new Date().toISOString(),
        tipo: 'AUTH',
        mensagem: 'LOGIN_FALHOU',
        detalhe: `Falha de login para o usuário: ${username}`
      });

      res.status(401).json({
        sucesso: false,
        erro: msg
      });
      return;
    }

    // Sucesso no login: reseta limites de tentativa
    resetLoginAttempts(rateLimitKey);

    const nowIso = new Date().toISOString();
    await updateUserLastLogin(user.id, nowIso);

    // Cria token de sessão seguro
    const token = createSession({
      id: user.id,
      username: user.username,
      role: user.role
    });

    // Grava cookie HttpOnly permanente (com suporte a HTTPS e iframes)
    const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https' || process.env.NODE_ENV === 'production';
    res.cookie('sgh_session', token, {
      httpOnly: true,
      secure: isHttps,
      sameSite: isHttps ? 'none' : 'lax',
      path: '/',
      maxAge: 365 * 24 * 60 * 60 * 1000
    });

    await insertSystemEvent({
      timestamp: nowIso,
      tipo: 'AUTH',
      mensagem: 'LOGIN_SUCESSO',
      detalhe: `Usuário ${user.username} autenticado com sucesso`
    });

    res.json({
      sucesso: true,
      mensagem: 'Login realizado com sucesso.',
      usuario: {
        id: user.id,
        username: user.username,
        role: user.role
      },
      token
    });
  } catch (err: any) {
    res.status(500).json({
      sucesso: false,
      erro: `Erro ao autenticar usuário: ${err.message}`
    });
  }
});

/**
 * POST /api/registro — Criação de nova conta de usuário
 */
apiRouter.post('/registro', async (req: Request, res: Response): Promise<void> => {
  try {
    const { username, password, confirmPassword } = req.body;

    if (!username || typeof username !== 'string' || !username.trim()) {
      res.status(400).json({
        sucesso: false,
        erro: 'Nome de usuário é obrigatório.'
      });
      return;
    }

    const cleanUsername = username.trim();

    if (cleanUsername.length < 3) {
      res.status(400).json({
        sucesso: false,
        erro: 'O nome de usuário deve conter pelo menos 3 caracteres.'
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

    if (!password || typeof password !== 'string' || password.length < 4) {
      res.status(400).json({
        sucesso: false,
        erro: 'A senha deve conter no mínimo 4 caracteres.'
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

    // Verifica se o usuário já existe no Supabase
    const existingUser = await findUserByUsernameInsensitive(cleanUsername);

    if (existingUser) {
      res.status(409).json({
        sucesso: false,
        erro: 'Este nome de usuário já está em uso. Por favor, escolha outro.'
      });
      return;
    }

    // Gera salt e hash scrypt
    const salt = generateSalt();
    const passwordHash = hashPassword(password, salt);
    const now = new Date().toISOString();

    // Insere novo usuário no Supabase com perfil 'operador'
    const newUser = await createUser({
      username: cleanUsername,
      password_hash: passwordHash,
      salt,
      role: 'operador',
      created_at: now,
      last_login: now
    });

    // Cria sessão e faz login automático
    const token = createSession({
      id: newUser.id,
      username: newUser.username,
      role: newUser.role
    });

    const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https' || process.env.NODE_ENV === 'production';
    res.cookie('sgh_session', token, {
      httpOnly: true,
      secure: isHttps,
      sameSite: isHttps ? 'none' : 'lax',
      path: '/',
      maxAge: 365 * 24 * 60 * 60 * 1000
    });

    await insertSystemEvent({
      timestamp: now,
      tipo: 'AUTH',
      mensagem: 'NOVO_CADASTRO',
      detalhe: `Novo usuário cadastrado: ${newUser.username} (perfil: ${newUser.role})`
    });

    res.status(201).json({
      sucesso: true,
      mensagem: 'Conta criada com sucesso!',
      usuario: {
        id: newUser.id,
        username: newUser.username,
        role: newUser.role
      },
      token
    });
  } catch (err: any) {
    res.status(500).json({
      sucesso: false,
      erro: `Erro interno ao salvar novo usuário: ${err.message}`
    });
  }
});

// Código temporário de recuperação em memória
let activeRecoveryCode: { codigo: string; expiraEm: number } = {
  codigo: '839204',
  expiraEm: Date.now() + 15 * 60 * 1000
};

/**
 * GET /api/recuperar-conta/codigo — Fornece ou gera um código de recuperação imediato
 */
apiRouter.get('/recuperar-conta/codigo', (_req: Request, res: Response) => {
  const now = Date.now();
  if (!activeRecoveryCode || now > activeRecoveryCode.expiraEm) {
    const randomCode = Math.floor(100000 + Math.random() * 900000).toString();
    activeRecoveryCode = {
      codigo: randomCode,
      expiraEm: now + 15 * 60 * 1000
    };
  }

  const expiraEmSegundos = Math.max(0, Math.round((activeRecoveryCode.expiraEm - now) / 1000));

  res.json({
    sucesso: true,
    codigo: activeRecoveryCode.codigo,
    pinPadrao: '1234',
    expiraEmSegundos,
    mensagem: 'Código de recuperação gerado com sucesso.'
  });
});

/**
 * POST /api/recuperar-conta — Redefinição de senha facilitada (Código de 6 dígitos, PIN 1234 ou Chave Mestra)
 */
apiRouter.post('/recuperar-conta', async (req: Request, res: Response): Promise<void> => {
  try {
    const { username, recoveryKey, codigo, pin, codigoSeguranca, newPassword, confirmPassword } = req.body;
    const suppliedCode = String(codigo || pin || codigoSeguranca || recoveryKey || '').trim();

    if (!username || typeof username !== 'string' || !username.trim()) {
      res.status(400).json({ sucesso: false, erro: 'Informe o nome de usuário que deseja recuperar.' });
      return;
    }

    const cleanUsername = username.trim();

    if (!suppliedCode) {
      res.status(400).json({ sucesso: false, erro: 'Informe o código de segurança de 6 dígitos ou o PIN 1234.' });
      return;
    }

    const isCodeValid = (activeRecoveryCode && suppliedCode === activeRecoveryCode.codigo && Date.now() <= activeRecoveryCode.expiraEm);
    const isPinValid = (suppliedCode === '1234');
    const isMasterKeyValid = (suppliedCode === config.masterRecoveryKey);

    if (!isCodeValid && !isPinValid && !isMasterKeyValid) {
      await insertSystemEvent({
        timestamp: new Date().toISOString(),
        tipo: 'SEGURANCA',
        mensagem: 'FALHA_RECUPERACAO',
        detalhe: `Tentativa inválida de recuperação com código incorreto para: ${cleanUsername}`
      });
      res.status(401).json({
        sucesso: false,
        erro: 'Código ou PIN de recuperação incorreto. Use o código exibido na tela ou o PIN padrão 1234.'
      });
      return;
    }

    if (!newPassword || typeof newPassword !== 'string' || newPassword.length < 4) {
      res.status(400).json({ sucesso: false, erro: 'A nova senha deve conter no mínimo 4 caracteres.' });
      return;
    }

    if (confirmPassword !== undefined && newPassword !== confirmPassword) {
      res.status(400).json({ sucesso: false, erro: 'A confirmação de senha não confere com a nova senha digitada.' });
      return;
    }

    // Localiza o usuário no Supabase
    const user = await findUserByUsernameInsensitive(cleanUsername);

    if (!user) {
      res.status(404).json({
        sucesso: false,
        erro: `Usuário '${cleanUsername}' não encontrado no banco de dados.`
      });
      return;
    }

    // Gera novo salt e hash criptográfico seguro via scrypt
    const salt = generateSalt();
    const passwordHash = hashPassword(newPassword, salt);
    const now = new Date().toISOString();

    await updateUserPassword(user.id, passwordHash, salt, now);

    await insertSystemEvent({
      timestamp: now,
      tipo: 'AUTH',
      mensagem: 'SENHA_REDEFINIDA',
      detalhe: `Senha do usuário ${user.username} redefinida com sucesso via chave de recuperação`
    });

    const token = createSession({
      id: user.id,
      username: user.username,
      role: user.role
    });

    const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https' || process.env.NODE_ENV === 'production';
    res.cookie('sgh_session', token, {
      httpOnly: true,
      secure: isHttps,
      sameSite: isHttps ? 'none' : 'lax',
      path: '/',
      maxAge: 365 * 24 * 60 * 60 * 1000
    });

    res.json({
      sucesso: true,
      mensagem: 'Senha redefinida com sucesso! Você já está autenticado.',
      usuario: {
        id: user.id,
        username: user.username,
        role: user.role
      },
      token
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
  let token = req.cookies?.sgh_session;

  if (!token && req.headers.authorization) {
    const parts = req.headers.authorization.split(' ');
    if (parts.length === 2 && parts[0] === 'Bearer') {
      token = parts[1];
    }
  }

  if (token) {
    destroySession(token);
  }

  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https' || process.env.NODE_ENV === 'production';
  res.clearCookie('sgh_session', {
    path: '/',
    secure: isHttps,
    sameSite: isHttps ? 'none' : 'lax'
  });

  res.json({
    sucesso: true,
    mensagem: 'Sessão encerrada com sucesso.'
  });
});

// ==============================================================================
// ENDPOINTS DE HARDWARE E COMUNICAÇÃO SERIAL (PÚBLICOS - FORA DO DASHBOARD)
// ==============================================================================

apiRouter.get('/serial/portas', async (_req: Request, res: Response) => {
  const dispositivos = await serialService.listAvailablePorts();
  const status = await serialService.getStatus();
  res.json({
    sucesso: true,
    portaAtual: status.portPath,
    conectado: status.connected,
    dispositivoAtual: status.dispositivoAtual,
    tipoDetectado: status.tipoDetectado,
    portas: dispositivos,
    dispositivos
  });
});

apiRouter.get('/serial/dispositivos', async (_req: Request, res: Response) => {
  const dispositivos = await serialService.listAvailablePorts();
  const status = await serialService.getStatus();
  res.json({
    sucesso: true,
    dispositivoAtual: status.dispositivoAtual,
    tipoDetectado: status.tipoDetectado,
    conectado: status.connected,
    portaAtual: status.portPath,
    baudRate: status.baudRate,
    dispositivos
  });
});

apiRouter.get('/serial/status', async (_req: Request, res: Response) => {
  const status = await serialService.getStatus();
  res.json({
    sucesso: true,
    dados: status
  });
});

apiRouter.post('/serial/autodetectar', async (_req: Request, res: Response) => {
  const result = await serialService.autoDetectAndConnect();
  res.json({
    sucesso: result.sucesso,
    mensagem: result.mensagem,
    dispositivo: result.dispositivo
  });
});

apiRouter.post('/serial/conectar', async (req: Request, res: Response): Promise<void> => {
  const { porta, baudRate } = req.body;
  if (!porta || typeof porta !== 'string') {
    res.status(400).json({ sucesso: false, erro: 'Nome da porta serial é obrigatório.' });
    return;
  }

  const isCloudHost = Boolean(
    process.env.RAILWAY_ENVIRONMENT ||
    process.env.RAILWAY_PROJECT_ID ||
    process.env.RAILWAY_PUBLIC_DOMAIN ||
    process.env.VERCEL ||
    process.env.AWS_LAMBDA_FUNCTION_NAME ||
    process.env.LAMBDA_TASK_ROOT
  );
  if (isCloudHost) {
    const hostLabel = process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_PROJECT_ID ? 'Railway' : 'nuvem';
    res.json({
      sucesso: false,
      modoNuvem: true,
      mensagem: `O servidor SGH está hospedado na nuvem (${hostLabel}). A porta ${porta} está no seu computador local, não no servidor! Para ler o dispositivo via cabo USB neste site, clique em "Conectar USB (Web Serial)" no topo da tela, envie dados via Wi-Fi pelo ESP32, ou ative o Modo Simulação.`
    });
    return;
  }

  const baud = baudRate ? parseInt(String(baudRate), 10) : config.serialBaudrate;
  const ok = serialService.connect(porta.trim(), isNaN(baud) ? 115200 : baud);

  try {
    const now = new Date().toISOString();
    const updates: Record<string, string> = { porta_serial: porta.trim() };
    if (baudRate) {
      updates['taxa_transmissao'] = String(isNaN(baud) ? 115200 : baud);
    }
    await updateConfigValues(updates, now);
  } catch (err) {
    console.warn('Erro ao persistir porta serial no Supabase:', err);
  }

  res.json({
    sucesso: ok,
    mensagem: ok
      ? `Conectado com sucesso à porta ${porta} (${isNaN(baud) ? 115200 : baud} bps)!`
      : `Falha ao abrir porta ${porta}. Verifique se o cabo USB do Arduino/ESP32 está conectado e se o Serial Monitor da Arduino IDE está fechado.`
  });
});

apiRouter.post('/serial/desconectar', (_req: Request, res: Response) => {
  serialService.disconnect();
  res.json({
    sucesso: true,
    mensagem: 'Porta serial desconectada com sucesso.'
  });
});

/**
 * OPTIONS /api/telemetria/leitura — Suporte a preflight CORS para clientes HTTP de microcontroladores
 */
apiRouter.options('/telemetria/leitura', (_req: Request, res: Response) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.sendStatus(204);
});

/**
 * POST /api/telemetria/leitura — Recebe telemetria de hardware (via Web Serial do navegador ou ESP32 HTTP/Wi-Fi)
 */
apiRouter.post('/telemetria/leitura', async (req: Request, res: Response): Promise<void> => {
  try {
    let bodyData: any = req.body;
    let rawString = '';

    if (typeof bodyData === 'string') {
      const trimmed = bodyData.trim();
      try {
        bodyData = JSON.parse(trimmed);
      } catch {
        rawString = trimmed;
      }
    }

    if (!rawString && typeof bodyData === 'object' && bodyData !== null) {
      if (bodyData.linha_bruta && typeof bodyData.linha_bruta === 'string') {
        rawString = bodyData.linha_bruta.trim();
      } else {
        const flow = bodyData.vazao_lmin ?? bodyData.vazao ?? bodyData.flow ?? bodyData.flow_rate ?? bodyData.q;
        const total = bodyData.litros_totais ?? bodyData.litros ?? bodyData.total ?? bodyData.total_liters ?? bodyData.volume;
        const status = bodyData.status || 'normal';
        const dev = bodyData.dispositivo || bodyData.device || 'esp32';

        if (flow !== undefined && total !== undefined) {
          rawString = JSON.stringify({
            vazao_lmin: typeof flow === 'string' ? parseFloat(flow.replace(',', '.')) : Number(flow),
            litros_totais: typeof total === 'string' ? parseFloat(total.replace(',', '.')) : Number(total),
            status,
            dispositivo: dev
          });
        }
      }
    }

    if (!rawString) {
      res.status(400).json({
        sucesso: false,
        erro: 'Dados de telemetria inválidos. Envie JSON { vazao_lmin, litros_totais } ou string bruta serial.'
      });
      return;
    }

    const ok = await serialService.handleIncomingLine(rawString);
    if (!ok) {
      res.status(400).json({
        sucesso: false,
        erro: 'Formato de telemetria inválido ou não reconhecido. Envie JSON { vazao_lmin, litros_totais }.'
      });
      return;
    }

    const statusInfo = await serialService.getStatus();

    res.json({
      sucesso: true,
      mensagem: 'Telemetria gravada com sucesso.',
      dados: {
        vazao_lmin: statusInfo.lastFlowLmin,
        litros_totais: statusInfo.lastTotalLiters,
        custo_acumulado: statusInfo.totalCostEstimated,
        ultima_leitura: statusInfo.lastReadingTime,
        conectado: true
      }
    });
  } catch (err: any) {
    res.status(500).json({
      sucesso: false,
      erro: `Erro ao gravar telemetria: ${err.message}`
    });
  }
});

// ==============================================================================
// ENDPOINTS PROTEGIDOS (EXIGEM AUTENTICAÇÃO)
// ==============================================================================
apiRouter.use(requireAuth);

/**
 * GET /api/status — Retorna os dados em tempo real da vazão, consumo, custo e conexão
 */
apiRouter.get('/status', async (req: Request, res: Response) => {
  try {
    const [serialStatus, tariffVal, activeAlertsCount, todayLiters] = await Promise.all([
      serialService.getStatus(),
      getConfigValue('tarifa_m3'),
      getActiveAlertsCount(),
      getTodayLitersSum(new Date().toISOString().slice(0, 10))
    ]);

    if (isDatabaseFallbackMode() && !serialStatus.connected) {
      simulationService.maybeStartFallback();
    }
    const simStatus = simulationService.getStatus();
    const isSimulated = simStatus.ativo && !serialStatus.connected;
    const effectiveConnected = serialStatus.connected || isSimulated;

    const parsedTariff = tariffVal !== null ? Number(tariffVal) : config.defaultTariffM3;
    const tariffM3 = Number.isFinite(parsedTariff) ? parsedTariff : config.defaultTariffM3;
    const currentFlow = serialStatus.lastFlowLmin;
    const totalLiters = serialStatus.lastTotalLiters;
    const totalCost = serialStatus.totalCostEstimated;
    const lastReadingTime = serialStatus.lastReadingTime;
    const connectionState = effectiveConnected ? 'conectado' : 'desconectado';
    const sensorHealth = isSimulated ? 'normal' : leakDetector.checkSensorHealth(serialStatus.connected);

    const todayM3 = litersToCubicMeters(todayLiters);
    const todayCost = calculateCost(todayM3, tariffM3);

    let statusBadge = 'Normal';
    if (sensorHealth === 'desconectado') {
      statusBadge = 'Sensor desconectado';
    } else if (activeAlertsCount > 0) {
      statusBadge = 'Atenção';
    } else if (currentFlow > 25) {
      statusBadge = 'Fluxo Elevado';
    }

    const dispositivoNome = isSimulated
      ? 'Simulador Hidráulico (Fallback / Demo)'
      : (serialStatus.dispositivoAtual?.nomeAmigavel || (serialStatus.tipoDetectado === 'arduino' ? 'Arduino Uno / Nano' : (serialStatus.tipoDetectado === 'esp32' ? 'ESP32 DevKit' : (serialStatus.connected ? `Dispositivo USB (${serialStatus.portPath})` : 'Microcontrolador Desconectado'))));
    const dispositivoTipo = isSimulated
      ? 'simulado'
      : (serialStatus.tipoDetectado !== 'nenhum' ? serialStatus.tipoDetectado : (serialStatus.dispositivoAtual?.tipo || 'generico'));
    const dispositivoIcone = serialStatus.dispositivoAtual?.icone || (serialStatus.tipoDetectado === 'arduino' ? 'arduino' : (serialStatus.tipoDetectado === 'esp32' ? 'esp32' : 'usb'));

    res.json({
      sucesso: true,
      dados: {
        vazao_lmin: currentFlow,
        consumo_total_litros: totalLiters,
        consumo_total_m3: litersToCubicMeters(totalLiters),
        custo_total_reais: totalCost,
        consumo_hoje_litros: Number(todayLiters.toFixed(2)),
        consumo_hoje_m3: todayM3,
        custo_hoje_reais: todayCost,
        tarifa_aplicada_m3: tariffM3,
        conexao_serial: connectionState,
        porta_ativa: isSimulated ? 'SIMULADOR' : serialStatus.portPath,
        ultima_leitura: lastReadingTime,
        sensor_saude: sensorHealth,
        status_badge: statusBadge,
        alertas_ativos_count: activeAlertsCount,
        usuario_conectado: req.user?.username,
        dispositivo_nome: dispositivoNome,
        dispositivo_tipo: dispositivoTipo,
        dispositivo_icone: dispositivoIcone,
        dispositivo_conectado: effectiveConnected,
        taxa_transmissao: serialStatus.baudRate,
        dispositivos_detectados_count: serialStatus.dispositivosDisponiveis?.length || 0,
        simulacao_ativa: simStatus.ativo,
        simulacao_cenario: simStatus.cenario,
        modo_fallback_db: isDatabaseFallbackMode()
      }
    });
  } catch (err: any) {
    res.status(500).json({
      sucesso: false,
      erro: `Erro ao consultar status: ${err.message}`
    });
  }
});

/**
 * GET /api/historico — Consulta leituras históricas com filtros e paginação
 */
apiRouter.get('/historico', async (req: Request, res: Response) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string || '1', 10));
    const limit = Math.min(100, Math.max(5, parseInt(req.query.limit as string || '20', 10)));
    const periodo = (req.query.periodo as string) || 'hoje';

    const { itens: rows, totalRegistros: totalRows } = await getLeiturasPaginated({
      page,
      limit,
      periodo
    });

    const itens = rows.map(r => ({
      id: r.id,
      timestamp: r.timestamp,
      vazao_lmin: r.vazao_lmin,
      litros_incrementais: Number(Number(r.litros_incrementais).toFixed(3)),
      m3_incrementais: litersToCubicMeters(Number(r.litros_incrementais)),
      litros_acumulados: Number(Number(r.litros_acumulados).toFixed(2)),
      m3_acumulados: litersToCubicMeters(Number(r.litros_acumulados)),
      custo_estimado: Number(Number(r.custo_acumulado).toFixed(2)),
      status: r.status,
      origem: r.origem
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
 * POST /api/alertas/:id/reconhecer — Atualiza o estado de um alerta (reconhecer ou resolver)
 */
apiRouter.post('/alertas/:id/reconhecer', async (req: Request, res: Response): Promise<void> => {
  try {
    const id = parseInt(req.params.id, 10);
    const { acao } = req.body;

    if (isNaN(id)) {
      res.status(400).json({ sucesso: false, erro: 'ID inválido' });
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
 * POST /api/alertas/limpar-todos — Resolve ou limpa todos os alertas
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
    const configs: Record<string, any> = {};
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
 * PUT /api/configuracoes — Atualiza tarifa, calibração e limites operacionais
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
      porta_serial
    } = req.body;

    if (tarifa_m3 !== undefined && (isNaN(Number(tarifa_m3)) || Number(tarifa_m3) < 0)) {
      res.status(400).json({ sucesso: false, erro: 'Tarifa em R$/m³ deve ser um número não-negativo.' });
      return;
    }

    if (fator_calibracao !== undefined && (isNaN(Number(fator_calibracao)) || Number(fator_calibracao) <= 0)) {
      res.status(400).json({ sucesso: false, erro: 'Fator de calibração deve ser maior que zero.' });
      return;
    }

    if (vazao_maxima_lmin !== undefined && (isNaN(Number(vazao_maxima_lmin)) || Number(vazao_maxima_lmin) <= 0)) {
      res.status(400).json({ sucesso: false, erro: 'Vazão máxima deve ser maior que zero.' });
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
    if (tempo_fluxo_continuo_min !== undefined) updates['tempo_fluxo_continuo_min'] = String(Math.max(1, Number(tempo_fluxo_continuo_min)));
    if (horario_inativo_inicio !== undefined) updates['horario_inativo_inicio'] = String(horario_inativo_inicio);
    if (horario_inativo_fim !== undefined) updates['horario_inativo_fim'] = String(horario_inativo_fim);
    if (intervalo_leitura_ms !== undefined) updates['intervalo_leitura_ms'] = String(Math.max(500, Number(intervalo_leitura_ms)));
    if (porta_serial !== undefined) updates['porta_serial'] = String(porta_serial).trim();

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
 * POST /api/backup — Exporta snapshot lógico dos dados no Supabase (sem gravar em disco ou /tmp)
 */
apiRouter.post('/backup', async (_req: Request, res: Response) => {
  try {
    const snapshot = await createBackup();
    res.json({
      sucesso: true,
      mensagem: isDatabaseFallbackMode()
        ? 'Backup dos dados em modo offline gerado com sucesso.'
        : 'Backup dos dados no Supabase gerado com sucesso.',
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

// ==============================================================================
// ENDPOINTS DE SIMULAÇÃO / FALLBACK (APRESENTAÇÃO E TESTES SEM HARDWARE)
// ==============================================================================

apiRouter.get('/simulacao/status', (_req: Request, res: Response) => {
  res.json({
    sucesso: true,
    dados: simulationService.getStatus()
  });
});

apiRouter.post('/simulacao/toggle', (req: Request, res: Response) => {
  const { ativo } = req.body || {};
  const forceState = typeof ativo === 'boolean' ? ativo : undefined;
  const status = simulationService.toggle(forceState);
  res.json({
    sucesso: true,
    mensagem: status.ativo ? 'Modo simulação ativado.' : 'Modo simulação desativado.',
    dados: status
  });
});

apiRouter.post('/simulacao/cenario', (req: Request, res: Response): void => {
  const { cenario } = req.body || {};
  const allowed: SimulationScenario[] = ['normal', 'pico', 'vazamento', 'repouso'];
  if (!cenario || !allowed.includes(cenario)) {
    res.status(400).json({
      sucesso: false,
      erro: `Cenário inválido. Utilize: ${allowed.join(', ')}.`
    });
    return;
  }
  const status = simulationService.setScenario(cenario);
  res.json({
    sucesso: true,
    mensagem: `Cenário de simulação alterado para "${cenario}".`,
    dados: status
  });
});
