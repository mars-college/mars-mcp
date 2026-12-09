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
const organizer = '32345678901234567';
const reader = { id: 'anyoneWithLink', type: 'anyone', role: 'reader', allowFileDiscovery: false };
const document = 'application/vnd.google-apps.document';
const spreadsheet = 'application/vnd.google-apps.spreadsheet';
const modifiedTime = '2026-12-09T17:20:00Z';
const note = { name: 'Release Notes', text: '# Notes\n\nPublic sample.' };
const tools = ['drive_list', 'drive_read', 'drive_write'];

function fakeDrive() {
  const permissions = new Map<string, typeof reader>();
  const folderFile = { id: folder, name: 'Published', driveId: driveId as string | undefined, mimeType: 'application/vnd.google-apps.folder',
    parents: [driveId], trashed: false, capabilities: { canAddChildren: true }, modifiedTime };
  const files = new Map<string, { id: string; driveId: string; name: string; mimeType: string; parents: string[];
    trashed: boolean; modifiedTime: string; webViewLink?: string }>();
  const uploads = new Map<string, { mime: string; body: string }>();
  const mutations: string[] = [];
  const exports: string[] = [];
  const state = { failUpload: false, failShare: false, incomplete: false, ignoreScope: false, movedOnLookup: '' };
  const add = (name: string, mimeType: string, parents = [folder]) => {
    const id = `fixture-${files.size + 1}`;
    const file = { id, name, mimeType, parents, driveId, trashed: false, modifiedTime };
    files.set(id, file);
    return file;
  };
  const fetchGoogle: typeof fetch = async (request, init) => {
    const url = new URL(String(request));
    assert.equal(init?.redirect, 'error');
    assert.ok(init?.signal instanceof AbortSignal);
    if (url.origin === 'https://oauth2.googleapis.com') {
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
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer google-secret-fixture');
    if (!url.pathname.endsWith('/export')) assert.equal(url.searchParams.get('supportsAllDrives'), 'true');
    if (url.pathname === '/drive/v3/files') {
      assert.equal(url.searchParams.get('corpora'), 'user');
      assert.equal(url.searchParams.get('includeItemsFromAllDrives'), 'true');
      assert.equal(url.searchParams.get('driveId'), null);
      assert.equal(url.searchParams.get('q'), `'${folder}' in parents and trashed = false`);
      const matching = [...files.values()].filter(file => state.ignoreScope || (!file.trashed && file.parents.includes(folder)));
      const offset = Number(url.searchParams.get('pageToken') ?? 0);
      return Response.json({ files: matching.slice(offset, offset + 2), incompleteSearch: state.incomplete,
        nextPageToken: offset + 2 < matching.length ? String(offset + 2) : undefined });
    }
    if (url.pathname.startsWith('/upload/drive/v3/files')) {
      const id = url.pathname.split('/')[5];
      assert.equal(init.method, id ? 'PATCH' : 'POST');
      assert.equal(url.searchParams.get('uploadType'), 'multipart');
      const contentType = new Headers(init.headers).get('Content-Type')!;
      assert.match(contentType, /^multipart\/related; boundary=/);
      const boundary = contentType.split('boundary=')[1];
      const [, meta, media, end] = String(init.body).split(`--${boundary}`);
      const metadata = JSON.parse(meta!.split('\r\n\r\n')[1]!);
      assert.match(media!, /^\r\nContent-Type: text\/(html|csv); charset=UTF-8\r\n\r\n/);
      assert.equal(end, '--\r\n');
      if (!id) assert.deepEqual(metadata.parents, [folder]);
      if (state.failUpload) return new Response('google-secret-fixture', { status: 503 });
      const file = id ? files.get(id)! : add(metadata.name, metadata.mimeType);
      if (id) assert.deepEqual(metadata, { mimeType: file.mimeType });
      mutations.push(`${id ? 'replace' : 'create'} ${file.id}`);
      const separator = media!.indexOf('\r\n\r\n');
      uploads.set(file.id, { mime: media!.slice(2, separator), body: media!.slice(separator + 4, -2) });
      return Response.json(file);
    }
    const [, , , , id, action, permissionId] = url.pathname.split('/');
    const file = id === folder ? folderFile : files.get(id!);
    assert.ok(file, `unexpected URL ${url.href}`);
    if (action === 'permissions') {
      const existing = permissions.get(id!);
      if (init.method === 'POST' || init.method === 'PATCH') {
        assert.notEqual(id, folder);
        assert.ok(uploads.has(id!), 'share only after content is uploaded');
        assert.equal(init.method, existing ? 'PATCH' : 'POST');
        assert.equal(permissionId, existing?.id);
        const { id: _, type, ...change } = reader;
        assert.deepEqual(JSON.parse(String(init.body)), existing ? change : { type, ...change });
        if (state.failShare) return new Response('google-secret-fixture', { status: 503 });
        permissions.set(id!, reader);
        mutations.push(`share ${id}`);
        return Response.json(reader);
      }
      return Response.json({ permissions: existing ? [existing] : [] });
    }
    if (action === 'export') {
      exports.push(id!);
      assert.equal(url.searchParams.get('mimeType'), file.mimeType === document ? 'text/markdown' : 'text/csv');
      return new Response(uploads.get(id!)?.body ?? '');
    }
    if (state.movedOnLookup === id) return Response.json({ ...file, parents: ['elsewhere'] });
    return Response.json(file);
  };
  return { fetchGoogle, folderFile, files, uploads, mutations, exports, permissions, state, add };
}

async function fixture(t: TestContext, drive = fakeDrive(), enabled = true) {
  const dir = mkdtempSync(join(tmpdir(), 'mars-drive-'));
  const dbPath = join(dir, 'auth.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const chiba = 'openclaw-token-fixture';
  const otherService = 'executor-token-fixture';
  const config: AuthConfig = {
    issuer: 'http://localhost:4400', resource: 'http://localhost:4400/mcp', databasePath: dbPath, discordGuildId: guild,
    discordClientId: '', discordClientSecret: '', roleMap: {}, sessionTtl: 900,
    servicePrincipals: [{ name: 'openclaw', tokenSha256: hash(chiba), roles: ['member'] },
      { name: 'executor', tokenSha256: hash(otherService), roles: ['organizer'] }],
  };
  const options = { driveFolder: enabled ? folder : undefined, googleServiceAccountJson: key, fetchGoogle: drive.fetchGoogle,
    fetchDiscord: async () => { assert.fail('Drive tools do not contact Discord'); } };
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
    const call = async (name: string, args: object, token?: string, _meta?: object) => {
      const reply = await rpc('tools/call', { name, arguments: args, _meta }, token);
      return reply.result ?? reply.error;
    };
    const listed = async (token?: string) => (await rpc('tools/list', undefined, token)).result.tools
      .map((tool: { name: string }) => tool.name).filter((name: string) => name.startsWith('drive_') || name === 'docs_publish').sort();
    let closed = false;
    const stop = () => { if (!closed) { closed = true; server.closeAllConnections(); server.close(); store.close(); } };
    t.after(stop);
    return { call, listed, member, stop };
  }
  function audit() {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try { return db.prepare('SELECT principal, discord_actor, channel, message, status, files FROM docs_publish_audit ORDER BY entry').all(); }
    finally { db.close(); }
  }
  return { start, drive, audit, chiba, otherService, ...await start() };
}

function errorText(result: { isError?: boolean; message?: string; content?: { text: string }[] }) {
  if (result.message) return result.message;
  assert.equal(result.isError, true, JSON.stringify(result));
  return result.content![0]!.text;
}

test('only organizers and OpenClaw get the three opt-in folder tools', async t => {
  const f = await fixture(t);
  const disabled = await fixture(t, fakeDrive(), false);
  assert.deepEqual(await disabled.listed(), []);
  assert.deepEqual(await f.listed(), tools);
  assert.deepEqual(await f.listed(f.chiba), tools);
  for (const token of [f.member, f.otherService]) {
    assert.deepEqual(await f.listed(token), []);
    for (const name of tools) assert.match(errorText(await f.call(name, {}, token)), /not found/i);
  }
  assert.match(errorText(await f.call('docs_publish', {}, f.chiba)), /not found/i);
  assert.deepEqual(f.drive.mutations, []);
});

test('lists every direct child across pages; only native Docs and Sheets can be read', async t => {
  const f = await fixture(t);
  const doc = f.drive.add(note.name, document);
  const sheet = f.drive.add('Orders', spreadsheet);
  const shortcut = f.drive.add('Shortcut', 'application/vnd.google-apps.shortcut');
  const other = f.drive.add('Outside', document, ['elsewhere']);
  f.drive.add('Trashed', document).trashed = true;
  f.drive.uploads.set(doc.id, { mime: 'text/markdown', body: '# Notes' });
  f.drive.uploads.set(sheet.id, { mime: 'text/csv', body: 'item,qty\nrice,3\n' });
  const result = await f.call('drive_list', {}, f.chiba);
  assert.deepEqual(result.structuredContent.files, [
    { id: doc.id, name: doc.name, kind: 'doc', modifiedTime, link: `https://docs.google.com/document/d/${doc.id}/edit` },
    { id: sheet.id, name: sheet.name, kind: 'sheet', modifiedTime, link: `https://docs.google.com/spreadsheets/d/${sheet.id}/edit` },
    { id: shortcut.id, name: shortcut.name, kind: 'other', modifiedTime, link: `https://drive.google.com/open?id=${shortcut.id}` },
  ]);
  assert.equal((await f.call('drive_read', { name: doc.name }, f.chiba)).structuredContent.text, '# Notes');
  assert.equal((await f.call('drive_read', { name: sheet.name }, f.chiba)).structuredContent.text, 'item,qty\nrice,3\n');
  assert.match(errorText(await f.call('drive_read', { name: shortcut.name })), /not a Google Doc or Sheet/);
  assert.match(errorText(await f.call('drive_read', { name: other.name })), /No file named/);
  assert.deepEqual(f.drive.exports, [doc.id, sheet.id]);
  f.drive.uploads.set(doc.id, { mime: 'text/markdown', body: 'x'.repeat(65537) });
  assert.match(errorText(await f.call('drive_read', { name: doc.name })), /64 KiB export limit/);
  f.drive.state.incomplete = true;
  assert.match(errorText(await f.call('drive_list', {})), /complete folder listing/);
});

test('overwrites pre-existing files and organizer creations by title without changing IDs or links', async t => {
  const f = await fixture(t);
  const sheet = f.drive.add('Weekly Orders', spreadsheet);
  const csv = 'item,qty\n"rice, long grain",-2\n';
  const saved = await f.call('drive_write', { name: sheet.name, text: csv }, f.chiba, {
    'mars.college/discord': { channel: 'not-a-snowflake' },
  });
  assert.equal(saved.isError, undefined, JSON.stringify(saved));
  assert.equal(saved.structuredContent.id, sheet.id);
  assert.equal(f.drive.uploads.get(sheet.id)!.body, csv);
  const created = await f.call('drive_write', note);
  assert.equal(created.isError, undefined, JSON.stringify(created));
  assert.equal(created.structuredContent.kind, 'doc');
  const id = created.structuredContent.id;
  f.stop();
  const restarted = await f.start();
  const revised = { name: note.name, text: '# Menu\n\n[Order][order] · [Source](../research/private.md) · [Public](https://example.org)\n\n`[code](unused.md)`\n\n![alt](https://example.org/pixel.png)\n\n[order]: ./Weekly%20Orders.csv' };
  const updated = await restarted.call('drive_write', revised, f.chiba, { 'mars.college/discord': {
    channel: '22345678901234567', message: '52345678901234567',
  } });
  assert.equal(updated.isError, undefined, JSON.stringify(updated));
  assert.deepEqual(updated.structuredContent, created.structuredContent);
  assert.match(f.drive.uploads.get(id)!.mime, /text\/html/);
  assert.match(f.drive.uploads.get(id)!.body, /<h1>Menu<\/h1>[\s\S]*href="https:\/\/docs.google.com\/spreadsheets\/d\/fixture-1\/edit"[\s\S]*Source · <a href="https:\/\/example.org">Public<\/a>[\s\S]*<code>\[code\]\(unused.md\)<\/code>[\s\S]*alt/);
  assert.doesNotMatch(f.drive.uploads.get(id)!.body, /private\.md|pixel\.png/);
  assert.deepEqual(f.drive.mutations, ['replace fixture-1', 'share fixture-1', `create ${id}`, `share ${id}`, `replace ${id}`]);
  assert.deepEqual(f.drive.permissions.get(id), reader);
  const events = f.audit();
  assert.deepEqual(events.map(e => [e.principal, e.discord_actor, e.channel, e.message, e.status]), [
    ...['started', 'completed'].map(status => ['service:openclaw', 'service:openclaw', null, null, status]),
    ...['started', 'completed'].map(status => [organizer, organizer, null, null, status]),
    ...['started', 'completed'].map(status => ['service:openclaw', 'service:openclaw', '22345678901234567', '52345678901234567', status]),
  ]);
  assert.deepEqual(JSON.parse(String(events.at(-1)!.files)), [{ name: revised.name, sha256: hash(revised.text), id }]);
  assert.ok(!JSON.stringify(events).includes('Public sample'));
});

test('creates Sheets by kind or extension and sets existing public permissions to link reader', async t => {
  const f = await fixture(t);
  const text = 'item,qty\nrice,1\n';
  const explicit = await f.call('drive_write', { name: 'Orders', text, kind: 'sheet' }, f.chiba);
  const implicit = await f.call('drive_write', { name: 'example.csv', text });
  for (const result of [explicit, implicit]) {
    assert.equal(result.isError, undefined, JSON.stringify(result));
    assert.equal(result.structuredContent.kind, 'sheet');
    assert.equal(f.drive.uploads.get(result.structuredContent.id)!.body, text);
  }
  const { id, link } = explicit.structuredContent;
  f.drive.permissions.set(id, { ...reader, role: 'writer', allowFileDiscovery: true });
  const edited = await f.call('drive_write', { name: 'Orders', text: 'item,qty\nrice,3\n' });
  assert.equal(edited.structuredContent.link, link);
  assert.deepEqual(f.drive.permissions.get(id), reader);
});

test('rejects ambiguous titles, unsafe uploads and targets outside the configured folder', async t => {
  const f = await fixture(t);
  for (const [text, name, message] of [
    ['x🌱'.repeat(14000), 'too-big', /64 KiB/], ['[Missing](missing.md)', 'broken', /not in the Published folder/],
    ['[Anchor](release.md#part)', 'anchor', /local query or anchor/],
    ['item,qty\nrice,"=IMPORTXML(1)"\n', 'formula.csv', /formula-like cell/], ['a,b\n1\n', 'ragged.csv', /same number of columns/],
  ] as const) assert.match(errorText(await f.call('drive_write', { text, name })), message);
  f.drive.folderFile.driveId = undefined;
  assert.match(errorText(await f.call('drive_write', note)), /Google Shared drive/);
  f.drive.folderFile.driveId = driveId;
  f.drive.permissions.set(folder, reader);
  assert.match(errorText(await f.call('drive_write', note)), /folder must not be public/);
  f.drive.permissions.delete(folder);
  const doc = f.drive.add(note.name, document);
  f.drive.state.movedOnLookup = doc.id;
  assert.match(errorText(await f.call('drive_write', note)), /no longer matches/);
  assert.match(errorText(await f.call('drive_read', { name: note.name })), /no longer matches/);
  f.drive.state.movedOnLookup = '';
  assert.match(errorText(await f.call('drive_write', { ...note, kind: 'sheet' })), /different file type/);
  f.drive.add(note.name, document);
  assert.match(errorText(await f.call('drive_write', note)), /More than one file/);
  f.drive.add('Outside', document, ['elsewhere']);
  f.drive.state.ignoreScope = true;
  assert.match(errorText(await f.call('drive_list', {})), /outside the Published folder/);
  assert.deepEqual(f.drive.mutations, []);
  assert.deepEqual(f.drive.exports, []);
});

test('does not share failed imports and repairs an unshared write without creating another file', async t => {
  const f = await fixture(t);
  f.drive.state.failUpload = true;
  assert.match(errorText(await f.call('drive_write', note)), /^Google Drive rejected the request \(HTTP 503\)\.$/);
  assert.deepEqual(f.drive.mutations, []);
  f.drive.state.failUpload = false;
  f.drive.state.failShare = true;
  assert.match(errorText(await f.call('drive_write', note)), /HTTP 503/);
  assert.deepEqual(f.drive.mutations, ['create fixture-1']);
  f.drive.state.failShare = false;
  assert.equal((await f.call('drive_write', note)).structuredContent.id, 'fixture-1');
  assert.deepEqual(f.drive.mutations, ['create fixture-1', 'replace fixture-1', 'share fixture-1']);
  assert.deepEqual(f.audit().map(event => event.status), ['started', 'failed', 'started', 'failed', 'started', 'completed']);
});
