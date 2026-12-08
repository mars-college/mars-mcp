import { z } from 'zod';
import type { AuthConfig } from './auth-types.js';

export const DISCORD_API = 'https://discord.com/api/v10';
export const DiscordMember = z.object({ roles: z.array(z.string().regex(/^\d+$/)), pending: z.boolean().optional() });

export function communityRoles(roleMap: AuthConfig['roleMap'], roles: string[]): string[] {
  const mapped = new Set(['member']);
  for (const role of roles) if (Object.hasOwn(roleMap, role)) mapped.add(roleMap[role]!);
  return [...mapped].sort();
}

export async function fetchGuildMember(fetchDiscord: typeof fetch, config: AuthConfig, subject: string) {
  const token = config.discordBotToken;
  if (!token) throw new Error('Missing Discord bot token');
  const response = await fetchDiscord(`${DISCORD_API}/guilds/${encodeURIComponent(config.discordGuildId)}/members/${encodeURIComponent(subject)}`, {
    headers: { Authorization: `Bot ${token}`, 'User-Agent': 'DiscordBot (https://github.com/mars-college/mars-mcp, 0.1.0)' },
    redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 404) return null;
    throw new Error('Discord membership lookup failed');
  }
  const member = DiscordMember.parse(await response.json());
  return member.pending ? null : member;
}
