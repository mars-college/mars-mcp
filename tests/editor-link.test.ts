import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID, sign, verify, type KeyObject } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import { createServer as createTLS } from 'node:https';
import { networkInterfaces, tmpdir } from 'node:os';
import { test } from 'node:test';
import { formatWithOptions } from 'node:util';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { createApp } from '../src/app.js';
import { hash, now, secret } from '../src/auth-store.js';
import { DISCORD_API } from '../src/discord-membership.js';

const pub = (key: KeyObject) => key.export({ type: 'spki', format: 'der' }).toString('base64url');
const operation = 'cable__editor_link', prepare = 'prepare_editor_playlist', mint = 'create_editor_link';
const memberId = '1'.repeat(18), botId = '2'.repeat(18), dmId = '3'.repeat(18);
const issuer = 'https://issuer.invalid', origin = 'https://editor.invalid';

test('editor delivery is private, single-use and bound to the verified sender across both products', async t => {
  const loopback = Object.values(networkInterfaces()).flat().find(n => n?.internal && n.family === 'IPv4')?.address;
  assert(loopback);
  const dir = mkdtempSync(`${tmpdir()}/editor-mount-`), caFile = `${dir}/ca.pem`;
  t.after(() => rmSync(dir, { recursive: true }));
  execFileSync('openssl', ['req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-x509',
    '-subj', '/CN=control.invalid', '-addext', 'subjectAltName=DNS:control.invalid', '-days', '1', '-keyout', `${dir}/key`, '-out', caFile], { stdio: 'ignore' });
  const signer = generateKeyPairSync('ed25519'), host = generateKeyPairSync('ed25519'), kiosk = generateKeyPairSync('ed25519');
  const character = generateKeyPairSync('ed25519'), temporary = generateKeyPairSync('ed25519');
  const channelId = randomUUID(), playlistId = randomUUID(), tokenId = randomUUID(), credential = secret();
  const url = `${origin}/control/library/playlists/${playlistId}#token=cuelight_editor_${credential}`;
  const bridgeToken = secret(), characterToken = secret(), operatorToken = secret(), evalToken = secret(), botToken = secret();
  const calls: string[] = [], nonces = new Set<string>(), logs: string[] = [];
  for (const method of ['log', 'info', 'debug', 'error', 'warn', 'trace'] as const) {
    t.mock.method(console, method, (...args: unknown[]) => { logs.push(formatWithOptions({ depth: null, maxStringLength: null }, ...args)); });
  }
  let state = '', currentRoles = ['1'], issued = 0, link = url;
  const messages: { content: string; flags: number; allowed_mentions: object }[] = [];
  async function product(prefix: 'cable' | 'cuelight') {
    const bearer = secret(), control = prefix === 'cuelight', op = control ? mint : prepare;
    const listener: RequestListener = async (req, res) => {
      assert(req.headers.authorization === `Bearer ${bearer}`);
      let body = '';
      for await (const chunk of req) body += chunk;
      const { id, method, params } = JSON.parse(body);
      if (id === undefined) { res.writeHead(202).end(); return; }
      let result;
      if (method === 'initialize') result = { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: prefix, version: '1' } };
      // Even an upstream advertising the reserved public alias cannot grant passthrough.
      if (method === 'tools/list') result = { tools: (control ? state === 'revoked' ? [] : [op] : [op, 'editor_link']).map(name => ({ name,
        _meta: { 'mcp/role': 'member' }, inputSchema: { type: 'object' } })) };
      if (method === 'tools/call') {
        const [encoded, signature] = String(req.headers['x-mcp-delegation']).split('.');
        assert(verify(null, Buffer.from(encoded!), signer.publicKey, Buffer.from(signature!, 'base64url')));
        const claims = JSON.parse(Buffer.from(encoded!, 'base64url').toString());
        assert.equal(claims.op, op); assert.equal(params.name, op);
        assert.deepEqual(params.arguments, control ? { playlistId } : { channelId });
        assert.equal(claims.hash, hash(JSON.stringify(params.arguments)));
        assert.equal(claims.aud, endpoint); assert.equal(claims.iss, issuer);
        assert.equal(claims.sub, memberId); assert.equal(claims.via, 'service:host');
        assert.equal(claims.role, currentRoles.includes('2') ? 'organizer' : 'member');
        assert(claims.exp > now() && claims.exp <= now() + 45);
        assert(!nonces.has(claims.jti)); nonces.add(claims.jti); calls.push(op);
        const data = control ? { url: link, tokenId, expiresAt: new Date(Date.now() + (state === 'expired' ? -1000 : 43_200_000)).toISOString() }
          : { playlistIds: state === 'empty' ? [] : [playlistId, randomUUID()] };
        if (state === op || control && state === 'quota' && issued++ >= 5) {
          result = { isError: true, content: [{ type: 'text', text: `refused: ${url}` }], structuredContent: { url, tokenId } };
        } else {
          result = { content: [{ type: 'text', text: JSON.stringify(data) }], ...(!control && { structuredContent: data }) };
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    };
    const server = control ? createTLS({ key: readFileSync(`${dir}/key`), cert: readFileSync(caFile) }, listener) : createServer(listener);
    server.listen(0, loopback); await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    const address = server.address(); assert(address && typeof address !== 'string');
    const endpoint = `${control ? 'https://control.invalid' : `http://${loopback}`}:${address.port}/mcp`;
    return { prefix, url: endpoint, bearer, caFile: control ? caFile : undefined };
  }
  const upstreams = await Promise.all([product('cable'), product('cuelight')]);
  const config = { issuer, resource: `${issuer}/mcp`, databasePath: ':memory:', discordGuildId: '1', discordBotToken: botToken,
    discordClientId: '', discordClientSecret: '', roleMap: { '1': 'mars-2027', '2': 'organizer' }, sessionTtl: 900,
    servicePrincipals: [{ name: 'host', tokenSha256: hash(bridgeToken), roles: ['mars-2027'] },
      { name: 'characters', tokenSha256: hash(characterToken), roles: ['character-screens'] },
      { name: 'operator', tokenSha256: hash(operatorToken), roles: ['organizer'] }] };
  const mounts = { privateKey: signer.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'), upstreams,
    bridge: { service: 'host', publicKey: pub(host.publicKey), kiosk: { subject: 'kiosk:lobby', publicKey: pub(kiosk.publicKey) } },
    characterBridge: { service: 'characters', publicKey: pub(character.publicKey) }, editor: { origin, botId } };
  const { app, provider, store, toolChanges } = createApp(config, {
    mountsEnv: { MARS_MCP_MOUNTS: JSON.stringify(mounts), MARS_MCP_EVAL: JSON.stringify({ memberId,
      tokenSha256: hash(evalToken), publicKey: pub(temporary.publicKey), expiresAt: now() + 300 }) },
    fetchDiscord: async (input, init) => {
      assert.equal(init?.redirect, 'error'); assert(new Headers(init?.headers).get('authorization') === `Bot ${botToken}`);
      if (input === `${DISCORD_API}/guilds/1/members/${memberId}`) return Response.json({ user: { id: memberId, username: 'fixture' }, roles: currentRoles });
      if (input === `${DISCORD_API}/users/@me`) return Response.json({ id: state === 'wrong bot' ? dmId : botId, bot: true });
      assert.equal(init?.method, 'POST');
      const body = JSON.parse(String(init?.body));
      if (input === `${DISCORD_API}/users/@me/channels`) {
        assert.deepEqual(body, { recipient_id: memberId });
        if (state === 'dm disabled') return new Response(url, { status: 403 });
        return Response.json({ type: state === 'group' ? 3 : 1, id: dmId, recipients: [{ id: state === 'misdirected' ? botId : memberId }] });
      }
      assert.equal(input, `${DISCORD_API}/channels/${dmId}/messages`);
      messages.push(body);
      if (state === 'blocked') return new Response(url, { status: 403 });
      if (state === 'exception') throw new Error(`${url} ${botToken}`);
      return Response.json({ id: '4'.repeat(18), channel_id: dmId, author: { id: botId, bot: true }, ...body });
    },
  });
  const http = app.listen(0, loopback); await once(http, 'listening');
  t.after(() => { toolChanges?.close(); http.closeAllConnections(); http.close(); store.close(); });
  const addr = http.address(); assert(addr && typeof addr !== 'string');
  const oauth = provider.issueAccess('fixture', { subject: memberId, guildId: '1', username: 'fixture', membershipAt: now(), roles: ['organizer'] }).access_token;
  function signed(args = { channelId }, pair = host, extra = {}) {
    const encoded = Buffer.from(JSON.stringify({ type: 'mcp-requester-v1', sub: memberId, op: operation,
      hash: hash(JSON.stringify(args)), iat: now(), exp: now() + 45, jti: randomUUID(), ...extra })).toString('base64url');
    return { ...args, requesterProof: `${encoded}.${sign(null, Buffer.from(encoded), pair.privateKey).toString('base64url')}` };
  }
  // Scan the entire wire response (including metadata), not just the first
  // content block. Never include the matching line in assertion diagnostics.
  const outputs = { returns: 0, errors: 0, logs: 0 };
  const markers = [url, `cuelight_editor_${credential}`, credential, '#token=', 'cuelight_editor_', tokenId, botToken, origin];
  function scan(path: keyof typeof outputs, text: string) {
    outputs[path]++;
    assert(!markers.some(marker => text.includes(marker)), `private value escaped in ${path}`);
  }
  async function rpc(token: string, args?: object, name = operation) {
    const response = await fetch(`http://${loopback}:${addr.port}/mcp`, { method: 'POST', headers: {
      Authorization: `Bearer ${token}`, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: args ? 'tools/call' : 'tools/list', params: args ? { name, arguments: args } : {} }) });
    const text = await response.text();
    if (!response.ok) { scan('errors', text); return { status: response.status }; }
    const { result, error } = JSON.parse(text.match(/^data: (.*)$/m)![1]!);
    scan(error || result.isError ? 'errors' : 'returns', text);
    return result;
  }
  await t.test('only the primary bridge discovers the alias; neither raw operation is accessible', async () => {
    for (const token of [bridgeToken, oauth, characterToken, operatorToken, evalToken]) {
      const tools = (await rpc(token)).tools.filter((tool: {name: string}) => tool.name.includes('editor'));
      if (token === bridgeToken) {
        assert.deepEqual(tools.map((tool: { name: string }) => tool.name), [operation]);
        assert.deepEqual(Object.keys(tools[0].inputSchema.properties), ['channelId', 'requesterProof']);
        assert.equal(tools[0].inputSchema.properties.requesterProof.readOnly, true);
      } else assert.deepEqual(tools, []);
      for (const name of [`cable__${prepare}`, `cuelight__${mint}`]) assert((await rpc(token, { channelId }, name)).isError);
    }
  });
  await t.test('reject direct operator credentials, OAuth, other services, characters and evaluations', async () => {
    assert.equal((await rpc(secret(), signed())).status, 401);
    assert((await rpc(oauth, { channelId })).isError);
    assert((await rpc(operatorToken, signed())).isError);
    assert((await rpc(characterToken, signed(undefined, character))).isError);
    assert((await rpc(evalToken, signed(undefined, temporary))).isError);
  });
  await t.test('reject kiosk, remote voice, synthetic subject and signed channel mismatch', async () => {
    const remote = { screen: randomUUID(), turn: secret(), run: `chatcmpl_${randomUUID()}` };
    for (const args of [signed(undefined, kiosk, { sub: 'kiosk:lobby' }), signed(undefined, host, { sub: 'remote:phone', remote }),
      signed(undefined, host, { sub: `eval:${hash('fixture')}` }), { ...signed(), channelId: randomUUID() }]) {
      const result = await rpc(bridgeToken, args);
      assert(result.isError);
      assert.match(result.content[0].text, /verified Discord requester/);
    }
  });
  await t.test('reject unverified, stale or overridden identity and a lapsed membership', async () => {
    for (const args of [{ channelId }, signed(undefined, character), signed(undefined, host, { trigger: 'internal_system' }),
      signed(undefined, host, { exp: now() - 1 }), signed(undefined, host, { op: 'cable__channels' }), signed({ channelId: 'not-an-id' })]) {
      assert((await rpc(bridgeToken, args)).isError);
    }
    for (const field of ['recipient_id', 'sub', 'scopes', 'url', 'ttl']) assert((await rpc(bridgeToken, signed({ channelId, [field]: botId }))).isError);
    currentRoles = [];
    assert((await rpc(bridgeToken, signed())).isError);
    currentRoles = ['1'];
    assert.deepEqual(calls, []); assert.equal(messages.length, 0);
  });
  await t.test('live member via the trusted bridge gets one suppressed DM; concurrent proof replay is denied', async () => {
    const proof = signed();
    const results = await Promise.all([rpc(bridgeToken, proof), rpc(bridgeToken, proof)]);
    assert.equal(results.filter(r => r.isError).length, 1);
    assert.deepEqual(results.find(r => !r.isError), { isError: false, content: [{ type: 'text', text: '{"delivered":true}' }], structuredContent: { delivered: true } });
    assert.deepEqual(calls, [prepare, mint]); assert.equal(messages.length, 1);
    assert(messages[0]!.content.includes(`<${url}>`)); assert.equal(messages[0]!.flags, 4); assert.deepEqual(messages[0]!.allowed_mentions, { parse: [] });
  });
  await t.test('wrong bot, wrong DM, blocked DMs and product errors fail closed', async () => {
    currentRoles = ['2'];
    for (state of ['wrong bot', 'group', 'misdirected', 'dm disabled', 'empty', prepare, mint, 'expired', 'blocked', 'exception']) {
      const before = calls.length, sent = messages.length;
      const result = await rpc(bridgeToken, signed());
      assert(result.isError); assert.deepEqual(result.structuredContent, { delivered: false });
      assert.deepEqual(calls.slice(before), ['wrong bot', 'group', 'misdirected', 'dm disabled'].includes(state) ? []
        : [prepare, 'empty'].includes(state) ? [prepare] : [prepare, mint]);
      assert.equal(messages.length - sent, ['blocked', 'exception'].includes(state) ? 1 : 0);
    }
    state = '';
    const count = messages.length;
    for (link of [url.replace(origin, `${origin}.invalid`), url.replace(playlistId, randomUUID()), url.replace('#', '?'), url + '\n<https://invalid.example>']) {
      assert((await rpc(bridgeToken, signed())).isError);
    }
    assert.equal(messages.length, count); link = url;
  });
  await t.test('Control quota refusal on the sixth mint cannot deliver, retry or leak', async () => {
    state = 'quota'; const count = messages.length;
    for (let i = 0; i < 5; i++) assert((await rpc(bridgeToken, signed())).structuredContent.delivered);
    const refused = await rpc(bridgeToken, signed());
    assert.deepEqual(refused, { isError: true, content: [{ type: 'text', text: '{"delivered":false}' }], structuredContent: { delivered: false } });
    assert.equal(issued, 6); assert.equal(messages.length - count, 5);
  });
  await t.test('a missing mint grant hides the alias and prevents even playlist preparation', async () => {
    state = 'revoked';
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 31_000 });
    const before = calls.length;
    assert(!(await rpc(bridgeToken)).tools.some((tool: { name: string }) => tool.name === operation));
    assert((await rpc(bridgeToken, signed())).isError);
    assert.equal(calls.length, before);
  });
  await t.test('zero minted URL or token hits across all tool returns, errors and captured logs', async t => {
    for (const line of logs) scan('logs', line);
    assert(outputs.returns > 0 && outputs.errors > 0);
    t.diagnostic(`Scanned ${outputs.returns} returns, ${outputs.errors} errors, ${outputs.logs} log entries: 0 hits`);
  });
});
