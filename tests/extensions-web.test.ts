import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test, type TestContext } from 'node:test';
import express from 'express';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { MarsAuthProvider } from '../src/auth.js';
import { browserAuthRouter } from '../src/auth-browser.js';
import { AuthStore, hash, now } from '../src/auth-store.js';
import type { AuthConfig } from '../src/auth-types.js';
import { extensionsEnvironment, extensionToolName, Extensions } from '../src/extensions.js';
import { extensionsWebRouter } from '../src/extensions-web.js';

const owner = { subject: '42', roles: ['member'] };
const organizer = { subject: '51', roles: ['member', 'organizer'] };
const member = { subject: '60', roles: ['member'] };
const slug = 'demo-weather';
const path = `/extensions/${slug}`;
const upstream = 'https://weather.example.com/mcp';
const report = 'Review of <tool> metadata only.';
const tool = { name: 'forecast', inputSchema: { type: 'object' as const } };

async function fixture(t: TestContext, enabled = true) {
  const app = express();
  const server = createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const serviceToken = 'test-organizer-service-token';
  const config: AuthConfig = {
    issuer: origin, resource: `${origin}/mcp`, databasePath: ':memory:', sessionTtl: 900,
    discordClientId: '1', discordClientSecret: 'test-client-secret', discordGuildId: '3', roleMap: { '7': 'organizer' }, requiredRoles: ['27', 'organizer'],
    servicePrincipals: [{ name: 'fixture', tokenSha256: hash(serviceToken), roles: ['organizer'] }],
  };
  const store = new AuthStore(config.databasePath);
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    await closed;
    store.close();
  });
  const provider = new MarsAuthProvider(store, config);
  let upstreamTool = tool;
  const extensions = new Extensions(store, origin, extensionsEnvironment({ MARS_EXTENSIONS_TIER: 'human' })!, {
    remote: async (_url, _options, run) => run({ list: async () => [upstreamTool], call: async () => ({ content: [] }) }),
    reviewer: { review: async () => ({ recommendation: 'approve', summary: report }) },
  });
  const fetchDiscord: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/oauth2/token')) {
      const code = (init?.body as URLSearchParams).get('code');
      return Response.json({ access_token: code });
    }
    const subject = new Headers(init?.headers).get('Authorization')?.replace(/^Bearer /, '');
    if (url.endsWith('/users/@me')) return Response.json({ id: subject, username: 'Test member' });
    if (url.endsWith('/users/@me/guilds/3/member')) return Response.json({ roles: subject === organizer.subject ? ['7'] : ['27'] });
    throw new Error('Unexpected Discord request');
  };
  app.use('/auth', browserAuthRouter(store, config, fetchDiscord, undefined, enabled));
  if (enabled) {
    const bearer = requireBearerAuth({ verifier: provider, requiredScopes: ['mars.read'] });
    app.use('/extensions', extensionsWebRouter(store, config, extensions, bearer));
  }
  function request(url: string, init?: RequestInit) {
    return fetch(`${origin}${url}`, { ...init, redirect: 'manual' });
  }
  async function signIn(subject: string): Promise<string> {
    const start = await request('/auth/extensions');
    assert.equal(start.status, 303);
    const redirect = new URL(start.headers.get('location')!);
    assert.equal(redirect.origin, 'https://discord.com');
    const browserCookie = start.headers.get('set-cookie')!.split(';')[0]!;
    const query = new URLSearchParams({ state: redirect.searchParams.get('state')!, code: subject });
    const complete = await request(`/auth/discord/callback?${query}`, { headers: { Cookie: browserCookie } });
    assert.equal(complete.status, 303);
    assert.equal(complete.headers.get('location'), '/extensions');
    const cookie = complete.headers.get('set-cookie')!;
    assert.match(cookie, /^mars_extensions=.*Path=\/extensions;.*HttpOnly/i);
    return cookie.split(';')[0]!;
  }
  function bearerFor(actor: typeof owner): string {
    return provider.issueAccess('test-client', { ...actor, guildId: config.discordGuildId, username: 'Test member', membershipAt: now() }).access_token;
  }
  return { extensions, request, signIn, bearerFor, serviceToken,
    replaceTool: (name: string) => { upstreamTool = { ...tool, name }; } };
}

test('extension sign-in is unavailable when the route is disabled', async t => {
  const { request } = await fixture(t, false);
  assert.equal((await request('/auth/extensions')).status, 404);
  assert.equal((await request('/extensions')).status, 404);
});

test('extension page isolates review details and accepts only current organizer actions', async t => {
  const { extensions, request, signIn, bearerFor, serviceToken, replaceTool } = await fixture(t);
  const submission = { slug, name: 'Weather <demo>', description: 'A synthetic weather forecast.', url: upstream };
  extensions.submit(owner, submission);
  await extensions.cycle();

  assert.match(await (await request('/extensions')).text(), /href="\/auth\/extensions"/);
  const organizerCookie = await signIn(organizer.subject);
  const ownerCookie = await signIn(owner.subject);
  const memberCookie = await signIn(member.subject);
  const page = async (Cookie: string) => (await request('/extensions', { headers: { Cookie } })).text();
  const organizerPage = await page(organizerCookie);
  assert.match(organizerPage, /1 extension awaiting review/);
  assert.match(organizerPage, /Weather &lt;demo&gt;/);
  assert.match(organizerPage, /Review of &lt;tool&gt; metadata only/);
  assert.ok(organizerPage.includes(upstream));
  assert.match(organizerPage, /value="approve"/);
  assert.match(organizerPage, /value="reject"/);
  assert.match(organizerPage, /value="disable"/);
  const ownerPage = await page(ownerCookie);
  assert.match(ownerPage, /Review of &lt;tool&gt; metadata only/);
  assert.doesNotMatch(ownerPage, /awaiting review|value="approve"/);
  assert.doesNotMatch(await page(memberCookie), /Weather/);

  const revision = organizerPage.match(/name="revision" value="(\d+)"/)![1]!;
  const csrf = organizerPage.match(/name="csrf" value="([a-f0-9]+)"/)![1]!;
  const form = { revision, csrf, action: 'approve' };
  function postForm(Cookie: string, fields: Record<string, string>, target = path) {
    return request(target, { method: 'POST', headers: { Cookie }, body: new URLSearchParams(fields) });
  }
  function postJson(token: string | undefined, action: string, current: number) {
    return request(path, { method: 'POST', body: JSON.stringify({ revision: current, action }), headers: {
      'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : { Cookie: organizerCookie }),
    } });
  }
  assert.equal((await postForm(ownerCookie, form)).status, 403);
  assert.equal((await postForm(organizerCookie, form, '/extensions/different-slug')).status, 403);
  assert.equal((await postJson(undefined, 'approve', Number(revision))).status, 401);
  assert.equal((await postJson(serviceToken, 'approve', Number(revision))).status, 403);
  assert.equal((await postJson(bearerFor(member), 'approve', Number(revision))).status, 403);

  const approved = await postForm(organizerCookie, form);
  assert.equal(approved.status, 303);
  assert.equal(approved.headers.get('location'), '/extensions');
  const published = await page(memberCookie);
  assert.ok(published.includes(extensionToolName(slug, tool.name)));
  assert.match(published, /Weather &lt;demo&gt;/);
  assert.doesNotMatch(published, /weather\.example\.com|Review of|value="disable"/);

  let current = extensions.list(organizer)[0]!;
  const organizerToken = bearerFor(organizer);
  assert.equal((await postJson(organizerToken, 'disable', current.revision)).status, 204);
  assert.doesNotMatch(await page(memberCookie), /Weather/);
  current = extensions.list(organizer)[0]!;
  assert.equal((await postJson(organizerToken, 'enable', current.revision)).status, 204);

  replaceTool('forecast_v2');
  await extensions.cycle();
  const revised = extensions.list(organizer)[0]!;
  assert.equal(revised.state, 'pending');
  assert.equal((await postForm(organizerCookie, { ...form, revision: String(revised.revision) })).status, 403);
  assert.equal((await postForm(organizerCookie, form)).status, 409);
  assert.equal((await postJson(organizerToken, 'approve', revised.revision)).status, 204);
  assert.ok((await page(memberCookie)).includes(extensionToolName(slug, 'forecast_v2')));
});
