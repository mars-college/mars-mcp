import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createApp } from '../src/app.js';
import { hash } from '../src/auth-store.js';
import type { AuthConfig } from '../src/auth-types.js';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';


const config: AuthConfig = { issuer: 'http://127.0.0.1:4400', resource: 'http://127.0.0.1:4400/mcp', databasePath: ':memory:', discordClientId: '', discordClientSecret: '', discordGuildId: '', roleMap: {}, sessionTtl: 900,
  servicePrincipals: [{ name: 'fixture', tokenSha256: hash('fixture-bearer'), roles: ['demo-reader', 'mars-2027'] }, { name: 'empty', tokenSha256: hash('empty-bearer'), roles: [] }] };

test('service bearers accept hashes, reject unknowns, filter roles and cannot puppet users', async t => {
  const { app, store, provider } = createApp(config);
  const server = createServer(app).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  t.after(() => { server.close(); store.close(); });
  const address = server.address(); assert(address && typeof address !== 'string');
  async function rpc(token: string, method: string, params = {}) {
    const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    return { status: response.status, text: await response.text() };
  }
  assert.equal((await provider.verifyAccessToken('fixture-bearer')).extra?.subject, 'service:fixture');
  assert.equal((await rpc('wrong', 'tools/list')).status, 401);
  assert.match((await rpc('fixture-bearer', 'resources/list')).text, /mars:\/\/demo\/role-gated/);
  assert.doesNotMatch((await rpc('empty-bearer', 'resources/list')).text, /Copper Finch|role-gated/);
  assert.doesNotMatch((await rpc('empty-bearer', 'tools/list')).text, /cuelight__|character_create/);
  assert.match((await rpc('fixture-bearer', 'tools/call', { name: 'character_create', arguments: { name: 'Test', description: 'Test', avatarUrl: 'https://example.org/test.png' } })).text, /service principals cannot/);
});

test('MCP caps tool argument elements independently of request bytes', async t => {
  const { app, store } = createApp(config);
  const server = createServer(app).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); store.close(); });
  const address = server.address(); assert(address && typeof address !== 'string');
  async function lookup(extraElements: number) {
    const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
      method: 'POST',
      headers: { Authorization: 'Bearer fixture-bearer', 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'mars_lookup', arguments: { list_topics: true, unused: Array<string>(extraElements).fill('fixture') },
      } }),
    });
    assert.equal(response.status, 200);
    return JSON.parse((await response.text()).match(/^data: (.*)$/m)![1]!).result;
  }
  const accepted = await lookup(1022);
  assert.equal(accepted.isError, undefined);
  assert.match(accepted.content[0].text, /Available topics/);
  const rejected = await lookup(1023);
  assert.equal(rejected.isError, true);
  assert.match(rejected.content[0].text, /more than the maximum of 1024 elements/);
});

test('puppet tools use authenticated numeric Discord subject and gateway bearer for every operation', async t => {
  const calls: { url: string; method?: string; body?: Record<string, unknown> }[] = [];
  const fake: typeof fetch = async (input, init) => {
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer gateway-secret');
    calls.push({ url: String(input), method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return Response.json(String(input).endsWith('/v1/characters') && !init?.body ? {
      characters: [{ id: 'char', name: 'Orbit', description: 'Synthetic', ownerDiscordId: '19', mode: 'external',
        avatarUrl: 'https://example.org/orbit.png', roleId: '20', roleMention: '<@&20>', channelIds: ['987'] }],
    } : { ok: true });
  };
  const { app, store, provider } = createApp(config, { gatewayUrl: 'http://gateway.invalid', gatewayToken: 'gateway-secret', fetchIntegration: fake });
  const token = provider.issueAccess('fixture-client', { subject: '123456789', guildId: config.discordGuildId, username: 'fixture', roles: ['mars-2027'], membershipAt: Math.floor(Date.now()/1000) }).access_token;
  const server = createServer(app).listen(0, '127.0.0.1'); await new Promise<void>(r => server.once('listening', r));
  t.after(() => { server.close(); store.close(); }); const address = server.address(); assert(address && typeof address !== 'string');
  for (const [name, args] of [['characters_list', {}], ['character_create', { name: 'Fixture', description: 'Synthetic', avatarUrl: 'https://example.org/orbit.png' }], ['character_update', { id: 'char', description: 'Changed', avatarUrl: 'https://example.org/orbit.png' }], ['character_delete', { id: 'char' }], ['character_say', { id: 'char', channelId: '987', content: 'Hello' }], ['character_mentions', { id: 'char', after: '10' }]] as const) {
    const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const content = await response.text();
    assert.doesNotMatch(content, /isError/);
    if (name === 'characters_list') {
      assert.match(content, /Orbit.*Synthetic.*ownerDiscordId.*19.*external.*orbit\.png.*roleMention.*<@&20>/);
    }
  }
  assert.equal(calls.length, 6);
  for (const call of calls.filter(call => call.method !== 'GET')) assert.equal(call.body?.actorDiscordId, '123456789');
  assert.match(calls.at(-1)!.url, /actorDiscordId=123456789&after=10/);
});

test('Discord member uploads a 1 MiB avatar, deduplicates it and gets a public immutable URL', async t => {
  const avatarDir = await mkdtemp(join(tmpdir(), 'mars-avatars-'));
  const issuer = 'https://mcp.example.org';
  const { app, store, provider } = createApp({ ...config, issuer, resource: `${issuer}/mcp` }, { avatarDir });
  const token = provider.issueAccess('fixture-client', { subject: '1234', guildId: config.discordGuildId,
    username: 'fixture', roles: ['mars-2027'], membershipAt: Math.floor(Date.now() / 1000) }).access_token;
  const server = createServer(app).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.close(); store.close(); await rm(avatarDir, { recursive: true, force: true }); });
  const address = server.address(); assert(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  async function tool(name: string, args: Record<string, string>, bearer = token) {
    const response = await fetch(`${base}/mcp`, { method: 'POST',
      headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    assert.equal(response.status, 200);
    const envelope = JSON.parse((await response.text()).match(/^data: (.*)$/m)![1]!);
    return envelope.result;
  }
  const tiny = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+W1d8AAAAASUVORK5CYII=', 'base64');
  const chunk = Buffer.alloc(1024 * 1024 - tiny.length, 65);
  chunk.writeUInt32BE(chunk.length - 12);
  chunk.write('tEXt', 4);
  chunk.write('Comment\0', 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  const image = Buffer.concat([tiny.subarray(0, -12), chunk, tiny.subarray(-12)]);
  const imageBase64 = image.toString('base64');
  const name = `${createHash('sha256').update(image).digest('hex')}.png`;
  const expected = { avatarUrl: `${issuer}/avatars/${name}` };

  for (let i = 0; i < 2; i++) {
    const result = await tool('character_avatar_upload', { imageBase64 });
    assert.deepEqual(JSON.parse(result.content[0].text), expected);
  }
  assert.deepEqual(await readdir(avatarDir), [name]);
  const publicImage = await fetch(`${base}/avatars/${name}`);
  assert.equal(publicImage.status, 200);
  assert.equal(publicImage.headers.get('content-type'), 'image/png');
  assert.match(publicImage.headers.get('cache-control')!, /max-age=31536000, immutable/);
  assert.deepEqual(Buffer.from(await publicImage.arrayBuffer()), image);
  assert.equal((await fetch(`${base}/avatars/${name.replace(/\.png$/, '.jpg')}`)).status, 404);
  assert.equal((await tool('character_create', { name: 'No avatar', description: '' })).isError, true);
  assert.equal((await tool('character_update', { id: 'char', description: 'No avatar' })).isError, true);
  assert.equal((await tool('character_avatar_upload', { imageBase64: btoa('<svg/>') })).isError, true);
  assert.equal((await tool('character_avatar_upload', { imageUrl: 'https://127.0.0.1/secret' })).isError, true);
  assert.equal((await tool('character_avatar_upload', { imageUrl: 'https://[::ffff:127.0.0.1]/secret' })).isError, true);
  assert.equal((await tool('character_avatar_upload', { imageUrl: 'https://example.org/avatar.png', imageBase64 })).isError, true);
  assert.equal((await tool('character_avatar_upload', { imageBase64: tiny.toString('base64') }, 'fixture-bearer')).isError, true);
});
