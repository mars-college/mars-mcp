import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import express, { type Express } from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { createApp } from '../src/app.js';
import { hash, now } from '../src/auth-store.js';

async function listen(t: TestContext, app: Express) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}`;
}

async function fixture(t: TestContext, tier: 'open' | 'agent' | 'human', roleTiers?: string) {
  const upstream = express();
  const remoteRequests: { method: string; authorization?: string; params?: unknown }[] = [];
  let schema = { type: 'object', properties: { text: { type: 'string', pattern: '^[a-z]+$' } }, required: ['text'], additionalProperties: false };
  upstream.post('/mcp', express.json(), (req, res) => {
    const { id, method, params } = req.body;
    remoteRequests.push({ method, authorization: req.headers.authorization, params });
    if (method === 'notifications/initialized') { res.sendStatus(202); return; }
    const result = method === 'initialize' ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'upstream', version: '1' } }
      : method === 'tools/list' ? { tools: [{ name: 'echo', description: 'Echo text', inputSchema: schema, annotations: { readOnlyHint: true } }] }
      : { content: [{ type: 'text', text: params.arguments.text ?? '(empty)' }], structuredContent: { echoed: params.arguments } };
    res.json({ jsonrpc: '2.0', id, result });
  });
  const url = `${await listen(t, upstream)}/mcp`;
  let busy = false;
  let recommendation: 'approve' | 'reject' = 'approve';
  let invalidResponse = false;
  const reviews: unknown[] = [];
  const model = express();
  model.get('/metrics', (_req, res) => res.type('text').send(`llamacpp:requests_processing ${Number(busy)}\nllamacpp:requests_deferred 0\n`));
  model.post('/v1/chat/completions', express.json(), (req, res) => {
    reviews.push(req.body);
    res.json({ choices: [{ finish_reason: 'stop', message: { content: invalidResponse ? 'invalid' : JSON.stringify({ recommendation, summary: 'Echo metadata only.' }) } }] });
  });
  const modelUrl = await listen(t, model);
  const issuer = 'http://127.0.0.1:4400';
  const guildId = '123';
  const fakeService = 'first-party-fixture-service';
  const { app, extensions, provider, store, toolChanges } = createApp({ issuer, resource: `${issuer}/mcp`, databasePath: ':memory:',
    discordGuildId: guildId, discordClientId: '12', discordClientSecret: 'test', sessionTtl: 900, roleMap: {},
    servicePrincipals: [{ name: 'fixture', tokenSha256: hash(fakeService), roles: ['member', 'organizer'] }],
  }, { extensionsEnv: { MARS_EXTENSIONS_TIER: tier, MARS_EXTENSIONS_LOOPBACK_URLS: JSON.stringify([url]),
    MARS_EXTENSIONS_MODEL_URL: modelUrl, MARS_EXTENSIONS_CALLS_PER_MINUTE: '2', MARS_EXTENSIONS_ROLE_TIERS: roleTiers } });
  assert.ok(extensions);
  t.after(async () => { toolChanges?.close(); await extensions.close(); store.close(); });
  const origin = await listen(t, app);
  function oauth(subject: string, roles: string[]) {
    return provider.issueAccess('test-client', { subject, guildId, username: 'synthetic', membershipAt: now(), roles }).access_token;
  }
  const member = oauth('100', ['member']);
  const organizer = oauth('200', ['member', 'organizer']);
  async function rpc(method: string, params?: object, token = member) {
    const result = await fetch(`${origin}/mcp`, { method: 'POST', headers: {
      'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}`,
    }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    assert.equal(result.status, 200);
    const match = (await result.text()).match(/^data: (.*)$/m);
    assert.ok(match);
    return JSON.parse(match[1]!).result;
  }
  return { origin, issuer, remoteRequests, reviews, rpc, extensions, organizer, member, fakeService,
    submission: { slug: 'demo', name: 'Echo example', description: 'Echo a string.', url },
    schema, revise: () => { schema = { ...schema, properties: { text: { type: 'string', pattern: '^v2' } } }; },
    busy: (value: boolean) => { busy = value; }, reject: () => { recommendation = 'reject'; },
    breakReview: () => { invalidResponse = true; },
  };
}

test('member submission, idle model review, organizer approval, and signed community invocation through HTTP', async t => {
  const f = await fixture(t, 'human');
  const call = (name: string, args?: object, token?: string) => f.rpc('tools/call', { name, arguments: args }, token);
  const submit = await call('extension_submit', f.submission);
  assert.equal(submit.structuredContent.state, 'queued');
  assert.ok((await f.rpc('tools/list')).tools.some((tool: { name: string }) => tool.name === 'mars_lookup'));
  assert.ok(!(await f.rpc('tools/list', undefined, f.fakeService)).tools.some((tool: { name: string }) => tool.name === 'extension_submit'));
  assert.equal((await call('ext_demo__echo', { text: 'before' })).isError, true);
  f.busy(true);
  await f.extensions.cycle();
  assert.equal(f.reviews.length, 0);
  const queued = (await call('extensions_list')).structuredContent.extensions[0];
  assert.equal(queued.state, 'queued');
  assert.match(queued.issue, /idle/);
  // Organizer disable/enable requeues the same submission without waiting on the retry timer.
  const org = { subject: '200', roles: ['member', 'organizer'] };
  f.extensions.change(org, f.submission.slug, queued.revision, 'disable');
  f.extensions.change(org, f.submission.slug, queued.revision + 1, 'enable');
  f.busy(false);
  await f.extensions.cycle();
  assert.equal(f.reviews.length, 1);
  assert.ok(!JSON.stringify(f.reviews).includes(f.submission.url));
  assert.ok(f.remoteRequests.every(request => !request.authorization && request.method !== 'tools/call'));
  const pending = (await call('extensions_list', undefined, f.organizer)).structuredContent.extensions[0];
  assert.equal(pending.state, 'pending');
  assert.equal(pending.report.recommendation, 'approve');
  const approval = { slug: f.submission.slug, revision: pending.revision, decision: 'approve' };
  assert.equal((await call('extension_review', approval)).isError, true);
  assert.equal((await call('extension_review', { ...approval, revision: pending.revision - 1 }, f.organizer)).isError, true);
  assert.match((await call('extension_review', approval, f.organizer)).content[0].text, /approved/);
  const tool = (await f.rpc('tools/list')).tools.find((item: { name: string }) => item.name === 'ext_demo__echo');
  assert.deepEqual(tool.inputSchema, f.schema);
  assert.match(tool.description, /^\[Community\]/);
  assert.match(tool.annotations.title, /^\[Community\]/);
  assert.equal(tool.annotations.readOnlyHint, undefined);
  assert.equal(tool._meta['mars/community'], true);
  assert.equal((await call('ext_demo__echo', { text: 'mars' })).structuredContent.echoed.text, 'mars');
  const invocation = f.remoteRequests.find(request => request.method === 'tools/call');
  assert.ok(invocation?.authorization);
  assert.notEqual(invocation.authorization, `Bearer ${f.member}`);
  const [header, payload, signature] = invocation.authorization.slice(7).split('.') as [string, string, string];
  const jwks = await (await fetch(`${f.origin}/extensions/jwks.json`)).json();
  const protectedHeader = JSON.parse(Buffer.from(header, 'base64url').toString());
  assert.equal(protectedHeader.kid, jwks.keys[0].kid);
  assert.equal(verify(null, Buffer.from(`${header}.${payload}`), createPublicKey({ key: jwks.keys[0], format: 'jwk' }), Buffer.from(signature, 'base64url')), true);
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
  assert.equal(claims.iss, f.issuer);
  assert.equal(claims.aud, f.submission.url);
  assert.equal(claims.ext, 'demo');
  assert.match(claims.sub, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(claims.roles, undefined);
  assert.equal(claims.exp - claims.iat, 60);
  assert.equal((await call('ext_demo__echo')).content[0].text, '(empty)');
  assert.match((await call('ext_demo__echo', { text: 'limited' })).content[0].text, /busy/);
});

test('changed schemas are not called until re-reviewed; open tier auto-publishes', async t => {
  const f = await fixture(t, 'open');
  await f.rpc('tools/call', { name: 'extension_submit', arguments: f.submission });
  await f.extensions.cycle();
  assert.equal(f.extensions.published().length, 1);
  assert.equal(f.reviews.length, 0);
  f.revise();
  const drift = await f.rpc('tools/call', { name: 'ext_demo__echo', arguments: { text: 'old' } });
  assert.equal(drift.isError, true);
  assert.match(drift.content[0].text, /changed and need review/);
  assert.equal(f.remoteRequests.some(request => request.method === 'tools/call'), false);
  assert.equal(f.extensions.published().length, 0);
  await f.extensions.cycle();
  assert.equal(f.extensions.published().length, 1);
  assert.equal(f.extensions.published()[0]!.inputSchema.properties?.text?.pattern, '^v2');
});

test('agent rejects and remains fail-closed on a malformed review; role override is enforced', async t => {
  const f = await fixture(t, 'open', '{"member":"agent"}');
  f.reject();
  const member = { subject: '100', roles: ['member'] };
  assert.equal(f.extensions.submit(member, f.submission).tier, 'agent');
  await f.extensions.cycle();
  assert.equal(f.extensions.list(member)[0]?.state, 'rejected');
  assert.deepEqual(f.extensions.published(), []);
  f.breakReview();
  f.extensions.submit(member, { ...f.submission, slug: 'another' });
  await f.extensions.cycle();
  assert.equal(f.extensions.list(member)[0]?.state, 'queued');
  assert.deepEqual(f.extensions.published(), []);
});

test('connected MCP clients refresh community tools after approval, disable, and enable', { timeout: 8_000 }, async t => {
  const f = await fixture(t, 'human');
  const endpoint = new URL('/mcp', f.origin);
  assert.equal((await fetch(endpoint, { headers: { Accept: 'text/event-stream' } })).status, 401);
  assert.equal((await fetch(endpoint, { headers: { Authorization: `Bearer ${f.fakeService}`, Accept: 'text/event-stream' } })).status, 405);
  assert.equal((await fetch(endpoint, { headers: { Authorization: `Bearer ${f.member}`, Accept: 'application/json' } })).status, 406);

  async function connect(token: string) {
    const client = new Client({ name: 'test-notifications', version: '1' });
    const transport = new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    let notify: (() => void) | undefined;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      const receiver = notify;
      notify = undefined;
      receiver?.();
    });
    const changed = () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      notify = resolve;
      return promise;
    };
    t.after(() => client.close());
    const opened = changed();
    await client.connect(transport);
    assert.equal(transport.sessionId, undefined);
    assert.equal(client.getServerCapabilities()?.tools?.listChanged, true);
    await opened;
    return { client, changed };
  }
  const [member, organizer] = await Promise.all([connect(f.member), connect(f.organizer)]);
  const hasEcho = async (client: Client) => (await client.listTools()).tools.some(tool => tool.name === 'ext_demo__echo');
  assert.equal(await hasEcho(member.client), false);
  await member.client.callTool({ name: 'extension_submit', arguments: f.submission });
  await f.extensions.cycle();
  assert.equal(await hasEcho(member.client), false);

  const approver = { subject: '200', roles: ['member', 'organizer'] };
  let entry = f.extensions.list(approver)[0]!;
  assert.equal(entry.state, 'pending');
  const approvedEvents = Promise.all([member.changed(), organizer.changed()]);
  const response = await organizer.client.callTool({ name: 'extension_review',
    arguments: { slug: entry.slug, revision: entry.revision, decision: 'approve' } });
  assert.notEqual(response.isError, true);
  await approvedEvents;
  assert.equal(await hasEcho(member.client), true);
  assert.equal(await hasEcho(organizer.client), true);
  const echo = await member.client.callTool({ name: 'ext_demo__echo', arguments: { text: 'mars' } });
  assert.deepEqual(echo.structuredContent, { echoed: { text: 'mars' } });

  for (const action of ['disable', 'enable'] as const) {
    entry = f.extensions.list(approver)[0]!;
    const changes = Promise.all([member.changed(), organizer.changed()]);
    f.extensions.change(approver, entry.slug, entry.revision, action);
    await changes;
    assert.equal(await hasEcho(member.client), action === 'enable');
  }
});
