import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { createApp } from '../src/app.js';
import { hash, now } from '../src/auth-store.js';
import type { AuthConfig } from '../src/auth-types.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const key = JSON.stringify({ client_email: 'publisher@example.org', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) });
const folder = 'folder-fixture';
const driveId = 'shared-drive-fixture';
const guild = '12345678901234567';
const thread = '22345678901234567';
const organizer = '32345678901234567';
const otherOrganizer = '42345678901234567';
const messageId = '52345678901234567';
const reader = { type: 'anyone', role: 'reader', allowFileDiscovery: false };
const document = 'application/vnd.google-apps.document';
const spreadsheet = 'application/vnd.google-apps.spreadsheet';
const note = { name: 'release.md', text: '# Notes\n\nPublic sample.' };

function fakeDrive() {
  const permissions = new Map<string, typeof reader[]>();
  const folderFile = { id: folder, driveId: driveId as string | undefined, mimeType: 'application/vnd.google-apps.folder',
    parents: [driveId], trashed: false, capabilities: { canAddChildren: true } };
  const files = new Map<string, { id: string; driveId: string; name: string; mimeType: string; parents: string[]; trashed: boolean;
    appProperties: { marsPublication: string } }>();
  const uploads = new Map<string, { mime: string; body: string }>();
  const mutations: string[] = [];
  const state = { failCreateResponse: false, failShareResponse: false, failUpload: false, hideFiles: false };
  const fetchGoogle: typeof fetch = async (request, init) => {
    const url = new URL(String(request));
    assert.equal(init?.redirect, 'error');
    assert.ok(init?.signal instanceof AbortSignal);
    if (url.origin === 'https://oauth2.googleapis.com') {
      assert.equal(url.pathname, '/token');
      const [header, claims, signature] = (init.body as URLSearchParams).get('assertion')!.split('.');
      const jwt = JSON.parse(Buffer.from(claims!, 'base64url').toString());
      assert.equal(jwt.iss, 'publisher@example.org');
      assert.equal(jwt.scope, 'https://www.googleapis.com/auth/drive');
      assert.equal(jwt.aud, url.href);
      assert.equal(jwt.sub, undefined);
      assert(verify('RSA-SHA256', Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature!, 'base64url')));
      return Response.json({ access_token: 'google-secret-fixture', expires_in: 3600 });
    }
    assert.equal(url.origin, 'https://www.googleapis.com');
    assert.equal(url.searchParams.get('supportsAllDrives'), 'true');
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer google-secret-fixture');
    if (url.pathname === '/drive/v3/files') {
      if (init.method === 'POST') {
        const body = JSON.parse(String(init.body));
        assert.deepEqual(body.parents, [folder]);
        assert.match(body.appProperties.marsPublication, /^[a-f0-9-]+$/);
        const id = `fixture-${files.size + 1}`;
        const file = { ...body, id, driveId, trashed: false };
        files.set(id, file);
        mutations.push(`create ${id}`);
        if (state.failCreateResponse) return new Response('google-secret-fixture', { status: 503 });
        return Response.json(file);
      }
      assert.equal(url.searchParams.get('corpora'), 'user');
      assert.equal(url.searchParams.get('driveId'), null);
      const query = url.searchParams.get('q')!;
      assert.match(query, /'folder-fixture' in parents and trashed = false/);
      return Response.json({ files: state.hideFiles ? [] : [...files.values()].filter(file =>
        query.includes(`value='${file.appProperties.marsPublication}'`)) });
    }
    const id = url.pathname.split('/')[init.method === 'PATCH' ? 5 : 4]!;
    if (url.pathname.endsWith('/permissions')) {
      if (init.method === 'POST') {
        const access = JSON.parse(String(init.body));
        assert.notEqual(id, folder);
        assert.deepEqual(access, reader);
        assert.ok(uploads.has(id), 'share only after content is uploaded');
        permissions.set(id, [access]);
        mutations.push(`share ${id}`);
        if (state.failShareResponse) return new Response('google-secret-fixture', { status: 503 });
        return Response.json(access);
      }
      return Response.json({ permissions: permissions.get(id) ?? [] });
    }
    const file = id === folder ? folderFile : files.get(id);
    assert.ok(file, `unexpected URL ${url.href}`);
    if (init.method === 'PATCH') {
      assert.equal(url.pathname, `/upload/drive/v3/files/${id}`);
      assert.equal(url.searchParams.get('uploadType'), 'multipart');
      const contentType = new Headers(init.headers).get('Content-Type')!;
      assert.match(contentType, /^multipart\/related; boundary=/);
      const boundary = contentType.split('boundary=')[1];
      const [, meta, media, end] = String(init.body).split(`--${boundary}`);
      assert.match(meta!, /Content-Type: application\/json; charset=UTF-8/);
      assert.deepEqual(JSON.parse(meta!.split('\r\n\r\n')[1]!), { mimeType: file.mimeType });
      assert.match(media!, /^\r\nContent-Type: text\/(html|csv); charset=UTF-8\r\n\r\n/);
      assert.equal(end, '--\r\n');
      mutations.push(`upload ${id}`);
      if (state.failUpload) return new Response('google-secret-fixture', { status: 503 });
      const separator = media!.indexOf('\r\n\r\n');
      uploads.set(id, { mime: media!.slice(2, separator), body: media!.slice(separator + 4, -2) });
    }
    return Response.json(file);
  };
  return { fetchGoogle, folderFile, files, uploads, mutations, permissions, state };
}

async function fixture(t: TestContext, drive = fakeDrive(), enabled = true) {
  const dir = mkdtempSync(join(tmpdir(), 'mars-publish-'));
  const dbPath = join(dir, 'auth.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const chiba = 'openclaw-token-fixture';
  const differentService = 'executor-token-fixture';
  const config: AuthConfig = {
    issuer: 'http://localhost:4400', resource: 'http://localhost:4400/mcp', databasePath: dbPath, discordGuildId: guild,
    discordClientId: '', discordClientSecret: '', discordBotToken: 'discord-bot-fixture', roleMap: { '123': 'organizer' }, sessionTtl: 900,
    servicePrincipals: [{ name: 'openclaw', tokenSha256: hash(chiba), roles: ['member'] },
      { name: 'executor', tokenSha256: hash(differentService), roles: ['organizer'] }],
  };
  const request = { author: organizer, roles: ['123'], content: 'publish: release.md', channel_id: thread, bot: false, age: 50 };
  const fetchDiscord: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://discord.com');
    assert.equal(init?.redirect, 'error');
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bot discord-bot-fixture');
    if (url.pathname === `/api/v10/guilds/${guild}/members/${request.author}`) return Response.json({ roles: request.roles });
    assert.match(url.pathname, new RegExp(`^/api/v10/channels/${thread}/messages/\\d+$`));
    return Response.json({ id: url.pathname.split('/').at(-1), channel_id: request.channel_id,
      timestamp: new Date(Date.now() - request.age).toISOString(), author: { id: request.author, bot: request.bot }, content: request.content });
  };
  const options = { docsPublishFolder: enabled ? folder : undefined, docsPublishDiscordChannel: thread,
    googleServiceAccountJson: key, fetchDiscord, fetchGoogle: drive.fetchGoogle };
  async function start() {
    const { app, store, provider } = createApp(config, options);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const oauth = (subject: string, roles: string[]) => provider.issueAccess('fixture',
      { subject, guildId: guild, username: 'synthetic', membershipAt: now(), roles }).access_token;
    const member = oauth('62345678901234567', ['member']);
    const direct = oauth(organizer, ['member', 'organizer']);
    async function rpc(method: string, params?: object, token = direct) {
      const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, { method: 'POST', headers: {
        'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}`,
      }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      assert.equal(response.status, 200);
      const match = (await response.text()).match(/^data: (.*)$/m);
      assert.ok(match);
      return JSON.parse(match[1]!);
    }
    const call = async (files: { name: string; text: string }[], token?: string, discord_message_id?: string) =>
      (await rpc('tools/call', { name: 'docs_publish', arguments: { files, discord_message_id } }, token)).result;
    const listed = async (token?: string) => (await rpc('tools/list', undefined, token)).result.tools.some((tool: { name: string }) => tool.name === 'docs_publish');
    let closed = false;
    const stop = () => { if (!closed) { closed = true; server.closeAllConnections(); server.close(); store.close(); } };
    t.after(stop);
    return { call, listed, rpc, member, stop };
  }
  function audit() {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try { return db.prepare('SELECT principal, discord_actor, channel, message, status, files FROM docs_publish_audit ORDER BY entry').all(); }
    finally { db.close(); }
  }
  return { start, drive, audit, chiba, differentService, request, ...await start() };
}

function errorText(result: { isError?: boolean; content: { text: string }[] }) {
  assert.equal(result.isError, true);
  return result.content[0]!.text;
}

test('publishing is opt-in and listed for the organizer and configured OpenClaw principal only', async t => {
  const active = await fixture(t);
  const disabled = await fixture(t, fakeDrive(), false);
  assert.equal(await disabled.listed(), false);
  assert.equal(await active.listed(), true);
  assert.equal(await active.listed(active.chiba), true);
  assert.equal(await active.listed(active.member), false);
  assert.equal(await active.listed(active.differentService), false);
  for (const token of [active.member, active.differentService]) {
    const reply = await active.rpc('tools/call', { name: 'docs_publish', arguments: { files: [note] } }, token);
    assert.match(JSON.stringify(reply), /not found/i);
  }
  assert.deepEqual(active.drive.mutations, []);
});

test('imports a cross-linked Docs and Sheets batch and keeps Drive IDs and permissions across restart', async t => {
  const f = await fixture(t);
  const csv = { name: 'order.csv', text: 'item,qty\n"rice, long grain",-2\n' };
  const docs = [ { ...note, text: '# Menu\n\n[Order][order] · [Source](../research/private.md) · [Public](https://example.org)\n\n`[code](unused.md)`\n\n![alt](https://example.org/pixel.png)\n\n[order]: ./order.csv' }, csv ];
  const result = await f.call(docs);
  assert.equal(result.isError, undefined, JSON.stringify(result));
  assert.deepEqual(result.structuredContent.files, [
    { name: 'release.md', id: 'fixture-1', webViewLink: 'https://docs.google.com/document/d/fixture-1/edit' },
    { name: 'order.csv', id: 'fixture-2', webViewLink: 'https://docs.google.com/spreadsheets/d/fixture-2/edit' },
  ]);
  assert.equal(f.drive.files.get('fixture-1')!.mimeType, document);
  assert.equal(f.drive.files.get('fixture-2')!.mimeType, spreadsheet);
  assert.match(f.drive.uploads.get('fixture-1')!.mime, /text\/html/);
  assert.match(f.drive.uploads.get('fixture-1')!.body, /<h1>Menu<\/h1>[\s\S]*href="https:\/\/docs.google.com\/spreadsheets\/d\/fixture-2\/edit"[\s\S]*Source · <a href="https:\/\/example.org">Public<\/a>[\s\S]*<code>\[code\]\(unused.md\)<\/code>[\s\S]*alt/);
  assert.doesNotMatch(f.drive.uploads.get('fixture-1')!.body, /private\.md|pixel\.png/);
  assert.match(f.drive.uploads.get('fixture-2')!.mime, /text\/csv/);
  assert.equal(f.drive.uploads.get('fixture-2')!.body, csv.text);
  assert.deepEqual(f.drive.mutations, ['create fixture-1', 'create fixture-2', 'upload fixture-1', 'upload fixture-2', 'share fixture-1', 'share fixture-2']);
  f.stop();
  const restarted = await f.start();
  const updated = await restarted.call([{ ...note, text: 'Updated [order](order.csv).' }, { ...csv, text: 'item,qty\nrice,3\n' }]);
  assert.deepEqual(updated.structuredContent, result.structuredContent);
  assert.deepEqual(f.drive.mutations.slice(6), ['upload fixture-1', 'upload fixture-2']);
  assert.match(f.drive.uploads.get('fixture-1')!.body, /Updated/);
  assert.equal(f.drive.uploads.get('fixture-2')!.body, 'item,qty\nrice,3\n');
  assert.deepEqual(f.audit().map(row => [row.principal, row.discord_actor, row.status]),
    ['started', 'completed', 'started', 'completed'].map(status => [organizer, organizer, status]));
  assert.ok(!JSON.stringify(f.audit()).includes('Public sample'));
});

test('validates Discord confirmation, prevents replay and cross-organizer overwrites, and audits the real request', async t => {
  const f = await fixture(t);
  assert.match(errorText(await f.call([note], f.chiba)), /confirmation message ID/);
  f.request.content = 'publish: other.md';
  assert.match(errorText(await f.call([note], f.chiba, messageId)), /organizer naming all files/);
  f.request.content = 'publish: release.md';
  f.request.roles = [];
  assert.match(errorText(await f.call([note], f.chiba, messageId)), /organizer naming all files/);
  f.request.roles = ['123'];
  f.request.age = 20 * 60 * 1000;
  assert.match(errorText(await f.call([note], f.chiba, messageId)), /recent Discord confirmation/);
  f.request.age = 50;
  f.request.bot = true;
  assert.match(errorText(await f.call([note], f.chiba, messageId)), /organizer naming all files/);
  f.request.bot = false;
  f.request.channel_id = '62345678901234567';
  assert.match(errorText(await f.call([note], f.chiba, messageId)), /organizer naming all files/);
  f.request.channel_id = thread;
  assert.deepEqual(f.drive.mutations, []);
  assert.equal((await f.call([note], f.chiba, messageId)).isError, undefined);
  assert.match(errorText(await f.call([note], f.chiba, messageId)), /already used/);
  f.request.author = otherOrganizer;
  assert.match(errorText(await f.call([note], f.chiba, '62345678901234567')), /belongs to another organizer/);
  assert.deepEqual(f.drive.mutations, ['create fixture-1', 'upload fixture-1', 'share fixture-1']);
  const events = f.audit();
  assert.deepEqual(events.map(e => [e.principal, e.discord_actor, e.channel, e.message, e.status]),
    ['started', 'completed'].map(status => ['service:openclaw', organizer, thread, messageId, status]));
  assert.deepEqual(JSON.parse(String(events[1]!.files)), [{ name: note.name, sha256: hash(note.text), id: 'fixture-1' }]);
});

test('rejects unsafe uploads and never overwrites moved, replaced, trashed or unshared files', async t => {
  const f = await fixture(t);
  for (const [text, name, message] of [
    ['x🌱'.repeat(14000), 'too-big.md', /64 KiB/], ['[Missing](missing.md)', 'broken.md', /not in the registry/],
    ['item,qty\nrice,"=IMPORTXML(1)"\n', 'formula.csv', /formula-like cell/], ['a,b\n1\n', 'ragged.csv', /same number of columns/],
  ] as const) assert.match(errorText(await f.call([{ text, name }])), message);
  assert.match(errorText(await f.call([note, note])), /more than once/);
  assert.match(errorText(await f.call([note, { name: 'anchor.md', text: '[Link](release.md#notes)' }])), /local query or anchor/);
  f.drive.folderFile.driveId = undefined;
  assert.match(errorText(await f.call([note])), /Google Shared drive/);
  f.drive.folderFile.driveId = driveId;
  f.drive.permissions.set(folder, [reader]);
  assert.match(errorText(await f.call([note])), /folder must not be public/);
  f.drive.permissions.delete(folder);
  assert.deepEqual(f.drive.mutations, []);
  assert.equal((await f.call([note])).isError, undefined);
  const original = { ...f.drive.files.get('fixture-1')! };
  for (const change of [{ parents: ['different-folder'] }, { trashed: true }, { mimeType: spreadsheet }, { appProperties: {} }]) {
    Object.assign(f.drive.files.get('fixture-1')!, original, change);
    assert.match(errorText(await f.call([note])), /no longer matches/);
  }
  Object.assign(f.drive.files.get('fixture-1')!, original);
  f.drive.permissions.set('fixture-1', [{ ...reader, role: 'writer' }]);
  assert.match(errorText(await f.call([note])), /expected view-by-link/);
  f.drive.permissions.delete('fixture-1');
  assert.match(errorText(await f.call([note])), /expected view-by-link/);
  assert.deepEqual(f.drive.mutations, ['create fixture-1', 'upload fixture-1', 'share fixture-1']);
});

test('recovers ambiguous Google responses without creating duplicates or sharing failed uploads', async t => {
  const f = await fixture(t);
  f.drive.state.failCreateResponse = true;
  assert.match(errorText(await f.call([note])), /^Google Drive rejected the request \(HTTP 503\)\.$/);
  f.drive.state.failCreateResponse = false;
  f.drive.state.hideFiles = true;
  assert.match(errorText(await f.call([note])), /was not confirmed/);
  f.drive.state.hideFiles = false;
  f.drive.state.failUpload = true;
  assert.match(errorText(await f.call([note])), /HTTP 503/);
  assert.deepEqual(f.drive.mutations, ['create fixture-1', 'upload fixture-1']);
  assert.equal(f.drive.permissions.size, 0);
  f.drive.state.failUpload = false;
  f.drive.state.failShareResponse = true;
  assert.match(errorText(await f.call([note])), /HTTP 503/);
  f.drive.state.failShareResponse = false;
  const result = await f.call([note]);
  assert.equal(result.isError, undefined, JSON.stringify(result));
  assert.equal(result.structuredContent.files[0].id, 'fixture-1');
  assert.deepEqual(f.drive.mutations, ['create fixture-1', 'upload fixture-1', 'upload fixture-1', 'share fixture-1', 'upload fixture-1']);
});
