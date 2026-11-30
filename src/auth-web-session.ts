import type { Request, Response } from 'express';
import { AuthStore, hash, secret } from './auth-store.js';
import type { AuthConfig, Principal } from './auth-types.js';

type Page = 'agents' | 'files';

export function setWebSession(res: Response, store: AuthStore, config: AuthConfig, page: Page, principal: Principal): void {
  const token = secret();
  store.put(`${page}-session`, hash(token), principal, principal.membershipAt + config.sessionTtl);
  res.cookie(`mars_${page}`, token, { httpOnly: true, secure: config.issuer.startsWith('https:'),
    sameSite: 'lax', path: `/${page}`, maxAge: config.sessionTtl * 1000 });
}

export function getWebSession(req: Request, store: AuthStore, config: AuthConfig, page: Page): { principal: Principal; token: string } | undefined {
  const prefix = `mars_${page}=`;
  const token = req.headers.cookie?.split(';').map(part => part.trim()).find(part => part.startsWith(prefix))?.slice(prefix.length);
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
  const principal = store.get<Principal>(`${page}-session`, hash(token));
  if (principal?.guildId === config.discordGuildId) return { principal, token };
  return undefined;
}
