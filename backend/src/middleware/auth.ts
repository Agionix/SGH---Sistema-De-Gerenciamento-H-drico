import { Request, Response, NextFunction } from 'express';
import { resolveValidSession, extractCandidateSessionTokens, SessionData } from '../utils/security.js';

// Estende a interface Request do Express para incluir o usuário autenticado
declare global {
  namespace Express {
    interface Request {
      user?: SessionData;
    }
  }
}

/**
 * Middleware para proteção obrigatória de endpoints privados
 */
export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const candidates = extractCandidateSessionTokens({
    authorizationHeader: req.headers.authorization,
    cookieToken: req.cookies?.sgh_session,
    rawCookieHeader: req.headers.cookie
  });

  if (candidates.length === 0) {
    res.status(401).json({
      sucesso: false,
      erro: 'Acesso não autorizado. Faça login para continuar.',
      codigo: 'UNAUTHORIZED'
    });
    return;
  }

  const resolved = resolveValidSession({
    authorizationHeader: req.headers.authorization,
    cookieToken: req.cookies?.sgh_session,
    rawCookieHeader: req.headers.cookie
  });

  if (!resolved) {
    res.status(401).json({
      sucesso: false,
      erro: 'Sessão não encontrada. Faça login para continuar.',
      codigo: 'UNAUTHORIZED'
    });
    return;
  }

  req.user = resolved.session;
  next();
}
