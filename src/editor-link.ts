import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { DISCORD_API } from './discord-membership.js';
import { DiscordId } from './discord-rest.js';

export const editorSettings = z.strictObject({
  origin: z.url({ protocol: /^https?$/ }).refine(value => new URL(value).origin === value),
  botId: DiscordId,
});
export const prepareTool = 'cable__prepare_editor_playlist';
export const mintTool = 'cuelight__create_editor_link';
export const editorTool: Tool = {
  name: 'cable__editor_link',
  description: 'Send the requester a private 12-hour playlist editor sign-in by Discord DM. Converts a media-only channel to a playlist first. Returns delivery status only.',
  inputSchema: { type: 'object', properties: { channelId: { type: 'string', format: 'uuid' } },
    required: ['channelId'], additionalProperties: false },
};

const input = z.strictObject({ channelId: z.uuid() });
const prepared = z.object({ playlistIds: z.array(z.uuid()).min(1) });
const minted = z.object({ url: z.string(), expiresAt: z.iso.datetime({ offset: true }), tokenId: z.uuid() });
const bot = z.object({ id: DiscordId, bot: z.literal(true) });
const dm = z.object({ id: DiscordId, type: z.literal(1), recipients: z.tuple([z.object({ id: DiscordId })]) });
const message = z.object({ id: DiscordId, channel_id: DiscordId, author: bot, flags: z.int() });
const suppressEmbeds = 1 << 2;

function productData(result: CallToolResult): unknown {
  if (result.isError) throw new Error();
  if (result.structuredContent) return result.structuredContent;
  if (result.content[0]?.type !== 'text') throw new Error();
  return JSON.parse(result.content[0].text);
}

export async function deliverEditorLink(settings: z.output<typeof editorSettings>, token: string,
  discord: typeof fetch, signal: AbortSignal, sub: string, args: Record<string, unknown>,
  prepare: (args: { channelId: string }) => Promise<CallToolResult>,
  mint: (args: { playlistId: string }) => Promise<CallToolResult>): Promise<CallToolResult> {
  async function request(path: string, body?: object) {
    const response = await discord(DISCORD_API + path, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json',
        'User-Agent': 'DiscordBot (https://github.com/mars-college/mars-mcp, 0.1.0)' },
      body: body && JSON.stringify(body),
    });
    if (!response.ok) { await response.body?.cancel(); throw new Error(); }
    return response.json();
  }

  // Never propagate a product result, a Discord response (which echoes the
  // message), or an exception from this boundary into MCP or its logs.
  let delivered = false;
  try {
    const channel = input.parse(args);
    if (bot.parse(await request('/users/@me')).id !== settings.botId) throw new Error();
    const chat = dm.parse(await request('/users/@me/channels', { recipient_id: sub }));
    if (chat.recipients[0].id !== sub) throw new Error();

    const playlistId = prepared.parse(productData(await prepare(channel))).playlistIds[0]!;
    const { url, expiresAt } = minted.parse(productData(await mint({ playlistId })));
    const prefix = `${settings.origin}/control/library/playlists/${playlistId}#token=cuelight_editor_`;
    const remaining = Date.parse(expiresAt) - Date.now();
    if (!(remaining > 0 && remaining <= 12 * 3600_000) || !url.startsWith(prefix) ||
        !/^[\w-]{43}$/.test(url.slice(prefix.length))) throw new Error();

    const sent = message.parse(await request(`/channels/${chat.id}/messages`, {
      content: `Edit your playlist on Mars Wi-Fi. This sign-in expires in 12 hours. Keep it private.\n<${url}>`,
      flags: suppressEmbeds, allowed_mentions: { parse: [] },
    }));
    delivered = sent.channel_id === chat.id && sent.author.id === settings.botId && (sent.flags & suppressEmbeds) !== 0;
  } catch { /* A failed or unconfirmed send has no public fallback. */ }
  const receipt = { delivered };
  return { isError: !delivered, content: [{ type: 'text', text: JSON.stringify(receipt) }], structuredContent: receipt };
}
