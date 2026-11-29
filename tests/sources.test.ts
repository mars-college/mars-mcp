import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.js';
import { hash, now } from '../src/auth-store.js';
import type { AuthConfig } from '../src/auth-types.js';
import { calendarRange, calendarToday, createCalendar } from '../src/calendar.js';
import { DiscordArchive, discordArchiveEnvironment } from '../src/discord-archive.js';
import { loadMarsResources } from '../src/resources.js';

const GUILD = '100', BOT = '200', MEMBER = '201', OWNER = '202', ADMIN = '203', OUTSIDER = '204';
const PUBLIC = '300', HIDDEN = '301', EXCLUDED = '302', BOT_DENIED = '303', ROLE_ONLY = '304', MEMBER_DENIED = '305';
const config: AuthConfig = {
  issuer: 'http://localhost:4400', resource: 'http://localhost:4400/mcp', databasePath: ':memory:',
  discordClientId: '', discordClientSecret: '', discordGuildId: GUILD, roleMap: {}, sessionTtl: 900,
  servicePrincipals: [
    { name: 'fixture-agent', tokenSha256: hash('fixture-agent'), roles: ['schedule'] },
    { name: 'no-calendar', tokenSha256: hash('no-calendar'), roles: [] },
  ],
};

async function runningMcp(t: TestContext, options: Parameters<typeof createApp>[1]) {
  const { app, store, provider } = createApp(config, options);
  const server = createServer(app).listen(0, '127.0.0.1');
  t.after(() => { server.close(); store.close(); });
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  return async (subject: string, service = false) => {
    const token = service ? subject : provider.issueAccess('fixture-client', {
      subject, guildId: GUILD, username: 'fixture-user', roles: ['member'], membershipAt: now(),
    }).access_token;
    const client = new Client({ name: 'fixture', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }));
    t.after(() => client.close());
    return client;
  };
}

const feed = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Example//Fixtures//EN',
  'BEGIN:VEVENT', 'UID:weekly', 'SUMMARY:Weekly meeting', 'LOCATION:Hall', 'DESCRIPTION:Bring a notebook',
  'DTSTART;TZID=America/Los_Angeles:20250302T090000', 'DTEND;TZID=America/Los_Angeles:20250302T100000',
  'RRULE:FREQ=WEEKLY;COUNT=5', 'EXDATE;TZID=America/Los_Angeles:20250316T090000', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:weekly', 'RECURRENCE-ID;TZID=America/Los_Angeles:20250323T090000',
  'SUMMARY:Moved meeting', 'DTSTART;TZID=America/Los_Angeles:20250324T153000',
  'DTEND;TZID=America/Los_Angeles:20250324T170000', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:weekly', 'RECURRENCE-ID;TZID=America/Los_Angeles:20250330T090000',
  'STATUS:CANCELLED', 'DTSTART;TZID=America/Los_Angeles:20250330T090000', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:all-day', 'SUMMARY:Open house', 'DTSTART;VALUE=DATE:20250308', 'DTEND;VALUE=DATE:20250310',
  'RRULE:FREQ=WEEKLY;COUNT=2', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:floating', 'SUMMARY:Breakfast', 'DTSTART:20250310T070000', 'DTEND:20250310T073000', 'END:VEVENT',
  'END:VCALENDAR', '',
].join('\r\n');

const fixtureUrl = 'https://calendar.example.org/secret-fixture/feed.ics';

test('calendar recurrence honors DST, exclusions, moved and cancelled instances, and caches the fake feed', async () => {
  let clock = 10_000;
  let requests = 0;
  const calendar = createCalendar(fixtureUrl, async (input, init) => {
    requests++;
    assert.equal(String(input), fixtureUrl);
    assert.equal(init?.redirect, 'error');
    assert.equal(new Headers(init?.headers).get('Accept'), 'text/calendar');
    return new Response(feed);
  }, () => clock);
  const range = calendarRange('2025-03-02', '2025-04-01')!;
  const [result] = await Promise.all([calendar(range), calendar(range)]);
  assert.equal(requests, 1);
  assert.equal(result.timezone, 'America/Los_Angeles');
  assert.deepEqual(result.events.map(({ title, start, end }) => [title, start, end]), [
    ['Weekly meeting', '2025-03-02T09:00:00.000-08:00', '2025-03-02T10:00:00.000-08:00'],
    ['Open house', '2025-03-08', '2025-03-10'],
    ['Weekly meeting', '2025-03-09T09:00:00.000-07:00', '2025-03-09T10:00:00.000-07:00'],
    ['Breakfast', '2025-03-10T07:00:00.000-07:00', '2025-03-10T07:30:00.000-07:00'],
    ['Open house', '2025-03-15', '2025-03-17'],
    ['Moved meeting', '2025-03-24T15:30:00.000-07:00', '2025-03-24T17:00:00.000-07:00'],
  ]);
  assert.deepEqual(result.events.map(event => event.allDay), [false, true, false, false, true, false]);
  assert.equal(result.events.at(-1)?.location, 'Hall');
  assert.deepEqual((await calendar(calendarRange('2025-03-09', '2025-03-10')!)).events.map(e => e.title), ['Open house', 'Weekly meeting']);
  clock += 60_000;
  await calendar(range);
  assert.equal(requests, 2);
  const today = calendarToday(Date.parse('2025-03-10T06:59:59Z'));
  assert.equal(new Date(today.from).toISOString(), '2025-03-09T08:00:00.000Z');
  assert.equal(new Date(today.to).toISOString(), '2025-03-10T07:00:00.000Z');
  assert.equal(calendarRange('2025-02-30', '2025-03-10'), undefined);
});

test('calendar catalog and tools share role gating and redact the secret URL and upstream errors', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mars-calendar-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const uri = 'mars://example/schedule';
  const entry = { uri, name: 'Example schedule', description: 'Example calendar', allowRoles: ['schedule'],
    kind: 'calendar', icsUrlEnv: 'FIXTURE_CALENDAR' };
  const resourceCatalogPath = join(dir, 'resources.json');
  writeFileSync(resourceCatalogPath, JSON.stringify({ resources: [entry] }));
  const options = { resourceCatalogPath, resourceRoot: dir, calendarEnv: { FIXTURE_CALENDAR: fixtureUrl } };
  assert.throws(() => loadMarsResources({ resourceCatalogPath, resourceRoot: dir }), /environment variable must hold an HTTPS URL/);
  assert.throws(() => loadMarsResources({ ...options, calendarEnv: { FIXTURE_CALENDAR: `http:${fixtureUrl}` } }),
    error => error instanceof Error && !error.message.includes('secret-fixture'));

  let unavailable = true;
  let requests = 0;
  const connect = await runningMcp(t, { ...options, fetchCalendar: async () => {
    requests++;
    return unavailable ? new Response(fixtureUrl, { status: 403 }) : new Response(feed);
  } });
  const allowed = await connect('fixture-agent', true);
  const hidden = await connect('no-calendar', true);
  assert.deepEqual((await hidden.listResources()).resources, []);
  assert.equal((await hidden.listTools()).tools.some(tool => tool.name.startsWith('calendar_')), false);
  assert.equal((await hidden.callTool({ name: 'read_resource', arguments: { uri } })).isError, true);
  assert.equal(requests, 0);
  assert.deepEqual((await allowed.listResources()).resources, [{ uri, name: entry.name, description: entry.description, mimeType: 'application/json' }]);
  const failure = await allowed.callTool({ name: 'calendar_today' });
  assert.equal(failure.isError, true);
  assert(!JSON.stringify(failure).includes('secret-fixture'));
  unavailable = false;
  const listing = await allowed.callTool({ name: 'calendar_events', arguments: { from: '2025-03-02', to: '2025-03-03' } });
  assert(!listing.isError);
  assert.match(JSON.stringify(listing.structuredContent), /Weekly meeting/);
  const today = await allowed.callTool({ name: 'calendar_today' });
  assert(!today.isError, JSON.stringify(today));
  const native = await allowed.readResource({ uri });
  const item = native.contents[0];
  assert(item && 'text' in item);
  const calendars = today.structuredContent?.calendars;
  assert(Array.isArray(calendars));
  const { uri: _uri, name: _name, ...result } = calendars[0];
  assert.deepEqual(JSON.parse(String(item.text)), result);
  assert(!JSON.stringify([listing, today, native]).includes('secret-fixture'));
  assert.equal(requests, 2);
});

test('Discord REST backfill, poll and ranked MCP search reconcile edits and deletions without exposing hidden channels', async t => {
  const VIEW = 1n << 10n, HISTORY = 1n << 16n, BOTH = VIEW | HISTORY;
  const readerRole = '400', denyingRole = '401', botRole = '402', administratorRole = '403';
  const overwrite = (id: string, type: 0 | 1, allow = 0n, deny = 0n) => ({ id, type, allow: String(allow), deny: String(deny) });
  const channel = (id: string, name: string, permission_overwrites: ReturnType<typeof overwrite>[] = [], type = 0) =>
    ({ id, name, permission_overwrites, type });
  const channelList = [channel(PUBLIC, 'general'),
    channel(HIDDEN, 'private', [overwrite(GUILD, 0, 0n, VIEW), overwrite(botRole, 0, VIEW)], 5),
    channel(EXCLUDED, 'excluded'), channel(BOT_DENIED, 'bot-cannot-read', [overwrite(BOT, 1, 0n, HISTORY)]),
    channel(ROLE_ONLY, 'role-only', [overwrite(GUILD, 0, 0n, VIEW), overwrite(denyingRole, 0, 0n, VIEW),
      overwrite(readerRole, 0, VIEW), overwrite(botRole, 0, VIEW)]),
    channel(MEMBER_DENIED, 'user-denied', [overwrite(readerRole, 0, BOTH), overwrite(MEMBER, 1, 0n, VIEW)]),
    channel('306', 'thread', [], 12)];
  let memberRoles = [readerRole, denyingRole];
  let clock = 1_000;
  let memberRequests = 0;
  const timestamp = '2025-03-03T00:00:00.000Z';
  const message = (id: number, channel_id: string, content: string, time = timestamp) =>
    ({ id: String(id), channel_id, content, timestamp: time, author: { id: '999', username: 'fixture-user', global_name: 'Fixture User' } });
  const publicMessages = [message(1000, PUBLIC, 'original comet bulletin'), message(1001, PUBLIC, 'deleted comet bulletin'),
    ...Array.from({ length: 104 }, (_, i) => message(1100 + i, PUBLIC, `archive backlog ${i}`)),
    { ...message(1300, PUBLIC, 'comet comet comet'), attachments: [{ url: 'https://files.example.org/map' }] },
    message(1301, PUBLIC, 'comet trail leading through a particularly long and infrequently visited area https://example.org/trail'),
  ];
  const byChannel = new Map(channelList.map(c => [c.id, [message(2000 + Number(c.id), c.id, `comet secret-${c.id}`)]]));
  byChannel.set(PUBLIC, publicMessages);
  const pageRequests: Array<[string, string | null]> = [];
  const fetchRest: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://discord.com');
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bot fixture-bot-token');
    const base = `/api/v10/guilds/${GUILD}`;
    if (url.pathname === '/api/v10/users/@me') return Response.json({ id: BOT });
    if (url.pathname === base) return Response.json({ owner_id: OWNER });
    if (url.pathname === `${base}/roles`) return Response.json([
      { id: GUILD, permissions: String(BOTH) }, { id: readerRole, permissions: '0' },
      { id: denyingRole, permissions: '0' }, { id: botRole, permissions: '0' }, { id: administratorRole, permissions: '8' },
    ]);
    if (url.pathname === `${base}/channels`) return Response.json(channelList);
    if (url.pathname === `${base}/members/${BOT}`) return Response.json({ roles: [botRole] });
    if (url.pathname === `${base}/members/${MEMBER}`) { memberRequests++; return Response.json({ roles: memberRoles }); }
    if (url.pathname === `${base}/members/${OWNER}`) return Response.json({ roles: [] });
    if (url.pathname === `${base}/members/${ADMIN}`) return Response.json({ roles: [administratorRole] });
    if (url.pathname === `${base}/members/${OUTSIDER}`) return new Response(null, { status: 404 });
    const match = /^\/api\/v10\/channels\/(\d+)\/messages$/.exec(url.pathname);
    assert(match);
    assert.equal(url.searchParams.get('limit'), '100');
    const id = match[1]!;
    const before = url.searchParams.get('before');
    pageRequests.push([id, before]);
    return Response.json(byChannel.get(id)!.filter(item => before === null || BigInt(item.id) < BigInt(before))
      .sort((a, b) => Number(BigInt(b.id) - BigInt(a.id))).slice(0, 100));
  };

  const dir = mkdtempSync(join(tmpdir(), 'mars-discord-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settings = discordArchiveEnvironment(GUILD, {
    MARS_DISCORD_ARCHIVE_PATH: join(dir, 'discord.sqlite'), DISCORD_BOT_TOKEN: 'fixture-bot-token',
    MARS_DISCORD_PUBLIC_CHANNELS: JSON.stringify([PUBLIC, EXCLUDED]), MARS_DISCORD_EXCLUDED_CHANNELS: JSON.stringify([EXCLUDED]),
  })!;
  const archive = new DiscordArchive({ ...settings, fetchRest, clock: () => clock });
  t.after(() => archive.close());
  await archive.poll();
  assert.equal(pageRequests.filter(([id]) => id === PUBLIC).length, 2);
  assert.deepEqual([...new Set(pageRequests.map(([id]) => id))], [PUBLIC, HIDDEN, ROLE_ONLY, MEMBER_DENIED]);

  const connect = await runningMcp(t, { discordArchive: archive });
  const member = await connect(MEMBER);
  const service = await connect('fixture-agent', true);
  assert((await member.listTools()).tools.some(tool => tool.name === 'discord_search'));
  const search = async (client: Client, args: Record<string, unknown>) => {
    const result = await client.callTool({ name: 'discord_search', arguments: { query: 'comet', ...args } });
    assert(!result.isError, JSON.stringify(result));
    return result.structuredContent!.messages as Array<{ id: string; channelId: string; channel: string; content: string; links: string[]; url: string }>;
  };
  const ranked = await search(member, { channel: 'general' });
  assert.equal(ranked[0]?.id, '1300');
  assert.equal(ranked[0]?.url, `https://discord.com/channels/${GUILD}/${PUBLIC}/1300`);
  assert.deepEqual(ranked[0]?.links, ['https://files.example.org/map']);
  assert.equal((await search(member, { limit: 1 })).length, 1);
  const visible = await search(member, {});
  assert(visible.some(hit => hit.channelId === ROLE_ONLY));
  assert(visible.every(hit => hit.channelId === PUBLIC || hit.channelId === ROLE_ONLY));
  assert.deepEqual(await search(member, { channel: HIDDEN }), []);
  assert.deepEqual(await search(member, { channel: MEMBER_DENIED }), []);
  assert.equal(memberRequests, 1);
  const serviceHits = await search(service, {});
  assert(serviceHits.length && serviceHits.every(hit => hit.channelId === PUBLIC));
  const recent = (client: Client, args: Record<string, unknown> = {}) => client.callTool({ name: 'discord_recent',
    arguments: { channels: channelList.map(item => item.id), since: timestamp, before: '2025-03-04T00:00:00Z', ...args } });
  const publicRecent = (await recent(service, { limit: 2 })).structuredContent!;
  assert.equal(publicRecent.truncated, true);
  assert.deepEqual((publicRecent.messages as typeof ranked).map(hit => [hit.id, hit.channelId]), [['1301', PUBLIC], ['1300', PUBLIC]]);
  const memberRecent = (await recent(member, { channels: [HIDDEN, EXCLUDED, ROLE_ONLY, BOT_DENIED, MEMBER_DENIED] })).structuredContent!;
  assert.deepEqual((memberRecent.messages as typeof ranked).map(hit => hit.channelId), [ROLE_ONLY]);
  assert.deepEqual((await recent(service, { channels: [HIDDEN, EXCLUDED, ROLE_ONLY] })).structuredContent, { messages: [], truncated: false });
  assert.equal((await recent(service, { before: timestamp })).isError, true);
  assert.equal((await recent(service, { limit: 101 })).isError, true);
  assert.equal((await archive.search(OWNER, { query: 'comet', channel: HIDDEN, limit: 10 })).length, 1);
  assert.equal((await archive.search(ADMIN, { query: 'comet', channel: HIDDEN, limit: 10 })).length, 1);
  assert.deepEqual(await archive.search(OUTSIDER, { query: 'comet', limit: 10 }), []);

  publicMessages[0] = message(1000, PUBLIC, 'updated orbit bulletin');
  publicMessages.splice(1, 1);
  publicMessages.push(message(1400, PUBLIC, 'new comet announcement', '2025-03-04T00:00:00.000Z'));
  await archive.poll();
  assert.deepEqual(await search(member, { query: 'original' }), []);
  assert.deepEqual(await search(member, { query: 'deleted' }), []);
  assert.equal((await search(member, { query: '"updated orbit"' }))[0]?.id, '1000');
  assert.equal((await search(member, { since: '2025-03-04T00:00:00Z' }))[0]?.id, '1400');
  const window = (await recent(service, { channels: [PUBLIC], limit: 100 })).structuredContent!;
  assert((window.messages as typeof ranked).some(item => item.content.startsWith('archive backlog')));
  assert(!(window.messages as typeof ranked).some(item => item.id === '1400'));
  const nextWindow = await recent(service, { channels: [PUBLIC], since: '2025-03-04T00:00:00Z', before: '2025-03-05T00:00:00Z' });
  assert.deepEqual((nextWindow.structuredContent!.messages as typeof ranked).map(hit => hit.id), ['1400']);
  memberRoles = [];
  clock += 15_001;
  const revoked = await search(member, {});
  assert(revoked.length && revoked.every(hit => hit.channelId === PUBLIC));
  assert.equal(memberRequests, 2);
  channelList[0]!.permission_overwrites.push(overwrite(MEMBER, 1, 0n, HISTORY));
  clock += 15_001;
  assert.deepEqual(await search(member, {}), []);

  await archive.close();
  const reopened = new DiscordArchive({ ...settings, fetchRest });
  t.after(() => reopened.close());
  assert.equal((await reopened.search('service:fixture-agent', { query: 'updated', limit: 10 }))[0]?.id, '1000');
  assert.deepEqual(await reopened.search('service:fixture-agent', { query: 'deleted', limit: 10 }), []);
});
