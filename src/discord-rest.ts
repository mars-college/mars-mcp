import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';

export const DiscordId = z.string().regex(/^[1-9]\d{0,19}$/).pipe(z.string().refine(id => BigInt(id) < (1n << 64n)));
const permissions = z.string().regex(/^\d+$/).transform(BigInt);
const roles = z.array(z.object({ id: DiscordId, permissions }));
const channels = z.array(z.object({ id: DiscordId, name: z.string(), type: z.number(), parent_id: DiscordId.nullish(),
  permission_overwrites: z.array(z.object({ id: DiscordId, type: z.union([z.literal(0), z.literal(1)]), allow: permissions, deny: permissions })).optional(),
  last_message_id: DiscordId.nullish().catch(null),
}));
const thread = z.object({ id: DiscordId, name: z.string(), type: z.union([z.literal(10), z.literal(11), z.literal(12)]),
  parent_id: DiscordId, thread_metadata: z.object({ archive_timestamp: z.string().datetime({ offset: true }) }),
  last_message_id: DiscordId.nullish().catch(null),
});
const activeThreads = z.object({ threads: z.array(thread) });
const archivedThreads = activeThreads.extend({ has_more: z.boolean() });
const threadMember = z.object({ id: DiscordId, user_id: DiscordId });
const guild = z.object({ owner_id: DiscordId });
const member = z.object({ roles: z.array(DiscordId), pending: z.boolean().optional() });
const user = z.object({ id: DiscordId });
const messages = z.array(z.object({
  id: DiscordId, channel_id: DiscordId, timestamp: z.string().datetime({ offset: true }),
  content: z.string(), author: z.object({ id: DiscordId, username: z.string(), global_name: z.string().nullish() }),
  member: z.object({ nick: z.string().nullish() }).optional(),
  attachments: z.array(z.object({ url: z.string() })).optional(),
  embeds: z.array(z.object({ url: z.string().optional() })).optional(),
})).max(100);

type Channel = z.output<typeof channels>[number];
type Thread = z.output<typeof thread>;
type Member = z.output<typeof member>;
export type DiscordMessage = z.output<typeof messages>[number];
const ADMINISTRATOR = 1n << 3n;
const READ_ARCHIVE = (1n << 10n) | (1n << 16n); // View Channel + Read Message History
const MANAGE_THREADS = 1n << 34n;
const PERMISSION_TTL = 15_000;
// Channels whose own message list is archived: text, voice-channel chat, announcement, stage chat.
const MESSAGE_TYPES: ReadonlySet<number> = new Set([0, 2, 5, 13]);
// Channels whose threads are archived: text, announcement, forum and media (forum/media posts are threads).
const THREAD_PARENT_TYPES: ReadonlySet<number> = new Set([0, 5, 15, 16]);

interface ChannelScope {
  excluded: ReadonlySet<string>;
  publicChannels: ReadonlySet<string>;
  includedCategories?: ReadonlySet<string>;
  /** Archive every channel and thread the bot can read, not only the included categories. */
  allChannels?: boolean;
  /** Service names that read every archived channel; other services keep the category/public scope. */
  fullServices?: ReadonlySet<string>;
  /** Service names that keep the category/public scope minus private channels and threads (read-only agents). */
  noPrivateServices?: ReadonlySet<string>;
  /** Discord role IDs that make a channel "members" rather than "private" when @everyone cannot read it. */
  audienceRoles?: readonly string[];
  /** ISO time: threads archived before it cannot hold newer messages and are skipped. */
  since?: string;
}

/** Who can read a channel: everyone in the server, holders of the audience roles, or fewer people. */
export type Audience = 'public' | 'members' | 'private';

export interface ChannelInfo {
  id: string;
  name: string;
  type: number;
  parentId?: string;
  parentName?: string;
  category?: string;
  categoryId?: string;
  audience: Audience;
  /** Newest message ID Discord reports: null for an empty channel, undefined when unknown. */
  lastMessageId?: string | null;
}

interface GuildSnapshot {
  owner: string;
  roles: Map<string, bigint>;
  channels: Channel[];
  botChannels: ReadonlyMap<string, string>;
  serviceChannels: ReadonlyMap<string, string>;
  threads: ReadonlyMap<string, Thread>;
  info: ReadonlyMap<string, ChannelInfo>;
  categories: ReadonlyMap<string, string>;
  until: number;
}

const ARCHIVED_THREADS_TTL = 10 * 60_000;

function readableChannels(guildId: string, snapshot: Pick<GuildSnapshot, 'owner' | 'roles' | 'channels'>,
  id: string, member: Member): Map<string, bigint> {
  const readable = new Map<string, bigint>();
  if (member.pending) return readable;
  const roles = new Set(member.roles);
  let base = snapshot.roles.get(guildId)!;
  for (const role of roles) base |= snapshot.roles.get(role) ?? 0n;
  const bypass = id === snapshot.owner || (base & ADMINISTRATOR) !== 0n;
  for (const channel of snapshot.channels) {
    let access = base;
    if (!bypass) {
      let roleDeny = 0n, roleAllow = 0n;
      let own: NonNullable<Channel['permission_overwrites']>[number] | undefined;
      for (const overwrite of channel.permission_overwrites!) {
        if (overwrite.type === 1) {
          if (overwrite.id === id) own = overwrite;
        } else if (overwrite.id === guildId) access = (access & ~overwrite.deny) | overwrite.allow;
        else if (roles.has(overwrite.id)) {
          roleDeny |= overwrite.deny;
          roleAllow |= overwrite.allow;
        }
      }
      access = (access & ~roleDeny) | roleAllow;
      if (own) access = (access & ~own.deny) | own.allow;
    }
    if (bypass || (access & READ_ARCHIVE) === READ_ARCHIVE) readable.set(channel.id, bypass ? -1n : access);
  }
  return readable;
}

export class DiscordRestError extends Error {
  constructor(readonly status: number) { super(`Discord REST request failed (${status})`); }
}

export class DiscordRest {
  private botId?: Promise<string>;
  private snapshot?: GuildSnapshot;
  private loading?: Promise<GuildSnapshot>;
  private retryAt = 0;
  private archivedThreads?: { until: number; parents: Set<string>; items: Map<string, Thread> };
  private readonly visible =new Map<string, { snapshot: GuildSnapshot; until: number; channels: Promise<ReadonlyMap<string, string>> }>();

  constructor(private readonly guildId: string, private readonly token: string, private readonly scope: ChannelScope,
    private readonly fetchRest = fetch, private readonly clock = Date.now) {}

  private async get<T>(path: string, schema: z.ZodType<T>, signal?: AbortSignal): Promise<T> {
    const timeout = AbortSignal.timeout(15_000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    for (;;) {
      const wait = this.retryAt - Date.now();
      if (wait > 0) await delay(wait, undefined, { signal: requestSignal });
      const response = await this.fetchRest(`https://discord.com/api/v10${path}`, {
        headers: { Authorization: `Bot ${this.token}`, 'User-Agent': 'DiscordBot (https://github.com/mars-college/mars-mcp, 0.1.0)' },
        redirect: 'error', signal: requestSignal,
      });
      if (response.status === 429) {
        const header = response.headers.get('Retry-After');
        const parsed = z.object({ retry_after: z.number().positive().finite() }).safeParse(await response.json().catch(() => null));
        const seconds = (header === null ? 0 : Number(header)) || (parsed.success ? parsed.data.retry_after : 1);
        this.retryAt = Math.max(this.retryAt, Date.now() + Math.max(250, Math.ceil(seconds * 1000)));
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new DiscordRestError(response.status);
      }
      return schema.parse(await response.json());
    }
  }

  private async guildSnapshot(signal?: AbortSignal): Promise<GuildSnapshot> {
    if (this.snapshot && this.clock() < this.snapshot.until) return this.snapshot;
    return this.loading ??= (async () => {
      const base = `/guilds/${this.guildId}`;
      this.botId ??= this.get('/users/@me', user, signal).then(result => result.id, error => {
        this.botId = undefined;
        throw error;
      });
      const [id, details, guildRoles, guildChannels] = await Promise.all([
        this.botId, this.get(base, guild, signal), this.get(`${base}/roles`, roles, signal), this.get(`${base}/channels`, channels, signal),
      ]);
      const { includedCategories, excluded, publicChannels, allChannels } = this.scope;
      const inCategories = (channel: Channel) => includedCategories !== undefined
        && channel.parent_id != null && includedCategories.has(channel.parent_id);
      const data = { owner: details.owner_id, roles: new Map(guildRoles.map(role => [role.id, role.permissions])),
        channels: guildChannels.filter(channel => (MESSAGE_TYPES.has(channel.type) || THREAD_PARENT_TYPES.has(channel.type))
          && channel.permission_overwrites !== undefined && !excluded.has(channel.id)
          && (allChannels || includedCategories === undefined || inCategories(channel))) };
      if (!data.roles.has(this.guildId)) throw new Error('Discord guild is missing its everyone role');
      const categories = new Map(guildChannels.filter(channel => channel.type === 4).map(channel => [channel.id, channel.name]));
      const bot = await this.get(`${base}/members/${id}`, member, signal);
      const readable = readableChannels(this.guildId, data, id, bot);
      const everyone = readableChannels(this.guildId, data, '0', { roles: [] });
      const members = readableChannels(this.guildId, data, '0', { roles: [...(this.scope.audienceRoles ?? [])] });
      const audienceOf = (channelId: string): Audience => everyone.has(channelId) ? 'public' : members.has(channelId) ? 'members' : 'private';
      const botChannels = new Map<string, string>();
      const serviceChannels = new Map<string, string>();
      const info = new Map<string, ChannelInfo>();
      const scoped = (channel: Channel) => includedCategories !== undefined ? inCategories(channel) : publicChannels.has(channel.id);
      for (const channel of data.channels) {
        if (!readable.has(channel.id)) continue;
        const category = channel.parent_id ? categories.get(channel.parent_id) : undefined;
        info.set(channel.id, { id: channel.id, name: channel.name, type: channel.type, category,
          categoryId: channel.parent_id ?? undefined, audience: audienceOf(channel.id), lastMessageId: channel.last_message_id });
        if (!MESSAGE_TYPES.has(channel.type)) continue;
        botChannels.set(channel.id, channel.name);
        if (scoped(channel)) serviceChannels.set(channel.id, channel.name);
      }
      const threads = (includedCategories !== undefined || allChannels) && readable.size
        ? await this.guildThreads(base, data.channels.filter(channel => THREAD_PARENT_TYPES.has(channel.type)), readable, signal) : new Map<string, Thread>();
      const byId = new Map(data.channels.map(channel => [channel.id, channel]));
      for (const item of threads.values()) {
        const parent = byId.get(item.parent_id)!;
        botChannels.set(item.id, item.name);
        if (scoped(parent)) serviceChannels.set(item.id, item.name);
        const parentInfo = info.get(parent.id)!;
        info.set(item.id, { id: item.id, name: item.name, type: item.type, parentId: parent.id, parentName: parent.name,
          category: parentInfo.category, categoryId: parentInfo.categoryId, audience: item.type === 12 ? 'private' : parentInfo.audience,
          lastMessageId: item.last_message_id });
      }
      return this.snapshot = { ...data, botChannels, serviceChannels, threads, info, categories, until: this.clock() + PERMISSION_TTL };
    })().finally(() => { this.loading = undefined; });
  }

  private async guildThreads(base: string, parents: readonly Channel[], readable: ReadonlyMap<string, bigint>, signal?: AbortSignal) {
    const result = new Map<string, Thread>();
    const add = (item: Thread) => {
      if (readable.has(item.parent_id) && !this.scope.excluded.has(item.id)) result.set(item.id, item);
    };
    for (const item of (await this.get(`${base}/threads/active`, activeThreads, signal)).threads) add(item);
    // Archived threads change slowly (a thread is seen as active before it is archived), so their
    // listings are cached for ARCHIVED_THREADS_TTL; a parent not seen before is listed at once.
    let cache = this.archivedThreads;
    if (!cache || this.clock() >= cache.until) cache = { until: this.clock() + ARCHIVED_THREADS_TTL, parents: new Set(), items: new Map() };
    const collect = (item: Thread) => { cache.items.set(item.id, item); };
    for (const parent of parents) {
      const access = readable.get(parent.id);
      if (access === undefined || cache.parents.has(parent.id)) continue;
      await this.archived(parent.id, 'threads/archived/public', collect, signal);
      if (parent.type === 0) {
        const archive = (access & MANAGE_THREADS) !== 0n ? 'threads/archived/private' : 'users/@me/threads/archived/private';
        await this.archived(parent.id, archive, collect, signal);
      }
      cache.parents.add(parent.id);
    }
    this.archivedThreads = cache;
    for (const item of cache.items.values()) if (!result.has(item.id)) add(item);
    return result;
  }

  private async archived(parent: string, archive: string, add: (item: Thread) => void, signal?: AbortSignal) {
    const since = this.scope.since;
    let before: string | undefined;
    for (;;) {
      const params = new URLSearchParams({ limit: '100' });
      if (before !== undefined) params.set('before', before);
      const page = await this.get(`/channels/${parent}/${archive}?${params}`, archivedThreads, signal);
      let older = false;
      for (const item of page.threads) {
        if (item.parent_id !== parent) continue;
        // A thread archived before the archive's start date holds no newer messages.
        if (since !== undefined && Date.parse(item.thread_metadata.archive_timestamp) < Date.parse(since)) { older = true; continue; }
        add(item);
      }
      // Public and moderator listings run newest archive first, so the rest are older still.
      if (!page.has_more || (older && !archive.startsWith('users/'))) return;
      const last = page.threads.at(-1);
      const next = archive.startsWith('users/') ? last?.id : last?.thread_metadata.archive_timestamp;
      if (next === undefined || next === before) throw new Error('Invalid archived Discord thread page');
      before = next;
    }
  }

  async botChannels(signal?: AbortSignal): Promise<ReadonlyMap<string, string>> {
    return (await this.guildSnapshot(signal)).botChannels;
  }

  /** A service's channels: everything archived for a full-access service, otherwise the category/public scope. */
  async serviceChannels(name?: string): Promise<ReadonlyMap<string, string>> {
    const snapshot = await this.guildSnapshot();
    if (name !== undefined && this.scope.fullServices?.has(name)) return snapshot.botChannels;
    if (name === undefined || !this.scope.noPrivateServices?.has(name)) return snapshot.serviceChannels;
    return new Map([...snapshot.serviceChannels].filter(([id]) => (snapshot.info.get(id)?.audience ?? 'private') !== 'private'));
  }

  /** Names, parents, categories, audiences and newest message IDs of every archived channel and thread. */
  async channelInfo(signal?: AbortSignal): Promise<ReadonlyMap<string, ChannelInfo>> {
    return (await this.guildSnapshot(signal)).info;
  }

  async categoryNames(): Promise<ReadonlyMap<string, string>> {
    return (await this.guildSnapshot()).categories;
  }

  async memberChannels(subject: string): Promise<ReadonlyMap<string, string>> {
    const snapshot = await this.guildSnapshot();
    const existing = this.visible.get(subject);
    if (existing?.snapshot === snapshot && this.clock() < existing.until) return existing.channels;
    const allowed = this.get(`/guilds/${this.guildId}/members/${subject}`, member).then(async data => {
      const readable = readableChannels(this.guildId, snapshot, subject, data);
      const result = new Map<string, string>();
      for (const [id, name] of snapshot.botChannels) if (readable.has(id)) result.set(id, name);
      for (const item of snapshot.threads.values()) {
        const access = readable.get(item.parent_id);
        if (access === undefined) continue;
        if (item.type !== 12 || (access & MANAGE_THREADS) !== 0n || await this.isThreadMember(item.id, subject)) {
          result.set(item.id, item.name);
        }
      }
      return result;
    }).catch(error => {
      this.visible.delete(subject);
      if (error instanceof DiscordRestError && error.status === 404) return new Map<string, string>();
      throw error;
    });
    this.visible.delete(subject);
    if (this.visible.size >= 512) this.visible.delete(this.visible.keys().next().value!);
    this.visible.set(subject, { snapshot, until: this.clock() + PERMISSION_TTL, channels: allowed });
    return allowed;
  }

  private async isThreadMember(threadId: string, subject: string): Promise<boolean> {
    try {
      const membership = await this.get(`/channels/${threadId}/thread-members/${subject}`, threadMember);
      return membership.id === threadId && membership.user_id === subject;
    } catch (error) {
      if (error instanceof DiscordRestError && (error.status === 403 || error.status === 404)) return false;
      throw error;
    }
  }

  async messages(channel: string, before: bigint | undefined, signal: AbortSignal): Promise<DiscordMessage[]> {
    const cursor = before === undefined ? '' : `&before=${before}`;
    return this.get(`/channels/${channel}/messages?limit=100${cursor}`, messages, signal);
  }
}
