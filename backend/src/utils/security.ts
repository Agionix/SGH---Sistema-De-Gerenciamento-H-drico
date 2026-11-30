import crypto from 'crypto';
import { config } from '../config/index.js';

export interface UserRecord {
  id: number;
  username: string;
  password_hash: string;
  salt: string;
  role: string;
  created_at: string;
  last_login?: string;
}

export interface SessionData {
  userId: number | string;
  username: string;
  role: string;
}

// Armazenamento em memória de sessões ativas (chave = token)
const activeSessions = new Map<string, SessionData>();

// Rastreador de tentativas de login contra ataques de força bruta
interface RateLimitEntry {
  count: number;
  blockedUntil: number;
}
const loginAttempts = new Map<string, RateLimitEntry>();

const MAX_ATTEMPTS = 5;
const BLOCK_DURATION_MS = 5 * 60 * 1000; // 5 minutos de bloqueio

/**
 * Gera um salt criptograficamente seguro em hexadecimal
 */
export function generateSalt(): string {
  return crypto.randomBytes(16).toString('hex');
}

/**
 * Cria o hash da senha utilizando scrypt com salt seguro
 */
export function hashPassword(password: string, salt: string): string {
  const derivedKey = crypto.scryptSync(password, salt, 64);
  return derivedKey.toString('hex');
}

/**
 * Valida a senha comparando hashes em tempo constante
 */
export function verifyPassword(password: string, hash: string, salt: string): boolean {
  try {
    const derivedKey = crypto.scryptSync(password, salt, 64);
    const hashBuffer = Buffer.from(hash, 'hex');
    if (derivedKey.length !== hashBuffer.length) {
      return false;
    }
    return crypto.timingSafeEqual(derivedKey, hashBuffer);
  } catch {
    return false;
  }
}

/**
 * Cria uma sessão segura com token assinado via HMAC-SHA256
 */
export function createSession(user: { id: number | string; username: string; role: string }): string {
  const randomPayload = crypto.randomBytes(32).toString('hex');
  const timestamp = Date.now();
  const safeId = String(user.id).replace(/:/g, '').trim();
  const safeRole = (user.role || 'operador').replace(/:/g, '');
  const safeUsername = user.username.replace(/:/g, '');
  const sessionString = `${safeId}:${safeUsername}:${safeRole}:${timestamp}:${randomPayload}`;

  const signature = crypto
    .createHmac('sha256', config.sessionSecret)
    .update(sessionString)
    .digest('hex');

  const token = `${Buffer.from(sessionString).toString('base64url')}.${signature}`;

  // Sessão permanente até logout explícito (sem expiração por inatividade)
  activeSessions.set(token, {
    userId: /^\d+$/.test(safeId) ? Number(safeId) : safeId,
    username: safeUsername,
    role: safeRole
  });

  return token;
}

/**
 * Valida um token de sessão
 */
export function validateSession(token: string): SessionData | null {
  if (!token || typeof token !== 'string') return null;

  const trimmed = token.trim();
  const parts = trimmed.split('.');
  if (parts.length !== 2) return null;

  const [payloadBase64, signature] = parts;
  if (!payloadBase64 || !signature || !/^[a-f0-9]+$/i.test(signature)) {
    return null;
  }

  let sessionString = '';
  try {
    sessionString = Buffer.from(payloadBase64, 'base64url').toString('utf-8');
  } catch {
    return null;
  }

  // Validação da assinatura HMAC
  const expectedSignature = crypto
    .createHmac('sha256', config.sessionSecret)
    .update(sessionString)
    .digest('hex');

  const sigBuffer = Buffer.from(signature, 'hex');
  const expBuffer = Buffer.from(expectedSignature, 'hex');
  if (sigBuffer.length !== expBuffer.length || !crypto.timingSafeEqual(sigBuffer, expBuffer)) {
    return null;
  }

  const session = activeSessions.get(trimmed);
  if (session) return session;

  // Em ambientes serverless (Vercel) onde instâncias reiniciam, reconstrói os dados
  // de sessão a partir do payload assinado com segurança criptográfica HMAC-SHA256
  try {
    const payloadParts = sessionString.split(':');
    const rawUserId = (payloadParts[0] || '').trim();
    const username = (payloadParts[1] || '').trim();
    const role = payloadParts.length >= 5 ? payloadParts[2] : 'operador';
    if (!rawUserId || !username) {
      return null;
    }
    const parsedUserId: number | string = /^\d+$/.test(rawUserId) ? Number(rawUserId) : rawUserId;
    const reconstructed: SessionData = {
      userId: parsedUserId,
      username,
      role: role || 'operador'
    };
    activeSessions.set(trimmed, reconstructed);
    return reconstructed;
  } catch {
    return null;
  }
}

/**
 * Extrai todos os possíveis tokens (Authorization Bearer + cookies sgh_session)
 * evitando que um cookie antigo/duplicado invalide um token Bearer recém-emitido.
 */
export function extractCandidateSessionTokens(input: {
  authorizationHeader?: string;
  cookieToken?: string;
  rawCookieHeader?: string;
}): string[] {
  const candidates: string[] = [];
  const pushUnique = (val?: string) => {
    const clean = typeof val === 'string' ? val.trim() : '';
    if (clean && !candidates.includes(clean)) {
      candidates.push(clean);
    }
  };

  if (input.authorizationHeader) {
    const parts = input.authorizationHeader.trim().split(/\s+/);
    if (parts.length === 2 && /^Bearer$/i.test(parts[0])) {
      pushUnique(parts[1]);
    }
  }

  if (input.cookieToken) {
    pushUnique(input.cookieToken);
  }

  if (input.rawCookieHeader) {
    for (const pair of input.rawCookieHeader.split(';')) {
      const eqIdx = pair.indexOf('=');
      if (eqIdx === -1) continue;
      const name = pair.slice(0, eqIdx).trim();
      if (name === 'sgh_session') {
        const rawVal = pair.slice(eqIdx + 1).trim();
        try {
          pushUnique(decodeURIComponent(rawVal));
        } catch {
          pushUnique(rawVal);
        }
      }
    }
  }

  return candidates;
}

/**
 * Valida a requisição aceitando o primeiro token de sessão válido entre Bearer e cookies
 */
export function resolveValidSession(input: {
  authorizationHeader?: string;
  cookieToken?: string;
  rawCookieHeader?: string;
}): { token: string; session: SessionData } | null {
  const candidates = extractCandidateSessionTokens(input);
  for (const token of candidates) {
    const session = validateSession(token);
    if (session) {
      return { token, session };
    }
  }
  return null;
}

/**
 * Encerra uma sessão ativa
 */
export function destroySession(token: string): boolean {
  return activeSessions.delete(token);
}

/**
 * Verifica se um IP/identificador está temporariamente bloqueado por excesso de tentativas
 */
export function checkLoginRateLimit(identifier: string): { allowed: boolean; waitMinutes?: number } {
  const now = Date.now();
  const entry = loginAttempts.get(identifier);
  
  if (!entry) {
    return { allowed: true };
  }
  
  if (entry.blockedUntil > now) {
    const waitMinutes = Math.ceil((entry.blockedUntil - now) / 60000);
    return { allowed: false, waitMinutes };
  }
  
  if (entry.blockedUntil !== 0 && entry.blockedUntil <= now) {
    // Período de bloqueio expirou, reseta contador
    loginAttempts.delete(identifier);
    return { allowed: true };
  }
  
  return { allowed: true };
}

/**
 * Registra uma tentativa de login com falha
 */
export function recordFailedLogin(identifier: string): { blocked: boolean; remainingAttempts: number } {
  const now = Date.now();
  const entry = loginAttempts.get(identifier) || { count: 0, blockedUntil: 0 };
  
  entry.count += 1;
  
  if (entry.count >= MAX_ATTEMPTS) {
    entry.blockedUntil = now + BLOCK_DURATION_MS;
    loginAttempts.set(identifier, entry);
    return { blocked: true, remainingAttempts: 0 };
  }
  
  loginAttempts.set(identifier, entry);
  return { blocked: false, remainingAttempts: MAX_ATTEMPTS - entry.count };
}

/**
 * Limpa o histórico de tentativas de login após sucesso
 */
export function resetLoginAttempts(identifier: string): void {
  loginAttempts.delete(identifier);
}
