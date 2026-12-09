import { randomUUID } from 'node:crypto';
import { extname, normalize } from 'node:path/posix';
import MarkdownIt from 'markdown-it';
import { z } from 'zod';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { hash, type AuthStore } from './auth-store.js';
import { isServicePrincipal, type AuthConfig } from './auth-types.js';
import { DISCORD_API, communityRoles, fetchGuildMember } from './discord-membership.js';
import { DiscordId } from './discord-rest.js';
import { docsLink, docsPublishDrive, DriveId, PublishError } from './docs-publish-drive.js';
import { parseSharedCsv } from './shared-files.js';

const MAX_BYTES = 64 * 1024;
const MAX_BATCH_BYTES = 256 * 1024;
const MAX_BATCH_FILES = 8;
const CONFIRMATION_AGE_MS = 15 * 60 * 1000;
const nameSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,79}\.(md|csv)$/);
const input = z.object({
  files: z.array(z.object({ name: nameSchema, text: z.string().min(1).max(MAX_BYTES) }).strict()).min(1).max(MAX_BATCH_FILES),
  discord_message_id: DiscordId.optional().describe('Current human organizer message in the configured Chiba thread. The message must include a line: publish: name.md, name.csv'),
}).strict();
const discordMessage = z.object({ id: DiscordId, channel_id: DiscordId, timestamp: z.string().datetime({ offset: true }),
  webhook_id: DiscordId.optional(), author: z.object({ id: DiscordId, bot: z.boolean().optional() }), content: z.string() });
const markdown = new MarkdownIt({ html: false });
markdown.renderer.rules.image = (tokens, i) => markdown.utils.escapeHtml(tokens[i]!.content);

type Input = z.infer<typeof input>;
interface DocsPublisher {
  write(data: Input, principal: string, chiba: boolean): Promise<{ files: { name: string; id: string; webViewLink: string }[] }>;
  chiba: boolean;
}

function prepareMarkdown(source: string, text: string, hasTarget: (name: string) => boolean) {
  const tokens = markdown.parse(text, {});
  const links: { token: NonNullable<typeof tokens[number]['children']>[number]; name: string }[] = [];
  for (const { children } of tokens) {
    if (!children) continue;
    for (const [i, token] of children.entries()) {
      if (token.type !== 'link_open') continue;
      const href = token.attrGet('href')!;
      if (/^(?:[a-z][a-z\d+.-]*:|\/)/i.test(href)) continue;
      const end = href.search(/[?#]/);
      const path = decodeURIComponent(end === -1 ? href : href.slice(0, end));
      if (normalize(path).startsWith('../research/')) {
        const close = children.findIndex((other, j) => j > i && other.type === 'link_close');
        token.type = children[close]!.type = 'text';
      } else if (/^\.(md|csv)$/i.test(extname(path))) {
        const name = normalize(path);
        if (!hasTarget(name)) throw new PublishError(`${source} links to ${name}, which is not being published and is not in the registry.`);
        if (end !== -1) throw new PublishError(`${source} links to a local query or anchor. Link to the whole published document instead.`);
        links.push({ token, name });
      }
    }
  }
  return (getLink: (name: string) => string) => {
    for (const { token, name } of links) token.attrSet('href', getLink(name));
    return `<!doctype html><html><head><meta charset="utf-8"></head><body>${markdown.renderer.render(tokens, markdown.options, {})}</body></html>`;
  };
}

function validateCsv(name: string, text: string) {
  let rows: string[][];
  try { rows = parseSharedCsv(text); }
  catch (error) { throw new PublishError(`${name}: ${(error as Error).message}`); }
  for (const row of rows) {
    for (const raw of row) {
      const cell = raw.trim();
      if (/^[=+@-]/.test(cell) && !/^[+-](?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i.test(cell)) {
        throw new PublishError(`${name} contains a formula-like cell. Use plain text or numbers.`);
      }
    }
  }
}

export function createDocsPublisher(options: { folder?: string; key?: string; discordChannel?: string;
  fetchGoogle?: typeof fetch; fetchDiscord?: typeof fetch }, config: AuthConfig, state: AuthStore): DocsPublisher | undefined {
  if (!options.folder) return undefined;
  const folder = DriveId.parse(options.folder);
  const channel = options.discordChannel ? DiscordId.parse(options.discordChannel) : undefined;
  if (channel && (!config.discordBotToken || !config.discordGuildId)) throw new Error('Discord bot and guild are required for Chiba publishing');
  const drive = docsPublishDrive(folder, options.key, options.fetchGoogle);
  const store = state.docsPublishStore();
  const discord = options.fetchDiscord ?? fetch;
  let publishing = false;

  async function confirmedAuthor(messageId: string, names: Set<string>): Promise<string> {
    const reject = () => new PublishError('Chiba needs a recent Discord confirmation from an organizer naming all files on a publish: line.');
    let message: z.infer<typeof discordMessage>;
    try {
      const response = await discord(`${DISCORD_API}/channels/${channel}/messages/${messageId}`, {
        headers: { Authorization: `Bot ${config.discordBotToken}`, 'User-Agent': 'DiscordBot (https://github.com/mars-college/mars-mcp, 0.1.0)' },
        redirect: 'error', signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) { void response.body?.cancel().catch(() => {}); throw reject(); }
      message = discordMessage.parse(await response.json());
    } catch { throw reject(); }
    const age = Date.now() - Date.parse(message.timestamp);
    const confirmation = message.content.split('\n').some(line => {
      if (!line.startsWith('publish: ')) return false;
      const approved = line.slice('publish: '.length).split(',').map(name => name.trim());
      return approved.length === names.size && new Set(approved).size === names.size && approved.every(name => names.has(name));
    });
    if (message.id !== messageId || message.channel_id !== channel || message.author.bot || message.webhook_id ||
      age < 0 || age > CONFIRMATION_AGE_MS || !confirmation) throw reject();
    const member = await fetchGuildMember(discord, config, message.author.id).catch(() => null);
    if (!member || !communityRoles(config.roleMap, member.roles).includes('organizer')) throw reject();
    return message.author.id;
  }

  async function write(data: Input, principal: string, chiba: boolean) {
    if (publishing) throw new PublishError('Another Drive publication is in progress.');
    publishing = true;
    try {
      const names = new Set<string>();
      let totalBytes = 0;
      for (const file of data.files) {
        const bytes = Buffer.byteLength(file.text);
        if (!file.text.trim() || bytes > MAX_BYTES) throw new PublishError(`${file.name} must contain 1–64 KiB of nonblank text.`);
        if (names.has(file.name)) throw new PublishError(`${file.name} is listed more than once.`);
        names.add(file.name);
        totalBytes += bytes;
      }
      if (totalBytes > MAX_BATCH_BYTES) throw new PublishError('A publication can contain at most 256 KiB of source text.');
      if (chiba !== Boolean(data.discord_message_id)) throw new PublishError(chiba ?
        'Chiba must supply the current Discord confirmation message ID.' : 'Do not supply a Discord message ID for direct organizer calls.');
      const actor = data.discord_message_id ? await confirmedAuthor(data.discord_message_id, names) : principal.split('@').at(-1)!;
      const entries = new Map(data.files.map(({ name }) => [name, store.get(folder, name)]));
      const linked = new Map<string, string>();
      const plan = data.files.map(({ name, text }) => {
        const entry = entries.get(name);
        if (chiba && entry && entry.owner !== actor) throw new PublishError(`${name} belongs to another organizer.`);
        if (name.endsWith('.csv')) {
          validateCsv(name, text);
          return { name, text };
        }
        const render = prepareMarkdown(name, text, target => {
          if (names.has(target)) return true;
          const saved = store.get(folder, target);
          if (!saved?.shared || !saved.id) return false;
          linked.set(target, docsLink(target, saved.id));
          return true;
        });
        return { name, text, render };
      });
      const facts: { name: string; sha256: string; id?: string }[] = plan.map(({ name, text }) => ({ name, sha256: hash(text) }));
      if (data.discord_message_id) {
        const previous = store.confirmation(folder, channel!, data.discord_message_id);
        if (previous && (previous.status === 'completed' || previous.files !== JSON.stringify(facts))) {
          throw new PublishError('This Discord confirmation was already used. Ask for a new confirmation.');
        }
      }
      const audit = (status: 'started' | 'completed' | 'failed') => store.audit(folder, principal, actor,
        chiba ? channel! : null, data.discord_message_id ?? null, status, facts);
      audit('started');
      try {
        const driveId = await drive.verifyFolder();
        const ready: { name: string; id: string; marker: string; shared: boolean; access: 'none' | 'reader' }[] = [];
        // Check all existing files before allocating anything new; only these exact IDs may be updated.
        for (const [name, entry] of entries) {
          if (!entry) continue;
          const id = entry.id ?? await drive.recover(driveId, name, entry.marker);
          if (entry.id) await drive.verifyFile(driveId, name, entry.marker, id);
          else store.identify(folder, name, id);
          const access = await drive.publicAccess(id);
          if (access === 'broader' || (entry.shared && access !== 'reader')) {
            throw new PublishError(`${name} does not have the expected view-by-link permission. Fix its sharing in Drive before updating.`);
          }
          ready.push({ name, id, marker: entry.marker, shared: Boolean(entry.shared), access });
        }
        for (const [name, entry] of entries) {
          if (entry) continue;
          const marker = randomUUID();
          store.reserve(folder, name, marker, actor);
          const id = await drive.create(driveId, name, marker);
          store.identify(folder, name, id);
          ready.push({ name, id, marker, shared: false, access: 'none' });
        }
        const allocated = new Map(ready.map(file => [file.name, file]));
        const result = [];
        for (const [i, { name, text, render }] of plan.entries()) {
          const { id, marker } = allocated.get(name)!;
          facts[i]!.id = id;
          const webViewLink = docsLink(name, id);
          const payload = render ? render(target => {
            const related = allocated.get(target);
            return related ? docsLink(target, related.id) : linked.get(target)!;
          }) : text;
          await drive.upload(driveId, name, marker, id, payload);
          result.push({ name, id, webViewLink });
        }
        for (const { name, id, shared, access } of ready) {
          if (shared) continue;
          if (access === 'none') await drive.share(id);
          store.markShared(folder, name);
        }
        audit('completed');
        return { files: result };
      } catch (error) {
        audit('failed');
        throw error;
      }
    } finally { publishing = false; }
  }

  return { write, chiba: Boolean(channel) };
}

export function registerDocsPublisher(server: McpServer, auth: AuthInfo, publisher: DocsPublisher | undefined) {
  if (!publisher) return;
  const { subject, roles, ownerId } = auth.extra ?? {};
  if (typeof subject !== 'string') return;
  const chiba = publisher.chiba && subject === 'service:openclaw';
  const organizer = !isServicePrincipal(auth) && Array.isArray(roles) && roles.includes('organizer') &&
    (DiscordId.safeParse(subject).success || (subject.startsWith('agent:') && DiscordId.safeParse(ownerId).success));
  if (!chiba && !organizer) return;
  server.registerTool('docs_publish', {
    description: 'Publish approved Markdown and CSV as Google Docs and Sheets. Anyone who has the resulting links can view the files. Reuse the same names to replace the contents without changing links.',
    inputSchema: input,
  }, async args => {
    try {
      const result = await publisher.write(args, subject, chiba);
      return { content: [{ type: 'text', text: result.files.map(file => `${file.name}: ${file.webViewLink}`).join('\n') }], structuredContent: result };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: error instanceof PublishError ? error.message : 'Document publishing failed.' }] };
    }
  });
}
