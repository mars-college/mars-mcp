import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';

export const DiscordId = z.string().regex(/^[1-9]\d{0,19}$/).refine(id => BigInt(id) < (1n << 64n));
const permissions = z.string().regex(/^\d+$/).transform(BigInt);
const roles = z.array(z.object({ id: DiscordId, permissions }));
const channels = z.array(z.object({ id: DiscordId, name: z.string(), type: z.number(),
  permission_overwrites: z.array(z.object({ id: DiscordId, type: z.union([z.literal(0), z.literal(1)]), allow: permissions, deny: permissions })).optional(),
}));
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
type Member = z.output<typeof member>;
export type DiscordMessage = z.output<typeof messages>[number];
const ADMINISTRATOR = 1n << 3n;
const READ_ARCHIVE = (1n << 10n) | (1n << 16n); // View Channel + Read Message History
const PERMISSION_TTL = 15_000;

interface GuildSnapshot {
  owner: string;
  roles: Map<string, bigint>;
  channels: Channel[];
  botChannels: ReadonlyMap<string, string>;
  until: number;
}

function readableChannels(guildId: string, snapshot: Pick<GuildSnapshot, 'owner' | 'roles' | 'channels'>,
  id: string, member: Member): Map<string, string> {
  const readable = new Map<string, string>();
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
    if (bypass || (access & READ_ARCHIVE) === READ_ARCHIVE) readable.set(channel.id, channel.name);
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

  constructor(private readonly guildId: string, private readonly token: string, private readonly excluded: ReadonlySet<string>,
    private readonly fetchRest = fetch, private readonly clock = Date.now) {}

  private async get<T>(path: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>, signal?: AbortSignal): Promise<T> {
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
      const data = { owner: details.owner_id, roles: new Map(guildRoles.map(role => [role.id, role.permissions])),
        channels: guildChannels.filter(channel => (channel.type === 0 || channel.type === 5)
          && channel.permission_overwrites !== undefined && !this.excluded.has(channel.id)) };
      if (!data.roles.has(this.guildId)) throw new Error('Discord guild is missing its everyone role');
      const bot = await this.get(`${base}/members/${id}`, member, signal);
      const botChannels = readableChannels(this.guildId, data, id, bot);
      return this.snapshot = { ...data, botChannels, until: this.clock() + PERMISSION_TTL };
    })().finally(() => { this.loading = undefined; });
  }

  async botChannels(signal?: AbortSignal): Promise<ReadonlyMap<string, string>> {
    return (await this.guildSnapshot(signal)).botChannels;
  }

  async memberChannels(subject: string): Promise<ReadonlyMap<string, string>> {
    const snapshot = await this.guildSnapshot();
    const existing = this.visible.get(subject);
    if (existing?.snapshot === snapshot && this.clock() < existing.until) return existing.channels;
    const allowed = this.get(`/guilds/${this.guildId}/members/${subject}`, member).then(data => {
      const result = readableChannels(this.guildId, snapshot, subject, data);
      for (const id of result.keys()) if (!snapshot.botChannels.has(id)) result.delete(id);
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

  async messages(channel: string, before: bigint | undefined, signal: AbortSignal): Promise<DiscordMessage[]> {
    const cursor = before === undefined ? '' : `&before=${before}`;
    return this.get(`/channels/${channel}/messages?limit=100${cursor}`, messages, signal);
  }
}
