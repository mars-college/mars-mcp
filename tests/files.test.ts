import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.js';
import { AgentAuth } from '../src/agent-auth.js';
import type { AuthConfig } from '../src/auth-types.js';
import { parseSharedCsv, SharedFiles } from '../src/shared-files.js';

const cohort = 'field-term';
const writer = 'synthetic-files-writer';
const reader = 'synthetic-files-reader';
const excluded = 'synthetic-files-excluded';
const digest = (token: string) => createHash('sha256').update(token).digest('hex');

test('shared files survive restart, reject invalid paths and preserve previous CSV bytes', t => {
  const root = mkdtempSync(join(tmpdir(), 'mars-files-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const issuer = 'https://mcp.example.invalid';
  const files = new SharedFiles(root, cohort, issuer);
  for (const name of ['../notes.md', 'a/b.csv', '/var/file.md', 'win\\file.md', '.hidden.md', 'report.html']) {
    assert.throws(() => files.write(name, 'text'));
  }
  assert.throws(() => files.write('binary.md', 'a\u0000b'), /UTF-8/);
  assert.throws(() => files.write('large.md', 'é'.repeat(32769)), /64 KiB/);
  assert.throws(() => files.write('empty.csv', 'header,more\none'), /columns/);
  assert.throws(() => files.write('many.csv', 'one\n'.repeat(1001)), /1000 rows/);
  const original = 'Name,"Time\n(approx.)"\r\nSample,10:00';
  assert.equal(files.write('arrivals.csv', original, '701').version, 1);
  assert.throws(() => files.append('arrivals.csv', ['Sample']), /2 columns/);
  assert.equal(files.append('arrivals.csv', ['A, "quote"', 'Later\ntoday'], '702').version, 2);
  assert.deepEqual(parseSharedCsv(files.read('arrivals.csv')), [['Name', 'Time\n(approx.)'], ['Sample', '10:00'], ['A, "quote"', 'Later\ntoday']]);
  assert.equal(files.delete('arrivals.csv', '703').version, 3);
  assert.deepEqual(files.list(), []);
  const restarted = new SharedFiles(root, cohort, issuer);
  assert.throws(() => restarted.read('arrivals.csv'), /not found/i);
  assert.deepEqual(restarted.history('arrivals.csv').versions.map(v => [v.version, v.operation, v.discordUserId]),
    [[3, 'delete', '703'], [2, 'append', '702'], [1, 'write', '701']]);
  assert.throws(() => restarted.restore('arrivals.csv', 3), /Version not found/);
  assert.equal(restarted.restore('arrivals.csv', 1).version, 4);
  assert.equal(restarted.read('arrivals.csv'), original);
  symlinkSync(root, join(root, 'linked.md'));
  assert.throws(() => new SharedFiles(root, cohort, issuer), /Invalid shared file directory/);
});

test('cohort members and their agents share versioned files through authenticated MCP', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mars-files-http-'));
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const config: AuthConfig = { issuer: origin, resource: `${origin}/mcp`, databasePath: ':memory:',
    discordClientId: '1', discordClientSecret: 'secret', discordGuildId: '3', sessionTtl: 900, roleMap: { '55': cohort }, requiredRoles: ['27'],
    servicePrincipals: [{ name: 'mars-agents', tokenSha256: digest(writer), roles: [cohort] },
      { name: 'reader', tokenSha256: digest(reader), roles: [cohort] },
      { name: 'excluded', tokenSha256: digest(excluded), roles: [cohort] }] };
  // '27' stands in for the Mars 2027 Discord role that MCP sign-in requires.
  let membership: string[] | null = ['27', '55'];
  const fetchDiscord: typeof fetch = async input => {
    const url = String(input);
    if (url.endsWith('/oauth2/token')) return Response.json({ access_token: 'test-discord-access' });
    if (url.endsWith('/users/@me')) return Response.json({ id: '42', username: 'Test Martian' });
    if (url.endsWith('/guilds/3/members/44')) return Response.json({ roles: membership });
    assert.match(url, /users\/@me\/guilds\/\d+\/member$/);
    return membership ? Response.json({ roles: membership }) : new Response(null, { status: 404 });
  };
  config.discordBotToken = 'fixture-bot';
  const { app, store, provider } = createApp(config, { filesPath: join(dir, 'files'), cohortRole: cohort, filesExcludedServices: ['excluded'], fetchDiscord });
  server.on('request', app);
  t.after(async () => { await once(server.close(), 'close'); store.close(); rmSync(dir, { recursive: true }); });
  async function connect(token: string) {
    const client = new Client({ name: 'test-files', version: '1.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(config.resource), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    t.after(() => client.close());
    return client;
  }
  const agent = await connect(writer);
  const viewer = await connect(reader);
  const memberToken = provider.issueAccess('test', { guildId: '3', subject: '42', username: 'Test', roles: [cohort], membershipAt: Math.floor(Date.now() / 1000) }).access_token;
  const cohortMember = await connect(memberToken);
  const markdown = '# Welcome\n\n| Item | Detail |\n|---|---|\n| Water | Bring some |\n\n<script>blocked()</script>\n\n[Bad](javascript:blocked())';
  const welcome = { name: 'welcome.md', text: markdown };
  assert.equal((await viewer.callTool({ name: 'files_write', arguments: welcome })).isError, true);
  const second = { guildId: '3', subject: '44', username: 'Second', roles: [cohort], membershipAt: Math.floor(Date.now() / 1000) };
  const other = await connect(provider.issueAccess('test', second).access_token);
  const agents = new AgentAuth(store, config, fetchDiscord);
  const personal = await connect(agents.register(second, { name: 'notes', kind: 'member', credential: 'pat', roles: [] }).credential);
  const name = 'official.md';
  const first = { name, text: '# Official\n## Kitchen\nWater here', discordUserId: '999' };
  assert.equal((await cohortMember.callTool({ name: 'files_write', arguments: first })).structuredContent?.discordUserId, '42');
  const read = await other.callTool({ name: 'files_read', arguments: { name } });
  assert.equal(read.structuredContent?.version, 1);
  assert.equal((await other.callTool({ name: 'files_write', arguments: first })).isError, true);
  const edit = { name, text: '# Official\n## Kitchen\nBring water', expectedVersion: 1 };
  assert.equal((await other.callTool({ name: 'files_write', arguments: edit })).structuredContent?.version, 2);
  const stale = await cohortMember.callTool({ name: 'files_write', arguments: { ...edit, text: 'lost' } });
  assert.equal(stale.isError, true);
  assert.match(JSON.stringify(stale.content), /version conflict.*current version is 2/i);
  const search = { name: 'files_search', arguments: { query: 'kitchen' } };
  assert.deepEqual((await personal.callTool(search)).structuredContent?.matches,
    [{ name, version: 2, heading: 'Kitchen', excerpt: edit.text }]);
  assert.equal((await personal.callTool({ name: 'files_delete', arguments: { name, expectedVersion: 2, discordUserId: '999' } })).structuredContent?.version, 3);
  assert.deepEqual((await other.callTool(search)).structuredContent?.matches, []);
  assert.equal((await cohortMember.callTool({ name: 'files_restore', arguments: { name, version: 1, expectedVersion: 3 } })).structuredContent?.version, 4);
  assert.equal((await personal.callTool({ name: 'files_read', arguments: { name } })).structuredContent?.text, first.text);
  const history = await other.callTool({ name: 'files_history', arguments: { name } });
  assert.deepEqual((history.structuredContent?.versions as { editor: string }[]).map(v => v.editor), ['42', '44', '44', '42']);
  const saved = await agent.callTool({ name: 'files_write', arguments: { ...welcome, discordUserId: '42' } });
  assert.equal(saved.structuredContent?.webViewLink, origin + '/files/welcome.md');
  assert.equal(saved.structuredContent?.editor, 'service:mars-agents');
  const csv = 'Name,Time\nSynthetic,10:00\n"<img>",11:00\n';
  const arrivals = { name: 'arrivals.csv', text: csv };
  assert.ok(!(await agent.callTool({ name: 'files_write', arguments: arrivals })).isError);
  assert.equal((await cohortMember.callTool({ name: 'files_read', arguments: { name: 'welcome.md' } })).structuredContent?.text, markdown);
  const listed = await viewer.callTool({ name: 'list_resources', arguments: {} });
  assert.match(JSON.stringify(listed.structuredContent?.resources), /mars:\/\/files\/arrivals.csv/);
  const uri = 'mars://files/welcome.md';
  assert.equal((await viewer.listResources()).resources.find(r => r.uri === uri)?._meta?.['mars.college/webViewLink'], origin + '/files/welcome.md');
  assert.equal((await viewer.readResource({ uri })).contents[0]?.text, markdown);
  const visitorToken = provider.issueAccess('test', { guildId: '3', subject: '43', username: 'Other', roles: ['member'], membershipAt: Math.floor(Date.now() / 1000) }).access_token;
  const visitor = await connect(visitorToken);
  assert.equal((await visitor.callTool({ name: 'files_write', arguments: { name: 'outside.md', text: 'no' } })).isError, true);
  assert.equal((await visitor.callTool(search)).isError, true);
  assert.equal((await visitor.callTool({ name: 'files_read', arguments: { name: 'welcome.md' } })).isError, true);
  assert.deepEqual((await visitor.listResources()).resources, []);
  await assert.rejects(visitor.readResource({ uri }), /Resource not found/);
  const heldOut = await connect(excluded);
  for (const [name, args] of [['files_list', {}], ['files_read', { name: 'welcome.md' }], ['files_search', { query: 'water' }]] as const) {
    assert.equal((await heldOut.callTool({ name, arguments: args })).isError, true, name);
  }
  assert.deepEqual((await heldOut.listResources()).resources, []);
  await assert.rejects(heldOut.readResource({ uri }), /Resource not found/);

  const browse = (path: string, cookie?: string) => fetch(origin + path, { redirect: 'manual', headers: cookie ? { Cookie: cookie } : {} });
  async function login(returnPath: string) {
    const start = await browse(`/auth/files?return=${encodeURIComponent(returnPath)}`);
    assert.equal(start.status, 303);
    const state = new URL(start.headers.get('location')!).searchParams.get('state');
    const flowCookie = start.headers.get('set-cookie')!.split(';')[0]!;
    const callback = `/auth/discord/callback?state=${state}&code=fixture`;
    assert.equal((await browse(callback)).status, 400);
    const complete = await browse(callback, flowCookie);
    assert.equal((await browse(callback, flowCookie)).status, 400);
    return complete;
  }
  const anon = await (await browse('/files/arrivals.csv/raw')).text();
  assert.match(anon, /Sign in with Discord/);
  assert.doesNotMatch(anon, /Synthetic/);
  const authenticated = await login('/files/welcome.md');
  assert.equal(authenticated.headers.get('location'), '/files/welcome.md');
  const session = authenticated.headers.get('set-cookie')!;
  assert.match(session, /Path=\/files; .*HttpOnly; SameSite=Lax/);
  const cookie = session.split(';')[0]!;
  const home = await (await browse('/files', cookie)).text();
  assert.match(home, /welcome\.md/);
  assert.match(home, /arrivals\.csv/);
  const view = await browse('/files/welcome.md', cookie);
  assert.match(view.headers.get('content-security-policy')!, /style-src 'sha256-/);
  const rendered = await view.text();
  assert.match(rendered, /<h1>Welcome<\/h1>/);
  assert.match(rendered, /<table>/);
  assert.doesNotMatch(rendered, /<script|href="javascript:/i);
  const table = await (await browse('/files/arrivals.csv', cookie)).text();
  assert.match(table, /<th scope="col">Name<\/th>/);
  assert.match(table, /<td>&lt;img&gt;<\/td>/);
  const raw = await browse('/files/arrivals.csv/raw', cookie);
  assert.match(raw.headers.get('content-disposition')!, /^attachment; filename="arrivals.csv"/);
  assert.equal(await raw.text(), csv);
  const append = { name: arrivals.name, cells: ['Later', '12:00'], expectedVersion: 1 };
  assert.equal((await other.callTool({ name: 'files_append_row', arguments: append })).structuredContent?.version, 2);
  assert.equal((await personal.callTool({ name: 'files_append_row', arguments: append })).isError, true);
  // The owner has written twice and their agent has deleted once.
  for (let i = 0; i < 17; i++) {
    assert.equal((await other.callTool({ name: 'files_write', arguments: { name: `entry-${i}.md`, text: 'ok' } })).structuredContent?.version, 1);
  }
  const limited = await personal.callTool({ name: 'files_write', arguments: { name: 'limited.md', text: 'no' } });
  assert.match(JSON.stringify(limited.content), /Edit limit/);
  assert.equal((await browse('/files/%2E%2E%2Fwelcome.md', cookie)).status, 404);
  assert.equal((await browse('/auth/me', cookie)).status, 401, 'browser cookie is not an MCP bearer');

  membership = ['55'];
  const notCohort = await login('/files');
  assert.equal(notCohort.status, 403);
  assert.match(await notCohort.text(), /Mars 2027 members only/);
  membership = ['27'];
  const roleless = await login('//not-mars.invalid/external');
  assert.equal(roleless.headers.get('location'), '/files');
  const denied = await browse('/files/arrivals.csv/raw', roleless.headers.get('set-cookie')!.split(';')[0]);
  assert.equal(denied.status, 403);
  assert.match(await denied.text(), /You need the <strong>field-term<\/strong> role in the Mars Discord/);
  membership = null;
  const outside = await login('/files');
  assert.equal(outside.status, 403);
  assert.match(await outside.text(), /You need the <strong>field-term<\/strong> role/);
  config.discordGuildId = '4';
  assert.match(await (await browse('/files', cookie)).text(), /Sign in with Discord/);
  await assert.rejects(provider.verifyAccessToken(memberToken), /Invalid or expired/);
  config.discordGuildId = '3';
  const afterExpiry = Date.now() + 901_000;
  t.mock.method(Date, 'now', () => afterExpiry);
  await assert.rejects(cohortMember.callTool({ name: 'files_write', arguments: { name: 'expired.md', text: 'no' } }), /invalid_token|expired/i);
});
