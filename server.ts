import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { config } from './backend/src/config/index.js';
import { initDatabase } from './backend/src/database/db.js';
import { apiRouter } from './backend/src/routes/api.js';
import { serialService } from './backend/src/services/serialService.js';

async function bootstrap() {
  const app = express();

  // Permite que o Express identifique HTTPS e cabeçalhos de proxy reverso (Cloud Run / Nginx)
  app.set('trust proxy', 1);

  // Inicializa a conexão com o banco de dados Supabase (PostgreSQL) e seeding idempotente
  console.log('[SGH] Conectando ao banco de dados Supabase (PostgreSQL)...');
  let dbReady = false;
  try {
    await initDatabase();
    dbReady = true;
    console.log('[SGH] Banco de dados Supabase (PostgreSQL) pronto.');
  } catch (err: any) {
    console.warn(`[SGH] Aviso ao inicializar Supabase na partida: ${err.message}`);
  }

  // Middlewares essenciais
  app.use(cors({ origin: true, credentials: true }));
  app.use(express.json());
  app.use(express.text({ type: ['text/*', 'application/text'] }));
  app.use(express.urlencoded({ extended: true }));
  app.use(cookieParser());

  // Garante inicialização do Supabase antes de processar rotas /api
  app.use('/api', async (_req: Request, res: Response, next: NextFunction) => {
    if (dbReady) {
      next();
      return;
    }
    try {
      await initDatabase();
      dbReady = true;
      next();
    } catch (err: any) {
      res.status(500).json({
        sucesso: false,
        erro: `Erro na base de dados Supabase: ${err.message}`
      });
    }
  });

  // Rota de API REST
  app.use('/api', apiRouter);

  // Serve arquivos estáticos das pastas frontend e public diretamente
  const frontendDir = path.resolve(process.cwd(), 'frontend');
  const publicDir = path.resolve(process.cwd(), 'public');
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
        console.log('[SGH] Telemetria pronta para Web Serial (navegador) ou Wi-Fi (POST /api/telemetria/leitura).');
      }
    }).catch(() => {
      console.log('[SGH] Pronto para receber telemetria via Web Serial ou Wi-Fi.');
    });
  }

  // Encerramento limpo e seguro
  const shutdown = () => {
    console.log('\n[SGH] Encerrando servidor...');
    serialService.disconnect();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  app.listen(config.port, '0.0.0.0', () => {
    console.log('================================================================');
    console.log(' SGH — SISTEMA DE GERENCIAMENTO HIDRÁULICO');
    console.log(' SUPABASE POSTGRESQL — MONITORAMENTO INDUSTRIAL E RESIDENCIAL');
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
