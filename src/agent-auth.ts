import { createPublicKey, verify } from 'node:crypto';
import { Router, json } from 'express';
import { InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { z } from 'zod';
import { authRateLimit } from './auth-http.js';
import { AuthStore, hash, now, secret } from './auth-store.js';
import type { AuthConfig, Principal } from './auth-types.js';
import { DEFAULT_SERVICE_AGENT_ROLES, DEFAULT_SERVICE_AGENT_TTL } from './auth-config.js';
import type { AgentRecord } from './agent-store.js';
import { communityRoles, fetchGuildMember, hasRequiredRole } from './discord-membership.js';

const ENROLL_TTL = 600;
const TOKEN_TTL = 300;
const PAT_TTL = 3600;
const SKEW_MS = 300_000;
const MEMBERSHIP_TTL_MS = 15_000;
const SCOPE = 'mars.read';
const TOKEN_PREFIX = 'ma_';
const ED25519_SPKI = Buffer.from('302a300506032b6570032100', 'hex');
const Name = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/);
const Role = z.string().regex(/^[a-zA-Z0-9:_-]{1,80}$/);

function base64url(bytes: number) {
  return z.string().length(Math.ceil(bytes * 4 / 3)).regex(/^[A-Za-z0-9_-]+$/)
    .refine(value => Buffer.from(value, 'base64url').toString('base64url') === value);
}

const Id = base64url(32);
const Timestamp = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/).refine(value => {
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
});
const proofFields = { timestamp: Timestamp, signature: base64url(64) };
const Enrollment = z.object({ code: Id, publicKey: base64url(32), name: Name, ...proofFields }).strict();
const Mint = z.object({ agentId: Id, audience: z.literal('mcp'), ...proofFields }).strict();
const Registration = z.object({ name: Name, kind: z.enum(['member', 'service']), credential: z.enum(['keypair', 'pat']), roles: z.array(Role).max(50) });

interface EnrollmentCode { agentId: string; resource: string }
interface AgentAccess { agentId: string; resource: string; roles: string[]; expiresAt: number }
interface Membership { roles: string[]; checkedAt: number }
interface MembershipLookup { until: number; result: Promise<Membership | null> }

const subject = (agent: AgentRecord) => `agent:${agent.name}@${agent.ownerId}`;
const organizer = (principal: Principal) => principal.roles.includes('organizer');

export class AgentError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

function checkClock(timestamp: string): number {
  const ms = Date.parse(timestamp);
  if (Math.abs(Date.now() - ms) > SKEW_MS) throw new AgentError(400, 'stale_timestamp', 'Timestamp is outside the five-minute window.');
  return ms;
}

function checkSignature(publicKey: string, statement: string, signature: string): void {
  const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI, Buffer.from(publicKey, 'base64url')]), type: 'spki', format: 'der' });
  if (!verify(null, Buffer.from(statement, 'utf8'), key, Buffer.from(signature, 'base64url'))) {
    throw new AgentError(401, 'invalid_signature', 'Signature does not match.');
  }
}

export class AgentAuth {
  private readonly membership = new Map<string, MembershipLookup>();

  constructor(private readonly store: AuthStore, private readonly config: AuthConfig, private readonly fetchDiscord: typeof fetch = fetch) {}

  /** Roles an organizer may assign to a service agent (MARS_SERVICE_AGENT_ROLES). */
  get serviceRoles(): readonly string[] {
    return this.config.serviceAgentRoles ?? DEFAULT_SERVICE_AGENT_ROLES;
  }

  list(principal: Principal): AgentRecord[] {
    return this.store.agents.list(this.config.discordGuildId, principal.subject, organizer(principal))
      .map(agent => ({ ...agent, expiresAt: this.expiry(agent) }));
  }

  // Enrolled key-pair service agents expire serviceAgentTtl after enrollment. Rows enrolled before
  // expiries existed have none stored, so they count from creation instead.
  private expiry(agent: AgentRecord): number | null {
    if (agent.kind !== 'service' || agent.expiresAt !== null) return agent.expiresAt;
    return agent.createdAt + (this.config.serviceAgentTtl ?? DEFAULT_SERVICE_AGENT_TTL);
  }

  // Narrowing MARS_SERVICE_AGENT_ROLES also narrows service agents that already exist.
  private allowedServiceRoles(roles: readonly string[]): string[] {
    return roles.filter(role => this.serviceRoles.includes(role));
  }

  register(principal: Principal, input: z.input<typeof Registration>): { agent: AgentRecord; credential: string; expiresAt: number } {
    const parsed = Registration.safeParse(input);
    if (!parsed.success) throw new AgentError(400, 'invalid_registration', 'Check the agent name and roles.');
    const { name, kind, credential, roles } = parsed.data;
    if (kind === 'service' && !organizer(principal)) throw new AgentError(403, 'access_denied', 'Only organizers can register service agents.');
    if (kind === 'service' && !roles.length) throw new AgentError(400, 'invalid_roles', 'Enter at least one role.');
    if (kind === 'service' && roles.some(role => !this.serviceRoles.includes(role))) {
      throw new AgentError(400, 'invalid_roles', `Service agents may only hold these roles: ${this.serviceRoles.join(', ')}.`);
    }
    if (kind === 'member' && !this.config.discordBotToken) {
      throw new AgentError(503, 'discord_unavailable', 'Member agent registration is unavailable.');
    }
    if (kind === 'member' && roles.length) throw new AgentError(400, 'invalid_roles', 'Member agents inherit Discord roles.');
    const time = now();
    const expiresAt = time + (credential === 'keypair' ? ENROLL_TTL : PAT_TTL);
    const agent: AgentRecord = { id: secret(), guildId: this.config.discordGuildId, ownerId: principal.subject, name, kind, credential,
      roles: [...new Set(roles)].sort(), publicKey: null, createdAt: time, lastUsedAt: null, revokedAt: null, expiresAt, enrolled: false };
    const raw = credential === 'keypair' ? secret() : `${TOKEN_PREFIX}${secret()}`;
    this.store.transaction(() => {
      if (this.store.agents.nameInUse(agent.guildId, agent.ownerId, kind, name, time)) {
        throw new AgentError(409, 'name_in_use', 'An active agent already uses that name.');
      }
      this.store.agents.create(agent);
      if (credential === 'keypair') {
        this.store.put('agent-enrollment', hash(raw), { agentId: agent.id, resource: this.config.resource } satisfies EnrollmentCode, expiresAt);
      } else {
        this.storeAccess(raw, agent, agent.roles, expiresAt);
      }
    });
    return { agent, credential: raw, expiresAt };
  }

  revoke(principal: Principal, id: string): boolean {
    return Id.safeParse(id).success && this.store.agents.revoke(this.config.discordGuildId, principal.subject, organizer(principal), id, now());
  }

  enroll({ code, publicKey, name, timestamp, signature }: z.output<typeof Enrollment>) {
    checkClock(timestamp);
    const codeHash = hash(code);
    return this.store.transaction(() => {
      const enrollment = this.store.get<EnrollmentCode>('agent-enrollment', codeHash);
      const agent = enrollment?.resource === this.config.resource ? this.activeAgent(enrollment.agentId) : undefined;
      if (!agent || agent.credential !== 'keypair' || agent.enrolled) {
        throw new AgentError(400, 'invalid_code', 'Enrollment code is invalid, expired, or already used.');
      }
      if (agent.name !== name) throw new AgentError(400, 'invalid_name', 'Name does not match the registration.');
      checkSignature(publicKey, `mars-agent-enroll|v1|${this.config.issuer}|${code}|${publicKey}|${name}|${timestamp}`, signature);
      this.store.agents.enroll(agent.id, publicKey,
        agent.kind === 'service' ? now() + (this.config.serviceAgentTtl ?? DEFAULT_SERVICE_AGENT_TTL) : null);
      this.store.delete('agent-enrollment', codeHash);
      return { agentId: agent.id, subject: subject(agent) };
    });
  }

  async mint({ agentId, audience, timestamp, signature }: z.output<typeof Mint>) {
    const proofTime = checkClock(timestamp);
    const agent = this.activeAgent(agentId);
    if (!agent?.publicKey) throw new AgentError(401, 'invalid_agent', 'Agent is not enrolled or has been revoked.');
    const statement = `mars-agent-token|v1|${this.config.issuer}|${agentId}|${audience}|${timestamp}`;
    checkSignature(agent.publicKey, statement, signature);
    const replayKey = hash(statement);
    const checkReplay = () => {
      if (this.store.get('agent-proof', replayKey)) throw new AgentError(409, 'replayed_proof', 'Sign a new timestamp.');
    };
    checkReplay();
    const membership = agent.kind === 'member' ? await this.ownerMembership(agent.ownerId) : undefined;
    if (membership === null) throw new AgentError(403, 'owner_not_member', 'The owner is no longer an accepted guild member with a Mars 2027 or organizer role.');
    const roles = membership?.roles ?? this.allowedServiceRoles(agent.roles);
    const raw = `${TOKEN_PREFIX}${secret()}`;
    return this.store.transaction(() => {
      const time = now();
      checkClock(timestamp);
      if (!this.activeAgent(agentId)) throw new AgentError(401, 'invalid_agent', 'Agent has been revoked.');
      checkReplay();
      const expiresAt = (membership ? Math.floor(membership.checkedAt / 1000) : time) + Math.min(TOKEN_TTL, this.config.sessionTtl);
      this.store.put('agent-proof', replayKey, true, Math.floor((proofTime + SKEW_MS) / 1000) + 1);
      this.storeAccess(raw, agent, roles, expiresAt);
      this.store.agents.touch(agentId, time);
      return { access_token: raw, token_type: 'Bearer', expires_in: expiresAt - time, scope: SCOPE,
        subject: subject(agent), ownerId: agent.ownerId, roles };
    });
  }

  verify(raw: string, digest: string): Promise<AuthInfo> | undefined {
    if (raw.startsWith(TOKEN_PREFIX) && raw.length === TOKEN_PREFIX.length + 43) return this.verifyAgent(raw, digest);
    return undefined;
  }

  private async verifyAgent(raw: string, digest: string): Promise<AuthInfo> {
    const unauthorized = () => new InvalidTokenError('Invalid or expired agent token');
    const access = this.store.get<AgentAccess>('agent-access', digest);
    const agent = access?.resource === this.config.resource ? this.activeAgent(access.agentId) : undefined;
    if (!access || !agent) throw unauthorized();
    let roles = agent.kind === 'service' ? this.allowedServiceRoles(access.roles) : access.roles;
    if (agent.credential === 'pat' && agent.kind === 'member') {
      const membership = await this.ownerMembership(agent.ownerId).catch(() => null);
      if (!membership || access.expiresAt <= now() || !this.activeAgent(agent.id)) throw unauthorized();
      roles = membership.roles;
    }
    const time = now();
    if (agent.lastUsedAt !== time) this.store.agents.touch(agent.id, time);
    return { token: raw, clientId: `agent:${agent.id}`, scopes: [SCOPE], expiresAt: access.expiresAt,
      resource: new URL(access.resource), extra: { subject: subject(agent), ownerId: agent.ownerId, roles,
        ...(agent.kind === 'service' ? { serviceName: agent.name } : {}) } };
  }

  private storeAccess(raw: string, agent: AgentRecord, roles: string[], expiresAt: number): void {
    this.store.put('agent-access', hash(raw), { agentId: agent.id, resource: this.config.resource, roles, expiresAt } satisfies AgentAccess, expiresAt);
  }

  private activeAgent(id: string): AgentRecord | undefined {
    const agent = this.store.agents.get(id);
    if (!agent || agent.guildId !== this.config.discordGuildId || agent.revokedAt !== null) return undefined;
    const expiresAt = this.expiry(agent);
    if (expiresAt === null || expiresAt > now()) return agent;
    return undefined;
  }

  private ownerMembership(id: string): Promise<Membership | null> {
    const cached = this.membership.get(id);
    if (cached && Date.now() < cached.until) return cached.result;
    const entry: MembershipLookup = { until: Infinity, result: this.fetchMembership(id).then(value => {
      entry.until = Date.now() + MEMBERSHIP_TTL_MS;
      return value;
    }, error => {
      if (this.membership.get(id) === entry) this.membership.delete(id);
      throw error;
    }) };
    this.membership.delete(id);
    if (this.membership.size >= 512) this.membership.delete(this.membership.keys().next().value!);
    this.membership.set(id, entry);
    return entry.result;
  }

  private async fetchMembership(id: string): Promise<Membership | null> {
    try {
      const member = await fetchGuildMember(this.fetchDiscord, this.config, id);
      // Member agents act for their owner, so they stop when the owner loses the cohort role.
      return member && hasRequiredRole(this.config, member.roles)
        ? { roles: communityRoles(this.config.roleMap, member.roles), checkedAt: Date.now() } : null;
    } catch {
      throw new AgentError(503, 'discord_unavailable', 'Could not check the owner’s Discord membership.');
    }
  }
}

export function agentProtocolRouter(store: AuthStore, agents: AgentAuth): Router {
  const router = Router();
  const parse = json({ limit: '4kb' });
  router.post('/enroll', authRateLimit(store, 'agent-enroll', 30), parse, (req, res) => {
    const request = Enrollment.safeParse(req.body);
    if (!request.success) { res.status(400).json({ error: 'invalid_request' }); return; }
    try { res.status(201).json(agents.enroll(request.data)); } catch (error) {
      if (!(error instanceof AgentError)) throw error;
      res.status(error.status).json({ error: error.code, error_description: error.message });
    }
  });
  router.post('/token', authRateLimit(store, 'agent-token', 120), parse, async (req, res) => {
    const request = Mint.safeParse(req.body);
    if (!request.success) { res.status(400).json({ error: 'invalid_request' }); return; }
    try { res.json(await agents.mint(request.data)); } catch (error) {
      if (!(error instanceof AgentError)) throw error;
      res.status(error.status).json({ error: error.code, error_description: error.message });
    }
  });
  return router;
}
