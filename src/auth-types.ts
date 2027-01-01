import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';

export function isServicePrincipal(principal: AuthInfo): boolean {
  const extra = principal.extra;
  return typeof extra?.serviceName === 'string' ||
    (typeof extra?.subject === 'string' && extra.subject.startsWith('service:'));
}

/**
 * A service principal holding the role "read-only" (e.g. gene's house agent, saturn-agent) gets no write
 * tools: no calendar writes, drive_write, lights_set or mounted writes. It reads with service scope.
 */
export const READ_ONLY_ROLE = 'read-only';
export function isReadOnly(principal: AuthInfo): boolean {
  const roles = principal.extra?.roles;
  return isServicePrincipal(principal) && Array.isArray(roles) && roles.includes(READ_ONLY_ROLE);
}

export interface AuthConfig {
  issuer: string;
  resource: string;
  databasePath: string;
  discordClientId: string;
  discordClientSecret: string;
  discordGuildId: string;
  discordBotToken?: string;
  roleMap: Record<string, string>;
  /** Discord role IDs or community role names; holding any one grants access. Defaults to DEFAULT_REQUIRED_ROLES. */
  requiredRoles?: string[];
  sessionTtl: number;
  refreshTtl?: number;
  servicePrincipals?: ServicePrincipal[];
  /** Roles an organizer may give a registered service agent. Defaults to DEFAULT_SERVICE_AGENT_ROLES. */
  serviceAgentRoles?: string[];
  /** Lifetime in seconds of an enrolled key-pair service agent. Defaults to DEFAULT_SERVICE_AGENT_TTL. */
  serviceAgentTtl?: number;
}

/** A static bearer from MARS_SERVICE_PRINCIPALS. Expiry times are Unix seconds. */
export interface ServicePrincipal {
  name: string;
  tokenSha256: string;
  roles: string[];
  expiresAt?: number;
  /** The token being rotated out: accepted alongside the new one until its own expiry. */
  previous?: { tokenSha256: string; expiresAt: number };
}

export interface Principal {
  subject: string;
  guildId: string;
  username: string;
  roles: string[];
  membershipAt: number;
}

export type WebPage = 'files' | 'agents' | 'extensions';

export interface LoginFlow {
  kind: 'oauth' | 'device' | WebPage;
  clientId: string;
  clientName: string;
  resource: string;
  scope: 'mars.read';
  expiresAt: number;
  status: 'pending' | 'exchanging' | 'approval' | 'approved' | 'denied' | 'consumed';
  redirectUri?: string;
  state?: string;
  codeChallenge?: string;
  browserHash?: string;
  userCode?: string;
  principal?: Principal;
  lastPoll?: number;
  pollInterval?: number;
}

export interface AuthorizationCode {
  clientId: string;
  redirectUri: string;
  resource: string;
  scope: 'mars.read';
  codeChallenge: string;
  principal: Principal;
}

export interface StoredAccess {
  clientId: string;
  resource: string;
  scopes: string[];
  principal: Principal;
  expiresAt: number;
  refreshFamily?: string;
}

export type RegisteredClient = OAuthClientInformationFull;
