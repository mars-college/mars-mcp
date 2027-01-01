import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.js';
import { hash, now } from '../src/auth-store.js';
import type { AuthConfig } from '../src/auth-types.js';
import { calendarRange, calendarSearchRange, calendarToday, createCalendar, eventWhen, matchEvents, type CalendarEvent } from '../src/calendar.js';
import { DiscordArchive, discordArchiveEnvironment } from '../src/discord-archive.js';
import { DiscordDigest, discordDigestEnvironment } from '../src/discord-digest.js';
import { createPeopleNames } from '../src/people-names.js';
import { loadMarsResources } from '../src/resources.js';

const GUILD = '100', BOT = '200', MEMBER = '201', OWNER = '202', ADMIN = '203', OUTSIDER = '204';
const PUBLIC = '300', HIDDEN = '301', EXCLUDED = '302', BOT_DENIED = '303', ROLE_ONLY = '304', MEMBER_DENIED = '305';
const config: AuthConfig = {
  issuer: 'http://localhost:4400', resource: 'http://localhost:4400/mcp', databasePath: ':memory:',
  discordClientId: '', discordClientSecret: '', discordGuildId: GUILD, roleMap: {}, sessionTtl: 900,
  servicePrincipals: [
    { name: 'fixture-agent', tokenSha256: hash('fixture-agent'), roles: ['schedule'] },
    { name: 'no-calendar', tokenSha256: hash('no-calendar'), roles: [] },
    { name: 'fixture-cohort', tokenSha256: hash('fixture-cohort'), roles: ['mars-2027'] },
    { name: 'fixture-organizer', tokenSha256: hash('fixture-organizer'), roles: ['organizer'] },
  ],
};

async function runningMcp(t: TestContext, options: Parameters<typeof createApp>[1]) {
  const { app, store, provider } = createApp(config, options);
  const server = createServer(app).listen(0, '127.0.0.1');
  t.after(() => { server.close(); store.close(); });
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  return async (subject: string, service = false, roles = ['member'], query = '') => {
    const token = service ? subject : provider.issueAccess('fixture-client', {
      subject, guildId: GUILD, username: 'fixture-user', roles, membershipAt: now(),
    }).access_token;
    const client = new Client({ name: 'fixture', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp${query}`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }));
    t.after(() => client.close());
    return client;
  };
}

test('preferred name lookup follows a keyed feed redirect and caches exact lookups across requests', async t => {
  let requests = 0;
  let name = 'Sample Name';
  const feed = createServer((req, res) => {
    if (req.url === '/exec?key=fixture-key') {
      requests++;
      res.writeHead(302, { Location: '/body' }).end();
    } else if (req.url === '/body') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ people: [{ discord: ' @Sample_User ', name, email: 'ignored@example.test' }] }));
    } else {
      res.writeHead(403).end();
    }
  }).listen(0, '127.0.0.1');
  t.after(() => feed.close());
  await once(feed, 'listening');
  const address = feed.address();
  assert(address && typeof address !== 'string');
  const env = { MARS_PEOPLE_NAMES_URL: `http://127.0.0.1:${address.port}/exec?key=fixture-key` };
  const connect = await runningMcp(t, { peopleNamesEnv: env });
  const member = await connect(MEMBER);
  const cohort = await connect('fixture-cohort', true);
  const organizer = await connect('fixture-organizer', true);
  const tool = 'people_preferred_name';
  assert(!(await member.listTools()).tools.some(entry => entry.name === tool));
  const denied = await member.callTool({ name: tool, arguments: { discord: 'sample_user' } });
  assert(denied.isError);
  assert.equal(requests, 0);
  assert((await cohort.listTools()).tools.some(entry => entry.name === tool));
  const [known, prefix] = await Promise.all([
    cohort.callTool({ name: tool, arguments: { discord: '@SAMPLE_USER' } }),
    organizer.callTool({ name: tool, arguments: { discord: 'sample' } }),
  ]);
  assert.deepEqual(known.structuredContent, { name });
  assert.deepEqual(prefix.structuredContent, { name: null });
  assert.equal(requests, 1);

  let clock = 0;
  const source = createPeopleNames(env, () => clock);
  assert.equal(await source.lookup('sample_user'), name);
  name = 'Updated Name';
  clock = 599_999;
  assert.equal(await source.lookup('sample_user'), 'Sample Name');
  clock++;
  assert.equal(await source.lookup('sample_user'), name);
  assert.equal(requests, 3);
});

test('preferred name lookup stays available without a source and honors an explicit role policy', async t => {
  const connect = await runningMcp(t, { peopleNamesEnv: { MARS_PEOPLE_NAMES_ROLES: ' schedule ' } });
  const cohort = await connect('fixture-cohort', true);
  const authorized = await connect('fixture-agent', true);
  const name = 'people_preferred_name';
  assert(!(await cohort.listTools()).tools.some(entry => entry.name === name));
  assert((await authorized.listTools()).tools.some(entry => entry.name === name));
  const result = await authorized.callTool({ name, arguments: { discord: 'sample_user' } });
  assert.deepEqual(result.structuredContent, { name: null });
});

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
  // All-day events say their last day (the feed's end is exclusive) and every event says its span in words.
  assert.deepEqual(result.events.map(event => event.all_day), [false, true, false, false, true, false]);
  assert.deepEqual(result.events.filter(event => event.all_day).map(event => [event.last_day, event.when]),
    [['2025-03-09', 'Sat Mar 8 – Sun Mar 9, 2025 (all day)'], ['2025-03-16', 'Sat Mar 15 – Sun Mar 16, 2025 (all day)']]);
  assert.equal(result.events[0]!.last_day, undefined);
  assert.equal(result.events[0]!.when, 'Sun Mar 2, 2025, 09:00–10:00 PT');
  assert.equal(eventWhen('2027-01-18', '2027-01-22', true), 'Mon Jan 18 – Thu Jan 21, 2027 (all day)');
  assert.equal(eventWhen('2027-01-11', '2027-01-12', true), 'Mon Jan 11, 2027 (all day)');
  assert.equal(eventWhen('2026-12-30', '2027-01-02', true), 'Wed Dec 30, 2026 – Fri Jan 1, 2027 (all day)');
  assert.equal(eventWhen('2026-12-21T15:45:00.000-08:00', '2026-12-22T01:00:00.000-08:00', false),
    'Mon Dec 21 15:45 – Tue Dec 22 01:00, 2026 PT');
  assert.equal(result.events.at(-1)?.location, 'Hall');
  assert.deepEqual((await calendar(calendarRange('2025-03-09', '2025-03-10')!)).events.map(e => e.title), ['Open house', 'Weekly meeting']);
  clock += 60_000;
  await calendar(range);
  assert.equal(requests, 2);
  const today = calendarToday(Date.parse('2025-03-10T06:59:59Z'));
  assert.equal(new Date(today.from).toISOString(), '2025-03-09T08:00:00.000Z');
  assert.equal(new Date(today.to).toISOString(), '2025-03-10T07:00:00.000Z');
  assert.equal(calendarRange('2025-02-30', '2025-03-10'), undefined);
  const now = Date.parse('2025-03-05T20:00:00Z');
  assert.deepEqual(calendarRange(undefined, undefined, now), { from: calendarToday(now).from, to: calendarToday(now).from + 7 * 86400000 });
  assert.equal(calendarRange('2025-03-02', undefined)!.to - calendarRange('2025-03-02', undefined)!.from, 7 * 86400000);
});

test('calendar word search finds events by any wording and says when it only partly matched', () => {
  const event = (title: string, description?: string): CalendarEvent => ({ title, start: '2027-01-11', end: '2027-01-12',
    allDay: true, all_day: true, when: '', ...(description ? { description } : {}) });
  const events = [event('Mars (Officially) Begins'), event('Colab Camp Immersion 1'), event('Colab Camp Immersion 2'),
    event('Winter solstice', 'A camp fire, the official start of winter')];
  const titles = (query: string) => { const r = matchEvents(events, query); return [r.partial, ...r.events.map(e => e.title)]; };
  assert.deepEqual(titles('immersion'), [false, 'Colab Camp Immersion 1', 'Colab Camp Immersion 2']);
  assert.deepEqual(titles('Colab Camp immersion weeks'), [true, 'Colab Camp Immersion 1', 'Colab Camp Immersion 2']);
  assert.deepEqual(titles('Mars officially begins'), [false, 'Mars (Officially) Begins']);
  assert.deepEqual(titles('Mars 2027 official start date camp begins'), [true, 'Mars (Officially) Begins']);
  assert.deepEqual(titles('fire'), [false, 'Winter solstice']);
  assert.deepEqual(titles('thunder talk'), [false]);
  const now = Date.parse('2025-03-05T20:00:00Z');
  const wide = calendarSearchRange(undefined, undefined, now)!;
  assert.equal(wide.from, calendarToday(now).from);
  assert.equal(wide.to - wide.from, 366 * 86400000);
  assert.equal(calendarSearchRange('nonsense'), undefined);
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
  assert.match((listing.content as Array<{ text: string }>)[1]!.text, /^Weekly meeting: Sun Mar 2, 2025, 09:00–10:00 PT$/);
  const allDayListing = await allowed.callTool({ name: 'calendar_events', arguments: { from: '2025-03-08', to: '2025-03-09' } });
  const allDayResult = allDayListing.structuredContent as { note?: string; calendars: Array<{ events: Array<{ last_day?: string; when: string }> }> };
  assert.match(allDayResult.note ?? '', /last_day is the last day/);
  assert.deepEqual(allDayResult.calendars[0]!.events.map(event => [event.last_day, event.when]), [['2025-03-09', 'Sat Mar 8 – Sun Mar 9, 2025 (all day)']]);
  // The next events past the exclusive end are named, and a word search needs no range.
  type After = { after_this_range?: Array<{ title: string; when: string }>; search?: string; calendars: Array<{ events: Array<{ title: string }> }> };
  assert.equal((listing.structuredContent as After).after_this_range?.[0]?.title, 'Open house');
  assert.match(JSON.stringify(listing.content), /Not in the range asked for, but next after it: Open house: Sat Mar 8/);
  const searched = (await allowed.callTool({ name: 'calendar_events', arguments: { from: '2025-03-02', to: '2025-04-01', query: 'open houses' } })).structuredContent as After;
  assert.deepEqual(searched.calendars[0]!.events.map(event => event.title), ['Open house', 'Open house']);
  assert.equal(searched.after_this_range, undefined);
  const nothing = (await allowed.callTool({ name: 'calendar_events', arguments: { from: '2025-03-02', to: '2025-04-01', query: 'thunder' } })).structuredContent as After;
  assert.match(nothing.search ?? '', /No event matches/);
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

test('calendar writes validate input, follow the Apps Script response as GET, and invalidate ICS only on success', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mars-calendar-write-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'resources.json');
  writeFileSync(path, JSON.stringify({ resources: [{ uri: 'mars://example/schedule', name: 'Fixture', description: 'Fixture',
    kind: 'calendar', icsUrlEnv: 'FIXTURE_CALENDAR', allowRoles: ['mars-2027'] }] }));
  const exec = 'https://script.google.com/macros/s/example/exec';
  const body = 'https://script.googleusercontent.com/macros/echo?fixture=body';
  const success = { ok: true, eventId: 'event-1', htmlLink: 'https://calendar.google.com/calendar/event?eid=fixture' };
  const requester = { requester_discord_id: '100000000000000001', requester_name: 'Sample Person' };
  const event = { title: 'Workshop', start: '2025-03-02T10:00:00-08:00', end: '2025-03-02T11:00:00-08:00',
    location: 'Main hall', description: 'Hands-on workshop' };
  const posted: unknown[] = [];
  let feedReads = 0, responseReads = 0, response: object = success, redirect = body;
  let ics = feed;
  const connect = await runningMcp(t, {
    resourceCatalogPath: path, resourceRoot: dir,
    calendarEnv: { FIXTURE_CALENDAR: fixtureUrl, MARS_CALENDAR_WRITE_URL: exec, MARS_CALENDAR_WRITE_KEY: 'fixture-key' },
    fetchCalendar: async () => { feedReads++; return new Response(ics); },
    fetchCalendarWrite: async (input, init) => {
      if (String(input) === exec) {
        assert.equal(init?.method, 'POST');
        assert.equal(init?.redirect, 'manual');
        posted.push(JSON.parse(String(init.body)));
        return new Response(null, { status: 302, headers: { Location: redirect } });
      }
      assert.equal(String(input), body);
      assert.equal(init?.method, 'GET');
      assert.equal(init?.body, undefined);
      responseReads++;
      return Response.json(response);
    },
  });
  const cohort = await connect('fixture-cohort', true);
  const organizer = await connect('fixture-organizer', true);
  const spoof = await connect('100000000000000002', false, ['mars-2027']);
  const outsider = await connect('no-calendar', true);
  const create = 'calendar_create_event', update = 'calendar_update_event', cancel = 'calendar_cancel_event';
  const args = { ...requester, event };
  assert(!(await outsider.listTools()).tools.some(tool => tool.name === create));
  assert((await organizer.listTools()).tools.some(tool => tool.name === update));
  assert((await outsider.callTool({ name: create, arguments: args })).isError);
  assert.match(JSON.stringify(await spoof.callTool({ name: create, arguments: args })), /must match the signed-in/);
  const { location: _location, ...noLocation } = event;
  assert.match(JSON.stringify(await cohort.callTool({ name: create, arguments: { ...requester, event: noLocation } })), /location is required/);
  assert.match(JSON.stringify(await cohort.callTool({ name: create, arguments: { ...requester, event: { ...event, description: ' ' } } })), /description is required/);
  assert.match(JSON.stringify(await cohort.callTool({ name: create, arguments: { ...requester, event: { ...event, end: event.start } } })), /end must be after start/);
  assert.equal(posted.length, 0);

  const events = () => cohort.callTool({ name: 'calendar_events', arguments: { from: '2025-03-02', to: '2025-03-03' } });
  assert.match(JSON.stringify(await events()), /Weekly meeting/);
  ics = feed.replace('Weekly meeting', 'Updated calendar');
  const created = await cohort.callTool({ name: create, arguments: args });
  assert(!created.isError, JSON.stringify(created));
  assert.deepEqual(created.structuredContent, success);
  assert.match(JSON.stringify(await events()), /Updated calendar/);
  assert.equal(feedReads, 2);
  const event_id = success.eventId;
  response = { ok: false, error: 'not_owner' };
  const changed = { location: 'Side hall' };
  const denied = await organizer.callTool({ name: update, arguments: { ...requester, event_id, event: changed } });
  assert(denied.isError);
  assert.match(JSON.stringify(denied), /Only the requester can edit or cancel/);
  await events();
  assert.equal(feedReads, 2);
  response = success;
  assert.deepEqual((await organizer.callTool({ name: update, arguments: { ...requester, event_id, event: changed } })).structuredContent, success);
  assert.deepEqual((await cohort.callTool({ name: cancel, arguments: { ...requester, event_id } })).structuredContent, success);
  assert.deepEqual(posted, [
    { key: 'fixture-key', action: 'createEvent', requester: { discordId: requester.requester_discord_id, name: requester.requester_name }, event },
    ...['updateEvent', 'updateEvent', 'cancelEvent'].map(action => ({
      key: 'fixture-key', action, requester: { discordId: requester.requester_discord_id, name: requester.requester_name },
      eventId: event_id, ...(action === 'updateEvent' ? { event: changed } : {}),
    })),
  ]);
  redirect = 'https://example.test/unexpected-redirect';
  const unknown = await cohort.callTool({ name: cancel, arguments: { ...requester, event_id } });
  assert(unknown.isError);
  assert(!JSON.stringify(unknown).includes(redirect));
  assert.equal(responseReads, 4);
  redirect = body;
  const member = await connect(requester.requester_discord_id, false, ['member', 'mars-2027'], '?tools=compact');
  const wrapped = await member.callTool({ name: 'run_mars_action', arguments: {
    name: create, arguments: { requester_name: requester.requester_name, event },
  } });
  assert.deepEqual(wrapped.structuredContent, success);
  assert.deepEqual(posted.at(-1), posted[0]);

  const unconfigured = await (await runningMcp(t, {}))('fixture-cohort', true);
  assert.match(JSON.stringify(await unconfigured.callTool({ name: create, arguments: args })), /Calendar writes are not configured/);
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
  // fullReconcileMs 0: every poll re-reads whole channels, so edits and deletions of old messages show at once.
  const archive = new DiscordArchive({ ...settings, fetchRest, clock: () => clock, fullReconcileMs: 0 });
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

test('Discord category scope indexes new channels and their threads without escaping the allowlist', async t => {
  const category = '500', otherCategory = '501', fresh = '502', voice = '503';
  const forum = '510', forumPost = '511', oldPost = '512', media = '513', stage = '514';
  const active = '504', archived = '505', privateThread = '506', outsideThread = '507', earlier = '508', later = '509';
  const timestamp = '2025-03-03T00:00:00.000Z';
  const archiveTime = '2025-03-05T00:00:00.000Z';
  const channel = (id: string, type: number, parent_id?: string) =>
    ({ id, name: `channel-${id}`, type, parent_id, permission_overwrites: id === BOT_DENIED
      ? [{ id: BOT, type: 1, allow: '0', deny: '65536' }] : [] });
  const threads = (id: string, parent_id: string, type: number, archive_timestamp = archiveTime) =>
    ({ id, name: `thread-${id}`, type, parent_id, thread_metadata: { archive_timestamp } });
  const general = channel(PUBLIC, 0, category);
  const channelList = [channel(category, 4), channel(otherCategory, 4), general, channel(HIDDEN, 0, otherCategory),
    channel(EXCLUDED, 0, category), channel(BOT_DENIED, 0, category), channel(voice, 2, category),
    channel(forum, 15, category), channel(media, 16, category), channel(stage, 13, category)];
  const activeList = [threads(active, PUBLIC, 11), threads(privateThread, PUBLIC, 12), threads(outsideThread, HIDDEN, 11),
    threads(forumPost, forum, 11)];
  const archivedFrom: string[] = [];
  const pages: string[] = [];
  let memberJoined = false;
  let clock = 1_000;
  const fetchRest: typeof fetch = async input => {
    const url = new URL(String(input));
    const base = `/api/v10/guilds/${GUILD}`;
    if (url.pathname === '/api/v10/users/@me') return Response.json({ id: BOT });
    if (url.pathname === base) return Response.json({ owner_id: OWNER });
    if (url.pathname === `${base}/roles`) return Response.json([{ id: GUILD, permissions: '66560' }]);
    if (url.pathname === `${base}/channels`) return Response.json(channelList);
    if (url.pathname === `${base}/threads/active`) return Response.json({ threads: activeList });
    if (url.pathname === `${base}/members/${BOT}` || url.pathname === `${base}/members/${MEMBER}`) return Response.json({ roles: [] });
    if (url.pathname === `/api/v10/channels/${privateThread}/thread-members/${MEMBER}`) {
      return memberJoined ? Response.json({ id: privateThread, user_id: MEMBER }) : new Response(null, { status: 404 });
    }
    const archive = /^\/api\/v10\/channels\/(\d+)\/(?:users\/@me\/)?threads\/archived\/(public|private)$/.exec(url.pathname);
    if (archive) {
      const [, parent, type] = archive;
      assert([PUBLIC, fresh, forum, media].includes(parent!));
      archivedFrom.push(`${parent}/${type}`);
      if (parent === forum) return Response.json({ threads: [threads(oldPost, forum, 11)], has_more: false });
      if (parent !== PUBLIC) return Response.json({ threads: [], has_more: false });
      if (type === 'private') {
        assert(url.pathname.includes('/users/@me/'));
        return Response.json({ threads: [threads(later, PUBLIC, 12)], has_more: false });
      }
      const before = url.searchParams.get('before');
      if (before === null) return Response.json({ threads: [threads(archived, PUBLIC, 11)], has_more: true });
      assert.equal(before, archiveTime);
      return Response.json({ threads: [threads(earlier, PUBLIC, 11, timestamp)], has_more: false });
    }
    const page = /^\/api\/v10\/channels\/(\d+)\/messages$/.exec(url.pathname);
    assert(page);
    const id = page[1]!;
    pages.push(id);
    return Response.json([{ id: String(1000 + Number(id)), channel_id: id, content: 'comet bulletin', timestamp,
      author: { id: '999', username: 'fixture-user' } }]);
  };
  const dir = mkdtempSync(join(tmpdir(), 'mars-discord-category-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'discord.sqlite');
  const env = { MARS_DISCORD_ARCHIVE_PATH: path, DISCORD_BOT_TOKEN: 'fixture-bot-token',
    MARS_DISCORD_PUBLIC_CHANNELS: JSON.stringify([HIDDEN]), MARS_DISCORD_EXCLUDED_CHANNELS: JSON.stringify([EXCLUDED, later]) };
  assert.throws(() => discordArchiveEnvironment(GUILD, { ...env, MARS_DISCORD_INCLUDED_CATEGORIES: '[500]' }), /category ID strings/);
  const settings = discordArchiveEnvironment(GUILD, { ...env, MARS_DISCORD_INCLUDED_CATEGORIES: JSON.stringify([category]) })!;
  const archive = new DiscordArchive({ ...settings, fetchRest, clock: () => clock });
  t.after(() => archive.close());
  await archive.poll();
  const ids = (hits: unknown) => (hits as Array<{ channelId: string }>).map(hit => hit.channelId).sort();
  const initial = [PUBLIC, active, archived, privateThread, earlier, voice, stage, forumPost, oldPost].sort();
  // Forum and media parents hold no messages of their own: only their posts (threads) are fetched.
  assert.deepEqual([...pages].sort(), initial);
  assert(!pages.includes(forum) && !pages.includes(media));
  assert(archivedFrom.includes(`${forum}/public`) && archivedFrom.includes(`${media}/public`));
  assert(!archivedFrom.some(item => item.startsWith(`${forum}/private`) || item.startsWith(`${media}/private`)));
  const connect = await runningMcp(t, { discordArchive: archive });
  const service = await connect('fixture-agent', true);
  const search = async () => {
    const result = await service.callTool({ name: 'discord_search', arguments: { query: 'comet' } });
    assert(!result.isError);
    return ids(result.structuredContent!.messages);
  };
  assert.deepEqual(await search(), initial);
  const recent = async () => {
    const result = await service.callTool({ name: 'discord_recent', arguments: {
      channels: [...initial, fresh, HIDDEN, EXCLUDED, BOT_DENIED, outsideThread, forum, later],
      since: timestamp, before: '2025-03-04T00:00:00.000Z',
    } });
    assert(!result.isError);
    return ids(result.structuredContent!.messages);
  };
  assert.deepEqual(await recent(), initial);
  const memberSearch = () => archive.search(MEMBER, { query: 'comet', limit: 20 });
  assert.deepEqual(ids(await memberSearch()), initial.filter(id => id !== privateThread));
  memberJoined = true;
  clock += 15_001;
  assert.deepEqual(ids(await memberSearch()), initial);

  general.parent_id = otherCategory;
  // Moving a forum out of scope drops its posts too.
  for (const item of channelList) if ([voice, forum, media, stage].includes(item.id)) item.parent_id = otherCategory;
  channelList.push(channel(fresh, 5, category));
  clock += 60_000;
  await archive.poll();
  assert.deepEqual(await search(), [fresh]);
  assert.deepEqual(await recent(), [fresh]);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.deepEqual(db.prepare('SELECT channel FROM messages').all().map(row => row.channel), [fresh]);
  } finally { db.close(); }
  const empty = new DiscordArchive({ ...settings, path: ':memory:', includedCategories: [], fetchRest });
  try {
    await empty.poll();
    assert.deepEqual(await empty.search('service:fixture-agent', { query: 'comet', limit: 10 }), []);
  } finally { await empty.close(); }
});

test('Discord digest keeps a rolling cursor, debounces, gates on model idleness, and preserves source permissions', async t => {
  let clock = Date.parse('2025-03-04T00:00:00Z');
  let id = 1000;
  const message = (channel_id: string, content: string, timestamp = new Date(clock).toISOString()) =>
    ({ id: String(++id), channel_id, content, timestamp, author: { id: MEMBER, username: 'sample', global_name: 'Sample Display' } });
  const open = [message(PUBLIC, 'Workshop announced https://example.test/secret-fixture', '2025-03-03T00:00:00Z')];
  const restricted = [message(ROLE_ONLY, 'Restricted proposal', '2025-03-03T00:00:00Z')];
  const channel = (id: string, name: string, restricted: boolean) => ({ id, name, type: 0,
    permission_overwrites: restricted ? [{ id: MEMBER, type: 1, allow: '0', deny: '65536' }] : [] });
  const fetchRest: typeof fetch = async input => {
    const path = new URL(String(input)).pathname;
    const base = `/api/v10/guilds/${GUILD}`;
    if (path === '/api/v10/users/@me') return Response.json({ id: BOT });
    if (path === base) return Response.json({ owner_id: OWNER });
    if (path === `${base}/roles`) return Response.json([{ id: GUILD, permissions: '66560' }]);
    if (path === `${base}/channels`) return Response.json([channel(PUBLIC, 'general', false), channel(ROLE_ONLY, 'restricted', true)]);
    if (path.startsWith(`${base}/members/`)) return Response.json({ roles: [] });
    if (path === `/api/v10/channels/${PUBLIC}/messages`) return Response.json(open.toReversed());
    assert.equal(path, `/api/v10/channels/${ROLE_ONLY}/messages`);
    return Response.json(restricted);
  };
  const dir = mkdtempSync(join(tmpdir(), 'mars-digest-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const digestPath = join(dir, 'discord.sqlite');
  const settings = discordArchiveEnvironment(GUILD, { DISCORD_BOT_TOKEN: 'fixture-token', MARS_DISCORD_ARCHIVE_PATH: digestPath,
    MARS_DISCORD_PUBLIC_CHANNELS: JSON.stringify([PUBLIC, ROLE_ONLY]) })!;
  const archive = new DiscordArchive({ ...settings, fetchRest, clock: () => clock });
  const options = discordDigestEnvironment({ MARS_DISCORD_DIGEST: '1' })!;
  const prompts: string[] = [], paths: string[] = [], logs: string[] = [];
  let busy = 1;
  let invalid = false;
  let changed = false;
  const fetchModel: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    paths.push(path);
    if (path === '/metrics') return new Response(`llamacpp:requests_processing ${busy}\nllamacpp:requests_deferred 0\n`);
    assert.equal(paths.at(-2), '/metrics');
    assert.equal(path, '/v1/chat/completions');
    const body = JSON.parse(String(init?.body));
    assert.equal(body.reasoning_effort, 'low');
    assert(body.max_tokens <= 2400);
    const prompt = body.messages[1].content as string;
    prompts.push(prompt);
    const data = prompt.startsWith('[') ? {
      summaries: JSON.parse(prompt).map(({ channel }: { channel: string }) =>
        changed && channel === 'general' ? 'Updated overview of general.' : `Summary of ${channel}.`),
    } : { discussion: '- Cross-channel overview.', plans: '- Plan example.', dates: '- Date example.', questions: '- Question example.' };
    return Response.json({ choices: [{ finish_reason: invalid ? 'length' : 'stop', message: { content: JSON.stringify(data) } }],
      usage: { prompt_tokens: 230, completion_tokens: 24 } });
  };
  const runtime = { fetchModel, now: () => clock, log: (line: string) => logs.push(line) };
  const digest = new DiscordDigest(archive, options, runtime);
  t.after(async () => { await digest.close(); await archive.close(); });
  await archive.poll();
  await Promise.all([digest.cycle(), digest.cycle()]);
  assert.deepEqual(paths, ['/metrics']);
  busy = 0;
  invalid = true;
  await digest.cycle();
  invalid = false;
  await digest.cycle();
  assert.equal(JSON.parse(prompts[0]!).length, 2);
  assert.deepEqual(JSON.parse(prompts[1]!), JSON.parse(prompts[0]!).slice(0, 1));
  assert.match(prompts[1]!, /Sample Display/);
  assert.doesNotMatch(prompts[1]!, /secret-fixture/);
  await digest.cycle();
  assert.deepEqual(JSON.parse(prompts[2]!), JSON.parse(prompts[0]!).slice(1));
  await digest.cycle();
  assert.match(prompts[3]!, /Summary of general/);
  assert.doesNotMatch(prompts[3]!, /Workshop announced/);
  const usageDb = new DatabaseSync(digestPath, { readOnly: true });
  try {
    assert.deepEqual(usageDb.prepare('SELECT complete FROM discord_digest_cycles ORDER BY rowid').all().map(row => row.complete), [0, 1, 1, 1]);
  } finally { usageDb.close(); }
  assert(logs.some(line => line.includes('backfill complete channels=2')));

  const connect = await runningMcp(t, { discordArchive: archive, discordDigest: digest });
  const service = await connect('fixture-cohort', true);
  const member = await connect(MEMBER, false, ['mars-2027']);
  const outsider = await connect('fixture-agent', true);
  const uri = 'mars://discord/digest';
  assert.deepEqual((await service.listResources()).resources.filter(r => r.uri.startsWith(uri)).map(r => r.uri),
    [uri, `${uri}/${PUBLIC}`, `${uri}/${ROLE_ONLY}`]);
  const overall = await service.readResource({ uri });
  assert.match(JSON.stringify(overall), /Mars 2027 so far/);
  assert.match(JSON.stringify(overall), /## Projects and discussion/);
  assert.match(JSON.stringify(overall), /## Decisions and practical plans/);
  assert.match(JSON.stringify(overall), /## Dates and arrivals/);
  assert.match(JSON.stringify(overall), /## Open questions/);
  assert.match(JSON.stringify(await service.callTool({ name: 'discord_digest', arguments: {} })), /Cross-channel overview/);
  assert.match(JSON.stringify(await member.callTool({ name: 'discord_digest', arguments: { channel: 'general' } })), /Summary of general/);
  assert((await member.callTool({ name: 'discord_digest', arguments: {} })).isError);
  assert((await member.callTool({ name: 'read_resource', arguments: { uri: `${uri}/${ROLE_ONLY}` } })).isError);
  assert(!(await outsider.listTools()).tools.some(tool => tool.name === 'discord_digest'));
  await assert.rejects(outsider.readResource({ uri }), /Resource not found/);

  open.push(message(PUBLIC, 'New planning date'));
  await archive.poll();
  await digest.cycle();
  assert.equal(prompts.length, 4);
  clock += 15 * 60_000;
  await digest.cycle();
  const batch = JSON.parse(prompts[4]!);
  assert.equal(batch.length, 1);
  assert.equal(batch[0].previous, 'Summary of general.');
  assert.equal(batch[0].messages.length, 1);
  assert.equal(batch[0].messages[0][2], 'New planning date');
  await digest.cycle();
  assert.equal(prompts.length, 5, 'an unchanged channel summary needs no new overall completion');
  await digest.cycle();
  assert.equal(prompts.length, 5);
  for (let i = 0; i < 12; i++) open.push(message(PUBLIC, `Plan ${i}`));
  changed = true;
  await archive.poll();
  await digest.cycle();
  assert.equal(JSON.parse(prompts[5]!)[0].messages.length, 12);
  await digest.cycle();

  await digest.close();
  const resumed = new DiscordDigest(archive, options, runtime);
  t.after(() => resumed.close());
  await resumed.cycle();
  assert.equal(prompts.length, 7);
  const earlier = new DatabaseSync(digestPath);
  try { earlier.exec('DELETE FROM discord_digest_overall_format'); }
  finally { earlier.close(); }
  await resumed.cycle();
  assert.match(prompts[7]!, /Updated overview of general/, 'a format upgrade refreshes only the overall output');
  assert(!prompts[7]!.startsWith('['));
  open.splice(0, 1);
  await archive.poll();
  assert((await service.callTool({ name: 'discord_digest', arguments: {} })).isError, 'a deleted source must hide the stale digest');
  await resumed.cycle();
  assert.equal(JSON.parse(prompts[8]!)[0].previous, '');
  assert.doesNotMatch(prompts[8]!, /Workshop announced/);
});

test('Discord digest raises the overall token cap once, then backs off exponentially without logging content', async t => {
  let clock = Date.parse('2025-03-04T00:00:00Z');
  let id = 2000;
  const message = (content: string, timestamp = new Date(clock).toISOString()) =>
    ({ id: String(++id), channel_id: PUBLIC, content, timestamp, author: { id: MEMBER, username: 'sample', global_name: 'Sample Display' } });
  const open = [message('Workshop secret-fixture plan', '2025-03-03T00:00:00Z')];
  const fetchRest: typeof fetch = async input => {
    const path = new URL(String(input)).pathname;
    const base = `/api/v10/guilds/${GUILD}`;
    if (path === '/api/v10/users/@me') return Response.json({ id: BOT });
    if (path === base) return Response.json({ owner_id: OWNER });
    if (path === `${base}/roles`) return Response.json([{ id: GUILD, permissions: '66560' }]);
    if (path === `${base}/channels`) return Response.json([{ id: PUBLIC, name: 'general', type: 0, permission_overwrites: [] }]);
    if (path.startsWith(`${base}/members/`)) return Response.json({ roles: [] });
    assert.equal(path, `/api/v10/channels/${PUBLIC}/messages`);
    return Response.json(open.toReversed());
  };
  const dir = mkdtempSync(join(tmpdir(), 'mars-digest-backoff-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settings = discordArchiveEnvironment(GUILD, { DISCORD_BOT_TOKEN: 'fixture-token', MARS_DISCORD_ARCHIVE_PATH: join(dir, 'discord.sqlite'),
    MARS_DISCORD_PUBLIC_CHANNELS: JSON.stringify([PUBLIC]) })!;
  const archive = new DiscordArchive({ ...settings, fetchRest, clock: () => clock });

  assert.equal(discordDigestEnvironment({ MARS_DISCORD_DIGEST: '1' })!.overallMaxTokens, 2400);
  assert.equal(discordDigestEnvironment({ MARS_DISCORD_DIGEST: '1', MARS_DISCORD_DIGEST_OVERALL_MAX_TOKENS: '3000' })!.overallMaxTokens, 3000);
  for (const bad of ['10', '9000', '2.5', 'many']) {
    assert.throws(() => discordDigestEnvironment({ MARS_DISCORD_DIGEST: '1', MARS_DISCORD_DIGEST_OVERALL_MAX_TOKENS: bad }), /OVERALL_MAX_TOKENS/);
  }
  const options = discordDigestEnvironment({ MARS_DISCORD_DIGEST: '1' })!;
  let mode: 'ok' | 'length' | 'http' = 'length';
  const caps: number[] = [], logs: string[] = [];
  const fetchModel: typeof fetch = async (input, init) => {
    if (new URL(String(input)).pathname === '/metrics') return new Response('llamacpp:requests_processing 0\nllamacpp:requests_deferred 0\n');
    const body = JSON.parse(String(init?.body));
    const prompt = body.messages[1].content as string;
    const channels = prompt.startsWith('[');
    if (mode === 'http') return new Response('upstream detail', { status: 500 });
    if (!channels) caps.push(body.max_tokens);
    const data = channels ? { summaries: JSON.parse(prompt).map(() => 'Summary of general.') }
      : { discussion: '- Overview.', plans: '- Plan.', dates: '- Date.', questions: '- Question.' };
    const length = !channels && mode === 'length';
    return Response.json({ choices: [{ finish_reason: length ? 'length' : 'stop', message: { content: length ? '{"discussion":"Workshop secret-fixture' : JSON.stringify(data) } }],
      usage: { prompt_tokens: 200, completion_tokens: length ? body.max_tokens : 40 } });
  };
  const digest = new DiscordDigest(archive, options, { fetchModel, now: () => clock, log: line => logs.push(line) });
  t.after(async () => { await digest.close(); await archive.close(); });
  await archive.poll();

  assert.equal(await digest.cycle(), 3000, 'channel summaries succeed');
  assert.equal(await digest.cycle(), 3000, 'the first cap hit retries promptly with a larger budget');
  assert(logs.some(line => line.includes('retrying with max_tokens=4800')));
  assert.equal(await digest.cycle(), 60_000);
  assert.equal(await digest.cycle(), 120_000);
  mode = 'http';
  assert.equal(await digest.cycle(), 240_000);
  assert.deepEqual(caps, [2400, 4800, 4800], 'the cap never grows past twice the configured value');
  for (let i = 0; i < 6; i++) await digest.cycle();
  assert.equal(await digest.cycle(), 30 * 60_000, 'backoff is capped at 30 minutes');
  const failures = logs.filter(line => line.includes('cycle failed'));
  assert.match(failures[0]!, /reason=token_limit consecutive=1 retry_s=60$/);
  assert.match(failures[2]!, /reason=http_500 consecutive=3 retry_s=240$/);

  mode = 'ok';
  assert.equal(await digest.cycle(), 3000, 'the overall digest is written once the model completes');
  assert.equal(await digest.cycle(), 30_000, 'nothing left to do');
  open.push(message('Another plan'));
  await archive.poll();
  clock += 15 * 60_000;
  mode = 'http';
  assert.equal(await digest.cycle(), 60_000, 'a good cycle resets the backoff');
  assert(!logs.some(line => /secret-fixture|Workshop|upstream detail/.test(line)), 'logs never quote model output or Discord content');
});
