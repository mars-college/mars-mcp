import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { createApp } from '../src/app.js';
import { hash } from '../src/auth-store.js';
import type { AuthConfig } from '../src/auth-types.js';
import { loadMarsResources } from '../src/resources.js';

const sheet = { uri: 'mars://example/arrivals', name: 'Example arrivals', description: 'Synthetic arrival schedule',
  allowRoles: ['reader'], google: { fileId: 'example-sheet', kind: 'sheet' } };
const doc = { uri: 'mars://example/notes', name: 'Example notes', description: 'Synthetic planning notes',
  allowRoles: ['reader'], google: { fileId: 'example-doc', kind: 'doc' } };
const file = { uri: 'mars://example/map', name: 'Example map', description: 'Synthetic map',
  allowRoles: ['reader'], google: { fileId: 'example-map', kind: 'file' } };
const local = { uri: 'mars://example/local', name: 'Local notes', description: 'Synthetic local notes',
  allowRoles: ['member'], file: 'notes.txt' };
const config: AuthConfig = { issuer: 'http://localhost:4400', resource: 'http://localhost:4400/mcp',
  databasePath: ':memory:', discordClientId: '', discordClientSecret: '', discordGuildId: '', roleMap: {}, sessionTtl: 900,
  servicePrincipals: [
    { name: 'reader', tokenSha256: hash('fixture-reader'), roles: ['reader', 'member'] },
    { name: 'member', tokenSha256: hash('fixture-member'), roles: ['member'] },
  ] };

function catalogOptions(t: TestContext, resources: unknown[]) {
  const dir = mkdtempSync(join(tmpdir(), 'mars-drive-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const resourceCatalogPath = join(dir, 'resources.json');
  writeFileSync(resourceCatalogPath, JSON.stringify({ resources }));
  writeFileSync(join(dir, local.file), 'Synthetic local content.');
  return { resourceCatalogPath, resourceRoot: dir };
}

test('Drive entries require credentials and exactly one valid source', t => {
  const options = catalogOptions(t, [sheet]);
  assert.throws(() => loadMarsResources(options), /MARS_GOOGLE_SERVICE_ACCOUNT_JSON is required/);
  assert.throws(() => loadMarsResources({ ...options, googleServiceAccountJson: '{"private_key":"synthetic-secret"}' }),
    { message: 'MARS_GOOGLE_SERVICE_ACCOUNT_JSON must contain a service-account email and RSA private key' });
  for (const invalid of [{ ...sheet, file: 'notes.txt' }, { ...sheet, google: undefined },
    { ...sheet, google: { ...sheet.google, fileId: '../path' } },
    { ...sheet, google: { ...sheet.google, kind: 'unknown' } }]) {
    writeFileSync(options.resourceCatalogPath, JSON.stringify({ resources: [invalid] }));
    assert.throws(() => loadMarsResources(options), error => error instanceof Error && error.name === 'ZodError');
  }
  assert.equal(loadMarsResources({ googleServiceAccountJson: 'unused by local entries' }).length, 1);
});

test('Drive discovery and reads enforce roles, cache successful reads and redact upstream errors', async t => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const email = 'fixture@example.org';
  const googleServiceAccountJson = JSON.stringify({ client_email: email, private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) });
  const options = catalogOptions(t, [sheet, doc, file, local]);
  let tokenRequests = 0;
  let docUnavailable = true;
  const requests: string[] = [];
  const fetchGoogle: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(init?.redirect, 'error');
    assert(init?.signal instanceof AbortSignal);
    if (url.href === 'https://oauth2.googleapis.com/token') {
      tokenRequests++;
      assert.equal(init?.method, 'POST');
      assert(init.body instanceof URLSearchParams);
      assert.equal(init.body.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
      const [header, claims, signature] = init.body.get('assertion')!.split('.');
      assert.deepEqual(JSON.parse(Buffer.from(header!, 'base64url').toString()), { alg: 'RS256', typ: 'JWT' });
      const jwt = JSON.parse(Buffer.from(claims!, 'base64url').toString());
      assert.deepEqual(jwt, { iss: email, scope: 'https://www.googleapis.com/auth/drive.readonly',
        aud: url.href, iat: jwt.iat, exp: jwt.iat + 3600 });
      assert(Math.abs(Date.now() / 1000 - jwt.iat) < 5);
      assert(verify('RSA-SHA256', Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature!, 'base64url')));
      return Response.json({ access_token: 'fixture-google-token', expires_in: 3600 });
    }
    assert.equal(url.origin, 'https://www.googleapis.com');
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer fixture-google-token');
    requests.push(url.pathname);
    if (url.pathname === '/drive/v3/files/example-sheet/export') {
      assert.equal(url.searchParams.get('mimeType'), 'text/csv');
      const rows = ['name,arrival\n', 'Finch,Friday\n', '🪶'.repeat(17_000)];
      const encoder = new TextEncoder();
      return new Response(new ReadableStream({ start(controller) {
        for (const row of rows) controller.enqueue(encoder.encode(row));
        controller.close();
      } }));
    }
    if (url.pathname === '/drive/v3/files/example-doc/export') {
      assert.equal(url.searchParams.get('mimeType'), 'text/plain');
      return docUnavailable ? new Response('sensitive upstream diagnostic: fixture-google-token', { status: 403 })
        : new Response('Synthetic document content.');
    }
    assert.equal(url.pathname, '/drive/v3/files/example-map');
    assert.equal(url.searchParams.get('supportsAllDrives'), 'true');
    assert.equal(url.searchParams.get('alt'), null);
    return Response.json({ name: 'Example map', mimeType: 'image/png', size: '24' });
  };

  const { app, store } = createApp(config, { ...options, googleServiceAccountJson, fetchGoogle });
  const server = createServer(app).listen(0, '127.0.0.1');
  t.after(() => { server.close(); store.close(); });
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  async function connect(token: string) {
    const client = new Client({ name: 'fixture', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }));
    t.after(() => client.close());
    return client;
  }
  const member = await connect('fixture-member');
  const reader = await connect('fixture-reader');
  async function readTool(client: Client, uri: string) {
    return client.callTool({ name: 'read_resource', arguments: { uri } });
  }
  assert.deepEqual((await member.listResources()).resources.map(item => item.uri), [local.uri]);
  const memberList = await member.callTool({ name: 'list_resources', arguments: {} });
  assert.deepEqual(memberList.structuredContent, { resources: [{ uri: local.uri, name: local.name,
    description: local.description, mimeType: 'text/plain' }] });
  const missing = await readTool(member, 'mars://example/unknown');
  assert.equal(missing.isError, true);
  assert.deepEqual(await readTool(member, sheet.uri), missing);
  await assert.rejects(member.readResource({ uri: sheet.uri }), (error: unknown) =>
    error instanceof McpError && error.code === ErrorCode.InvalidParams && error.message.endsWith('Resource not found'));

  const webViewLink = 'https://docs.google.com/spreadsheets/d/example-sheet/edit';
  const sheetMetadata = { uri: sheet.uri, name: sheet.name, description: sheet.description, mimeType: 'text/csv' };
  const nativeList = (await reader.listResources()).resources;
  assert.deepEqual(nativeList.find(item => item.uri === sheet.uri), { ...sheetMetadata,
    _meta: { 'google.com/webViewLink': webViewLink } });
  const listed = await reader.callTool({ name: 'list_resources', arguments: {} });
  const listedResources = listed.structuredContent?.resources;
  assert(Array.isArray(listedResources));
  assert.deepEqual(listedResources[0], { ...sheetMetadata, webViewLink });
  assert.equal(tokenRequests, 0);
  assert.equal(requests.length, 0);

  const [sheetTool, sheetNative] = await Promise.all([readTool(reader, sheet.uri), reader.readResource({ uri: sheet.uri })]);
  const preview = sheetTool.structuredContent?.text;
  assert(typeof preview === 'string');
  assert.match(preview, /^name,arrival\nFinch,Friday\n/);
  assert.match(preview, /\[Truncated at 64 KiB\]\n$/);
  assert.doesNotMatch(preview, /\uFFFD/);
  assert(Buffer.byteLength(preview) <= 65_536);
  assert.deepEqual(sheetNative.contents, [{ uri: sheet.uri, mimeType: 'text/csv', text: preview }]);
  assert.deepEqual(await readTool(reader, sheet.uri), sheetTool);
  assert.deepEqual(requests, ['/drive/v3/files/example-sheet/export']);

  const failed = await readTool(reader, doc.uri);
  assert.equal(failed.isError, true);
  assert.deepEqual(failed.content, [{ type: 'text', text: 'Could not read Google Drive resource' }]);
  await assert.rejects(reader.readResource({ uri: doc.uri }), (error: unknown) =>
    error instanceof McpError && error.code === ErrorCode.InternalError && error.message.endsWith('Could not read Google Drive resource'));
  docUnavailable = false;
  assert.deepEqual((await readTool(reader, doc.uri)).structuredContent,
    { uri: doc.uri, mimeType: 'text/plain', text: 'Synthetic document content.' });
  const metadata = (await reader.readResource({ uri: file.uri })).contents[0]!;
  assert.equal(metadata.mimeType, 'application/json');
  assert(typeof metadata.text === 'string');
  assert.deepEqual(JSON.parse(metadata.text), { name: 'Example map', mimeType: 'image/png', size: '24',
    webViewLink: 'https://drive.google.com/open?id=example-map' });
  assert.equal(tokenRequests, 1);
});
