import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { createApp } from '../src/app.js';
import { hash, now, secret } from '../src/auth-store.js';
import type { AuthConfig } from '../src/auth-types.js';

test('trusted mounts require a current member and bind the exact requester, arguments and audience', async t => {
  const bridge = generateKeyPairSync('ed25519');
  const fixture = generateKeyPairSync('ed25519');
  const temporary = secret();
  const delegation = generateKeyPairSync('ed25519');
  const bearer = secret();
  const user = '123456789012345678';
  const service = secret();
  const calls: { sub: string; op: string; aud: string; hash: string; role: string; via: string; jti: string }[] = [];
  let offline = false;
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  const upstream = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${bearer}`);
    let body = '';
    for await (const chunk of req) body += chunk;
    const { id, method, params } = JSON.parse(body);
    if (offline) { res.writeHead(503).end(); return; }
    if (id === undefined) { res.writeHead(202).end(); return; }
    let result;
    if (method === 'initialize') result = { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } };
    if (method === 'tools/list') result = { tools: [{ name: params?.cursor ? 'channel_create' : 'other',
      _meta: { 'mcp/role': 'member' },
      inputSchema: { type: 'object', properties: { name: { type: 'string' }, number: { type: 'integer' },
        description: { type: 'string' } }, required: ['name'], additionalProperties: false },
      annotations: { readOnlyHint: !params?.cursor } }], nextCursor: params?.cursor ? undefined : 'page2' };
    if (method === 'tools/call') {
      assert.equal(params.name, 'channel_create');
      assert(!Object.hasOwn(params.arguments, 'requesterProof'));
      const [encoded, signature] = String(req.headers['x-mcp-delegation']).split('.');
      assert(verify(null, Buffer.from(encoded!), delegation.publicKey, Buffer.from(signature!, 'base64url')));
      calls.push(JSON.parse(Buffer.from(encoded!, 'base64url').toString()));
      result = params.arguments.name === 'DooM tv'
        ? { isError: true, content: [{ type: 'text', text: 'Channel already exists at number 66' }] }
        : { content: [{ type: 'text', text: 'created' }] };
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  }).listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const address = upstream.address(); assert(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/mcp`;
  const config: AuthConfig = { issuer: 'https://example.org', resource: 'https://example.org/mcp', databasePath: ':memory:',
    sessionTtl: 900, discordGuildId: '1', discordBotToken: 'fixture', discordClientId: '', discordClientSecret: '',
    roleMap: { '10': 'mars-2027', '20': 'organizer' }, servicePrincipals: [
      { name: 'host', tokenSha256: hash(service), roles: ['mars-2027'] }, { name: 'untrusted', tokenSha256: hash('untrusted'), roles: ['organizer'] }] };
  let currentRoles = ['10'];
  const start = async (enabled: boolean, lifetime = 480) => {
  const { app, store, provider, extensions, toolChanges } = createApp(config, { extensionsEnv: { MARS_EXTENSIONS_TIER: 'open' }, fetchDiscord: async input => {
    assert(String(input).endsWith(`/members/${user}`));
    return Response.json({ roles: currentRoles, user: { id: user, username: 'fixture' } });
  }, mountsEnv: { ...(enabled && { MARS_MCP_EVAL: JSON.stringify({ expiresAt: now() + lifetime, memberId: user,
    tokenSha256: hash(temporary), publicKey: fixture.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') }) }),
    MARS_MCP_MOUNTS: JSON.stringify({
    privateKey: delegation.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'),
    bridge: { service: 'host', publicKey: bridge.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') },
    upstreams: [{ prefix: 'cable', bearer, url }],
  }) } });
  const server = createServer(app).listen(0, '127.0.0.1'); await once(server, 'listening');
  const bound = server.address(); assert(bound && typeof bound !== 'string');
  t.after(async () => { toolChanges?.close(); await extensions?.close(); server.closeAllConnections(); server.close(); store.close(); });
  const endpoint = `http://127.0.0.1:${bound.port}/mcp`;
  const rpc = async (token: string, args?: object) => {
    const response = await fetch(endpoint, { method: 'POST', headers: {
      Authorization: `Bearer ${token}`, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: args ? 'tools/call' : 'tools/list', params: args ? { name: 'cable__channel_create', arguments: args } : {} }) });
    if (response.status !== 200) return response.status;
    return JSON.parse((await response.text()).match(/^data: (.*)$/m)![1]!).result;
  };
  return { rpc, endpoint, provider, store };
  };
  t.after(() => upstream.close());
  await assert.rejects(start(true, 481), /Invalid MCP mount/);
  const { rpc, endpoint, provider, store } = await start(true);
  const args = { name: 'Guide' };
  function proof(pair = bridge, input = args) {
    const encoded = Buffer.from(JSON.stringify({ type: 'mcp-requester-v1', sub: user, op: 'cable__channel_create', hash: hash(JSON.stringify(input)),
      iat: now(), exp: now() + 30, jti: randomUUID() })).toString('base64url');
    return encoded + '.' + sign(null, Buffer.from(encoded), pair.privateKey).toString('base64url');
  }
  const schemaFor = async (token: string) => (await rpc(token)).tools.find((tool: { name: string }) => tool.name === 'cable__channel_create').inputSchema;
  const bridgeSchema = await schemaFor(service);
  assert.deepEqual(Object.keys(bridgeSchema.properties).sort(), ['description', 'name', 'number', 'requesterProof']);
  assert.equal(bridgeSchema.properties.requesterProof.readOnly, true);
  assert.deepEqual(bridgeSchema.required, ['name']);
  assert.equal(bridgeSchema.additionalProperties, false);
  assert.deepEqual(await schemaFor(temporary), bridgeSchema);
  assert.doesNotMatch(JSON.stringify((await rpc('untrusted')).tools), /cable__/);
  assert((await rpc(service, { ...args, senderId: user })).isError);
  const signed = { ...args, requesterProof: proof() };
  assert((await rpc(service, { ...signed, name: 'Tampered' })).isError);
  assert.equal((await rpc(service, signed)).content[0].text, 'created');
  assert((await rpc(service, signed)).isError);
  currentRoles = [];
  assert((await rpc(service, { ...args, requesterProof: proof() })).isError);
  currentRoles = ['20'];
  assert.equal((await rpc(service, { ...args, requesterProof: proof() })).content[0].text, 'created');
  assert.deepEqual(calls.map(row => [row.role, row.sub, row.op, row.aud, row.hash]), ['member', 'organizer'].map(role => [role, user, 'channel_create', url, hash(JSON.stringify(args))]));
  currentRoles = ['10','20'];
  assert.deepEqual((await rpc(temporary)).tools.map((t: { name: string }) => t.name), ['cable__channel_create']);
  assert((await rpc(temporary, { ...args, requesterProof: proof() })).isError);
  assert((await rpc(service, { ...args, requesterProof: proof(fixture) })).isError);
  const other = { name: 'Community TV', number: 6, description: 'show details' };
  assert.equal((await rpc(temporary, { ...other, requesterProof: proof(fixture, other) })).content[0].text, 'created');
  assert.equal(calls.at(-1)?.hash, hash(JSON.stringify(other)));
  const receiptKey = hash(fixture.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url')) + ':cable__channel_create';
  const receipt = store.get('eval-operation', receiptKey);
  assert.deepEqual(receipt, { correlation: calls.at(-1)?.jti, name: 'Community TV', optionKeys: ['number', 'description'] });
  assert((await rpc(temporary, { ...args, requesterProof: proof(fixture) })).isError);
  assert.equal(calls.at(-1)?.role, 'member');
  assert.equal(calls.at(-1)?.via, 'eval');
  assert.match(calls.at(-1)!.sub, /^eval:/);
  const { rpc: after } = await start(false);
  assert.equal(await after(temporary, { ...args, requesterProof: proof(fixture) }), 401);
  assert((await after(service, { ...args, requesterProof: proof(fixture) })).isError);
  assert.equal(calls.length, 3);
  const oauth = provider.issueAccess('member', { subject: user, guildId: '1', username: 'fixture', membershipAt: now(), roles: ['member', 'mars-2027'] }).access_token;
  assert(!Object.hasOwn((await schemaFor(oauth)).properties, 'requesterProof'));
  assert((await rpc(oauth, { ...args, requesterProof: proof() })).isError);
  assert.equal(calls.length, 3);
  const visible = (await rpc(oauth)).tools.map((t: { name: string }) => t.name);
  assert(visible.includes('extension_submit') && visible.includes('cable__channel_create'));
  const duplicate = await start(true);
  const existing = { name: 'DooM tv' };
  assert((await duplicate.rpc(temporary, { ...existing, requesterProof: proof(fixture, existing) })).isError);
  assert.deepEqual(duplicate.store.get('eval-operation', receiptKey), {
    correlation: calls.at(-1)?.jti, name: 'DooM tv', optionKeys: [], duplicate: 66,
  });
  assert.equal((await duplicate.rpc(temporary, { ...args, requesterProof: proof(fixture) })).content[0].text,
    'Evaluation operation already used.');
  const events = await fetch(endpoint, { headers: { Authorization: `Bearer ${service}`, Accept: 'text/event-stream' }, signal: AbortSignal.timeout(4000) });
  assert.equal(events.status, 200);
  const reader = events.body!.pipeThrough(new TextDecoderStream()).getReader();
  assert.match((await reader.read()).value!, /list_changed/);
  offline = true;
  t.mock.timers.tick(40_000);
  // A failed listing keeps the last good tools for five minutes (21 Dec 2026), then drops them.
  const kept = (await rpc(oauth)).tools.map((t: { name: string }) => t.name);
  assert(kept.includes('cable__channel_create'));
  t.mock.timers.tick(6 * 60_000);
  let notification = '';
  while (!notification.includes('list_changed')) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    notification += chunk.value;
  }
  await reader.cancel();
  const degraded = (await rpc(oauth)).tools.map((t: { name: string }) => t.name);
  assert(degraded.includes('extension_submit') && !degraded.includes('cable__channel_create'));
});
