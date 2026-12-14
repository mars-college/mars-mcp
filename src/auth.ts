import { createHash, timingSafeEqual } from 'node:crypto';
import type { Response } from 'express';
import type { OAuthServerProvider, AuthorizationParams } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { OAuthClientInformationFull, OAuthTokenRevocationRequest, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { InvalidClientMetadataError, InvalidGrantError, InvalidRequestError, InvalidScopeError, InvalidTargetError, InvalidTokenError, ServerError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { redirectUriMatches } from '@modelcontextprotocol/sdk/server/auth/handlers/authorize.js';
import { AuthStore, hash, now, secret } from './auth-store.js';
import type { AuthConfig, AuthorizationCode, LoginFlow, Principal, StoredAccess } from './auth-types.js';
import { AgentAuth } from './agent-auth.js';
import { DEFAULT_REFRESH_TTL } from './auth-config.js';
import { communityRoles, fetchGuildMember, hasRequiredRole } from './discord-membership.js';

const DEVICE_CLIENT = 'mars-agent-helper';
const SCOPE = 'mars.read';

interface RefreshFamily {
  active: string;
  clientId: string;
  resource: string;
  identity: Pick<Principal, 'subject' | 'guildId' | 'username'>;
  expiresAt: number;
}

export function validRedirect(value: string): boolean {
  if (value.length > 2048 || value.includes('*') || value.includes('#')) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password && (url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) &&
      url.href === value;
  } catch { return false; }
}

export class MarsAuthProvider implements OAuthServerProvider {
  readonly clientsStore: OAuthRegisteredClientsStore;

  constructor(private readonly store: AuthStore, private readonly config: AuthConfig,
    private readonly agents = new AgentAuth(store, config), private readonly fetchDiscord: typeof fetch = fetch) {
    this.clientsStore = {
      getClient: (id) => id === DEVICE_CLIENT ? undefined : store.get<OAuthClientInformationFull>('client', id),
      registerClient: (input) => {
        const grants = input.grant_types ?? ['authorization_code'];
        const responses = input.response_types ?? ['code'];
        if (input.token_endpoint_auth_method !== 'none' || input.client_secret ||
            !grants.includes('authorization_code') || grants.some(grant => !['authorization_code', 'refresh_token'].includes(grant)) ||
            responses.length !== 1 || responses[0] !== 'code' ||
            (input.scope !== undefined && input.scope !== SCOPE) ||
            input.redirect_uris.length < 1 || input.redirect_uris.length > 10 ||
            !input.redirect_uris.every(validRedirect)) {
          throw new InvalidClientMetadataError('Public authorization-code clients require HTTPS or loopback redirects and mars.read scope');
        }
        const client: OAuthClientInformationFull = {
          client_id: secret(), client_id_issued_at: now(),
          client_name: input.client_name?.slice(0, 200),
          redirect_uris: [...new Set(input.redirect_uris)],
          token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'], scope: SCOPE,
        };
        store.put('client', client.client_id, client, Number.MAX_SAFE_INTEGER);
        return client;
      },
    };
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    if (!this.config.discordClientId || !this.config.discordClientSecret || !this.config.discordGuildId) {
      res.status(503).json({ error: 'temporarily_unavailable', error_description: 'Discord authorization is not configured' });
      return;
    }
    // RFC 8252 permits native clients to change only the loopback callback port.
    if (!validRedirect(params.redirectUri) || !client.redirect_uris.some(uri => redirectUriMatches(params.redirectUri, uri))) {
      res.status(400).json({ error: 'invalid_request', error_description: 'Unregistered redirect URI' });
      return;
    }
    if (params.resource?.href !== this.config.resource) throw new InvalidTargetError('The mars resource is required');
    if (params.scopes?.length && (params.scopes.length !== 1 || params.scopes[0] !== SCOPE)) throw new InvalidScopeError('Only mars.read is supported');
    if (!/^[A-Za-z0-9_-]{43}$/.test(params.codeChallenge)) throw new InvalidRequestError('A valid S256 PKCE challenge is required');
    const flowId = secret();
    const flow: LoginFlow = {
      kind: 'oauth', clientId: client.client_id, clientName: client.client_name ?? 'Unnamed client',
      resource: this.config.resource, scope: SCOPE, expiresAt: now() + 600,
      status: 'pending', redirectUri: params.redirectUri, state: params.state,
      codeChallenge: params.codeChallenge,
    };
    this.store.put('flow', flowId, flow, flow.expiresAt);
    res.redirect(`${this.config.issuer}/auth/start?flow=${flowId}`);
  }

  private code(clientId: string, code: string): AuthorizationCode {
    const entry = this.store.get<AuthorizationCode>('code', hash(code));
    if (!entry || entry.clientId !== clientId) throw new InvalidGrantError('Invalid authorization code');
    return entry;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    return this.code(client.client_id, code).codeChallenge;
  }

  async exchangeAuthorizationCode(client: OAuthClientInformationFull, code: string, verifier?: string, redirectUri?: string, resource?: URL): Promise<OAuthTokens> {
    return this.store.transaction(() => {
      const entry = this.code(client.client_id, code);
      if (entry.redirectUri !== redirectUri || !client.redirect_uris.some(uri => redirectUriMatches(entry.redirectUri, uri))) throw new InvalidGrantError('Redirect URI mismatch');
      if (resource?.href !== this.config.resource || entry.resource !== this.config.resource) throw new InvalidTargetError('Resource mismatch');
      // The SDK validates PKCE before invoking this method, and then omits the verifier.
      if (verifier !== undefined) {
        const actual = createHash('sha256').update(verifier).digest('base64url');
        if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || actual.length !== entry.codeChallenge.length ||
            !timingSafeEqual(Buffer.from(actual), Buffer.from(entry.codeChallenge))) throw new InvalidGrantError('PKCE mismatch');
      }
      if (entry.scope !== SCOPE) throw new InvalidScopeError('Only mars.read is supported');
      const refreshToken = secret();
      const familyId = hash(refreshToken);
      const { subject, guildId, username } = entry.principal;
      const expiresAt = now() + (this.config.refreshTtl ?? DEFAULT_REFRESH_TTL);
      const family: RefreshFamily = { active: familyId, clientId: entry.clientId, resource: entry.resource,
        identity: { subject, guildId, username }, expiresAt };
      const tokens = this.issueAccess(client.client_id, entry.principal, familyId, expiresAt);
      this.store.put('refresh-family', familyId, family, expiresAt);
      this.store.put('refresh-token', familyId, familyId, expiresAt);
      this.store.delete('code', hash(code));
      return { ...tokens, refresh_token: refreshToken };
    });
  }

  // Hash keys for spent tokens are retained until the family expires, so replay
  // can revoke the grant even when the token presented is several rotations old.
  private activeRefresh(familyId: string, digest: string, clientId: string): RefreshFamily | undefined {
    const family = this.store.get<RefreshFamily>('refresh-family', familyId);
    if (!family || family.clientId !== clientId || family.resource !== this.config.resource ||
        family.identity.guildId !== this.config.discordGuildId) return undefined;
    if (family.active === digest) return family;
    this.store.delete('refresh-family', familyId);
    return undefined;
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string, scopes?: string[], resource?: URL): Promise<OAuthTokens> {
    if (resource && resource.href !== this.config.resource) throw new InvalidTargetError('Resource mismatch');
    if (scopes && (scopes.length !== 1 || scopes[0] !== SCOPE)) throw new InvalidScopeError('Only mars.read is supported');
    const digest = hash(refreshToken);
    const familyId = this.store.get<string>('refresh-token', digest);
    const invalid = () => new InvalidGrantError('Invalid or expired refresh token');
    if (!familyId) throw invalid();
    const family = this.store.transaction(() => this.activeRefresh(familyId, digest, client.client_id));
    if (!family) throw invalid();

    const member = await fetchGuildMember(this.fetchDiscord, this.config, family.identity.subject).catch(() => {
      throw new ServerError('Could not check Discord membership');
    });
    // Renewal re-checks the cohort gate, so losing the required role ends the grant.
    const roles = member && hasRequiredRole(this.config, member.roles) ? communityRoles(this.config.roleMap, member.roles) : undefined;
    const membershipAt = now();

    const tokens = this.store.transaction(() => {
      // Another refresh or revocation can win while the Discord request is in flight.
      const current = this.activeRefresh(familyId, digest, client.client_id);
      if (!current) return undefined;
      if (!roles) {
        this.store.delete('refresh-family', familyId);
        return undefined;
      }
      const nextToken = secret();
      current.active = hash(nextToken);
      const access = this.issueAccess(client.client_id, { ...current.identity, roles, membershipAt }, familyId, current.expiresAt);
      this.store.put('refresh-family', familyId, current, current.expiresAt);
      this.store.put('refresh-token', current.active, familyId, current.expiresAt);
      return { ...access, refresh_token: nextToken };
    });
    if (!tokens) throw invalid();
    return tokens;
  }

  issueAccess(clientId: string, principal: Principal, refreshFamily?: string, authorizationExpiresAt = Infinity): OAuthTokens {
    const time = now();
    const expiresAt = Math.min(principal.membershipAt + Math.min(this.config.sessionTtl, 900), authorizationExpiresAt);
    if (principal.guildId !== this.config.discordGuildId || !Number.isSafeInteger(expiresAt) ||
        expiresAt <= time || principal.membershipAt > time) throw new InvalidGrantError('Membership authorization has expired');
    const token = secret();
    const access: StoredAccess = { clientId, resource: this.config.resource, scopes: [SCOPE], principal, expiresAt, refreshFamily };
    this.store.put('access', hash(token), access, expiresAt);
    return { access_token: token, token_type: 'Bearer', expires_in: expiresAt - time, scope: SCOPE };
  }

  async verifyAccessToken(token: string, allowAgents = true): Promise<AuthInfo> {
    const digest = hash(token);
    for (const service of this.config.servicePrincipals ?? []) {
      // During a rotation the previous token stays valid until its own, short expiry.
      // A service without expiresAt never times out; startup logs a warning for it.
      const expiresAt = service.tokenSha256 === digest ? service.expiresAt ?? Number.MAX_SAFE_INTEGER
        : service.previous?.tokenSha256 === digest ? service.previous.expiresAt : undefined;
      if (expiresAt === undefined) continue;
      if (expiresAt <= now()) throw new InvalidTokenError('Service token has expired');
      return { token, clientId: `service:${service.name}`, scopes: [SCOPE], expiresAt,
        resource: new URL(this.config.resource),
        extra: { subject: `service:${service.name}`, roles: [...service.roles] } };
    }
    if (allowAgents) {
      const agent = this.agents.verify(token, digest);
      if (agent) return agent;
    }
    const entry = this.store.get<StoredAccess>('access', digest);
    if (!entry || entry.principal.guildId !== this.config.discordGuildId ||
        entry.resource !== this.config.resource || entry.expiresAt <= now() ||
        (entry.refreshFamily && !this.store.get<RefreshFamily>('refresh-family', entry.refreshFamily))) {
      throw new InvalidTokenError('Invalid or expired access token');
    }
    return { token, clientId: entry.clientId, scopes: entry.scopes, expiresAt: entry.expiresAt,
      resource: new URL(entry.resource), extra: { ...entry.principal } };
  }

  revokeAccess(token: string): void { this.store.delete('access', hash(token)); }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    this.store.transaction(() => {
      const digest = hash(request.token);
      const entry = this.store.get<StoredAccess>('access', digest);
      if (entry?.clientId === client.client_id) this.store.delete('access', digest);
      const familyId = this.store.get<string>('refresh-token', digest);
      if (familyId && this.store.get<RefreshFamily>('refresh-family', familyId)?.clientId === client.client_id) {
        this.store.delete('refresh-family', familyId);
      }
    });
  }
}
