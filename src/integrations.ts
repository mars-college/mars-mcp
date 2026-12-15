import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { maxAvatarBase64Length, type UploadAvatar } from './character-avatars.js';

export interface IntegrationOptions {
  gatewayUrl?: string;
  gatewayToken?: string;
  fetchIntegration?: typeof fetch;
}

export function integrationEnvironment(): IntegrationOptions {
  return { gatewayUrl: process.env.MARS_GATEWAY_URL, gatewayToken: process.env.MARS_GATEWAY_TOKEN };
}


export function registerIntegrationTools(server: McpServer, auth: AuthInfo, options: IntegrationOptions, uploadAvatar?: UploadAvatar): void {
  if (!Array.isArray(auth.extra?.roles) || !auth.extra.roles.includes('mars-2027')) return;
  const send = options.fetchIntegration ?? fetch;
  const result = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });
  const failure = (message: string) => ({ isError: true, content: [{ type: 'text' as const, text: message }] });
  async function request(path: string, method: string, body?: unknown) {
    const { gatewayUrl: base, gatewayToken: token } = options;
    if (!base || !token) throw new Error('Integration is not configured');
    const response = await send(`${base.replace(/\/$/, '')}${path}`, { method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error(`Upstream HTTP ${response.status}`);
    return response.status === 204 ? {} : await response.json();
  }
  const guarded = <T,>(fn: (args: T) => Promise<unknown>) => async (args: T) => {
    try { return result(await fn(args)); } catch (error) {
      return failure(error instanceof Error && /^(Upstream HTTP \d+|Integration is not configured)$/.test(error.message)
        ? error.message : 'Integration request failed');
    }
  };

  const subject = auth.extra?.subject;
  const actor = typeof subject === 'string' && /^\d+$/.test(subject) ? subject : undefined;
  const gateway = async (path: string, method = 'GET', body?: Record<string, unknown>) => {
    if (!actor) throw new Error('Discord user authentication required');
    return request(path, method, body && { ...body, actorDiscordId: actor });
  };
  const userOnly = <T,>(fn: (args: T) => Promise<unknown>) => async (args: T) => actor
    ? guarded(fn)(args) : failure('Discord user authentication required; service principals cannot manage characters');
  const id = z.string().min(1).max(200);
  const profile = { name: z.string().min(1).max(80), description: z.string().max(2000),
    avatarUrl: z.string().url().refine(value => new URL(value).protocol === 'https:', 'Use an HTTPS avatar URL') };
  if (uploadAvatar) server.registerTool('character_avatar_upload', {
    description: 'Host a public character avatar (PNG, JPEG or WebP, up to 1 MiB). Pass standard Base64 or a direct public HTTPS image URL. Use the returned avatarUrl when creating a character.',
    inputSchema: { imageBase64: z.string().max(maxAvatarBase64Length).optional(), imageUrl: z.string().url().max(4096).optional() },
  }, userOnly(uploadAvatar));
  server.registerTool('characters_list', { description: 'List community characters, including their role mentions.', inputSchema: {} }, userOnly(() => gateway('/v1/characters')));
  server.registerTool('character_create', { description: 'Create your external puppet character.', inputSchema: profile }, userOnly(args => gateway('/v1/characters', 'POST', args)));
  server.registerTool('character_update', { description: 'Update a character you own.', inputSchema: { id, name: profile.name.optional(), description: profile.description.optional(), avatarUrl: profile.avatarUrl } }, userOnly(({ id, ...args }) => gateway(`/v1/characters/${encodeURIComponent(id)}`, 'PATCH', args)));
  server.registerTool('character_delete', { description: 'Delete a character you own.', inputSchema: { id } }, userOnly(({ id }) => gateway(`/v1/characters/${encodeURIComponent(id)}`, 'DELETE', {})));
  server.registerTool('character_say', { description: 'Speak as a character you own in an allowed channel.', inputSchema: { id, channelId: z.string().regex(/^\d+$/), content: z.string().min(1).max(2000), replyToMessageId: z.string().regex(/^\d+$/).optional() } }, userOnly(({ id, ...args }) => gateway(`/v1/characters/${encodeURIComponent(id)}/messages`, 'POST', args)));
  server.registerTool('character_mentions', { description: 'Read mentions of a character you own.', inputSchema: { id, after: z.string().regex(/^\d+$/).optional() } }, userOnly(({ id, after }) => gateway(`/v1/characters/${encodeURIComponent(id)}/mentions?actorDiscordId=${actor}${after ? `&after=${after}` : ''}`)));
}
