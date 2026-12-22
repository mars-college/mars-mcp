import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, sign, verify, type KeyObject } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { createApp } from '../src/app.js';
import { hash, now, secret } from '../src/auth-store.js';
import { createMounts, isolatedGenerated } from '../src/mounts.js';
import { createPeopleNames } from '../src/people-names.js';

const pub = (key: KeyObject) => key.export({ type: 'spki', format: 'der' }).toString('base64url');

test('pinned TLS control mount isolates character, Discord and one-shot screen fixtures', async t => {
  const dir = mkdtempSync(`${tmpdir()}/control-mount-`);
  t.after(() => rmSync(dir, { recursive: true }));
  const caFile = `${dir}/ca.pem`;
  execFileSync('openssl', ['req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-x509',
    '-subj', '/CN=control.invalid', '-addext', 'subjectAltName=DNS:control.invalid', '-days', '1', '-keyout', `${dir}/key`, '-out', caFile], { stdio: 'ignore' });
  const signer = generateKeyPairSync('ed25519');
  const chiba = generateKeyPairSync('ed25519'), character = generateKeyPairSync('ed25519'), fixture = generateKeyPairSync('ed25519');
  const bearer = secret(), agent = secret(), evalToken = secret(), user = '123456789012345678';
  const screen = { url: 'https://example.org/fixture.mp4' };
  const calls: { via: string; role: string; sub: string; op: string; aud: string; jti: string }[] = [];
  const uploadId = randomUUID(), assetId = randomUUID(), mediaId = randomUUID(), nodeId = randomUUID();
  const bytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const generated: Record<string, unknown> = {
    list_nodes: { items: [{ name: 'demo', id: nodeId, desiredGeneration: 4, choiceRevision: 9 }] },
    create_upload: { id: uploadId, maxChunkBytes: 750_000 }, append_upload: { uploadOffset: bytes.length },
    complete_upload: { id: assetId, artifact: { digest: createHash('sha256').update(bytes).digest('hex') } },
    create_media: { kind: 'file', id: mediaId }, play: { mediaId, playing: true },
  };
  const lab = generateKeyPairSync('ed25519'), key = pub(lab.publicKey);
  const server = createServer({ key: readFileSync(`${dir}/key`), cert: readFileSync(caFile) }, async (req, res) => {
    assert(req.headers.authorization === `Bearer ${bearer}`);
    assert.equal(req.headers.host, new URL(url).host);
    let body = '';
    for await (const chunk of req) body += chunk;
    const { id, method, params } = JSON.parse(body);
    if (id === undefined) { res.writeHead(202).end(); return; }
    let result;
    if (method === 'initialize') result = { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: 'control', version: '1' } };
    if (method === 'tools/list') result = { tools: ['audit_events', ...Object.keys(generated)].map(name => ({ name,
      _meta: { 'mcp/role': name === 'audit_events' ? 'organizer' : 'member' }, inputSchema: { type: 'object', properties: {} } })) };
    if (method === 'tools/call') {
      assert(!Object.hasOwn(params.arguments, 'requesterProof'));
      const [encoded, signature] = String(req.headers['x-mcp-delegation']).split('.');
      assert(verify(null, Buffer.from(encoded!), signer.publicKey, Buffer.from(signature!, 'base64url')));
      const claims = JSON.parse(Buffer.from(encoded!, 'base64url').toString());
      assert.equal(claims.hash, hash(JSON.stringify(params.arguments)));
      calls.push(claims);
      const page = Number(params.arguments.cursor?.slice('cursor-'.length) ?? 1);
      const data = params.name === 'play' ? { node: { name: 'QA screen' }, playing: true, assignedGeneration: 3,
        mediaKind: 'file', mediaId: randomUUID(), url: screen.url } : {
        items: [{ name: page === 6 ? 'QA screen' : `Lobby ${page}` }], page: { nextCursor: `cursor-${page + 1}` },
      };
      assert.equal(claims.op, params.name);
      if (params.name === 'append_upload') assert.equal(params.arguments.data, bytes.toString('base64'));
      const value = claims.sub === `eval:${hash(key)}` ? generated[params.name] : data;
      if (claims.sub === `eval:${hash(key)}` && params.name === 'play') {
        assert.deepEqual(params.arguments, { node: 'demo', nodeId, expectedGeneration: 4, expectedChoiceRevision: 9, mediaId });
      }
      result = { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const addr = server.address(); assert(addr && typeof addr !== 'string');
  const url = `https://control.invalid:${addr.port}/mcp`;
  const config = { issuer: 'https://mars.invalid', resource: 'https://mars.invalid/mcp', databasePath: ':memory:',
    discordClientId: '', discordClientSecret: '', discordGuildId: '1', roleMap: { '1': 'mars-2027', '2': 'organizer' },
    sessionTtl: 900, servicePrincipals: [{ name: 'characters', tokenSha256: hash(agent), roles: ['character-screens'] }] };
  const mount = { privateKey: signer.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url'),
    bridge: { service: 'chiba', publicKey: pub(chiba.publicKey) }, characterBridge: { service: 'characters', publicKey: pub(character.publicKey) },
    upstreams: [{ prefix: 'cuelight', url, bearer, caFile }] };
  const publicKey = pub(fixture.publicKey);
  const { app, provider, store, toolChanges } = createApp(config, {
    fetchDiscord: async (url, init) => {
      assert.equal(url, `http://127.0.0.1:4495/v1/guilds/1/members/${user}`);
      assert.equal(init?.redirect, 'error');
      assert.equal(init?.method ?? 'GET', 'GET');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture');
      return Response.json({ user: { id: user, username: 'fixture' }, roles: ['1','2'] });
    },
    mountsEnv: { MARS_MCP_MEMBER_GATEWAY: '1', MARS_GATEWAY_TOKEN: 'fixture', MARS_GATEWAY_URL: 'http://127.0.0.1:4495',
      MARS_MCP_MOUNTS: JSON.stringify(mount), MARS_MCP_EVAL: JSON.stringify({
      tokenSha256: hash(evalToken), publicKey, memberId: user, expiresAt: now() + 300, screen }) },
  });
  const http = app.listen(0, '127.0.0.1'); await once(http, 'listening');
  t.after(() => { toolChanges?.close(); http.closeAllConnections(); http.close(); store.close(); });
  const address = http.address(); assert(address && typeof address !== 'string');
  const endpoint = `http://127.0.0.1:${address.port}/mcp`;
  async function rpc(token: string, op?: string, args = {}, key?: KeyObject) {
    const name = `cuelight__${op}`;
    const claims = { type: 'mcp-requester-v1', sub: user, op: name, hash: hash(JSON.stringify(args)), iat: now(), exp: now() + 45, jti: randomUUID() };
    const encoded = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const requesterProof = key && `${encoded}.${sign(null, Buffer.from(encoded), key).toString('base64url')}`;
    const response = await fetch(endpoint, { method: 'POST', headers: {
      Authorization: `Bearer ${token}`, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: op ? 'tools/call' : 'tools/list', params: op ? { name, arguments: { ...args, requesterProof } } : {} }) });
    return JSON.parse((await response.text()).match(/^data: (.*)$/m)![1]!).result;
  }
  const oauth = (roles: string[]) => provider.issueAccess('member', { subject: user, guildId: '1', username: 'fixture', membershipAt: now(), roles }).access_token;
  const list = async (token: string) => (await rpc(token)).tools.map((tool: { name: string }) => tool.name).filter((name: string) => name.startsWith('cuelight__'));
  const member = oauth(['mars-2027']);
  assert.deepEqual((await list(agent)).sort(), ['cuelight__list_nodes', 'cuelight__play']);
  assert.deepEqual(await list(evalToken), await list(agent));
  assert(!(await list(member)).includes('cuelight__audit_events'));
  assert((await list(oauth(['organizer']))).includes('cuelight__audit_events'));
  assert((await rpc(member, 'audit_events')).isError);
  assert((await rpc(agent, 'list_nodes', {}, chiba.privateKey)).isError);
  assert((await rpc(agent, 'create_media', {}, character.privateKey)).isError);
  assert(!(await rpc(agent, 'list_nodes', {}, character.privateKey)).isError);
  assert.equal(calls[0]?.sub, user);
  assert.equal(calls[0]?.via, 'service:characters');
  assert.equal(calls[0]?.aud, url);
  const input = { node: 'QA screen', ...screen };
  assert((await rpc(evalToken, 'play', input, fixture.privateKey)).isError);
  assert((await rpc(evalToken, 'play', { ...input, node: 'Venue' }, fixture.privateKey)).isError);
  assert((await rpc(evalToken, 'play', { ...input, url: 'https://example.org/other' }, fixture.privateKey)).isError);
  const listing = (cursor?: string) => rpc(evalToken, 'list_nodes', cursor ? { cursor } : {}, fixture.privateKey);
  assert((await listing('cursor-6')).isError);
  let page = JSON.parse((await listing()).content[0].text);
  assert((await listing()).isError);
  assert((await listing('cursor-6')).isError);
  assert((await rpc(evalToken, 'play', input, fixture.privateKey)).isError);
  for (let i = 2; i <= 6; i++) {
    const cursor = page.page.nextCursor;
    page = JSON.parse((await listing(cursor)).content[0].text);
    assert((await listing(cursor)).isError);
  }
  assert.equal(page.items[0].name, 'QA screen');
  assert((await listing(page.page.nextCursor)).isError);
  assert(!(await rpc(evalToken, 'play', input, fixture.privateKey)).isError);
  assert((await rpc(evalToken, 'play', input, fixture.privateKey)).isError);
  assert.equal(calls.length, 8);
  assert.equal(calls.at(-1)?.role, 'member');
  assert.equal(calls.at(-1)?.sub, `eval:${hash(publicKey)}`);
  const receipt = store.get('eval-operation', `${hash(publicKey)}:cuelight__play`);
  assert.match(JSON.stringify(receipt), /"playing":true/);
  assert.doesNotMatch(JSON.stringify(receipt), /fixture.mp4/);

  const filename = `chiba-${randomUUID().replaceAll('-', '')}---${randomUUID()}.png`;
  const file = `${dir}/tool-image-generation/${filename}`;
  mkdirSync(`${dir}/tool-image-generation`);
  writeFileSync(file, bytes);
  const info = statSync(file, { bigint: true });
  const ref = `generated:${filename}:${info.dev}:${info.ino}:${info.ctimeNs}`;
  const args = { node: 'demo', url: ref };
  assert((await rpc(member, 'play', args)).isError);
  assert((await rpc(agent, 'play', args, character.privateKey)).isError);
  assert((await rpc(evalToken, 'play', args, fixture.privateKey)).isError);
  const env = { MARS_MCP_MOUNTS: JSON.stringify(mount), MARS_MCP_EVAL: JSON.stringify({
    tokenSha256: hash(evalToken), publicKey: key, memberId: user, expiresAt: now() + 300 }) };
  let roles: string[] = [];
  const build = (isolated: boolean) => createMounts(env, { ...config, discordBotToken: secret() }, store,
    createPeopleNames({}), () => {}, async () => Response.json({ user: { id: user, username: 'fixture' }, roles }),
    isolated ? { kind: isolatedGenerated, screens: [args.node], root: dir } : undefined)!.evaluation(`Bearer ${evalToken}`)!;
  const isolated = build(true);
  const run = (surface: typeof isolated, body = args) => {
    const op = 'cuelight__play';
    const claims = { type: 'mcp-requester-v1', sub: user, op, hash: hash(JSON.stringify(body)), iat: now(), exp: now() + 45, jti: randomUUID() };
    const data = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const requesterProof = `${data}.${sign(null, Buffer.from(data), lab.privateKey).toString('base64url')}`;
    return surface.call(op, { ...body, requesterProof }, t.signal);
  };
  assert((await run(build(false))).isError);
  assert.match(JSON.stringify(await run(isolated)), /Membership required/);
  roles = ['1'];
  assert((await run(isolated, { ...args, node: 'other' })).isError);
  assert((await run(isolated, { ...args, url: screen.url })).isError);
  assert.equal(calls.length, 8);
  assert.equal((await run(isolated)).structuredContent?.playing, true);
  assert((await run(isolated)).isError);
  const writes = calls.slice(8);
  assert.deepEqual(writes.map(row => row.op), Object.keys(generated));
  assert(writes.every(row => row.sub === `eval:${hash(key)}` && row.role === 'member' && row.via === 'eval'));
  assert.equal(new Set(writes.map(row => row.jti)).size, writes.length);
});
