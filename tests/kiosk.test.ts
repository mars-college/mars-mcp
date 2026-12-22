import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { AuthStore, hash, now, secret } from '../src/auth-store.js';
import { createMounts } from '../src/mounts.js';
import { createPeopleNames } from '../src/people-names.js';

const pair = () => generateKeyPairSync('ed25519');
const spki = (key: KeyObject) => key.export({ format: 'der', type: 'spki' }).toString('base64url');

test('only the pinned kiosk key and service can use the reduced policy and shared rolling quota', async t => {
  const root = mkdtempSync(`${tmpdir()}/kiosk-mount-`);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const signer = pair(), chat = pair(), character = pair(), voice = pair(), sub = 'kiosk:lobby';
  const calls: { role: string; sub: string; op: string }[] = [];
  let allowTune = false;
  const service = createServer(async (req, res) => {
    let raw = '';
    for await (const data of req) raw += data;
    const { id, method, params } = JSON.parse(raw);
    if (id === undefined) { res.writeHead(202).end(); return; }
    let result;
    if (method === 'initialize') result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'lab', version: '1' } };
    if (method === 'tools/list') result = { tools: ['channels', 'channel_create', 'channel_retire', 'tune', 'now_playing'].map(name => ({
      name, _meta: { 'mcp/role': 'member', 'mcp/kiosk': name !== 'tune' || allowTune }, inputSchema: { type: 'object', properties: {} },
    })) };
    if (method === 'tools/call') {
      const [encoded] = String(req.headers['x-mcp-delegation']).split('.');
      calls.push(JSON.parse(Buffer.from(encoded!, 'base64url').toString()));
      result = { content: [{ type: 'text', text: 'ok' }] };
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  }).listen(0, '127.0.0.1');
  await once(service, 'listening');
  t.after(() => { service.closeAllConnections(); service.close(); });
  const addr = service.address(); assert(addr && typeof addr !== 'string');
  const settings = {
    privateKey: signer.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'),
    bridge: { service: 'chat', publicKey: spki(chat.publicKey), kiosk: { subject: sub, publicKey: spki(voice.publicKey) } },
    characterBridge: { service: 'character', publicKey: spki(character.publicKey) },
    upstreams: [{ prefix: 'cable', url: `http://127.0.0.1:${addr.port}/mcp`, bearer: secret() }],
  };
  const config = { databasePath: `${root}/private/store.db`, issuer: 'https://example.org', resource: 'https://example.org/mcp',
    discordGuildId: '1', discordBotToken: secret(), roleMap: {}, discordClientId: '', discordClientSecret: '', sessionTtl: 900 };
  let store = new AuthStore(config.databasePath);
  t.after(() => store.close());
  const create = () => createMounts({ MARS_MCP_MOUNTS: JSON.stringify(settings) }, config, store, createPeopleNames({}), () => {},
    async () => { throw new Error('Unexpected membership request'); })!;
  settings.bridge.kiosk.publicKey = settings.bridge.publicKey;
  assert.throws(create, /Invalid MCP mount/);
  settings.bridge.kiosk.publicKey = spki(voice.publicKey);
  const open = () => create().forPrincipal({ token: '', clientId: 'service:chat', scopes: [], extra: { subject: 'service:chat', roles: ['organizer'] } })!;
  let mount = open();
  const tune = 'cable__tune';
  const proof = (op = tune, key = voice.privateKey, subject = sub, time = now(), args = {}) => {
    const data = Buffer.from(JSON.stringify({ type: 'mcp-requester-v1', op, sub: subject, hash: hash(JSON.stringify(args)), jti: randomUUID(),
      iat: time, exp: time + 45 })).toString('base64url');
    return data + '.' + sign(null, Buffer.from(data), key).toString('base64url');
  };
  const send = (name = tune, requesterProof = proof(name), args = {}) => mount.call(name, { ...args, requesterProof }, AbortSignal.timeout(5000));
  const messages: string[] = [];
  t.mock.method(console, 'info', (m: string) => messages.push(m));
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const bad of [proof(tune, chat.privateKey), proof(tune, character.privateKey), proof(tune, voice.privateKey, 'kiosk:other'),
    proof(tune, voice.privateKey, '1'.repeat(18)), proof(tune, voice.privateKey, sub, now() - 46), proof('cable__channel_create')]) {
    assert((await send(tune, bad)).isError);
  }
  assert((await send()).isError); // Requires upstream opt-in, even for tune.
  allowTune = true;
  mount = open();
  const signed = proof();
  assert((await send(tune, signed, { channel: 1 })).isError);
  assert(!(await send(tune, signed)).isError);
  assert((await send(tune, signed)).isError);
  assert((await send('cable__channel_retire')).isError);
  assert((await send('cable__now_playing')).isError);
  const results = await Promise.all(Array.from({ length: 17 }, () => send()));
  assert.equal(results.filter(r => !r.isError).length, 16);
  store.close(); store = new AuthStore(config.databasePath); mount = open();
  t.mock.timers.tick(59_999);
  assert((await send()).isError);
  t.mock.timers.tick(1);
  assert(!(await send()).isError);
  const createOp = 'cable__channel_create';
  const unsafe = { name: 'Test', standby: true };
  assert((await send(createOp, proof(createOp, voice.privateKey, sub, now(), unsafe), unsafe)).isError);
  assert.equal(calls.length, 18);
  assert(calls.every(row => row.role === 'kiosk' && row.sub === sub && row.op === 'tune'));
  assert.deepEqual(messages.map(m => JSON.parse(m).outcome).filter(status => status !== 'ok'),
    ['denied', 'denied', 'denied', 'limited', 'limited', 'denied']);
});
