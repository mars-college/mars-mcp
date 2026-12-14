import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createApp } from '../src/app.js';
import { hash } from '../src/auth-store.js';
import type { AuthConfig } from '../src/auth-types.js';
import { mkdtemp, writeFile, chmod, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { videoMedia } from '../src/cuelight-video.js';
import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';

async function fakeExtractor(t: { after: (fn: () => Promise<void>) => void }, behavior: string) {
  const dir = await mkdtemp(join(tmpdir(), 'mars-video-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const binary = join(dir, 'yt-dlp');
  await writeFile(binary, `#!/usr/bin/env node\nconst fs=require('node:fs');const a=process.argv.slice(2);\n${behavior}\n`);
  await chmod(binary, 0o700);
  return {
    ytDlpPath: binary,
    videoScratchDir: join(dir, 'scratch'),
    resolveVideoHostname: async () => [{ address: '93.184.216.34', family: 4 }],
  };
}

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
  assert.doesNotMatch((await rpc('empty-bearer', 'tools/list')).text, /cuelight_nodes|character_create/);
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

test('Cuelight assigns web pages by name and keeps video extractor errors as failures', async t => {
  const pageUrl = 'https://mars.college';
  const formatError = 'Requested format is not available. Use --list-formats for a list of available formats';
  const html5Errors = [1, 2].map(index => `ERROR: [html5] mars-${index}: ${formatError}`).join('\n');
  const forbidden = 'ERROR: [generic] Unable to download webpage: HTTP Error 403: Forbidden';
  const videoOptions = await fakeExtractor(t, `
    const url = new URL(a.at(-1));
    if (url.pathname === '/download-failure' && a.includes('--dump-single-json')) {
      console.log(JSON.stringify({ duration: 30 }));
    } else {
      console.error({
        '/forbidden': ${JSON.stringify(forbidden)},
        '/mixed-errors': ${JSON.stringify(`${html5Errors}\n${forbidden}`)},
        '/other-extractor': ${JSON.stringify(`ERROR: [youtube] fixture: ${formatError}`)},
      }[url.pathname] ?? (url.hostname === 'example.com' ? 'Unsupported URL: fixture' : ${JSON.stringify(html5Errors)}));
      process.exitCode = 1;
    }
  `);
  let reportUnavailable = false;
  const writes: { url: string; method: string; body?: unknown }[] = [];
  const fake: typeof fetch = async (input, init) => {
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer scoped');
    if (init?.method === 'PUT') assert.equal(new Headers(init.headers).get('If-Match'), '"generation:7"');
    const url = String(input);
    if (init?.method && init.method !== 'GET') {
      writes.push({ url, method: init.method, body: init.body ? JSON.parse(String(init.body)) : undefined });
    }
    if (reportUnavailable && url.endsWith('/status')) return new Response('', { status: 503 });
    return Response.json(url.includes('/nodes?') ? { items: [{ id: 'test-node', name: 'Fixture Screen', desiredGeneration: 7 }], page: {} }
      : url.includes('/media?') ? { items: [], page: {} }
      : url.endsWith('/media') ? { id: 'web-media', kind: 'web' }
      : url.endsWith('/status') ? { observedGeneration: 8, reportedAt: new Date().toISOString(), renderingReleaseDigest: 'digest', currentContent: { state: 'playing', releaseDigest: 'digest' } }
      : { mediaId: 'web-media', desiredGeneration: 8, releaseDigest: 'digest' });
  };
  const { app, store } = createApp(config, { ...videoOptions, cuelightUrl: 'https://cuelight.invalid', cuelightToken: 'scoped', fetchIntegration: fake });
  const server = createServer(app).listen(0, '127.0.0.1'); await new Promise<void>(r => server.once('listening', r));
  t.after(() => { server.close(); store.close(); }); const address = server.address(); assert(address && typeof address !== 'string');
  async function play(url: string) {
    const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, { method: 'POST',
      headers: { Authorization: 'Bearer fixture-bearer', 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'cuelight_play', arguments: { node: 'fixture screen', url } } }) });
    return response.text();
  }
  const text = await play(pageUrl);
  assert.match(text, /web-media/);
  assert.match(text, /\\?"playing\\?":true/);
  assert.match(text, /\\?"assignedGeneration\\?":8/);
  assert.deepEqual(writes, [
    { url: 'https://cuelight.invalid/api/v1/media', method: 'POST', body: { kind: 'web', url: pageUrl, title: `Mars · ${pageUrl}` } },
    { url: 'https://cuelight.invalid/api/v1/nodes/test-node/assignment', method: 'PUT',
      body: { mediaId: 'web-media', expectedGeneration: 7, deliveryMode: 'stream' } },
  ]);
  for (const path of ['forbidden', 'mixed-errors', 'other-extractor', 'video.mp4?token=fixture', 'video.webm', 'download-failure']) {
    writes.length = 0;
    const failure = await play(`${pageUrl}/${path}`);
    assert.match(failure, /"isError":true/, path);
    assert.match(failure, /Video extractor failed/, path);
    assert.deepEqual(writes, [], path);
  }
  reportUnavailable = true;
  const unconfirmedText = await play('https://example.com/');
  assert.match(unconfirmedText, /\\?"playing\\?":false/);
  assert.match(unconfirmedText, /assignment succeeded but playback is unconfirmed/);
  const wrapper = await fetch(`http://127.0.0.1:${address.port}/cuelight/youtube/jfKfPfyJRdk`);
  assert.equal(wrapper.status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${address.port}/cuelight/youtube/not-valid`)).status, 404);
});

test('new Cuelight nodes can start at generation zero and report their first playback', async t => {
  const videoOptions = await fakeExtractor(t, "console.error('Unsupported URL: fixture');process.exit(1)");
  let reports = 0;
  const fake: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('/nodes?')) return Response.json({ items: [{ id: 'new-node', name: 'New screen' }], page: { nextCursor: null } });
    if (url.includes('/media?')) return Response.json({ items: [] });
    if (url.endsWith('/media')) return Response.json({ id: 'media', kind: 'web' });
    if (url.endsWith('/assignment')) {
      assert.equal(new Headers(init?.headers).get('If-Match'), '"generation:0"');
      assert.deepEqual(JSON.parse(String(init?.body)), { mediaId: 'media', expectedGeneration: 0, deliveryMode: 'stream' });
      return Response.json({ desiredGeneration: 1, releaseDigest: 'digest' }, { status: 201 });
    }
    assert(url.endsWith('/status'));
    if (++reports === 1) return new Response('', { status: 404 });
    return Response.json({ observedGeneration: 1, renderingReleaseDigest: 'digest',
      currentContent: { state: 'playing', releaseDigest: 'digest' }, ...(reports > 2 ? { reportedAt: new Date().toISOString() } : {}) });
  };
  const { app, store } = createApp(config, { ...videoOptions, cuelightUrl: 'https://cuelight.invalid', cuelightToken: 'scoped', fetchIntegration: fake });
  const server = createServer(app).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); store.close(); }); const address = server.address(); assert(address && typeof address !== 'string');
  async function tool(name: string, args: Record<string, string>) {
    const r = await fetch(`http://127.0.0.1:${address.port}/mcp`, { method: 'POST',
      headers: { Authorization: 'Bearer fixture-bearer', 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    assert.equal(r.status, 200);
    return r.text();
  }
  assert.match(await tool('cuelight_nodes', {}), /\\?"desiredGeneration\\?":0/);
  const playback = await tool('cuelight_play', { node: 'New screen', url: 'https://example.com/video' });
  assert.match(playback, /\\?"assignedGeneration\\?":1/);
  assert.match(playback, /\\?"playing\\?":true/);
  assert.equal(reports, 3);
});

test('video importer uploads real bytes, reuses source and digest, cleans scratch', async t => {
  const options = await fakeExtractor(t, `if(a.includes('--dump-single-json')) console.log(JSON.stringify({duration:30,title:'Fixture'}));else fs.writeFileSync(a[a.indexOf('-o')+1],'fixture-video');`);
  let media: { id: string; kind: string; tags?: string[]; artifact: { digest: string } } | undefined;
  let uploads = 0;
  const request = async (path: string, method?: string, raw?: unknown) => {
    const body = raw as { length?: number; kind: string; assetId: string; tags: string[]; playback: unknown };
    if (path.includes('/media?')) return { items: media ? [media] : [], page: {} };
    if (path === '/uploads') { uploads++; assert.equal(body.length, 13); return { id: 'upload' }; }
    if (path.endsWith('/complete')) return { id: 'asset' };
    assert.equal(path, '/media'); assert.equal(body.kind, 'file'); assert.equal(body.assetId, 'asset');
    assert.deepEqual(body.playback, { fit: 'fit', loop: true, muted: true, volume: 0, orientation: 0 });
    media = { ...body, id: 'uploaded-media', artifact: { digest: 'digest' } }; return media;
  };
  const send: typeof fetch = async (_input, init) => {
    assert.equal(new Headers(init?.headers).get('Upload-Offset'), '0');
    assert.equal(Buffer.from(init?.body as Uint8Array).toString(), 'fixture-video');
    return new Response(null, { status: 204 });
  };
  const first = await videoMedia('https://video.example.org/fixture', options, request, send, 'https://cuelight.invalid', 'scoped');
  assert.equal(first.kind, 'file'); assert.equal(first.id, 'uploaded-media');
  assert.equal((await videoMedia('https://video.example.org/fixture', options, request, send)).id, first.id);
  assert.equal(uploads, 1);
  assert.deepEqual(await readdir(options.videoScratchDir), []);
  media = { id: 'same-digest', kind: 'file', artifact: { digest: createHash('sha256').update('fixture-video').digest('hex') } };
  assert.equal((await videoMedia('https://video.example.org/other', options, request, send)).id, 'same-digest');
  assert.equal(uploads, 1);
});

for (const [name, behavior, expected] of [
  ['oversize', `console.log(JSON.stringify({duration:30,filesize:300*1024*1024}))`, /Video size exceeds/],
  ['duration', `console.log(JSON.stringify({duration:901}))`, /Video duration exceeds/],
  ['extractor failure', `console.error('unavailable');process.exit(1)`, /Video extractor failed/],
] as const) test(`video importer rejects ${name} without uploading`, async t => {
  const options = await fakeExtractor(t, behavior);
  const request = async () => ({ items: [], page: {} });
  await assert.rejects(videoMedia('https://video.example.org/fixture', options, request, fetch), expected);
});

for (const url of [
  'http://127.0.0.1:4401/healthz', 'http://10.0.0.5/', 'http://169.254.169.254/latest/meta-data/',
  'http://192.168.1.1/', 'http://[::1]/', 'http://[fd00::1]/',
  'http://localhost:4400/', 'http://media.localhost./', 'http://video/', 'http://video.internal/',
  'http://video.home.arpa/', 'http://[::ffff:127.0.0.1]/',
]) test(`video importer rejects non-public address ${url} before the extractor runs`, async t => {
  const fixture = await fakeExtractor(t, `console.log(JSON.stringify({duration:30}))`);
  const options = { ...fixture, resolveVideoHostname: async () => {
    assert.fail('Literal IPs and internal names must not reach DNS');
  } };
  let requests = 0;
  const request = async () => { requests += 1; return { items: [], page: {} }; };
  await assert.rejects(videoMedia(url, options, request, fetch), /Video URL must point to a public address/);
  assert.equal(requests, 0);
});

for (const [label, records] of [
  ['loopback', [{ address: '127.0.0.1', family: 4 }]],
  ['mixed public and private', [{ address: '93.184.216.34', family: 4 }, { address: 'fd00::1', family: 6 }]],
] as const) test(`video importer rejects a hostname with ${label} DNS answers`, async t => {
  const fixture = await fakeExtractor(t, `console.log(JSON.stringify({duration:30}))`);
  const names: string[] = [];
  const options = { ...fixture, resolveVideoHostname: async (name: string) => { names.push(name); return records; } };
  const request = async () => assert.fail('Rejected names must not reach Cuelight media lookup or the extractor');
  await assert.rejects(videoMedia('https://video.example.org/fixture', options, request, fetch), /Video URL must point to a public address/);
  assert.deepEqual(names, ['video.example.org']);
});

test('video importer rejects a hostname with no DNS answers', async t => {
  const fixture = await fakeExtractor(t, `console.log(JSON.stringify({duration:30}))`);
  const options = { ...fixture, resolveVideoHostname: async () => [] };
  const request = async () => assert.fail('Unresolvable names must not reach Cuelight media lookup or the extractor');
  await assert.rejects(videoMedia('https://video.example.org/fixture', options, request, fetch), /Video hostname could not be resolved/);
});

test('video importer rejects oversized downloaded file and cleans scratch', async t => {
  const options = await fakeExtractor(t, `if(a.includes('--dump-single-json'))console.log(JSON.stringify({duration:30}));else {const p=a[a.indexOf('-o')+1];fs.writeFileSync(p,'x');fs.truncateSync(p,257*1024*1024);}`);
  await assert.rejects(videoMedia('https://video.example.org/fixture', options, async () => ({ items: [], page: {} }), fetch), /Video size exceeds/);
  assert.deepEqual(await readdir(options.videoScratchDir), []);
});

for (const [name, duration, videoCodec, height, audioCodec, error] of [
  ['accepts silent H.264', '900', 'h264', 720, undefined, undefined],
  ['accepts AAC audio', '42', 'h264', 720, 'aac', undefined],
  ['rejects excess duration', '900.01', 'h264', 720, 'aac', /Video duration exceeds/],
  ['rejects the wrong video codec', '30', 'hevc', 720, 'aac', /Video must use H\.264/],
  ['rejects the wrong audio codec', '30', 'h264', 720, 'opus', /Video audio must use AAC/],
  ['rejects excess height', '30', 'h264', 1080, 'aac', /Video height must be at most 720/],
] as const) test(`direct HTTPS MP4 ${name} with missing extractor metadata`, async t => {
  const options = await fakeExtractor(t, `
    const assert = require('node:assert/strict');
    assert.equal(a[a.indexOf('-f') + 1], 'b*[ext=mp4][protocol=https]');
    if (a.includes('--dump-single-json')) console.log(JSON.stringify({title:'Direct fixture'}));
    else {
      assert.equal(a[a.indexOf('-o') + 1], '-');
      assert.equal(a[a.indexOf('--max-filesize') + 1], '268435456');
      assert(!a.includes('--match-filter'));
      process.stdout.write('fixture-mp4');
    }
  `);
  const ffprobePath = join(options.videoScratchDir, '..', 'ffprobe');
  const streams = [{ codec_type: 'video', codec_name: videoCodec, height },
    ...(audioCodec ? [{ codec_type: 'audio', codec_name: audioCodec }] : [])];
  await writeFile(ffprobePath, `#!/usr/bin/env node
const assert = require('node:assert/strict');
assert.equal(require('node:fs').readFileSync(process.argv.at(-1), 'utf8'), 'fixture-mp4');
console.log(${JSON.stringify(JSON.stringify({ format: { duration }, streams }))});
`, { mode: 0o700 });
  const calls: string[] = [];
  const request = async (path: string) => {
    if (path.startsWith('/media?')) return { items: [] };
    calls.push(path);
    if (path === '/uploads') return { id: 'upload' };
    if (path === '/uploads/upload/complete') return { id: 'asset' };
    assert.equal(path, '/media');
    return { id: 'direct-mp4', kind: 'file' };
  };
  const send: typeof fetch = async (_input, init) => {
    assert.equal(Buffer.from(init?.body as Uint8Array).toString(), 'fixture-mp4');
    calls.push('PATCH');
    return new Response(null, { status: 204 });
  };
  const imported = videoMedia('https://example.org/fixture.mp4?token=fixture', { ...options, ffprobePath },
    request, send, 'https://example.org', 'scoped');
  if (error) {
    await assert.rejects(imported, error);
    assert.deepEqual(calls, []);
  } else {
    assert.equal((await imported).id, 'direct-mp4');
    assert.deepEqual(calls, ['/uploads', 'PATCH', '/uploads/upload/complete', '/media']);
  }
  assert.deepEqual(await readdir(options.videoScratchDir), []);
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
