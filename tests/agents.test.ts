import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.js';
import type { AuthConfig } from '../src/auth-types.js';

const demoUri = 'mars://demo/role-gated';
const ownerId = '42';
const legacyToken = 'synthetic-legacy-service-token';
// Raw Discord role ID required for access (the Mars 2027 role in production); it maps to no community role.
const COHORT = '27';

type Browser = (path: string, fields?: Record<string, string>) => Promise<Response>;

interface Fixture {
  origin: string;
  member: { present: boolean; roles: string[]; botLookups: number };
  config: AuthConfig;
  browser(): Browser;
  jsonPost(path: string, payload: unknown): Promise<Response>;
  rpc(token: string, method?: string, params?: object): Promise<Response>;
  advance(milliseconds: number): void;
}

interface AgentKey {
  publicKey: string;
  sign(statement: string): string;
}

interface EnrollmentProof {
  code: string;
  publicKey: string;
  name: string;
  timestamp: string;
  signature: string;
}

interface MintProof {
  agentId: string;
  audience: string;
  timestamp: string;
  signature: string;
}

async function fixture(t: TestContext, { roles = [COHORT, '22'], bot = true }: { roles?: string[]; bot?: boolean } = {}): Promise<Fixture> {
  let time = Date.now();
  t.mock.method(Date, 'now', () => time);
  const advance = (milliseconds: number) => { time += milliseconds; };
  const dir = mkdtempSync(join(tmpdir(), 'mars-agents-'));
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const config: AuthConfig = {
    issuer: origin, resource: `${origin}/mcp`, databasePath: join(dir, 'auth.sqlite'),
    discordClientId: '1', discordClientSecret: 'fixture-secret', discordGuildId: '3',
    ...(bot ? { discordBotToken: 'fixture-bot-token' } : {}),
    roleMap: { '22': 'demo-reader', '99': 'organizer' }, requiredRoles: [COHORT, 'organizer'], sessionTtl: 900,
    serviceAgentRoles: ['demo-reader', 'mars-2027'],
    servicePrincipals: [{ name: 'fixture', tokenSha256: createHash('sha256').update(legacyToken).digest('hex'), roles: ['demo-reader'] }],
  };
  const member = { present: true, roles: [...roles], botLookups: 0 };
  const fetchDiscord: typeof fetch = async (input, options) => {
    const path = new URL(String(input)).pathname;
    const authorization = new Headers(options?.headers).get('authorization');
    if (path === '/api/v10/guilds/3/members/42') {
      member.botLookups++;
      assert.equal(bot && authorization === 'Bot fixture-bot-token', true);
      assert.equal(options?.method ?? 'GET', 'GET');
    } else {
      if (path === '/api/v10/oauth2/token') return Response.json({ access_token: 'fixture-oauth-token' });
      assert.equal(authorization === 'Bearer fixture-oauth-token', true);
      if (path === '/api/v10/users/@me') return Response.json({ id: ownerId, username: 'Test Martian' });
      if (path !== '/api/v10/users/@me/guilds/3/member') throw new Error('Unexpected Discord fixture request');
    }
    return member.present ? Response.json({ roles: member.roles }) : new Response(null, { status: 404 });
  };
  const { app, store } = createApp(config, { fetchDiscord });
  server.on('request', app);
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    await closed;
    store.close();
    rmSync(dir, { recursive: true });
  });

  function browser() {
    const cookies = new Map<string, { path: string; pair: string }>();
    return async (path: string, fields?: Record<string, string>) => {
      const url = new URL(path, origin);
      const cookie = [...cookies.values()]
        .filter(entry => url.pathname === entry.path || url.pathname.startsWith(entry.path.endsWith('/') ? entry.path : `${entry.path}/`))
        .map(entry => entry.pair).join('; ');
      const response = await fetch(url, { redirect: 'manual', method: fields ? 'POST' : 'GET',
        headers: { ...(cookie ? { Cookie: cookie } : {}), ...(fields ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
        body: fields ? new URLSearchParams(fields) : undefined });
      for (const value of response.headers.getSetCookie()) {
        const pair = value.split(';', 1)[0]!;
        const cookiePath = /;\s*Path=([^;]+)/i.exec(value)?.[1] ?? (url.pathname.slice(0, url.pathname.lastIndexOf('/')) || '/');
        cookies.set(`${cookiePath}:${pair.split('=', 1)[0]}`, { path: cookiePath, pair });
      }
      return response;
    };
  }

  const jsonPost = (path: string, payload: unknown) => fetch(new URL(path, origin), {
    redirect: 'manual', method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  const rpc = (token: string, method = 'resources/list', params = {}) => fetch(config.resource, {
    redirect: 'manual', method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return { origin, member, config, browser, jsonPost, rpc, advance };
}

async function expectStatus(request: Promise<Response>, status: number, reason?: string) {
  const response = await request;
  await response.arrayBuffer();
  assert.equal(response.status, status, reason);
}

function location(response: Response) {
  const value = response.headers.get('location');
  assert.ok(value, 'expected a redirect');
  return value;
}

async function login(f: Fixture, browse: Browser) {
  const start = await browse('/auth/agents');
  assert.equal(start.status, 303);
  const discord = new URL(location(start));
  await start.arrayBuffer();
  assert.equal(discord.origin, 'https://discord.com');
  const state = discord.searchParams.get('state');
  assert.ok(state, 'Discord authorization requires state');
  const callback = await browse(`/auth/discord/callback?${new URLSearchParams({ state, code: 'fixture-code' })}`);
  assert.equal(callback.status, 303);
  assert.equal(new URL(location(callback), f.origin).pathname, '/agents');
  await callback.arrayBuffer();
}

function formFields(html: string, action: string) {
  const form = [...html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/g)]
    .find(match => match[1]!.includes(`action="${action}"`));
  assert.ok(form, `expected a form for ${action}`);
  const fields: Record<string, string> = {};
  for (const [tag] of form[2]!.matchAll(/<input\b[^>]*>/g)) {
    if (!tag.includes('type="hidden"')) continue;
    const name = /\bname="([^"]+)"/.exec(tag)?.[1];
    const value = /\bvalue="([^"]*)"/.exec(tag)?.[1];
    if (name && value !== undefined) fields[name] = value;
  }
  assert.ok(fields.csrf, `expected CSRF field for ${action}`);
  return fields;
}

async function agentForm(browse: Browser, action: 'register' | 'revoke') {
  const page = await browse('/agents');
  assert.equal(page.status, 200);
  return formFields(await page.text(), `/agents/${action}`);
}

async function register(browse: Browser, name: string, kind = 'member', credential = 'keypair', roles = '') {
  const { csrf } = await agentForm(browse, 'register');
  const result = await browse('/agents/register', { csrf: csrf!, name, kind, credential, ...(roles ? { roles } : {}) });
  assert.equal(result.status, 201);
  assert.match(result.headers.get('content-type') ?? '', /^text\/html\b/);
  const value = /<code\s+id="agent-credential">([^<]+)<\/code>/.exec(await result.text())?.[1];
  assert.ok(value, 'expected a one-time credential');
  return value;
}

async function revoke(f: Fixture, browse: Browser, fields: Record<string, string>) {
  const result = await browse('/agents/revoke', fields);
  assert.equal(result.status, 303);
  assert.equal(new URL(location(result), f.origin).pathname, '/agents');
  await result.arrayBuffer();
}

function agentKey(): AgentKey {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { publicKey: publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64url'),
    sign: (statement: string) => sign(null, Buffer.from(statement, 'utf8'), privateKey).toString('base64url') };
}

function enrollProof(issuer: string, code: string, name: string, key: AgentKey,
  timestamp = new Date(Date.now()).toISOString(), publicKey = key.publicKey): EnrollmentProof {
  return { code, publicKey, name, timestamp, signature: key.sign(`mars-agent-enroll|v1|${issuer}|${code}|${publicKey}|${name}|${timestamp}`) };
}

function tokenProof(issuer: string, agentId: string, key: AgentKey,
  timestamp = new Date(Date.now()).toISOString(), audience = 'mcp'): MintProof {
  return { agentId, audience, timestamp, signature: key.sign(`mars-agent-token|v1|${issuer}|${agentId}|${audience}|${timestamp}`) };
}

function assertRawId(value: string) {
  assert.equal(typeof value, 'string');
  const bytes = Buffer.from(value, 'base64url');
  assert.ok(bytes.length === 32 && bytes.toString('base64url') === value, 'expected 32 canonical base64url bytes');
}

function noncanonical(value: string) {
  // At both supported lengths the low bit of the last digit is a zero padding bit.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  return value.slice(0, -1) + alphabet[alphabet.indexOf(value.at(-1)!) ^ 1];
}

async function enroll(f: Fixture, proof: EnrollmentProof) {
  const response = await f.jsonPost('/agents/enroll', proof);
  assert.equal(response.status, 201);
  const { agentId, subject } = await response.json();
  assertRawId(agentId);
  assert.equal(subject, `agent:${proof.name}@${ownerId}`);
  return agentId as string;
}

async function mint(f: Fixture, proof: MintProof, name: string, roles: string[]) {
  const response = await f.jsonPost('/agents/token', proof);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.token_type, 'Bearer');
  assert.equal(body.scope, 'mars.read');
  assert.equal(body.subject, `agent:${name}@${ownerId}`);
  assert.equal(body.ownerId, ownerId);
  assert.deepEqual([...body.roles].sort(), [...roles].sort());
  assert.ok(Number.isInteger(body.expires_in) && body.expires_in > 0 && body.expires_in <= 300);
  assert.equal(typeof body.access_token, 'string');
  assert.ok(body.access_token.length > 0, 'expected a bearer');
  return body.access_token as string;
}

async function rpcResult(request: Promise<Response>) {
  const response = await request;
  assert.equal(response.status, 200);
  if (response.headers.get('content-type')?.includes('text/event-stream')) {
    const data = (await response.text()).split(/\r?\n/).find(line => line.startsWith('data:'));
    assert.ok(data, 'expected an SSE result');
    return JSON.parse(data.slice(5));
  }
  return response.json();
}

async function assertDemo(f: Fixture, token: string, permitted: boolean) {
  const { result } = await rpcResult(f.rpc(token));
  assert.deepEqual(result.resources.map((entry: { uri: string }) => entry.uri), permitted ? [demoUri] : []);
  const read = await rpcResult(f.rpc(token, 'resources/read', { uri: demoUri }));
  if (permitted) assert.match(JSON.stringify(read.result?.contents), /Copper Finch/);
  else {
    assert.equal(typeof read.error?.code, 'number');
    assert.doesNotMatch(JSON.stringify(read), /Copper Finch/);
  }
}

test('browser session and form CSRF protect registration and revocation of an issued bearer', async t => {
  const f = await fixture(t);
  const browse = f.browser();
  const anonymous = await browse('/agents');
  assert.equal(anonymous.status, 200);
  assert.match(await anonymous.text(), /href="\/auth\/agents"/);
  await login(f, browse);
  const form = await agentForm(browse, 'register');
  const fields = { name: 'member_agent', kind: 'member', credential: 'keypair' };
  await expectStatus(f.browser()('/agents/register', { ...form, ...fields }), 403, 'cannot use a CSRF token without its session');
  await expectStatus(browse('/agents/register', { ...fields, csrf: 'wrong' }), 403);
  await expectStatus(browse('/agents/register', { ...form, ...fields, kind: 'service', roles: 'demo-reader' }), 403);

  const code = await register(browse, fields.name);
  assertRawId(code);
  const key = agentKey();
  const id = await enroll(f, enrollProof(f.origin, code, fields.name, key));
  const bearer = await mint(f, tokenProof(f.origin, id, key), fields.name, ['member', 'demo-reader']);
  await assertDemo(f, bearer, true);

  const revocation = await agentForm(browse, 'revoke');
  assert.ok(revocation.agentId === id, 'revocation form targets the enrolled agent');
  await expectStatus(browse('/agents/revoke', { ...revocation, csrf: 'wrong' }), 403);
  await assertDemo(f, bearer, true);
  await revoke(f, browse, revocation);
  await expectStatus(f.rpc(bearer), 401);
  f.advance(1_000);
  await expectStatus(f.jsonPost('/agents/token', tokenProof(f.origin, id, key)), 401);
});

test('enrollment checks signatures, canonical wire encodings, timestamps, and single use', async t => {
  const f = await fixture(t);
  const browse = f.browser();
  await login(f, browse);
  const name = 'signed_agent';
  const code = await register(browse, name);
  const key = agentKey();
  const proof = enrollProof(f.origin, code, name, key);
  const submit = (payload: typeof proof) => f.jsonPost('/agents/enroll', payload);
  await expectStatus(submit({ ...proof, signature: agentKey().sign('not the enrollment statement') }), 401);
  await expectStatus(submit(enrollProof(`${f.origin}/other`, code, name, key)), 401, 'statement binds the issuer');
  await expectStatus(submit({ ...proof, signature: `${proof.signature}==` }), 400);
  await expectStatus(submit({ ...proof, signature: noncanonical(proof.signature) }), 400, 'reject alternate spelling of the same signature bytes');
  await expectStatus(submit(enrollProof(f.origin, code, name, key, proof.timestamp, noncanonical(key.publicKey))), 400);
  await expectStatus(submit(enrollProof(f.origin, code, 'bad|name', key)), 400);
  await expectStatus(submit(enrollProof(f.origin, code, name, key, proof.timestamp.replace('Z', '+00:00'))), 400);
  await expectStatus(submit(enrollProof(f.origin, code, name, key, new Date(Date.now() - 301_000).toISOString())), 400);
  await enroll(f, proof);
  await expectStatus(submit(enrollProof(f.origin, code, name, agentKey())), 400, 'a new proof cannot reuse an enrollment code');
});

test('enrollment codes last ten minutes independently of the signed proof timestamp', async t => {
  const f = await fixture(t);
  const browse = f.browser();
  await login(f, browse);
  const live = await register(browse, 'still_live');
  const expired = await register(browse, 'now_expired');
  const key = agentKey();
  f.advance(599_000);
  await enroll(f, enrollProof(f.origin, live, 'still_live', key));
  f.advance(2_000);
  await expectStatus(f.jsonPost('/agents/enroll', enrollProof(f.origin, expired, 'now_expired', agentKey())), 400);
});

test('token minting validates its proof, rejects replay, and caps bearer lifetime at five minutes', async t => {
  const f = await fixture(t);
  const browse = f.browser();
  await login(f, browse);
  const name = 'bearer_agent';
  const key = agentKey();
  const id = await enroll(f, enrollProof(f.origin, await register(browse, name), name, key));
  const proof = tokenProof(f.origin, id, key);
  const submit = (payload: typeof proof) => f.jsonPost('/agents/token', payload);
  await expectStatus(submit(tokenProof(f.origin, id, agentKey())), 401);
  await expectStatus(submit(tokenProof(f.origin, randomBytes(32).toString('base64url'), key)), 401);
  await expectStatus(submit(tokenProof(f.origin, noncanonical(id), key)), 400);
  await expectStatus(submit({ ...proof, signature: noncanonical(proof.signature) }), 400);
  await expectStatus(submit(tokenProof(f.origin, id, key, proof.timestamp, 'different-audience')), 400);
  await expectStatus(submit(tokenProof(f.origin, id, key, proof.timestamp.replace(/\.\d{3}Z$/, 'Z'))), 400);
  await expectStatus(submit(tokenProof(f.origin, id, key, new Date(Date.now() + 301_000).toISOString())), 400);
  const bearer = await mint(f, proof, name, ['member', 'demo-reader']);
  await expectStatus(submit(proof), 409);
  await assertDemo(f, bearer, true);
  f.advance(301_000);
  await expectStatus(f.rpc(bearer), 401);
  const replacement = await mint(f, tokenProof(f.origin, id, key), name, ['member', 'demo-reader']);
  await assertDemo(f, replacement, true);
});

test('member minting refreshes the Discord role snapshot after the 15-second cache', async t => {
  const f = await fixture(t);
  const browse = f.browser();
  await login(f, browse);
  const name = 'live_member';
  const key = agentKey();
  const id = await enroll(f, enrollProof(f.origin, await register(browse, name), name, key));
  const bearer = await mint(f, tokenProof(f.origin, id, key), name, ['member', 'demo-reader']);
  await assertDemo(f, bearer, true);
  const lookups = f.member.botLookups;
  assert.ok(lookups > 0, 'member permissions come from a Discord bot lookup');

  f.member.roles = [COHORT];
  f.advance(14_000);
  const cachedBearer = await mint(f, tokenProof(f.origin, id, key), name, ['member', 'demo-reader']);
  await assertDemo(f, cachedBearer, true);
  assert.equal(f.member.botLookups, lookups);
  f.advance(2_000);
  const updatedBearer = await mint(f, tokenProof(f.origin, id, key), name, ['member']);
  await assertDemo(f, updatedBearer, false);
  await assertDemo(f, bearer, true);
  assert.ok(f.member.botLookups > lookups);

  f.member.present = false;
  f.advance(16_000);
  await expectStatus(f.jsonPost('/agents/token', tokenProof(f.origin, id, key)), 403);
});

test('organizer-created service agents keep their assigned roles without refreshing Discord membership', async t => {
  const f = await fixture(t, { roles: ['99'] });
  const organizer = f.browser();
  await login(f, organizer);
  const name = 'fixed_service';
  const key = agentKey();
  const id = await enroll(f, enrollProof(f.origin, await register(organizer, name, 'service', 'keypair', 'demo-reader'), name, key));
  const revocation = await agentForm(organizer, 'revoke');
  assert.ok(revocation.agentId === id, 'revocation form targets the service agent');
  const bearer = await mint(f, tokenProof(f.origin, id, key), name, ['demo-reader']);
  await assertDemo(f, bearer, true);
  await assertDemo(f, legacyToken, true);

  // The same owner signed in as an ordinary member cannot revoke a service.
  f.member.roles = [COHORT];
  const ordinary = f.browser();
  await login(f, ordinary);
  await register(ordinary, 'ordinary_member', 'member', 'pat');
  const { csrf } = await agentForm(ordinary, 'revoke');
  await expectStatus(ordinary('/agents/revoke', { csrf: csrf!, agentId: id }), 404);
  f.member.present = false;
  f.advance(16_000);
  await assertDemo(f, bearer, true);
  const replacement = await mint(f, tokenProof(f.origin, id, key), name, ['demo-reader']);
  await assertDemo(f, replacement, true);
  assert.equal(f.member.botLookups, 0);

  await revoke(f, organizer, revocation);
  await expectStatus(f.rpc(replacement), 401);
  await assertDemo(f, legacyToken, true);
});

test('an organizer can create and use a service agent without a Discord bot token', async t => {
  const f = await fixture(t, { roles: ['99'], bot: false });
  const browse = f.browser();
  await login(f, browse);
  const name = 'botless_service';
  const key = agentKey();
  const id = await enroll(f, enrollProof(f.origin, await register(browse, name, 'service', 'keypair', 'demo-reader'), name, key));
  const bearer = await mint(f, tokenProof(f.origin, id, key), name, ['demo-reader']);
  await assertDemo(f, bearer, true);
});

test('member PATs are directly usable, recheck role permissions, and can be revoked', async t => {
  const f = await fixture(t);
  const browse = f.browser();
  await login(f, browse);
  const pat = await register(browse, 'revocable_pat', 'member', 'pat');
  await assertDemo(f, pat, true);
  f.member.roles = [COHORT];
  f.advance(16_000);
  await assertDemo(f, pat, false);
  await revoke(f, browse, await agentForm(browse, 'revoke'));
  await expectStatus(f.rpc(pat), 401);
});

test('member PATs survive the short bearer window but expire after one hour at most', async t => {
  const f = await fixture(t);
  const browse = f.browser();
  await login(f, browse);
  const pat = await register(browse, 'expiring_pat', 'member', 'pat');
  await assertDemo(f, pat, true);
  f.advance(301_000);
  await assertDemo(f, pat, true);
  f.advance(3_300_000);
  await expectStatus(f.rpc(pat), 401);
});

test('the Python/OpenSSL client enrolls a private key and mints a usable MCP bearer', async t => {
  const openssl = spawnSync('openssl', ['version'], { encoding: 'utf8', timeout: 5_000 });
  if (process.platform === 'win32' || !/^OpenSSL 3\./.test(openssl.stdout ?? '') ||
    spawnSync('python3', ['--version'], { timeout: 5_000 }).status !== 0) {
    t.skip('Requires Python and OpenSSL 3 on a POSIX host');
    return;
  }
  const f = await fixture(t);
  const browse = f.browser();
  await login(f, browse);
  const dir = mkdtempSync(join(tmpdir(), 'mars-agent-key-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const key = join(dir, 'finch.pem');
  const script = fileURLToPath(new URL('../skills/mars-mcp/scripts/mars-agent.py', import.meta.url));
  const cli = (args: string[], input = '') => {
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    const child = execFile('python3', [script, '--base-url', f.origin, ...args, '--key', key], {
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }, timeout: 10_000,
    }, (error, stdout) => {
      if (error) reject(new Error(`mars-agent.py ${args[0]} failed`));
      else resolve(stdout);
    });
    child.stdin!.on('error', reject);
    child.stdin!.end(input);
    return promise;
  };
  await cli(['keygen']);
  assert.equal(statSync(key).mode & 0o777, 0o600);
  const code = await register(browse, 'finch');
  const { agentId, subject } = JSON.parse(await cli(['enroll', '--name', 'finch'], `${code}\n`));
  assertRawId(agentId);
  assert.equal(subject, 'agent:finch@42');
  const token = (await cli(['token', '--agent-id', agentId])).trim();
  await assertDemo(f, token, true);
});

test('member agents stop working once the owner loses the Mars 2027 role', async t => {
  const f = await fixture(t);
  const browse = f.browser();
  await login(f, browse);
  const pat = await register(browse, 'cohort_pat', 'member', 'pat');
  const key = agentKey();
  const id = await enroll(f, enrollProof(f.origin, await register(browse, 'cohort_key'), 'cohort_key', key));
  await assertDemo(f, pat, true);
  f.member.roles = ['22']; // Still a guild member with a content role, but outside the cohort.
  f.advance(16_000);
  await expectStatus(f.rpc(pat), 401);
  await expectStatus(f.jsonPost('/agents/token', tokenProof(f.origin, id, key)), 403);
  // A non-cohort member cannot sign in to the agents page either (login expects a 303).
  await assert.rejects(login(f, f.browser()), /403/);
});

test('service agents are bound to the role allowlist, narrowed live, and expire after the service TTL', async t => {
  const f = await fixture(t, { roles: ['99'] });
  const organizer = f.browser();
  await login(f, organizer);
  const { csrf } = await agentForm(organizer, 'register');
  for (const roles of ['organizer', 'demo-reader, organizer', 'mars-2026']) {
    const refused = await organizer('/agents/register', { csrf: csrf!, name: 'escalating_service', kind: 'service', credential: 'keypair', roles });
    assert.equal(refused.status, 400, roles);
    assert.match(await refused.text(), /Service agents may only hold these roles: demo-reader, mars-2027/);
  }
  const page = await (await organizer('/agents')).text();
  assert.match(page, /Allowed: demo-reader, mars-2027/);

  const name = 'expiring_service';
  const key = agentKey();
  const id = await enroll(f, enrollProof(f.origin, await register(organizer, name, 'service', 'keypair', 'demo-reader, mars-2027'), name, key));
  await mint(f, tokenProof(f.origin, id, key), name, ['demo-reader', 'mars-2027']);
  assert.match(await (await organizer('/agents')).text(), /Expires \d{4}-\d{2}-\d{2}/, 'the page shows the service expiry');
  const pat = await register(organizer, 'pat_service', 'service', 'pat', 'demo-reader');
  await assertDemo(f, pat, true);

  // Removing a role from the allowlist removes it from existing service agents at their next use.
  f.config.serviceAgentRoles = ['mars-2027'];
  f.advance(1_000); // A fresh timestamp: mint proofs are single-use.
  await mint(f, tokenProof(f.origin, id, key), name, ['mars-2027']);
  await assertDemo(f, pat, false);
  f.config.serviceAgentRoles = ['demo-reader', 'mars-2027'];

  f.advance(89 * 86_400_000);
  await mint(f, tokenProof(f.origin, id, key), name, ['demo-reader', 'mars-2027']);
  f.advance(2 * 86_400_000);
  await expectStatus(f.jsonPost('/agents/token', tokenProof(f.origin, id, key)), 401);
  const later = f.browser();
  await login(f, later);
  assert.match(await (await later('/agents')).text(), /Expired/);
});
