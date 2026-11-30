import { z } from 'zod';
import type { AuthConfig } from './auth-types.js';

export const DISCORD_API = 'https://discord.com/api/v10';
export const DiscordMember = z.object({ roles: z.array(z.string().regex(/^\d+$/)), pending: z.boolean().optional() });

export function communityRoles(roleMap: AuthConfig['roleMap'], roles: string[]): string[] {
  const mapped = new Set(['member']);
  for (const role of roles) if (Object.hasOwn(roleMap, role)) mapped.add(roleMap[role]!);
  return [...mapped].sort();
}
