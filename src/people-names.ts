import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { z } from 'zod';

const CACHE_MS = 10 * 60_000;
const TIMEOUT_MS = 4_000;
// Source entries and lookup requests must share exactly the same normalization.
const normalizeDiscord = (value: string) => value.trim().replace(/^@/, '').toLowerCase();

export interface PeopleNames {
  permits(principal: AuthInfo): boolean;
  lookup(discord: string): Promise<string | null>;
}

export function createPeopleNames(env: NodeJS.ProcessEnv, now = Date.now): PeopleNames {
  const url = env.MARS_PEOPLE_NAMES_URL?.trim();
  const roles = new Set((env.MARS_PEOPLE_NAMES_ROLES ?? 'mars-2027,organizer').split(',').map(role => role.trim()).filter(Boolean));
  let cache: Map<string, string> | undefined;
  let expires = 0;
  let pending: Promise<Map<string, string> | undefined> | undefined;

  async function load(): Promise<Map<string, string> | undefined> {
    if (!url) return;
    try {
      // Apps Script ContentService redirects to the response body on googleusercontent.com.
      const response = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!response.ok) return;
      const data: unknown = await response.json();
      if (!data || typeof data !== 'object' || !('people' in data) || !Array.isArray(data.people)) return;
      const names = new Map<string, string>();
      for (const entry of data.people) {
        if (typeof entry?.discord !== 'string' || typeof entry.name !== 'string') continue;
        const discord = normalizeDiscord(entry.discord);
        const name = entry.name.trim();
        if (discord && name) names.set(discord, name);
      }
      cache = names;
      expires = now() + CACHE_MS;
      return names;
    } catch {
      // Fetch errors can include the URL, which holds the source credential.
      return;
    }
  }

  return {
    permits(principal: AuthInfo) {
      const grants: unknown = principal.extra?.roles;
      return Array.isArray(grants) && grants.some(role => typeof role === 'string' && roles.has(role));
    },
    async lookup(discord: string): Promise<string | null> {
      if (!url) return null;
      const username = normalizeDiscord(discord);
      if (!username) return null;
      if (cache && now() < expires) return cache.get(username) ?? null;
      cache = undefined;
      pending ??= load().finally(() => { pending = undefined; });
      return (await pending)?.get(username) ?? null;
    },
  };
}

export function registerPeopleNames(server: McpServer, principal: AuthInfo, source: PeopleNames) {
  if (!source.permits(principal)) return;
  server.registerTool('people_preferred_name', {
    description: 'Look up a preferred name by exact Discord username, not by Discord display name. Returns null if no match is available.',
    inputSchema: { discord: z.string().trim().min(1).max(32 + 1) },
  }, async ({ discord }) => {
    const data = { name: await source.lookup(discord) };
    return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
  });
}
