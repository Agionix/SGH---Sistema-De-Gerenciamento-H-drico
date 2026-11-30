import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import fs from 'fs';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { config } from './backend/src/config/index.js';
import { initDatabase } from './backend/src/database/db.js';
import { apiRouter } from './backend/src/routes/api.js';

async function bootstrap() {
  const app = express();

  // Permite que o Express identifique HTTPS e cabeçalhos de proxy reverso
  app.set('trust proxy', 1);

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

  // Garante inicialização do Supabase antes de processar rotas /api (exceto diagnóstico /api/saude)
  app.use('/api', async (req: Request, res: Response, next: NextFunction) => {
    if (dbReady) {
      next();
      return;
    }
    try {
      await initDatabase();
      dbReady = true;
      next();
    } catch (err: any) {
      if (req.path === '/saude') {
        res.status(503).json({
          sucesso: false,
          status: 'indisponivel',
          bancoDados: 'supabase',
          erro: err.message
        });
        return;
      }
      res.status(503).json({
        sucesso: false,
        erro: `Erro na base de dados Supabase: ${err.message}`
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

  // Integração com Vite em desenvolvimento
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

  const shutdown = () => {
    console.log('\n[SGH] Encerrando servidor...');
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  app.listen(config.port, () => {
    console.log('================================================================');
    console.log(' SGH — SISTEMA DE GERENCIAMENTO HIDRÁULICO (WI-FI + SUPABASE)');
    console.log(` Servidor em execução: http://localhost:${config.port}`);
    console.log(` Login: http://localhost:${config.port}/login.html`);
    console.log(` Dashboard: http://localhost:${config.port}/dashboard.html`);
    console.log(` Central Wi-Fi: http://localhost:${config.port}/dispositivos.html`);
    console.log('================================================================');
  });
}

bootstrap().catch((err) => {
  console.error('[SGH] Erro fatal na inicialização do servidor:', err);
  process.exit(1);
});
