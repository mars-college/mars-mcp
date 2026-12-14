import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AuthConfig } from './auth-types.js';
import { z } from 'zod';
import { now } from './auth-store.js';
import { DEFAULT_REQUIRED_ROLES } from './discord-membership.js';

export const DEFAULT_REFRESH_TTL = 30 * 24 * 60 * 60;

export const DEFAULT_SERVICE_AGENT_ROLES: readonly string[] = ['member', 'mars-2027'];
export const DEFAULT_SERVICE_AGENT_TTL = 90 * 24 * 60 * 60;
// Warn this long before a static service token expires.
const EXPIRY_WARNING = 14 * 24 * 60 * 60;

const TokenHash = z.string().regex(/^[a-f0-9]{64}$/);
// A calendar date (end of that day, UTC) or a full ISO 8601 timestamp with zone, as Unix seconds.
const Expiry = z.string().regex(/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/)
  .transform((value, ctx) => {
    const ms = Date.parse(/T/.test(value) ? value : `${value}T23:59:59Z`);
    if (!Number.isFinite(ms)) { ctx.addIssue({ code: 'custom', message: 'Invalid expiry date' }); return z.NEVER; }
    return Math.floor(ms / 1000);
  });
const ServicePrincipals = z.array(z.object({
  name: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
  tokenSha256: TokenHash,
  roles: z.array(z.string().regex(/^[a-zA-Z0-9:_-]{1,80}$/)),
  expiresAt: Expiry.optional(),
  previous: z.object({ tokenSha256: TokenHash, expiresAt: Expiry }).strict().optional(),
}).strict()).superRefine((values, ctx) => {
  const hashes = values.flatMap(value => [value.tokenSha256, ...(value.previous ? [value.previous.tokenSha256] : [])]);
  if (new Set(values.map(value => value.name)).size !== values.length || new Set(hashes).size !== hashes.length) {
    ctx.addIssue({ code: 'custom', message: 'Service names and token hashes must be unique' });
  }
});

/** Startup reminders for static service tokens that never expire, expire soon, or have expired. */
export function servicePrincipalWarnings(config: Pick<AuthConfig, 'servicePrincipals'>, time = now()): string[] {
  const warnings: string[] = [];
  const day = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10);
  for (const service of config.servicePrincipals ?? []) {
    if (service.expiresAt === undefined) warnings.push(`service principal ${service.name} has no expiresAt; set one and rotate its token (README: Rotating service credentials)`);
    else if (service.expiresAt <= time) warnings.push(`service principal ${service.name} expired on ${day(service.expiresAt)} and is refused`);
    else if (service.expiresAt - time <= EXPIRY_WARNING) warnings.push(`service principal ${service.name} expires on ${day(service.expiresAt)}; rotate it`);
    if (service.previous && service.previous.expiresAt <= time) warnings.push(`service principal ${service.name}: remove the expired previous token`);
  }
  return warnings;
}

export function loadAuthConfig(publicUrl: string): AuthConfig {
  const url = new URL(publicUrl);
  const loopback = ['localhost', '127.0.0.1'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))
      || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('PUBLIC_URL must be an HTTPS origin (local HTTP issuer must use localhost or 127.0.0.1)');
  }
  const roleMap: unknown = JSON.parse(process.env.DISCORD_ROLE_MAP || '{}');
  if (!roleMap || typeof roleMap !== 'object' || Array.isArray(roleMap)
      || Object.entries(roleMap).some(([id, role]) => !/^\d+$/.test(id)
        || typeof role !== 'string' || !/^[a-zA-Z0-9:_-]{1,80}$/.test(role)
        || role === 'member' || role === 'public')) {
    throw new Error('DISCORD_ROLE_MAP must map numeric Discord role IDs to non-reserved community role names');
  }
  const requiredRoles = process.env.AUTH_REQUIRED_ROLES?.trim()
    ? [...new Set(process.env.AUTH_REQUIRED_ROLES.split(',').map(role => role.trim()).filter(Boolean))]
    : [...DEFAULT_REQUIRED_ROLES];
  // An explicit name that DISCORD_ROLE_MAP never produces would silently lock everyone out.
  const mappedNames = new Set(Object.values(roleMap as Record<string, string>));
  const explicit = Boolean(process.env.AUTH_REQUIRED_ROLES?.trim());
  if (!requiredRoles.length || requiredRoles.some(role => !/^\d+$/.test(role)
      && (!/^[a-zA-Z0-9:_-]{1,80}$/.test(role) || role === 'member' || role === 'public' || (explicit && !mappedNames.has(role))))) {
    throw new Error('AUTH_REQUIRED_ROLES must list Discord role IDs or community role names from DISCORD_ROLE_MAP');
  }
  const serviceAgentRoles = process.env.MARS_SERVICE_AGENT_ROLES?.trim()
    ? [...new Set(process.env.MARS_SERVICE_AGENT_ROLES.split(',').map(role => role.trim()).filter(Boolean))]
    : [...DEFAULT_SERVICE_AGENT_ROLES];
  // Organizer powers (extension review, every service agent) stay with people.
  if (serviceAgentRoles.some(role => !/^[a-zA-Z0-9:_-]{1,80}$/.test(role) || role === 'organizer' || role === 'public')) {
    throw new Error('MARS_SERVICE_AGENT_ROLES must list community role names other than organizer and public');
  }
  const serviceAgentDays = Number(process.env.MARS_SERVICE_AGENT_TTL_DAYS || DEFAULT_SERVICE_AGENT_TTL / 86400);
  if (!Number.isInteger(serviceAgentDays) || serviceAgentDays < 1 || serviceAgentDays > 365) {
    throw new Error('MARS_SERVICE_AGENT_TTL_DAYS must be an integer in 1..365');
  }
  const ttl = Number(process.env.AUTH_SESSION_TTL || '900');
  if (!Number.isInteger(ttl) || ttl < 60 || ttl > 900) {
    throw new Error('AUTH_SESSION_TTL must be 60..900 seconds');
  }
  const refreshTtl = Number(process.env.AUTH_REFRESH_TTL || DEFAULT_REFRESH_TTL);
  if (!Number.isSafeInteger(refreshTtl) || refreshTtl < 1 || !Number.isSafeInteger(now() + refreshTtl)) {
    throw new Error('AUTH_REFRESH_TTL must be a positive integer in seconds');
  }
  return {
    issuer: url.origin,
    resource: new URL('/mcp', url).href,
    databasePath: process.env.AUTH_DATABASE_PATH || join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'mars-mcp', 'auth.sqlite'),
    discordClientId: process.env.DISCORD_CLIENT_ID || '',
    discordClientSecret: process.env.DISCORD_CLIENT_SECRET || '',
    discordGuildId: process.env.DISCORD_GUILD_ID || '',
    discordBotToken: process.env.DISCORD_BOT_TOKEN?.trim() || undefined,
    roleMap: roleMap as Record<string, string>,
    requiredRoles,
    servicePrincipals: ServicePrincipals.parse(JSON.parse(process.env.MARS_SERVICE_PRINCIPALS || '[]')),
    serviceAgentRoles,
    serviceAgentTtl: serviceAgentDays * 86400,
    sessionTtl: ttl,
    refreshTtl,
  };
}

export function discordConfigured(config: AuthConfig): boolean {
  return Boolean(config.discordClientId && config.discordClientSecret && config.discordGuildId);
}
