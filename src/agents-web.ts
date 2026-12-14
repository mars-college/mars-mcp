import { timingSafeEqual } from 'node:crypto';
import express, { type Request, type Response } from 'express';
import type { AuthConfig, Principal } from './auth-types.js';
import { AuthStore, hash } from './auth-store.js';
import { discordConfigured } from './auth-config.js';
import { authHeaders, authRateLimit, escapeHtml, htmlPage } from './auth-http.js';
import { getWebSession } from './auth-web-session.js';
import { AgentError, type AgentAuth } from './agent-auth.js';
import type { AgentRecord } from './agent-store.js';

const TITLE = 'Mars agents';
const NAME_RULE = '[a-zA-Z0-9_\\-]{1,80}';
const NAME_PATTERN = /^[a-zA-Z0-9_-]{1,80}$/;
const MAX_FIELD = 2048;

const csrfFor = (token: string, action: string): string => hash(`${token}:agents:${action}`);

function csrfValid(token: string, action: string, supplied: unknown): boolean {
  if (typeof supplied !== 'string') return false;
  const expected = Buffer.from(csrfFor(token, action));
  const actual = Buffer.from(supplied);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function field(body: unknown, key: string): string | undefined {
  const value = (body as Record<string, unknown> | undefined)?.[key];
  return typeof value === 'string' && value.length <= MAX_FIELD ? value : undefined;
}

function date(epoch: number | null): string {
  return epoch === null ? '—' : new Date(epoch * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}

function status(agent: AgentRecord, nowSeconds: number): string {
  if (agent.revokedAt !== null) return 'Revoked';
  if (agent.expiresAt !== null && agent.expiresAt <= nowSeconds) return 'Expired';
  if (agent.credential === 'keypair' && !agent.enrolled) return 'Awaiting enrollment';
  return 'Active';
}

function agentRow(agent: AgentRecord, token: string, nowSeconds: number): string {
  const state = status(agent, nowSeconds);
  const action = agent.revokedAt === null
    ? `<form method="post" action="/agents/revoke"><input type="hidden" name="csrf" value="${csrfFor(token, 'revoke')}"><input type="hidden" name="agentId" value="${escapeHtml(agent.id)}"><button>Revoke</button></form>`
    : '';
  const expiry = agent.expiresAt !== null && agent.revokedAt === null ? `<br>${state === 'Expired' ? 'Expired' : 'Expires'} ${date(agent.expiresAt)}` : '';
  const registeredBy = agent.kind === 'service' ? `<br>Registered by ${escapeHtml(agent.ownerId)}` : '';
  return `<tr><th scope="row">${escapeHtml(agent.name)}</th><td>${agent.kind === 'service' ? 'Service' : 'Member'} · ${agent.credential === 'keypair' ? 'Key pair' : 'Token'}${registeredBy}${agent.roles.length ? `<br>${agent.roles.map(escapeHtml).join(', ')}` : ''}</td><td>${state}${expiry}</td><td>${date(agent.createdAt)}</td><td>${date(agent.lastUsedAt)}</td><td>${date(agent.revokedAt)}</td><td>${action}</td></tr>`;
}

function nameInput(id: string): string {
  return `<label for="${id}">Name</label> <input id="${id}" name="name" required maxlength="80" pattern="${NAME_RULE}" autocomplete="off"> <small>Letters, numbers, - and _ (up to 80)</small>`;
}

function credentialInput(): string {
  return `<fieldset><legend>Credential</legend>
<label><input type="radio" name="credential" value="keypair" checked> Key pair (recommended)</label><br>
<label><input type="radio" name="credential" value="pat"> Personal access token (expires in 1 hour)</label>
</fieldset>`;
}

function memberForm(token: string, enabled: boolean): string {
  if (!enabled) return '<p>Member agents are unavailable: this server cannot check Discord membership without a bot token.</p>';
  return `<form method="post" action="/agents/register"><input type="hidden" name="csrf" value="${csrfFor(token, 'register')}"><input type="hidden" name="kind" value="member"><p>${nameInput('member-name')}</p>${credentialInput()}<p><button>Create member agent</button></p></form>`;
}

function serviceForm(token: string, allowed: readonly string[]): string {
  return `<h2>New service agent</h2><form method="post" action="/agents/register"><input type="hidden" name="csrf" value="${csrfFor(token, 'register')}"><input type="hidden" name="kind" value="service"><p>${nameInput('service-name')}</p><p><label for="service-roles">Roles</label> <input id="service-roles" name="roles" required maxlength="500" autocomplete="off" placeholder="${escapeHtml(allowed.join(', '))}"> <small>Comma-separated. Allowed: ${allowed.map(escapeHtml).join(', ')}</small></p>${credentialInput()}<p>Key-pair service agents expire; register a replacement before then and revoke the old one.</p><p><button>Create service agent</button></p></form>`;
}

function render(res: Response, principal: Principal, token: string, config: AuthConfig, agents: AgentAuth, notice?: string, code = 200): void {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const list = agents.list(principal);
  const organizer = principal.roles.includes('organizer');
  const rows = list.map(agent => agentRow(agent, token, nowSeconds)).join('');
  const table = rows
    ? `<article><table><thead><tr><th scope="col">Name</th><th scope="col">Type</th><th scope="col">Status</th><th scope="col">Created</th><th scope="col">Last used</th><th scope="col">Revoked</th><th scope="col"><span hidden>Action</span></th></tr></thead><tbody>${rows}</tbody></table></article>`
    : '<p>No agents yet. Create one below.</p>';
  const roles = principal.roles.length ? principal.roles.map(escapeHtml).join(', ') : 'none';
  const body = `${notice ? `<p role="alert">${escapeHtml(notice)}</p>` : ''}<p>Signed in as <strong>${escapeHtml(principal.username)}</strong> (${escapeHtml(principal.subject)})<br>Roles when you signed in: ${roles}</p><h2>${organizer ? 'Your agents and service agents' : 'Your agents'}</h2>${table}<h2>New member agent</h2>${memberForm(token, Boolean(config.discordBotToken))}${organizer ? serviceForm(token, agents.serviceRoles) : ''}`;
  htmlPage(res, TITLE, body, code, undefined, true);
}

function credentialPage(res: Response, name: string, credential: 'keypair' | 'pat', secretValue: string, expiresAt: number): void {
  const what = credential === 'keypair' ? 'Enrollment code' : 'Personal access token';
  const next = credential === 'keypair' ? 'Give the code to your agent to enroll its key pair.' : 'Use it as a bearer token for Mars MCP.';
  htmlPage(res, what, `<p><strong>${escapeHtml(name)}</strong> · Expires ${date(expiresAt)}.</p><p><code id="agent-credential">${escapeHtml(secretValue)}</code></p><p>Copy it now; it’s shown once. ${next}</p><p><a href="/agents">Back to agents</a></p>`, 201);
}

export function agentsWebRouter(store: AuthStore, config: AuthConfig, agents: AgentAuth): express.Router {
  const router = express.Router();
  router.use(authHeaders, express.urlencoded({ extended: false, limit: '8kb', parameterLimit: 12 }));
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!discordConfigured(config)) {
      htmlPage(res, TITLE, '<p>Discord sign-in is not available yet.</p>', 503);
      return;
    }
    next();
  });
  const session = (req: Request, res: Response) => {
    const found = getWebSession(req, store, config, 'agents');
    if (!found) htmlPage(res, TITLE, '<p><a class="button" href="/auth/agents">Sign in with Discord</a></p>', req.method === 'POST' ? 403 : 200);
    return found;
  };

  router.get('/', (req, res) => {
    const found = session(req, res);
    if (found) render(res, found.principal, found.token, config, agents);
  });

  router.post('/register', authRateLimit(store, 'agents-web', 30), (req, res) => {
    const found = session(req, res);
    if (!found) return;
    const { principal, token } = found;
    if (!csrfValid(token, 'register', field(req.body, 'csrf'))) {
      render(res, principal, token, config, agents, 'The form expired. Try again.', 403);
      return;
    }
    const name = field(req.body, 'name') ?? '';
    const kind = field(req.body, 'kind');
    const credential = field(req.body, 'credential');
    if (kind !== 'member' && kind !== 'service') { render(res, principal, token, config, agents, 'Choose a member or service agent.', 400); return; }
    if (credential !== 'keypair' && credential !== 'pat') { render(res, principal, token, config, agents, 'Choose a credential type.', 400); return; }
    if (!NAME_PATTERN.test(name)) { render(res, principal, token, config, agents, 'Names use letters, numbers, - and _, up to 80 characters.', 400); return; }
    let roles: string[] = [];
    if (kind === 'service') {
      roles = [...new Set((field(req.body, 'roles') ?? '').split(',').map(role => role.trim()).filter(Boolean))];
      if (!roles.length) { render(res, principal, token, config, agents, 'Enter at least one role.', 400); return; }
    }
    try {
      const result = agents.register(principal, { name, kind, credential, roles });
      credentialPage(res, result.agent.name, credential, result.credential, result.expiresAt);
    } catch (error) {
      if (!(error instanceof AgentError)) throw error;
      render(res, principal, token, config, agents, error.message, error.status);
    }
  });

  router.post('/revoke', authRateLimit(store, 'agents-web', 30), (req, res) => {
    const found = session(req, res);
    if (!found) return;
    const { principal, token } = found;
    if (!csrfValid(token, 'revoke', field(req.body, 'csrf'))) {
      render(res, principal, token, config, agents, 'The form expired. Try again.', 403);
      return;
    }
    const agentId = field(req.body, 'agentId') ?? '';
    if (!agents.revoke(principal, agentId)) {
      render(res, principal, token, config, agents, 'That agent was not found or you cannot revoke it.', 404);
      return;
    }
    res.redirect(303, '/agents');
  });

  router.use((_req, res) => htmlPage(res, 'Not found', '<p><a href="/agents">Mars agents</a></p>', 404));
  return router;
}
