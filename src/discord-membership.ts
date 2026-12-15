import { z } from 'zod';
import type { AuthConfig } from './auth-types.js';

export const DISCORD_API = 'https://discord.com/api/v10';
export const DiscordMember = z.object({
  roles: z.array(z.string().regex(/^\d+$/)), pending: z.boolean().optional(),
  nick: z.string().nullish(),
  user: z.object({ id: z.string(), username: z.string(), global_name: z.string().nullish() }).optional(),
});

/** Mars 2027 (Discord role ID) or any role mapped to "organizer". */
export const DEFAULT_REQUIRED_ROLES: readonly string[] = ['1530672526420738129', 'organizer'];

/**
 * Mars MCP access is for the current cohort. A member qualifies when they hold one of
 * config.requiredRoles, each given either as a raw Discord role ID or as a community role
 * name from DISCORD_ROLE_MAP. The implicit "member" role never qualifies on its own.
 */
export function hasRequiredRole(config: Pick<AuthConfig, 'roleMap' | 'requiredRoles'>, discordRoles: readonly string[]): boolean {
  const required = config.requiredRoles?.length ? config.requiredRoles : DEFAULT_REQUIRED_ROLES;
  const community = communityRoles(config.roleMap, [...discordRoles]);
  return required.some(role => /^\d+$/.test(role) ? discordRoles.includes(role)
    : role !== 'member' && role !== 'public' && community.includes(role));
}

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
