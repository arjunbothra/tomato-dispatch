import jwt from 'jsonwebtoken';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from './config.js';
import { Errors } from './errors.js';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export const ROLES: Role[] = ['customer', 'restaurant', 'rider', 'admin'];
export interface AuthUser { id: string; role: Role }

declare module 'fastify' {
  interface FastifyRequest { user?: AuthUser }
}

export function signToken(u: AuthUser, ttlSeconds = config.jwtTtlSeconds): string {
  return jwt.sign({ role: u.role }, config.jwtSecret, { subject: u.id, expiresIn: ttlSeconds, algorithm: 'HS256' });
}

export function verifyToken(token: string): AuthUser {
  try {
    const p = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] }) as jwt.JwtPayload;
    if (!p.sub || !ROLES.includes(p.role)) throw new Error('bad claims');
    return { id: p.sub, role: p.role };
  } catch {
    throw Errors.unauthorized('Invalid or expired token');
  }
}

export function hashPassword(pw: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(pw, salt, 32);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}
export function checkPassword(pw: string, stored: string | null): boolean {
  if (!stored) return false;
  const [, saltHex, hashHex] = stored.split('$');
  if (!saltHex || !hashHex) return false;
  const want = Buffer.from(hashHex, 'hex');
  const got = scryptSync(pw, Buffer.from(saltHex, 'hex'), want.length);
  return timingSafeEqual(want, got);
}

function extractToken(req: FastifyRequest): string | undefined {
  const h = req.headers.authorization;
  if (h?.startsWith('Bearer ')) return h.slice(7).trim();
  // EventSource can't send headers
  const qtok = (req.query as Record<string, unknown> | undefined)?.token;
  return typeof qtok === 'string' ? qtok : undefined;
}

export function auth(...roles: Role[]) {
  return async (req: FastifyRequest, _reply: FastifyReply) => {
    const token = extractToken(req);
    if (!token) throw Errors.unauthorized();
    const user = verifyToken(token);
    if (roles.length && !roles.includes(user.role)) {
      throw Errors.forbidden(`This action requires role: ${roles.join(' or ')}`);
    }
    req.user = user;
  };
}

export function me(req: FastifyRequest): AuthUser {
  if (!req.user) throw Errors.unauthorized();
  return req.user;
}
