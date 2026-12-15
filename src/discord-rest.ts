import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';

export const DiscordId = z.string().regex(/^[1-9]\d{0,19}$/).pipe(z.string().refine(id => BigInt(id) < (1n << 64n)));
const permissions = z.string().regex(/^\d+$/).transform(BigInt);
const roles = z.array(z.object({ id: DiscordId, permissions }));
const channels = z.array(z.object({ id: DiscordId, name: z.string(), type: z.number(), parent_id: DiscordId.nullish(),
  permission_overwrites: z.array(z.object({ id: DiscordId, type: z.union([z.literal(0), z.literal(1)]), allow: permissions, deny: permissions })).optional(),
}));
const thread = z.object({ id: DiscordId, name: z.string(), type: z.union([z.literal(10), z.literal(11), z.literal(12)]),
  parent_id: DiscordId, thread_metadata: z.object({ archive_timestamp: z.string().datetime({ offset: true }) }),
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
}

interface GuildSnapshot {
  owner: string;
  roles: Map<string, bigint>;
  channels: Channel[];
  botChannels: ReadonlyMap<string, string>;
  serviceChannels: ReadonlyMap<string, string>;
  threads: ReadonlyMap<string, Thread>;
  until: number;
}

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
  private readonly visible = new Map<string, { snapshot: GuildSnapshot; until: number; channels: Promise<ReadonlyMap<string, string>> }>();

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
      const { includedCategories, excluded, publicChannels } = this.scope;
      const data = { owner: details.owner_id, roles: new Map(guildRoles.map(role => [role.id, role.permissions])),
        channels: guildChannels.filter(channel => (MESSAGE_TYPES.has(channel.type) || THREAD_PARENT_TYPES.has(channel.type))
          && channel.permission_overwrites !== undefined && !excluded.has(channel.id)
          && (includedCategories === undefined || (channel.parent_id != null && includedCategories.has(channel.parent_id)))) };
      if (!data.roles.has(this.guildId)) throw new Error('Discord guild is missing its everyone role');
      const bot = await this.get(`${base}/members/${id}`, member, signal);
      const readable = readableChannels(this.guildId, data, id, bot);
      const botChannels = new Map<string, string>();
      const serviceChannels = new Map<string, string>();
      for (const channel of data.channels) {
        if (!readable.has(channel.id) || !MESSAGE_TYPES.has(channel.type)) continue;
        botChannels.set(channel.id, channel.name);
        if (includedCategories !== undefined || publicChannels.has(channel.id)) serviceChannels.set(channel.id, channel.name);
      }
      const threads = includedCategories !== undefined && readable.size
        ? await this.guildThreads(base, data.channels.filter(channel => THREAD_PARENT_TYPES.has(channel.type)), readable, signal) : new Map<string, Thread>();
      for (const item of threads.values()) {
        botChannels.set(item.id, item.name);
        serviceChannels.set(item.id, item.name);
      }
      return this.snapshot = { ...data, botChannels, serviceChannels, threads, until: this.clock() + PERMISSION_TTL };
    })().finally(() => { this.loading = undefined; });
  }

  private async guildThreads(base: string, parents: readonly Channel[], readable: ReadonlyMap<string, bigint>, signal?: AbortSignal) {
    const result = new Map<string, Thread>();
    const add = (item: Thread) => {
      if (readable.has(item.parent_id) && !this.scope.excluded.has(item.id)) result.set(item.id, item);
    };
    for (const item of (await this.get(`${base}/threads/active`, activeThreads, signal)).threads) add(item);
    for (const parent of parents) {
      const access = readable.get(parent.id);
      if (access === undefined) continue;
      await this.archived(parent.id, 'threads/archived/public', add, signal);
      if (parent.type === 0) {
        const archive = (access & MANAGE_THREADS) !== 0n ? 'threads/archived/private' : 'users/@me/threads/archived/private';
        await this.archived(parent.id, archive, add, signal);
      }
    }
    return result;
  }

  private async archived(parent: string, archive: string, add: (item: Thread) => void, signal?: AbortSignal) {
    let before: string | undefined;
    for (;;) {
      const params = new URLSearchParams({ limit: '100' });
      if (before !== undefined) params.set('before', before);
      const page = await this.get(`/channels/${parent}/${archive}?${params}`, archivedThreads, signal);
      for (const item of page.threads) if (item.parent_id === parent) add(item);
      if (!page.has_more) return;
      const last = page.threads.at(-1);
      const next = archive.startsWith('users/') ? last?.id : last?.thread_metadata.archive_timestamp;
      if (next === undefined || next === before) throw new Error('Invalid archived Discord thread page');
      before = next;
    }
  }

  async botChannels(signal?: AbortSignal): Promise<ReadonlyMap<string, string>> {
    return (await this.guildSnapshot(signal)).botChannels;
  }

  async serviceChannels(): Promise<ReadonlyMap<string, string>> {
    return (await this.guildSnapshot()).serviceChannels;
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
