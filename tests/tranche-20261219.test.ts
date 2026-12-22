// 19 Dec 2026 tranche: tolerant tool arguments, the read-only saturn-agent principal, and the home mount.
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { test, type TestContext } from 'node:test';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { createApp } from '../src/app.js';
import { hash, now, secret } from '../src/auth-store.js';
import type { AuthConfig } from '../src/auth-types.js';
import { callTimeoutMs, chibaOnlyHomeTools, homeTools } from '../src/mounts.js';
import { readPeriod, readTime } from '../src/when.js';

const ZONE = 'America/Los_Angeles';

test('readPeriod and readTime accept the natural forms and refuse the rest with the valid values and an example', () => {
  const now = Date.parse('2026-12-19T20:00:00Z'); // 12:00 PST
  const example = '{"period":"last_7d"}';
  for (const [text, period] of [['today', 'today'], ['Yesterday', 'yesterday'], ['last 24h', 'last_24h'], ['24h', 'last_24h'],
    ['past-24-hours', 'last_24h'], ['last_7d', 'last_7d'], ['7d', 'last_7d'], ['last week', 'last_7d'], ['this week', 'this_week'],
    ['week', 'this_week'], ['season', 'season'], ['all time', 'season'], ['the last 24 hours', 'last_24h']] as const) {
    assert.deepEqual(readPeriod(text, now, ZONE, example), { period }, text);
  }
  const since = (text: string) => (readPeriod(text, now, ZONE, example) as { since: string }).since;
  assert.equal(since('last_30d'), '2026-11-19T20:00:00.000Z');
  assert.equal(since('30 days'), '2026-11-19T20:00:00.000Z');
  assert.equal(since('12h'), '2026-12-19T08:00:00.000Z');
  assert.equal(since('2w'), '2026-12-05T20:00:00.000Z');
  assert.equal(since('last month'), '2026-11-19T20:00:00.000Z');
  assert.equal(since('this month'), '2026-12-01T08:00:00.000Z');
  assert.deepEqual(readPeriod('2026-12-18', now, ZONE, example),
    { since: '2026-12-18T08:00:00.000Z', until: '2026-12-19T08:00:00.000Z', label: '2026-12-18' });
  assert.deepEqual(readPeriod('2026-12-01..2026-12-18', now, ZONE, example),
    { since: '2026-12-01T08:00:00.000Z', until: '2026-12-19T08:00:00.000Z', label: '2026-12-01..2026-12-18' });
  assert.deepEqual(readPeriod('2026-12-01/2026-12-02', now, ZONE, example),
    { since: '2026-12-01T08:00:00.000Z', until: '2026-12-03T08:00:00.000Z', label: '2026-12-01/2026-12-02' });
  assert.equal(since('2026-12-18T09:00:00-08:00'), '2026-12-18T17:00:00.000Z');
  for (const bad of ['fortnight', 'soon', '2026-13-01', '0d', 'last_30x']) {
    assert.throws(() => readPeriod(bad, now, ZONE, example), (error: Error) => error instanceof RangeError
      && error.message.includes('today, yesterday, last_24h, last_7d, this_week or season') && error.message.endsWith(`Example: ${example}`), bad);
  }
  assert.equal(readTime('2026-12-20T08:00:00', ZONE), Date.parse('2026-12-20T16:00:00Z'));
  assert.equal(readTime('2026-07-01T08:00', ZONE), Date.parse('2026-07-01T15:00:00Z'));
  assert.equal(readTime('2026-12-20', ZONE, true), Date.parse('2026-12-21T08:00:00Z'));
  assert.equal(readTime('2026-02-30', ZONE), undefined);
  assert.equal(readTime('tomorrow', ZONE), undefined);
});

interface Delegation { sub: string; op: string; aud: string; hash: string; role: string; via: string; name: string; iss: string; exp: number; iat: number; jti: string }

/** A Streamable HTTP MCP upstream with fixed tools that records verified delegations. */
async function upstream(t: TestContext, bearer: string, key: ReturnType<typeof generateKeyPairSync>['publicKey'],
  tools: Array<{ name: string; role: 'member' | 'organizer' }>, calls: Delegation[]) {
  const server: Server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${bearer}`);
    let body = '';
    for await (const chunk of req) body += chunk;
    const { id, method, params } = JSON.parse(body);
    if (id === undefined) { res.writeHead(202).end(); return; }
    let result;
    if (method === 'initialize') result = { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } };
    if (method === 'tools/list') result = { tools: tools.map(tool => ({ name: tool.name, _meta: { 'mcp/role': tool.role },
      inputSchema: { type: 'object', properties: { node: { type: 'string' }, channel: { type: 'integer' } } } })) };
    if (method === 'tools/call') {
      assert(!Object.hasOwn(params.arguments, 'requesterProof'));
      const [encoded, signature] = String(req.headers['x-mcp-delegation']).split('.');
      assert(verify(null, Buffer.from(encoded!), key, Buffer.from(signature!, 'base64url')));
      calls.push(JSON.parse(Buffer.from(encoded!, 'base64url').toString()));
      result = { content: [{ type: 'text', text: `ok ${params.name}` }] };
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}/mcp`;
}

test('home mount, Chiba tool ceiling, read-only saturn-agent reader, and tolerant calendar writes with a verified requester', async t => {
  const bridge = generateKeyPairSync('ed25519');
  const delegationKey = generateKeyPairSync('ed25519');
  const cableBearer = secret(), homeBearer = secret();
  const member = '123456789012345678', gene = '223456789012345678';
  const chibaToken = secret(), saturnToken = secret(), peekToken = secret();
  const calls: Delegation[] = [];
  const cable = await upstream(t, cableBearer, delegationKey.publicKey, [{ name: 'channels', role: 'member' }, { name: 'tune', role: 'member' },
    { name: 'now_playing', role: 'member' }, { name: 'channel_create', role: 'member' }, { name: 'channel_delete', role: 'organizer' }], calls);
  const home = await upstream(t, homeBearer, delegationKey.publicKey, [{ name: 'lights_set', role: 'member' },
    { name: 'light_schedule_add', role: 'member' }, { name: 'weather', role: 'member' }, { name: 'not_for_chiba', role: 'member' },
    { name: 'camera_look', role: 'member' }], calls);
  const config: AuthConfig = { issuer: 'https://example.org', resource: 'https://example.org/mcp', databasePath: ':memory:',
    sessionTtl: 900, discordGuildId: '1', discordBotToken: 'fixture', discordClientId: '', discordClientSecret: '',
    roleMap: { '10': 'mars-2027', '20': 'organizer' }, servicePrincipals: [
      { name: 'host', tokenSha256: hash(chibaToken), roles: ['member', 'mars-2027'] },
      { name: 'saturn-agent', tokenSha256: hash(saturnToken), roles: ['member', 'mars-2027', 'read-only', 'drive-reader'] },
      { name: 'peek', tokenSha256: hash(peekToken), roles: ['member', 'mars-2027', 'read-only'] },
    ] };
  const roles: Record<string, string[]> = { [member]: ['10'], [gene]: ['10', '20'] };
  const posted: Array<{ action: string; requester: { discordId: string; name: string }; eventId?: string; event?: Record<string, string> }> = [];
  const exec = 'https://script.google.com/macros/s/fixture/exec';
  const mounts = (extra: object = {}) => JSON.stringify({
    privateKey: delegationKey.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'),
    bridge: { service: 'host', publicKey: bridge.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') },
    readers: [{ service: 'saturn-agent', actsAs: gene, screens: true }, { service: 'peek', actsAs: member }],
    upstreams: [{ prefix: 'cable', bearer: cableBearer, url: cable }, { prefix: 'home', bearer: homeBearer, url: home }],
    ...extra,
  });
  const start = (mountsValue: string) => createApp(config, {
    mountsEnv: { MARS_MCP_MOUNTS: mountsValue },
    calendarEnv: { MARS_CALENDAR_WRITE_URL: exec, MARS_CALENDAR_WRITE_KEY: 'fixture-key' },
    fetchCalendarWrite: async (input, init) => {
      assert.equal(String(input), exec);
      posted.push(JSON.parse(String(init?.body)));
      return Response.json({ ok: true, eventId: 'evt1', htmlLink: 'https://calendar.example/evt1' });
    },
    fetchDiscord: async input => {
      const id = String(input).split('/members/')[1]!;
      return Response.json({ roles: roles[id] ?? [], nick: id === member ? 'Ana' : null, user: { id, username: id === gene ? 'gene' : 'ana' } });
    },
  });
  // Configuration: a reader may not be a bridge; "home" is a valid prefix and three upstreams fit.
  assert.throws(() => start(mounts({ readers: [{ service: 'host', actsAs: gene }] })), /Invalid MCP mount/);
  assert.throws(() => start(mounts({ readers: [{ service: 'x', actsAs: 'gene' }] })), /Invalid MCP mount/);
  const { app, store, provider } = start(mounts());
  const server = createServer(app).listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); store.close(); });
  const bound = server.address(); assert(bound && typeof bound !== 'string');
  const endpoint = `http://127.0.0.1:${bound.port}/mcp`;
  const rpc = async (token: string, name?: string, args?: Record<string, unknown>) => {
    const response = await fetch(endpoint, { method: 'POST', headers: {
      Authorization: `Bearer ${token}`, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: name ? 'tools/call' : 'tools/list', params: name ? { name, arguments: args } : {} }) });
    assert.equal(response.status, 200);
    return JSON.parse((await response.text()).match(/^data: (.*)$/m)![1]!).result;
  };
  const names = async (token: string) => (await rpc(token)).tools.map((tool: { name: string }) => tool.name) as string[];
  const text = (result: { content: Array<{ text: string }> }) => result.content[0]!.text;
  function proof(op: string, input: Record<string, unknown>, sub = member, pair = bridge) {
    const encoded = Buffer.from(JSON.stringify({ type: 'mcp-requester-v1', sub, op, hash: hash(JSON.stringify(input)),
      iat: now(), exp: now() + 30, jti: randomUUID() })).toString('base64url');
    return encoded + '.' + sign(null, Buffer.from(encoded), pair.privateKey).toString('base64url');
  }

  // Chiba (the bridge service) sees the home tools in its ceiling, never an unlisted or organizer tool.
  assert.equal(homeTools.length, 25);
  const chibaNames = await names(chibaToken);
  for (const name of ['home__lights_set', 'home__light_schedule_add', 'home__weather', 'cable__tune', 'cable__channel_create']) assert(chibaNames.includes(name), name);
  assert(!chibaNames.includes('home__not_for_chiba'));
  // Camera pictures (21 Dec 2026): Chiba only, and every one of them is in Chiba's home ceiling.
  assert(chibaNames.includes('home__camera_look'));
  for (const name of chibaOnlyHomeTools) assert(homeTools.includes(name), name);
  const oauth = provider.issueAccess('member', { subject: member, guildId: '1', username: 'ana', membershipAt: now(), roles: ['member', 'mars-2027'] }).access_token;
  const memberNames = await names(oauth);
  assert(memberNames.includes('home__weather') && !memberNames.includes('home__camera_look'));
  assert.match(text(await rpc(oauth, 'home__camera_look', { camera: 'Porch' })), /Tool unavailable/);
  assert(!chibaNames.includes('cable__channel_delete'));
  const lights = { lights: ['Patio'], on: true };
  const ok = await rpc(chibaToken, 'home__lights_set', { ...lights, requesterProof: proof('home__lights_set', lights) });
  assert.equal(text(ok), 'ok lights_set');
  assert.deepEqual([calls.at(-1)!.sub, calls.at(-1)!.op, calls.at(-1)!.aud, calls.at(-1)!.via, calls.at(-1)!.role, calls.at(-1)!.name],
    [member, 'lights_set', home, 'service:host', 'member', 'Ana']);
  assert(calls.at(-1)!.exp - calls.at(-1)!.iat <= 45);
  assert.equal(calls.at(-1)!.hash, hash(JSON.stringify(lights)));
  // No Discord sender (a job, the voice kiosk): Chiba acts for itself, member level only. A bad proof is still refused.
  assert.equal(text(await rpc(chibaToken, 'home__lights_set', lights)), 'ok lights_set');
  assert.deepEqual([calls.at(-1)!.sub, calls.at(-1)!.role, calls.at(-1)!.name, calls.at(-1)!.via], ['agent:chiba', 'member', 'Chiba', 'service:host']);
  assert((await rpc(chibaToken, 'home__lights_set', { ...lights, requesterProof: 'x.y' })).isError);
  assert((await rpc(chibaToken, 'cable__tune', { node: 'x', channel: 1 })).isError);

  // saturn-agent: screens and catalog only, acting as gene but only ever as a member; no proofs, no home, no writes.
  const saturnNames = await names(saturnToken);
  assert.deepEqual(saturnNames.filter(name => name.includes('__')).sort(), ['cable__channels', 'cable__now_playing', 'cable__tune']);
  assert(!saturnNames.some(name => name.startsWith('home__')));
  assert(!(await names(peekToken)).includes('home__camera_look'));
  for (const write of ['calendar_create_event', 'calendar_update_event', 'calendar_cancel_event', 'drive_write', 'lights_set', 'files_write']) {
    assert(!saturnNames.includes(write), write);
  }
  const tuneSchema = (await rpc(saturnToken)).tools.find((tool: { name: string }) => tool.name === 'cable__tune').inputSchema;
  assert(!Object.hasOwn(tuneSchema.properties, 'requesterProof'));
  const tuned = await rpc(saturnToken, 'cable__tune', { node: 'Living room', channel: 3 });
  assert.equal(text(tuned), 'ok tune');
  assert.deepEqual([calls.at(-1)!.sub, calls.at(-1)!.via, calls.at(-1)!.role, calls.at(-1)!.name], [gene, 'service:saturn-agent', 'member', 'gene']);
  assert.equal(calls.at(-1)!.iss, 'https://example.org');
  const before = calls.length;
  assert.match(text(await rpc(saturnToken, 'cable__tune', { node: 'x', channel: 1, requesterProof: proof('cable__tune', { node: 'x', channel: 1 }) })),
    /Only a trusted service/);
  assert.match(text(await rpc(saturnToken, 'home__lights_set', lights)), /Tool unavailable/);
  assert.match(text(await rpc(saturnToken, 'cable__channel_create', { name: 'x' })), /Tool unavailable/);
  roles[gene] = [];
  assert.match(text(await rpc(saturnToken, 'cable__channels', {})), /Membership required/);
  roles[gene] = ['10', '20'];
  assert.equal(calls.length, before);
  // A reader without screens: true only lists.
  assert.deepEqual((await names(peekToken)).filter(name => name.includes('__')).sort(), ['cable__channels', 'cable__now_playing']);
  assert.match(text(await rpc(peekToken, 'cable__tune', { node: 'x', channel: 1 })), /Tool unavailable/);

  // Calendar: the exact failing call from 18 Dec 17:45 UTC (flat fields, requesterId/requesterName) now works.
  const flat = { title: 'Phobos colab', start: '2026-12-20T08:00:00-08:00', end: '2026-12-20T10:00:00-08:00',
    location: 'Bank building, Niland', description: 'AI design software demo.', requesterId: member, requesterName: 'jmill' };
  const created = await rpc(chibaToken, 'calendar_create_event', flat);
  assert(!created.isError, JSON.stringify(created));
  assert.deepEqual(posted.at(-1), { key: 'fixture-key', action: 'createEvent', requester: { discordId: member, name: 'jmill' },
    event: { title: 'Phobos colab', start: '2026-12-20T08:00:00-08:00', end: '2026-12-20T10:00:00-08:00',
      location: 'Bank building, Niland', description: 'AI design software demo.' } });
  // The nested shape is unchanged.
  const nested = { requester_discord_id: member, requester_name: 'jmill', event: { title: 'Nested', start: '2026-12-20T08:00:00Z',
    end: '2026-12-20T09:00:00Z', location: 'Hall', description: 'd' } };
  assert(!(await rpc(chibaToken, 'calendar_create_event', nested)).isError);
  assert.deepEqual(posted.at(-1)!.event, nested.event);
  assert.deepEqual(posted.at(-1)!.requester, { discordId: member, name: 'jmill' });
  // A local time without an offset is read as Pacific time.
  assert(!(await rpc(chibaToken, 'calendar_create_event', { ...flat, start: '2026-12-20T08:00:00', end: '2026-12-20 10:30' })).isError);
  assert.equal(posted.at(-1)!.event!.start, '2026-12-20T08:00:00-08:00');
  assert.equal(posted.at(-1)!.event!.end, '2026-12-20T10:30:00-08:00');
  // Missing fields are named, with an example call.
  const count = posted.length;
  const { title: _title, location: _location, ...partial } = flat;
  const missing = text(await rpc(chibaToken, 'calendar_create_event', partial));
  assert.match(missing, /title is required/);
  assert.match(missing, /location is required/);
  assert.match(missing, /Example: \{"title":"Pottery night"/);
  const { requesterId: _id, ...noRequester } = flat;
  assert.match(text(await rpc(chibaToken, 'calendar_create_event', noRequester)), /^requester_discord_id is missing: .*Example:/);
  assert.match(text(await rpc(chibaToken, 'calendar_cancel_event', { requester_discord_id: member, requester_name: 'x' })), /^event_id is missing/);
  assert.equal(posted.length, count);

  // A host-signed requester proof wins over what the model wrote, and fills in the name from Discord.
  const unsigned = { title: 'Signed', start: '2026-12-21T08:00:00-08:00', end: '2026-12-21T09:00:00-08:00', location: 'Hall',
    description: 'd', requester_discord_id: gene };
  const signed = await rpc(chibaToken, 'calendar_create_event', { ...unsigned, requesterProof: proof('calendar_create_event', unsigned) });
  assert(!signed.isError, JSON.stringify(signed));
  assert.deepEqual(posted.at(-1)!.requester, { discordId: member, name: 'Ana' });
  const replayed = { ...unsigned, title: 'Tampered' };
  assert.match(text(await rpc(chibaToken, 'calendar_create_event', { ...replayed, requesterProof: proof('calendar_create_event', unsigned) })),
    /verified Discord requester/);
  assert.match(text(await rpc(chibaToken, 'calendar_create_event', { ...unsigned, requesterProof: proof('calendar_update_event', unsigned) })),
    /verified Discord requester/);
  const kioskProof = proof('calendar_create_event', unsigned, 'kiosk:chiba-building');
  assert.match(text(await rpc(chibaToken, 'calendar_create_event', { ...unsigned, requesterProof: kioskProof })), /verified Discord requester/);
  const updated = await rpc(chibaToken, 'calendar_update_event', { eventId: 'evt1', location: 'Side hall', requesterId: member, requesterName: 'Ana' });
  assert(!updated.isError, JSON.stringify(updated));
  assert.deepEqual([posted.at(-1)!.action, posted.at(-1)!.eventId, posted.at(-1)!.event], ['updateEvent', 'evt1', { location: 'Side hall' }]);
});

test('a read-only service with drive-reader lists and reads the Published folder but never writes', async t => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const key = JSON.stringify({ client_email: 'publisher@example.org', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) });
  const config: AuthConfig = { issuer: 'https://example.org', resource: 'https://example.org/mcp', databasePath: ':memory:',
    sessionTtl: 900, discordGuildId: '1', discordClientId: '', discordClientSecret: '', roleMap: {}, servicePrincipals: [
      { name: 'openclaw', tokenSha256: hash('openclaw-token'), roles: ['member', 'mars-2027'] },
      { name: 'saturn-agent', tokenSha256: hash('saturn-token'), roles: ['member', 'mars-2027', 'read-only', 'drive-reader'] },
      { name: 'peek', tokenSha256: hash('peek-token'), roles: ['member', 'mars-2027', 'read-only'] },
      { name: 'other', tokenSha256: hash('other-token'), roles: ['member', 'mars-2027', 'drive-reader'] },
    ] };
  const { app, store } = createApp(config, { driveFolder: 'folder', googleServiceAccountJson: key, fetchGoogle: async () => new Response(null, { status: 500 }) });
  const server = createServer(app).listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); store.close(); });
  const bound = server.address(); assert(bound && typeof bound !== 'string');
  const drive = async (token: string) => {
    const response = await fetch(`http://127.0.0.1:${bound.port}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${token}`,
      Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
    const tools = JSON.parse((await response.text()).match(/^data: (.*)$/m)![1]!).result.tools as Array<{ name: string }>;
    return tools.map(tool => tool.name).filter(name => name.startsWith('drive_')).sort();
  };
  assert.deepEqual(await drive('openclaw-token'), ['drive_list', 'drive_read', 'drive_write']);
  assert.deepEqual(await drive('saturn-token'), ['drive_list', 'drive_read']);
  assert.deepEqual(await drive('peek-token'), []);
  assert.deepEqual(await drive('other-token'), [], 'drive-reader alone (without read-only) grants nothing');
});

test('campus pictures and edits get 75 s through the home mount, other mounted calls 30 s', () => {
  assert.equal(callTimeoutMs('home__campus_view'), 75_000);
  assert.equal(callTimeoutMs('home__campus_edit'), 75_000);
  assert.equal(callTimeoutMs('home__campus'), 30_000);
  assert.equal(callTimeoutMs('home__evidence_save'), 75_000);
  assert.equal(callTimeoutMs('home__camera_look'), 30_000);
  assert.equal(callTimeoutMs('cable__channels'), 30_000);
});
