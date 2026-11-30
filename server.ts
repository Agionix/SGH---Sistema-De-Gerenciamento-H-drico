import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import fs from 'fs';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { config } from './backend/src/config/index.js';
import { initDatabase, isDatabaseFallbackMode, getDatabaseFallbackReason } from './backend/src/database/db.js';
import { apiRouter } from './backend/src/routes/api.js';
import { serialService } from './backend/src/services/serialService.js';
import { simulationService } from './backend/src/services/simulationService.js';

async function bootstrap() {
  const app = express();

  // Permite que o Express identifique HTTPS e cabeçalhos de proxy reverso (Railway / Cloud Run / Nginx)
  app.set('trust proxy', 1);

  // Inicializa a conexão com o banco de dados Supabase (PostgreSQL) ou ativa fallback offline
  console.log('[SGH] Conectando ao banco de dados Supabase (PostgreSQL)...');
  let dbReady = false;
  try {
    await initDatabase();
    dbReady = true;
    if (isDatabaseFallbackMode()) {
      console.warn(`[SGH] Modo Fallback Offline ativado (${getDatabaseFallbackReason()}).`);
    } else {
      console.log('[SGH] Banco de dados Supabase (PostgreSQL) pronto.');
    }
  } catch (err: any) {
    console.warn(`[SGH] Aviso ao inicializar Supabase na partida: ${err.message}`);
  }

  // Ativa simulação automática se estiver em modo fallback offline ou SIMULATION_MODE=true
  simulationService.maybeStartFallback();

  // Middlewares essenciais
  app.use(cors({ origin: true, credentials: true }));
  app.use(express.json());
  app.use(express.text({ type: ['text/*', 'application/text'] }));
  app.use(express.urlencoded({ extended: true }));
  app.use(cookieParser());

  // Garante inicialização do banco (ou fallback) antes de processar rotas /api
  app.use('/api', async (_req: Request, res: Response, next: NextFunction) => {
    if (dbReady) {
      next();
      return;
    }
    try {
      await initDatabase();
      dbReady = true;
      simulationService.maybeStartFallback();
      next();
    } catch (err: any) {
      res.status(500).json({
        sucesso: false,
        erro: `Erro na base de dados: ${err.message}`
      });
    }
  });

  // Rota de API REST
  app.use('/api', apiRouter);

  // Serve arquivos estáticos (dist em produção quando compilado, além de frontend e public)
  const distDir = path.resolve(process.cwd(), 'dist');
  const frontendDir = path.resolve(process.cwd(), 'frontend');
  const publicDir = path.resolve(process.cwd(), 'public');
  if (process.env.NODE_ENV === 'production' && fs.existsSync(distDir)) {
    app.use(express.static(distDir));
  }
  app.use(express.static(frontendDir));
  app.use(express.static(publicDir));

  // Redirecionamento da raiz para a tela de login
  app.get('/', (_req, res) => {
    res.redirect('/login.html');
  });

  // Integração com Vite em desenvolvimento (quando aplicável)
  if (process.env.NODE_ENV !== 'production') {
    try {
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: 'custom'
      });
      app.use(vite.middlewares);
    } catch (err) {
      console.warn('[SGH] Vite middleware não inicializado, servindo estáticos padrão:', err);
    }
  }

  // Inicialização do hardware serial (Arduino & ESP32)
  if (config.serialAutoConnect) {
    serialService.autoDetectAndConnect().then((result) => {
      if (result.sucesso) {
        console.log(`[SGH] Dispositivo serial conectado automaticamente: ${result.mensagem}`);
      } else {
        console.log(`[SGH] Servidor iniciado. Nenhuma porta USB física no servidor (${result.mensagem}).`);
        console.log('[SGH] Telemetria pronta para Web Serial (navegador), Wi-Fi (POST /api/telemetria/leitura) ou Simulação.');
      }
    }).catch(() => {
      console.log('[SGH] Pronto para receber telemetria via Web Serial, Wi-Fi ou Simulação.');
    });
  }

  // Encerramento limpo e seguro
  const shutdown = () => {
    console.log('\n[SGH] Encerrando servidor...');
    simulationService.stop();
    serialService.disconnect();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  app.listen(config.port, () => {
    console.log('================================================================');
    console.log(' SGH — SISTEMA DE GERENCIAMENTO HIDRÁULICO');
    console.log(
      isDatabaseFallbackMode()
        ? ' MODO FALLBACK OFFLINE — DADOS EM MEMÓRIA E SIMULAÇÃO ATIVOS'
        : ' SUPABASE POSTGRESQL — MONITORAMENTO INDUSTRIAL E RESIDENCIAL'
    );
    console.log(` Servidor em execução: http://localhost:${config.port}`);
    console.log(` Acesso direto ao Login: http://localhost:${config.port}/login.html`);
    console.log(` Acesso ao Dashboard: http://localhost:${config.port}/dashboard.html`);
    console.log('================================================================');
  });
}

bootstrap().catch((err) => {
  console.error('[SGH] Erro fatal na inicialização do servidor:', err);
  process.exit(1);
});
