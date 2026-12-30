import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createApp } from '../src/app.js';
import type { AuthConfig } from '../src/auth-types.js';
import type { MarsResourceOptions } from '../src/resources.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';


interface BrowserFixture {
  config: AuthConfig;
  origin: string;
  browse(path: string, fields?: Record<string, string>): Promise<Response>;
  jsonPost(path: string, payload: unknown): Promise<Response>;
}
// Raw Discord role ID standing in for the Mars 2027 role; it maps to no community role.
const COHORT = '27';

// `roles` is read live, so tests can change Discord roles between membership checks.
// Unless `cohort` is false, the member also holds the required cohort role.
async function fixture(t: TestContext, membership = true, roles: string[] = ['22', '99'],
  resources: MarsResourceOptions = {}, cohort: { has: boolean } = { has: true }): Promise<BrowserFixture> {
  const dir = mkdtempSync(join(tmpdir(), 'mars-browser-'));
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const config: AuthConfig = { issuer: origin, resource: `${origin}/mcp`, databasePath: join(dir, 'auth.sqlite'),
    discordClientId: '1', discordClientSecret: 'fixture-secret', discordGuildId: '3', discordBotToken: 'fixture-bot',
    roleMap: { '22': 'season:2022', '77': 'demo-reader' }, requiredRoles: [COHORT, 'organizer'], sessionTtl: 900 };
  const fetchDiscord: typeof fetch = async (input, options) => {
    const url = String(input);
    if (url.endsWith('/oauth2/token')) return Response.json({ access_token: 'private-discord-token' });
    if (url === 'https://discord.com/api/v10/guilds/3/members/42') {
      assert.equal(new Headers(options?.headers).get('Authorization'), 'Bot fixture-bot');
      return membership ? Response.json({ roles: cohort.has ? [COHORT, ...roles] : roles }) : new Response(null, { status: 404 });
    }
    assert.equal(new Headers(options?.headers).get('Authorization'), 'Bearer private-discord-token');
    if (url.endsWith('/users/@me')) return Response.json({ id: '42', username: 'Test Martian' });
    if (url.endsWith('/users/@me/guilds/3/member')) {
      return membership ? Response.json({ roles: cohort.has ? [COHORT, ...roles] : roles }) : Response.json({ message: 'Not a member' }, { status: 404 });
    }
    throw new Error('Unexpected Discord request');
  };
  const { app, store } = createApp(config, { fetchDiscord, ...resources });
  server.on('request', app);
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close(); rmSync(dir, { recursive: true });
  });
  let cookie = '';
  const browse = async (path: string, fields?: Record<string, string>) => {
    const response = await fetch(new URL(path, origin), { redirect: 'manual', method: fields ? 'POST' : 'GET',
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(fields ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
      body: fields ? new URLSearchParams(fields) : undefined });
    const set = response.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0]!;
    return response;
  };
  const jsonPost = (path: string, payload: unknown) => fetch(`${origin}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), redirect: 'manual',
  });
  return { config, origin, browse, jsonPost };
}

function fields(html: string): Record<string, string> {
  return Object.fromEntries([...html.matchAll(/type="hidden" name="([^"]+)" value="([^"]*)"/g)].map(match => [match[1]!, match[2]!]));
}

async function discordCallback(f: BrowserFixture, connect: Response) {
  const redirect = await f.browse('/auth/discord', fields(await connect.text()));
  assert.equal(redirect.status, 303);
  const discordUrl = new URL(redirect.headers.get('location')!);
  assert.equal(discordUrl.origin, 'https://discord.com');
  const state = discordUrl.searchParams.get('state')!;
  assert.equal((await f.browse('/auth/discord/callback?state=wrong&code=x')).status, 400);
  // Another browser cannot consume a legitimate callback.
  const callback = `/auth/discord/callback?${new URLSearchParams({ state, code: 'fixture-code' })}`;
  assert.equal((await fetch(f.origin + callback, { redirect: 'manual' })).status, 400);
  const complete = await f.browse(callback);
  assert.equal((await f.browse(callback)).status, 400);
  return complete;
}

async function resourceClient(t: TestContext, f: BrowserFixture) {
  const device = await (await f.jsonPost('/auth/device', {})).json();
  const verify = await f.browse('/auth/verify');
  const connect = await f.browse('/auth/verify', { ...fields(await verify.text()), user_code: device.user_code });
  const callback = await discordCallback(f, connect);
  const approval = await f.browse(callback.headers.get('location')!);
  assert.equal((await f.browse('/auth/approve', { ...fields(await approval.text()), decision: 'approve' })).status, 200);
  const response = await f.jsonPost('/auth/token', { device_code: device.device_code });
  assert.equal(response.status, 200);
  const { access_token } = await response.json();
  const headers = { Authorization: `Bearer ${access_token}` };
  const client = new Client({ name: 'rbac-test', version: '1.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(f.config.resource), { requestInit: { headers } }));
  t.after(() => client.close());
  return { client, headers };
}

test('DCR MCP client refreshes automatically after access expires, without another Discord login', async t => {
  const f = await fixture(t);
  const unauth = await f.jsonPost('/mcp', {});
  assert.equal(unauth.status, 401);
  assert.match(unauth.headers.get('www-authenticate')!, /oauth-protected-resource\/mcp/);
  const metadata = await (await fetch(`${f.origin}/.well-known/oauth-authorization-server`)).json();
  assert.equal(metadata.issuer, f.origin);
  assert.deepEqual(metadata.grant_types_supported, ['authorization_code', 'refresh_token']);
  const registered = await f.jsonPost('/register', { client_name: 'Test MCP client', redirect_uris: ['http://127.0.0.1:4567/callback'],
    token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'] });
  assert.equal(registered.status, 201);
  const client = await registered.json();
  assert.deepEqual(client.grant_types, ['authorization_code', 'refresh_token']);
  const verifier = 'a'.repeat(43);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const params = new URLSearchParams({ client_id: client.client_id, redirect_uri: 'http://127.0.0.1:9876/callback',
    resource: f.config.resource, response_type: 'code', scope: 'mars.read', state: 'client-state',
    code_challenge: challenge, code_challenge_method: 'S256' });
  const start = await f.browse(`/authorize?${params}`);
  assert.equal(start.status, 302);
  const connect = await f.browse(start.headers.get('location')!);
  const callback = await discordCallback(f, connect);
  assert.equal(callback.status, 303);
  const approval = await f.browse(callback.headers.get('location')!);
  const approvalHtml = await approval.text();
  assert.match(approvalHtml, /Test Martian/);
  assert.match(approvalHtml, /season:2022/);
  assert.equal((await f.browse('/auth/approve', { ...fields(approvalHtml), csrf: 'wrong', decision: 'approve' })).status, 400);
  const result = await f.browse('/auth/approve', { ...fields(approvalHtml), decision: 'approve' });
  const redirect = await clientReturn(result);
  assert.equal(redirect.origin, 'http://127.0.0.1:9876');
  assert.equal(redirect.searchParams.get('state'), 'client-state');
  const tokenRequest = { client_id: client.client_id, grant_type: 'authorization_code', code: redirect.searchParams.get('code')!,
    code_verifier: verifier, redirect_uri: 'http://127.0.0.1:9876/callback', resource: f.config.resource };
  const tokenResponse = await f.browse('/token', tokenRequest);
  assert.equal(tokenResponse.status, 200);
  const token = await tokenResponse.json() as OAuthTokens;
  assert.ok(token.refresh_token);
  assert.equal(token.token_type, 'Bearer');
  assert.equal((await f.browse('/token', tokenRequest)).status, 400);
  const headers = { Authorization: `Bearer ${token.access_token}` };
  const identity = await (await fetch(`${f.origin}/auth/me`, { headers })).json();
  assert.equal(identity.subject, '42');
  assert.deepEqual(identity.roles, ['member', 'season:2022']);
  let tokens = token;
  const mcp = new Client({ name: 'refresh-test', version: '1.0' });
  t.after(() => mcp.close());
  await mcp.connect(new StreamableHTTPClientTransport(new URL(f.config.resource), {
    authProvider: {
      redirectUrl: params.get('redirect_uri')!,
      clientMetadata: client,
      clientInformation: () => client,
      tokens: () => tokens,
      saveTokens: value => { tokens = value; },
      redirectToAuthorization: () => assert.fail('Unexpected new Discord login'),
      saveCodeVerifier: () => assert.fail('Unexpected new authorization'),
      codeVerifier: () => verifier,
    },
  }));
  assert.ok((await mcp.listTools()).tools.some(tool => tool.name === 'mars_lookup'));
  const afterExpiry = Date.now() + (token.expires_in! + 1) * 1000;
  t.mock.method(Date, 'now', () => afterExpiry);
  assert.equal((await fetch(`${f.origin}/auth/me`, { headers })).status, 401);
  assert.ok((await mcp.listTools()).tools.some(tool => tool.name === 'mars_lookup'));
  assert.notEqual(tokens.access_token, token.access_token);
  assert.notEqual(tokens.refresh_token, token.refresh_token);
  assert.ok(tokens.expires_in! <= 900);
  assert.equal((await f.browse('/revoke', { client_id: client.client_id, token: tokens.refresh_token! })).status, 200);
  assert.equal((await fetch(`${f.origin}/auth/me`, { headers: { Authorization: `Bearer ${tokens.access_token}` } })).status, 401);
});

test('device flow requires explicit consent, single-use delivery, and enforces poll backoff', async t => {
  const f = await fixture(t);
  const device = await (await f.jsonPost('/auth/device', {})).json();
  const poll = () => f.jsonPost('/auth/token', { device_code: device.device_code });
  const verify = await f.browse('/auth/verify');
  const connect = await f.browse('/auth/verify', { ...fields(await verify.text()), user_code: device.user_code });
  const callback = await discordCallback(f, connect);
  const approval = await f.browse(callback.headers.get('location')!);
  const approvalFields = fields(await approval.text());
  assert.equal((await (await poll()).json()).error, 'authorization_pending');
  assert.equal((await (await poll()).json()).error, 'slow_down');
  // Advancing only Date.now avoids real sleeps while exercising the same expiry boundary.
  const time = Date.now();
  t.mock.method(Date, 'now', () => time + 11_000);
  const approved = await f.browse('/auth/approve', { ...approvalFields, decision: 'approve' });
  assert.equal(approved.status, 200);
  const tokens = await (await poll()).json();
  assert.ok(tokens.access_token);
  assert.ok(tokens.expires_in <= 889);
  assert.equal((await (await poll()).json()).error, 'access_denied');
  const headers = { Authorization: `Bearer ${tokens.access_token}` };
  assert.equal((await fetch(`${f.origin}/auth/me`, { headers })).status, 200);
  t.mock.method(Date, 'now', () => time + 901_000);
  assert.equal((await fetch(`${f.origin}/auth/me`, { headers })).status, 401);
});

test('non-members cannot mint device credentials', async t => {
  const f = await fixture(t, false);
  const device = await (await f.jsonPost('/auth/device', {})).json();
  const verify = await f.browse('/auth/verify');
  const connect = await f.browse('/auth/verify', { ...fields(await verify.text()), user_code: device.user_code });
  const result = await discordCallback(f, connect);
  assert.equal(result.status, 403);
  assert.equal((await (await f.jsonPost('/auth/token', { device_code: device.device_code })).json()).error, 'access_denied');
});

test('missing Discord config fails closed and malicious redirect errors never redirect', async t => {
  const f = await fixture(t);
  const registration = await (await f.jsonPost('/register', { redirect_uris: ['http://127.0.0.1:4567/callback'], token_endpoint_auth_method: 'none' })).json();
  const unsafe = await f.browse(`/authorize?${new URLSearchParams({ client_id: registration.client_id,
    redirect_uri: 'http://127.0.0.1:4567/callback#fragment', response_type: 'bad' })}`);
  assert.equal(unsafe.status, 400);
  assert.equal(unsafe.headers.get('location'), null);
  f.config.discordClientSecret = '';
  assert.equal((await f.jsonPost('/auth/device', {})).status, 503);
  assert.equal((await f.browse('/healthz')).status, 200);
});

test('Discord-inherited roles gate discovery and reads, including after role removal', async t => {
  const discordRoles = ['77'];
  const f = await fixture(t, true, discordRoles);
  const uri = 'mars://demo/role-gated';
  const missing = 'mars://demo/not-registered';

  const reader = await resourceClient(t, f);
  discordRoles.splice(0); // Discord role removal affects the next membership check.
  const member = await resourceClient(t, f);
  const [allowedList, deniedList] = await Promise.all([reader.client.listResources(), member.client.listResources()]);
  assert.deepEqual(allowedList.resources.map(resource => resource.uri), [uri]);
  assert.deepEqual(deniedList.resources, []);
  assert.deepEqual((await member.client.listResourceTemplates()).resourceTemplates, []);
  const read = await reader.client.readResource({ uri });
  assert.match(JSON.stringify(read.contents), /Copper Finch/);
  const allowedTool = await reader.client.callTool({ name: 'read_resource', arguments: { uri } });
  assert.notEqual(allowedTool.isError, true);
  assert.match(JSON.stringify(allowedTool.content), /Copper Finch/);
  const hiddenList = await member.client.callTool({ name: 'list_resources', arguments: {} });
  assert.deepEqual(hiddenList.structuredContent, { resources: [] });
  const deniedTool = await member.client.callTool({ name: 'read_resource', arguments: { uri } });
  const missingTool = await member.client.callTool({ name: 'read_resource', arguments: { uri: missing } });
  assert.equal(deniedTool.isError, true);
  assert.deepEqual(deniedTool.content, missingTool.content);
  assert.doesNotMatch(JSON.stringify(deniedTool), /Copper Finch|Mars role-gated demonstration/);
  await assert.rejects(member.client.readResource({ uri }));
  await assert.rejects(member.client.readResource({ uri: missing }));
  await assert.rejects(reader.client.readResource({ uri: 'file:///etc/passwd' }));
  // Requests by another principal must not mutate this session's allowed set.
  assert.deepEqual((await reader.client.listResources()).resources.map(resource => resource.uri), [uri]);
  assert.equal((await fetch(`${f.origin}/auth/revoke`, { method: 'POST', headers: reader.headers })).status, 204);
  const revoked = await fetch(f.config.resource, { method: 'POST', headers: { ...reader.headers,
    'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri } }) });
  assert.equal(revoked.status, 401);
});

test('operator catalog snapshots are local to each app and retain native/tool authorization', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mars-resource-catalog-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'context');
  mkdirSync(join(root, 'notes'), { recursive: true });
  const catalogPath = join(dir, 'resources.json');
  const uri = 'mars://context/notes/session.txt';
  const hiddenUri = 'mars://context/never-granted';
  const originalText = 'Synthetic local catalog content, not an archive record.';
  writeFileSync(join(root, 'notes', 'session.txt'), originalText);
  writeFileSync(catalogPath, JSON.stringify({ resources: [
    { uri, name: 'Synthetic local note', description: 'Throwaway test fixture',
      file: 'notes/session.txt', allowRoles: ['demo-reader'] },
    { uri: hiddenUri, name: 'Empty-role synthetic note', description: 'Always hidden',
      file: 'notes/session.txt', allowRoles: [] },
  ] }));
  const resources = { resourceCatalogPath: catalogPath, resourceRoot: root };
  const local = await fixture(t, true, ['77'], resources);
  // No lazy reload: changing files or policy cannot alter this app's snapshot.
  writeFileSync(join(root, 'notes', 'session.txt'), 'Replacement synthetic content');
  writeFileSync(catalogPath, JSON.stringify({ resources: [
    { uri: 'mars://other/new-note', name: 'Another synthetic note', description: '',
      file: 'notes/session.txt', allowRoles: ['demo-reader'] },
  ] }));
  const other = await fixture(t, true, ['77'], resources);
  const packaged = await fixture(t, true, ['77']);
  const denied = await fixture(t, true, [], resources);
  const reader = await resourceClient(t, local);
  const otherReader = await resourceClient(t, other);
  const defaultReader = await resourceClient(t, packaged);
  const ordinary = await resourceClient(t, denied);
  assert.deepEqual((await reader.client.listResources()).resources.map(resource => resource.uri), [uri]);
  assert.deepEqual((await otherReader.client.listResources()).resources.map(resource => resource.uri), ['mars://other/new-note']);
  assert.deepEqual((await defaultReader.client.listResources()).resources.map(resource => resource.uri), ['mars://demo/role-gated']);
  assert.deepEqual((await ordinary.client.listResources()).resources, []);
  assert.deepEqual((await reader.client.listResourceTemplates()).resourceTemplates, []);
  const native = await reader.client.readResource({ uri });
  assert.deepEqual(native.contents, [{ uri, mimeType: 'text/plain', text: originalText }]);
  const tool = await reader.client.callTool({ name: 'read_resource', arguments: { uri } });
  assert.deepEqual(tool.structuredContent, { uri, mimeType: 'text/plain', text: originalText });
  const listing = await reader.client.callTool({ name: 'list_resources', arguments: {} });
  assert.deepEqual(listing.structuredContent, { resources: (await reader.client.listResources()).resources });
  const hidden = await reader.client.callTool({ name: 'read_resource', arguments: { uri: hiddenUri } });
  const missing = await reader.client.callTool({ name: 'read_resource', arguments: { uri: 'mars://context/missing' } });
  assert.equal(hidden.isError, true);
  assert.deepEqual(hidden, missing);
  await assert.rejects(reader.client.readResource({ uri: hiddenUri }), /Resource not found/);
  await assert.rejects(reader.client.readResource({ uri: 'mars://context/missing' }), /Resource not found/);
  await assert.rejects(defaultReader.client.readResource({ uri }), /Resource not found/);
  const deniedTool = await ordinary.client.callTool({ name: 'read_resource', arguments: { uri: 'mars://other/new-note' } });
  assert.deepEqual(deniedTool, missing);
  await assert.rejects(ordinary.client.readResource({ uri: 'mars://other/new-note' }), /Resource not found/);
  await assert.rejects(reader.client.readResource({ uri: join(root, 'notes', 'session.txt') }));
  const pathTool = await reader.client.callTool({ name: 'read_resource', arguments: { uri: join(root, 'notes', 'session.txt') } });
  assert.deepEqual(pathTool, missing);
});

async function oauthStart(f: BrowserFixture) {
  const client = await (await f.jsonPost('/register', { client_name: 'Cohort test client', redirect_uris: ['http://127.0.0.1:4567/callback'],
    token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'] })).json();
  const verifier = 'b'.repeat(43);
  const params = new URLSearchParams({ client_id: client.client_id, redirect_uri: 'http://127.0.0.1:4567/callback',
    resource: f.config.resource, response_type: 'code', scope: 'mars.read', state: 'cohort-state',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
  const start = await f.browse(`/authorize?${params}`);
  const callback = await discordCallback(f, await f.browse(start.headers.get('location')!));
  return { client, verifier, callback };
}

async function clientReturn(response: Response) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('location'), null);
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.headers.get('content-security-policy')!, /form-action 'self';/);
  const link = /<a class="button" href="([^"]+)">Return to client<\/a>/.exec(await response.text());
  assert.ok(link);
  const href = link[1]!.replaceAll('&amp;', '&');
  assert.ok(response.headers.get('refresh') === `0; url=${href}`);
  return new URL(href);
}

for (const decision of ['approve', 'deny']) {
  test(`OAuth ${decision} returns to the client once and explains a second press`, async t => {
    const f = await fixture(t);
    const { callback } = await oauthStart(f);
    const page = await f.browse(callback.headers.get('location')!);
    assert.match(page.headers.get('content-security-policy')!, /form-action 'self';/);
    const form = { ...fields(await page.text()), decision };
    const redirect = await clientReturn(await f.browse('/auth/approve', form));
    assert.equal(redirect.origin + redirect.pathname, 'http://127.0.0.1:4567/callback');
    assert.equal(redirect.searchParams.get('state'), 'cohort-state');
    assert.equal(redirect.searchParams.has('code'), decision === 'approve');
    assert.equal(redirect.searchParams.get('error'), decision === 'deny' ? 'access_denied' : null);
    const replay = await f.browse('/auth/approve', form);
    assert.equal(replay.status, 400);
    assert.equal(replay.headers.get('refresh'), null);
    assert.match(await replay.text(), /start again/);
  });
}

test('an expired approval cannot return a code', async t => {
  const f = await fixture(t);
  const { callback } = await oauthStart(f);
  const page = await f.browse(callback.headers.get('location')!);
  const form = { ...fields(await page.text()), decision: 'approve' };
  const later = Date.now() + 601_000;
  t.mock.method(Date, 'now', () => later);
  const expired = await f.browse('/auth/approve', form);
  assert.equal(expired.status, 403);
  assert.equal(expired.headers.get('refresh'), null);
  assert.equal(expired.headers.get('location'), null);
  assert.match(await expired.text(), /start again/);
});

test('members without the Mars 2027 role get a clear refusal for OAuth, device and web sign-in', async t => {
  const cohort = { has: false };
  const f = await fixture(t, true, ['22', '77'], {}, cohort);

  const { callback } = await oauthStart(f);
  assert.equal(callback.status, 403);
  const page = await callback.text();
  assert.match(page, /Mars 2027 members only/);
  assert.match(page, /ask an organizer/);
  const back = new URL(/href="([^"]+)"/.exec(page)![1]!.replaceAll('&amp;', '&'));
  assert.equal(back.origin, 'http://127.0.0.1:4567');
  assert.equal(back.searchParams.get('error'), 'access_denied');
  assert.equal(back.searchParams.get('state'), 'cohort-state');

  const device = await (await f.jsonPost('/auth/device', {})).json();
  const verify = await f.browse('/auth/verify');
  const deviceCallback = await discordCallback(f, await f.browse('/auth/verify', { ...fields(await verify.text()), user_code: device.user_code }));
  assert.equal(deviceCallback.status, 403);
  assert.match(await deviceCallback.text(), /Mars 2027 members only/);
  assert.equal((await (await f.jsonPost('/auth/token', { device_code: device.device_code })).json()).error, 'access_denied');

  const web = await f.browse('/auth/agents');
  const state = new URL(web.headers.get('location')!).searchParams.get('state')!;
  const webCallback = await f.browse(`/auth/discord/callback?${new URLSearchParams({ state, code: 'fixture-code' })}`);
  assert.equal(webCallback.status, 403);
  assert.match(await webCallback.text(), /Mars 2027 members only/);
  assert.equal(webCallback.headers.getSetCookie().some(value => value.startsWith('mars_agents=')), false);
});

test('refresh stops renewing once the member loses the Mars 2027 role', async t => {
  const cohort = { has: true };
  const f = await fixture(t, true, ['22'], {}, cohort);
  const { client, verifier, callback } = await oauthStart(f);
  assert.equal(callback.status, 303);
  const approval = await f.browse(callback.headers.get('location')!);
  const approved = await f.browse('/auth/approve', { ...fields(await approval.text()), decision: 'approve' });
  const code = (await clientReturn(approved)).searchParams.get('code')!;
  const tokens = await (await f.browse('/token', { client_id: client.client_id, grant_type: 'authorization_code', code,
    code_verifier: verifier, redirect_uri: 'http://127.0.0.1:4567/callback', resource: f.config.resource })).json() as OAuthTokens;
  const refresh = (token: string) => f.browse('/token', { client_id: client.client_id, grant_type: 'refresh_token',
    refresh_token: token, resource: f.config.resource });
  const renewed = await refresh(tokens.refresh_token!);
  assert.equal(renewed.status, 200);
  const next = await renewed.json() as OAuthTokens;

  cohort.has = false; // Still a guild member with other mapped roles, but no longer in the 2027 cohort.
  const refused = await refresh(next.refresh_token!);
  assert.equal(refused.status, 400);
  assert.equal((await refused.json()).error, 'invalid_grant');
  // The family is gone: restoring the role does not revive the old refresh token.
  cohort.has = true;
  assert.equal((await refresh(next.refresh_token!)).status, 400);
});
