import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.js';
import { hash, now } from '../src/auth-store.js';
import type { AuthConfig } from '../src/auth-types.js';
import { DiscordArchive, discordArchiveEnvironment } from '../src/discord-archive.js';

const GUILD = '100', BOT = '200', MEMBER = '201';
const config: AuthConfig = {
  issuer: 'http://localhost:4400', resource: 'http://localhost:4400/mcp', databasePath: ':memory:',
  discordClientId: '', discordClientSecret: '', discordGuildId: GUILD, roleMap: {}, sessionTtl: 900,
  servicePrincipals: [
    { name: 'fixture-agent', tokenSha256: hash('fixture-agent'), roles: ['mars-2027'] },
    { name: 'fixture-cohort', tokenSha256: hash('fixture-cohort'), roles: ['mars-2027'] },
    { name: 'fixture-house', tokenSha256: hash('fixture-house'), roles: ['member', 'mars-2027', 'read-only'] },
  ],
};

async function runningMcp(t: TestContext, archive: DiscordArchive) {
  const created = createApp(config, { discordArchive: archive });
  const server = createServer(created.app).listen(0, '127.0.0.1');
  t.after(() => { server.close(); created.store.close(); });
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  return async (subject: string, service = false) => {
    const token = service ? subject : created.provider.issueAccess('fixture-client', {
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

const EPOCH = 1420070400000n;
let sequence = 0;
const idAt = (iso: string) => String(((BigInt(Date.parse(iso)) - EPOCH) << 22n) + BigInt(++sequence));

test('all-channel archive syncs incrementally from a start date, labels audiences and answers time-window queries per reader', async t => {
  const VIEW = 1n << 10n, HISTORY = 1n << 16n, BOTH = VIEW | HISTORY;
  const memberRole = '400', adminRole = '401', botRole = '402';
  const cat27 = '500', oldCat = '501';
  const general = '510', admin = '511', lounge = '512', forum = '513', post = '514', recentThread = '515', oldThread = '516';
  const overwrite = (id: string, allow = 0n, deny = 0n) => ({ id, type: 0, allow: String(allow), deny: String(deny) });
  const members = [overwrite(GUILD, 0n, VIEW), overwrite(memberRole, VIEW), overwrite(botRole, VIEW)];
  const message = (channel_id: string, iso: string, content: string, author = 'Bo', authorId = '900') =>
    ({ id: idAt(iso), channel_id, content, timestamp: iso, author: { id: authorId, username: author.toLowerCase(), global_name: author } });
  const byChannel = new Map<string, ReturnType<typeof message>[]>([
    [general, [message(general, '2026-07-15T12:00:00.000Z', 'before the season'), message(general, '2026-12-15T20:00:00.000Z', 'yesterday noon'),
      message(general, '2026-12-16T09:00:00.000Z', 'early today'), message(general, '2026-12-16T19:00:00.000Z', 'late today', 'Ana', '901')]],
    [admin, [message(admin, '2026-12-16T18:00:00.000Z', 'admin secret', 'Lead', '902')]],
    [lounge, [message(lounge, '2026-12-16T10:00:00.000Z', 'comet sighting')]],
    [post, [message(post, '2026-12-16T11:00:00.000Z', 'forum post today', 'Ana', '901')]],
    [recentThread, [message(recentThread, '2026-12-10T10:00:00.000Z', 'older thread talk')]],
    [oldThread, [message(oldThread, '2026-05-01T10:00:00.000Z', 'ancient')]],
  ]);
  const lastOf = (id: string) => byChannel.get(id)!.reduce((top, item) => BigInt(item.id) > BigInt(top) ? item.id : top, '0');
  const channel = (id: string, name: string, type: number, parent_id: string | null, permission_overwrites: unknown[] = []) =>
    ({ id, name, type, parent_id, permission_overwrites, get last_message_id() { return byChannel.has(id) ? lastOf(id) : null; } });
  const channelList = [channel(cat27, '2027', 4, null), channel(oldCat, 'Old Times', 4, null),
    channel(general, 'general', 0, cat27, members), channel(admin, 'admin', 0, cat27,
      [overwrite(GUILD, 0n, VIEW), overwrite(adminRole, VIEW), overwrite(botRole, VIEW)]),
    channel(lounge, 'lounge', 0, oldCat), channel(forum, 'ideas', 15, cat27, members)];
  const thread = (id: string, name: string, parent_id: string, archive_timestamp: string) =>
    ({ id, name, type: 11, parent_id, thread_metadata: { archive_timestamp }, get last_message_id() { return lastOf(id); } });
  const pages: string[] = [];
  let clock = Date.parse('2026-12-16T20:00:00.000Z');
  const fetchRest: typeof fetch = async input => {
    const url = new URL(String(input));
    const base = `/api/v10/guilds/${GUILD}`;
    if (url.pathname === '/api/v10/users/@me') return Response.json({ id: BOT });
    if (url.pathname === base) return Response.json({ owner_id: '999' });
    if (url.pathname === `${base}/roles`) return Response.json([{ id: GUILD, permissions: String(BOTH) },
      { id: memberRole, permissions: '0' }, { id: adminRole, permissions: '0' }, { id: botRole, permissions: '0' }]);
    if (url.pathname === `${base}/channels`) return Response.json(channelList);
    if (url.pathname === `${base}/members/${BOT}`) return Response.json({ roles: [botRole] });
    if (url.pathname === `${base}/members/${MEMBER}`) return Response.json({ roles: [memberRole] });
    if (url.pathname === `${base}/threads/active`) return Response.json({ threads: [thread(post, 'Kitchen circle', forum, '2026-12-16T11:00:00.000Z')] });
    const archived = /^\/api\/v10\/channels\/(\d+)\/(users\/@me\/)?threads\/archived\/(public|private)$/.exec(url.pathname);
    if (archived) {
      if (archived[1] === lounge && archived[3] === 'public') {
        return Response.json({ threads: [thread(recentThread, 'Old plans', lounge, '2026-12-11T00:00:00.000Z'),
          thread(oldThread, 'Ancient plans', lounge, '2026-05-02T00:00:00.000Z')], has_more: true });
      }
      return Response.json({ threads: [], has_more: false });
    }
    const page = /^\/api\/v10\/channels\/(\d+)\/messages$/.exec(url.pathname);
    assert(page, url.pathname);
    pages.push(page[1]!);
    const before = url.searchParams.get('before');
    return Response.json(byChannel.get(page[1]!)!.filter(item => before === null || BigInt(item.id) < BigInt(before))
      .sort((a, b) => Number(BigInt(b.id) - BigInt(a.id))).slice(0, 100));
  };
  const dir = mkdtempSync(join(tmpdir(), 'mars-discord-all-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.throws(() => discordArchiveEnvironment(GUILD, { MARS_DISCORD_ARCHIVE_PATH: join(dir, 'x.sqlite'), DISCORD_BOT_TOKEN: 'fixture',
    MARS_DISCORD_SINCE: 'soon' }), /MARS_DISCORD_SINCE/);
  assert.throws(() => discordArchiveEnvironment(GUILD, { MARS_DISCORD_ARCHIVE_PATH: join(dir, 'x.sqlite'), DISCORD_BOT_TOKEN: 'fixture',
    MARS_DISCORD_TIMEZONE: 'Mars/Olympus' }), /TIMEZONE/);
  assert.throws(() => discordArchiveEnvironment(GUILD, { MARS_DISCORD_ARCHIVE_PATH: join(dir, 'x.sqlite'), DISCORD_BOT_TOKEN: 'fixture',
    MARS_DISCORD_FULL_ACCESS_SERVICES: '["a"]', MARS_DISCORD_NO_PRIVATE_SERVICES: '["a"]' }), /both/);
  const settings = discordArchiveEnvironment(GUILD, {
    MARS_DISCORD_ARCHIVE_PATH: join(dir, 'discord.sqlite'), DISCORD_BOT_TOKEN: 'fixture-bot-token',
    MARS_DISCORD_ALL_CHANNELS: '1', MARS_DISCORD_INCLUDED_CATEGORIES: JSON.stringify([cat27]),
    MARS_DISCORD_FULL_ACCESS_SERVICES: JSON.stringify(['fixture-agent']), MARS_DISCORD_AUDIENCE_ROLES: JSON.stringify([memberRole]),
    MARS_DISCORD_NO_PRIVATE_SERVICES: JSON.stringify(['fixture-house']),
    MARS_DISCORD_SINCE: '2026-08-01', MARS_DISCORD_TIMEZONE: 'America/Los_Angeles',
  })!;
  const archive = new DiscordArchive({ ...settings, fetchRest, clock: () => clock });
  t.after(() => archive.close());
  archive.createDigestStore();
  await archive.poll();
  assert.deepEqual([...new Set(pages)].sort(), [general, admin, lounge, post, recentThread].sort(), 'threads archived before the start are skipped');
  assert.deepEqual([...archive.digestChannels()!.keys()].sort(), [general, admin, post].sort(), 'the digest keeps the category scope');
  {
    const db = new DatabaseSync(join(dir, 'discord.sqlite'), { readOnly: true });
    try {
      assert.deepEqual(db.prepare('SELECT id, name, parent_name AS parent, category, audience, scoped FROM channel_info ORDER BY id').all()
        .map(row => ({ ...row })), [
        { id: general, name: 'general', parent: null, category: '2027', audience: 'members', scoped: 1 },
        { id: admin, name: 'admin', parent: null, category: '2027', audience: 'private', scoped: 1 },
        { id: lounge, name: 'lounge', parent: null, category: 'Old Times', audience: 'public', scoped: 0 },
        { id: post, name: 'Kitchen circle', parent: 'ideas', category: '2027', audience: 'members', scoped: 1 },
        { id: recentThread, name: 'Old plans', parent: 'lounge', category: 'Old Times', audience: 'public', scoped: 0 },
      ]);
    } finally { db.close(); }
  }

  // Nothing changed: no channel is read again.
  pages.length = 0;
  clock += 60_000;
  await archive.poll();
  assert.deepEqual(pages, []);
  // A new message: only its channel is read, one page.
  byChannel.get(general)!.push(message(general, '2026-12-16T20:00:30.000Z', 'brand new', 'Ana', '901'));
  clock += 60_000;
  await archive.poll();
  assert.deepEqual(pages, [general]);
  // Ten minutes on, channels active in the last two days are re-read for that window.
  pages.length = 0;
  clock += 11 * 60_000;
  await archive.poll();
  assert.deepEqual(pages.sort(), [general, admin, lounge, post].sort());

  const connect = await runningMcp(t, archive);
  const chiba = await connect('fixture-agent', true);
  const cohort = await connect('fixture-cohort', true);
  const member = await connect(MEMBER);
  type Item = { id: string; content: string; where: string; audience: string; authorName: string };
  const read = async (client: Client, args: Record<string, unknown>) => {
    const result = await client.callTool({ name: 'discord_messages', arguments: args });
    assert(!result.isError, JSON.stringify(result));
    return { ...(result.structuredContent as { total: number; truncated: boolean; next_cursor?: string; messages: Item[]; unknown_channels: string[] }),
      text: (result.content as Array<{ text: string }>)[0]!.text };
  };
  const today = await read(chiba, { period: 'today' });
  assert.deepEqual(today.messages.map(item => item.content),
    ['early today', 'comet sighting', 'forum post today', 'admin secret', 'late today', 'brand new']);
  assert.equal(today.total, 6);
  assert.equal(today.messages.find(item => item.content === 'admin secret')!.audience, 'private');
  assert.equal(today.messages.find(item => item.content === 'early today')!.audience, 'members');
  assert.equal(today.messages.find(item => item.content === 'comet sighting')!.audience, 'public');
  assert.equal(today.messages.find(item => item.content === 'forum post today')!.where, '#ideas › Kitchen circle');
  assert.match(today.text, /#admin \(private\) — Lead: admin secret/);
  assert.match(today.text, /^Discord messages Dec 16 00:00 – Dec 16 12:13 \(America\/Los_Angeles, today\): 6 match, 6 shown, oldest first\./);
  assert(!(await read(chiba, { period: 'season' })).messages.some(item => item.content === 'before the season'));
  assert.deepEqual((await read(chiba, { period: 'yesterday' })).messages.map(item => item.content), ['yesterday noon']);
  assert.deepEqual((await read(chiba, { period: 'today', order: 'newest', limit: 1 })).messages.map(item => item.content), ['brand new']);

  // Readers see only what their Discord permissions (or service scope) allow.
  const memberToday = await read(member, { period: 'today' });
  assert.deepEqual(memberToday.messages.map(item => item.content),
    ['early today', 'comet sighting', 'forum post today', 'late today', 'brand new']);
  const cohortToday = await read(cohort, { period: 'today' });
  assert.deepEqual(cohortToday.messages.map(item => item.content), ['early today', 'forum post today', 'admin secret', 'late today', 'brand new']);
  assert.deepEqual((await read(member, { period: 'today', channels: ['admin'] })).unknown_channels, ['admin']);

  // Filters: a forum or category expands to its posts and channels; authors match IDs or names; words narrow further.
  assert.deepEqual((await read(member, { period: 'today', channels: ['ideas'] })).messages.map(item => item.content), ['forum post today']);
  assert.deepEqual((await read(member, { period: 'today', channels: ['#Old Times'] })).messages.map(item => item.content), ['comet sighting']);
  assert.deepEqual((await read(member, { period: 'today', authors: ['ana'] })).messages.map(item => item.content),
    ['forum post today', 'late today', 'brand new']);
  assert.deepEqual((await read(member, { period: 'today', authors: ['900'] })).messages.map(item => item.content), ['early today', 'comet sighting']);
  assert.deepEqual((await read(member, { period: 'last_7d', query: 'comet' })).messages.map(item => item.content), ['comet sighting']);
  assert.deepEqual((await read(member, { since: '2026-12-10T00:00:00Z', until: '2026-12-11T00:00:00Z' })).messages.map(item => item.content),
    ['older thread talk']);

  // Paging by cursor continues without gaps or repeats.
  const first = await read(member, { period: 'today', limit: 2 });
  assert.equal(first.truncated, true);
  assert.match(first.text, /call again with cursor/);
  const second = await read(member, { period: 'today', limit: 2, cursor: first.next_cursor });
  const third = await read(member, { period: 'today', limit: 2, cursor: second.next_cursor });
  assert.deepEqual([...first.messages, ...second.messages, ...third.messages].map(item => item.content), memberToday.messages.map(item => item.content));
  assert.equal(third.truncated, false);

  const bad = await member.callTool({ name: 'discord_messages', arguments: { since: '2026-12-16T00:00:00Z', until: '2026-12-15T00:00:00Z' } });
  assert.equal(bad.isError, true);
  assert.match(JSON.stringify(bad.content), /increasing time range/);

  const channels = await member.callTool({ name: 'discord_channels', arguments: { period: 'today' } });
  assert(!channels.isError);
  const rows = (channels.structuredContent as { channels: Array<{ where: string; messages: number; people: string[]; audience: string }> }).channels;
  assert.deepEqual(rows.map(row => [row.where, row.messages]), [['#general', 3], ['#ideas › Kitchen circle', 1], ['#lounge', 1]]);
  assert.deepEqual(rows[0]!.people, ['Ana 2', 'Bo 1']);
  // Threads and forum posts roll up into their parent for "busiest channel".
  type Rollup = { where: string; messages_total: number; messages_in_channel: number; messages_in_threads: number; thread_count: number };
  const rolledUp = (channels.structuredContent as { by_channel: Rollup[] }).by_channel;
  assert.deepEqual(rolledUp.map(row => [row.where, row.messages_total, row.messages_in_channel, row.messages_in_threads, row.thread_count]),
    [['#general', 3, 3, 0, 0], ['#ideas', 1, 0, 1, 1], ['#lounge', 1, 1, 0, 0]]);
  // No field a reader could take for a message count other than the messages_* ones.
  assert(rolledUp.every(row => !('threads' in row) && !('messages' in row)));
  assert.match((channels.content as Array<{ text: string }>)[0]!.text,
    /counted in their parent: #general 3 messages, #ideas 1 message \(0 in the channel, 1 in 1 thread\), #lounge 1 message/);
  const everything = await chiba.callTool({ name: 'discord_channels', arguments: { active_only: false } });
  assert.match((everything.content as Array<{ text: string }>)[0]!.text, /#admin \[511\] text, private, in 2027: 1 msgs/);
  // audience "members": a reader with wider access leaves private channels out, and says so when one is named.
  assert.deepEqual((await read(chiba, { period: 'today', audience: 'members' })).messages.map(item => item.content), memberToday.messages.map(item => item.content));
  const named = await read(chiba, { period: 'today', audience: 'members', channels: ['admin'] });
  assert.equal(named.messages.length, 0);
  assert.match(named.text, /Private or unknown, so it can't be read for this person: admin/);
  assert.doesNotMatch(JSON.stringify(await chiba.callTool({ name: 'discord_channels', arguments: { active_only: false, audience: 'members' } })), /admin/);
  assert.match(JSON.stringify(await chiba.callTool({ name: 'discord_channels', arguments: { match: 'admin', audience: 'members' } })), /Private channels are left out/);
  const hidden = async (name: string, args: Record<string, unknown>) => JSON.stringify(await chiba.callTool({ name, arguments: { ...args, audience: 'members' } }));
  assert.doesNotMatch(await hidden('discord_search', { query: 'secret' }), /admin secret/);
  assert.match(await hidden('discord_search', { query: 'secret', channel: 'admin' }), /Private or unknown/);
  assert.match(await hidden('discord_recent', { channels: ['511'] }), /Private or unknown/);
  // A read-only service in MARS_DISCORD_NO_PRIVATE_SERVICES keeps the 2027 scope minus private channels.
  const house = await connect('fixture-house', true);
  assert.deepEqual((await read(house, { period: 'today' })).messages.map(item => item.content),
    ['early today', 'forum post today', 'late today', 'brand new']);
  assert.deepEqual((await read(house, { period: 'today', channels: ['admin'] })).unknown_channels, ['admin']);
  const houseChannels = await house.callTool({ name: 'discord_channels', arguments: { active_only: false } });
  assert.doesNotMatch(JSON.stringify(houseChannels), /admin/);
  assert.equal((await house.callTool({ name: 'discord_search', arguments: { query: 'secret' } })).structuredContent?.messages
    && ((await house.callTool({ name: 'discord_search', arguments: { query: 'secret' } })).structuredContent as { messages: unknown[] }).messages.length, 0);

  // Tolerant arguments: the periods and shapes the local model actually sends (gateway logs, 18–19 Dec).
  const contents = async (args: Record<string, unknown>) => (await read(member, args)).messages.map(item => item.content);
  const lastMonthGeneral = ['yesterday noon', 'early today', 'late today', 'brand new'];
  assert.deepEqual(await contents({ period: 'last_30d', channel: 'general' }), lastMonthGeneral);
  assert.deepEqual(await contents({ period: 'last 30 days', channels: 'general' }), lastMonthGeneral);
  assert.deepEqual(await contents({ period: '30d', channels: ['#General'] }), lastMonthGeneral);
  assert.match((await read(member, { period: 'last_30d', channel: 'general' })).text, /last 30 d\): 4 match/);
  assert.deepEqual(await contents({ period: '24h' }), await contents({ period: 'last_24h' }));
  assert.deepEqual(await contents({ period: 'Last 24 hours' }), await contents({ period: 'last_24h' }));
  assert.deepEqual(await contents({ period: 'this week' }), await contents({ period: 'this_week' }));
  assert.deepEqual(await contents({ period: 'week' }), await contents({ period: 'this_week' }));
  assert.deepEqual(await contents({ period: 'last_week' }), await contents({ period: 'last_7d' }));
  assert.deepEqual(await contents({ period: '7d' }), await contents({ period: 'last_7d' }));
  assert.deepEqual(await contents({ period: 'all' }), await contents({ period: 'season' }));
  assert.deepEqual(await contents({ period: '2026-12-15' }), ['yesterday noon']);
  assert.deepEqual(await contents({ period: '2026-12-10..2026-12-10' }), ['older thread talk']);
  assert.deepEqual(await contents({ period: '2026-12-09 to 2026-12-10' }), ['older thread talk']);
  assert.deepEqual(await contents({ since: '2026-12-10', until: '2026-12-10' }), ['older thread talk']);
  assert.deepEqual(await contents({ since: '2026-12-10T00:00', until: '2026-12-11T00:00' }), ['older thread talk']);
  assert.deepEqual(await contents({ period: 'today', author: 'ana' }), ['forum post today', 'late today', 'brand new']);
  assert.deepEqual(await contents({ period: 'today', authors: 'ana' }), ['forum post today', 'late today', 'brand new']);
  const unknown = await member.callTool({ name: 'discord_messages', arguments: { period: 'fortnight-ish' } });
  assert.equal(unknown.isError, true);
  const unknownText = (unknown.content as Array<{ text: string }>)[0]!.text;
  assert.match(unknownText, /^Unknown period "fortnight-ish"\. Use today, yesterday, last_24h, last_7d, this_week or season/);
  assert.match(unknownText, /Example: \{"period":"last_7d"/);
  const badSince = await member.callTool({ name: 'discord_messages', arguments: { since: 'Dec 10th' } });
  assert.match((badSince.content as Array<{ text: string }>)[0]!.text, /since "Dec 10th" is not a time/);
  assert(!(await member.callTool({ name: 'discord_channels', arguments: { period: '7d' } })).isError);
  const channelsBad = await member.callTool({ name: 'discord_channels', arguments: { period: 'eons' } });
  assert.match((channelsBad.content as Array<{ text: string }>)[0]!.text, /Unknown period "eons"/);

  // discord_recent: one ID as a string; since/before default to the last 24 hours.
  const recent = await member.callTool({ name: 'discord_recent', arguments: { channels: general } });
  assert(!recent.isError, JSON.stringify(recent));
  assert.deepEqual((recent.structuredContent as { messages: Item[] }).messages.map(item => item.content), ['brand new', 'late today', 'early today']);
  const recentOld = await member.callTool({ name: 'discord_recent', arguments: { channels: [lounge], since: '2026-12-01', before: '2026-12-11' } });
  assert.deepEqual((recentOld.structuredContent as { messages: Item[] }).messages.map(item => item.content), []);
  const recentStrict = await member.callTool({ name: 'discord_recent', arguments: { channels: [general],
    since: '2026-12-15T00:00:00Z', before: '2026-12-16T10:00:00Z' } });
  assert.deepEqual((recentStrict.structuredContent as { messages: Item[] }).messages.map(item => item.content), ['early today', 'yesterday noon']);
  const reversed = await member.callTool({ name: 'discord_recent', arguments: { channels: [general], since: '2026-12-16T00:00:00Z', before: '2026-12-15T00:00:00Z' } });
  assert.match(JSON.stringify(reversed.content), /increasing time range/);

  // discord_search: channel names ignore case and "#", since takes dates and periods.
  const found = await member.callTool({ name: 'discord_search', arguments: { query: 'today', channel: '#General', since: 'last_7d' } });
  assert.deepEqual((found.structuredContent as { messages: Item[] }).messages.map(item => item.content).sort(), ['early today', 'late today']);
  const foundDate = await member.callTool({ name: 'discord_search', arguments: { query: 'today', channel: 'general', since: '2026-12-16' } });
  assert.equal((foundDate.structuredContent as { messages: Item[] }).messages.length, 2);

  // No message has every word: the closest ones, with a note. A word can be who wrote it; plurals match; private posts stay out.
  const search = async (client: typeof member, query: string) =>
    (await client.callTool({ name: 'discord_search', arguments: { query } })).structuredContent as { messages: Item[]; note?: string };
  const byAuthor = await search(member, 'ana forums breezeway');
  assert.equal(byAuthor.messages[0]!.content, 'forum post today');
  assert.match(byAuthor.note!, /some of them/);
  assert.equal((await search(member, 'today')).note, undefined, 'exact matches carry no note');
  const secret = await search(member, 'lead admin secret comet');
  assert(secret.messages.length && secret.messages.every(item => !/secret/.test(item.content)), JSON.stringify(secret));
  assert.deepEqual(await search(member, 'zebra quokka'), { messages: [] });
  assert.deepEqual(await search(member, 'what about the zebra'), { messages: [] });
});
