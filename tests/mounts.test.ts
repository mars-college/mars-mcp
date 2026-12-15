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
  const delegation = generateKeyPairSync('ed25519');
  const bearer = secret();
  const user = '123456789012345678';
  const service = secret();
  const calls: { sub: string; op: string; aud: string; hash: string; role: string }[] = [];
  const upstream = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${bearer}`);
    let body = '';
    for await (const chunk of req) body += chunk;
    const { id, method, params } = JSON.parse(body);
    if (id === undefined) { res.writeHead(202).end(); return; }
    let result;
    if (method === 'initialize') result = { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } };
    if (method === 'tools/list') result = { tools: [{ name: params?.cursor ? 'create' : 'list', inputSchema: { type: 'object' }, annotations: { readOnlyHint: !params?.cursor } }], nextCursor: params?.cursor ? undefined : 'page2' };
    if (method === 'tools/call') {
      assert.deepEqual(params.arguments, { name: 'Guide' });
      const [encoded, signature] = String(req.headers['x-mcp-delegation']).split('.');
      assert(verify(null, Buffer.from(encoded!), delegation.publicKey, Buffer.from(signature!, 'base64url')));
      calls.push(JSON.parse(Buffer.from(encoded!, 'base64url').toString()));
      result = { content: [{ type: 'text', text: 'created' }] };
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
  const { app, store } = createApp(config, { fetchDiscord: async input => {
    assert(String(input).endsWith(`/members/${user}`));
    return Response.json({ roles: currentRoles, user: { id: user, username: 'fixture' } });
  }, mountsEnv: { MARS_MCP_MOUNTS: JSON.stringify({
    privateKey: delegation.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'),
    bridge: { service: 'host', publicKey: bridge.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') },
    upstreams: [{ prefix: 'cable', bearer, url }],
  }) } });
  const server = createServer(app).listen(0, '127.0.0.1'); await once(server, 'listening');
  const bound = server.address(); assert(bound && typeof bound !== 'string');
  t.after(() => { upstream.close(); server.close(); store.close(); });
  async function rpc(token: string, args?: object) {
    const response = await fetch(`http://127.0.0.1:${bound.port}/mcp`, { method: 'POST', headers: {
      Authorization: `Bearer ${token}`, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: args ? 'tools/call' : 'tools/list', params: args ? { name: 'cable__create', arguments: args } : {} }) });
    return JSON.parse((await response.text()).match(/^data: (.*)$/m)![1]!).result;
  }
  const args = { name: 'Guide' };
  function proof() {
    const encoded = Buffer.from(JSON.stringify({ type: 'mcp-requester-v1', sub: user, op: 'cable__create', hash: hash(JSON.stringify(args)),
      iat: now(), exp: now() + 30, jti: randomUUID() })).toString('base64url');
    return encoded + '.' + sign(null, Buffer.from(encoded), bridge.privateKey).toString('base64url');
  }
  assert.match(JSON.stringify((await rpc(service)).tools), /cable__create/);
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
  assert.deepEqual(calls.map(row => [row.role, row.sub, row.op, row.aud, row.hash]), ['member', 'organizer'].map(role => [role, user, 'create', url, hash(JSON.stringify(args))]));
});
