import { extname, normalize } from 'node:path/posix';
import MarkdownIt from 'markdown-it';
import { z } from 'zod';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { hash, type AuthStore } from './auth-store.js';
import { isReadOnly, isServicePrincipal } from './auth-types.js';
import type { WriteActor } from './drive-audit.js';
import { DiscordId } from './discord-rest.js';
import { driveFolder, DriveId, MAX_DRIVE_TEXT_BYTES, PublishError, type FolderFile } from './drive-folder.js';
import { parseSharedCsv } from './shared-files.js';

const nameSchema = z.string().min(1).refine(name => name.trim().length > 0 && Buffer.byteLength(name) <= 32 * 1024 &&
  !name.includes('\0'), 'Use a nonblank Drive title of at most 32 KiB.');
const writeSchema = z.object({
  name: nameSchema,
  text: z.string().min(1).max(MAX_DRIVE_TEXT_BYTES),
  kind: z.enum(['doc', 'sheet']).optional(),
}).strict();
const markdown = new MarkdownIt({ html: false });
markdown.renderer.rules.image = (tokens, i) => markdown.utils.escapeHtml(tokens[i]!.content);

type WriteInput = z.infer<typeof writeSchema>;
interface DriveTools {
  list(): Promise<{ files: FolderFile[] }>;
  read(name: string): Promise<FolderFile & { mimeType: string; text: string }>;
  write(input: WriteInput, actor: WriteActor): Promise<FolderFile>;
}

function renderMarkdown(source: string, text: string, files: FolderFile[]) {
  const tokens = markdown.parse(text, {});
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
        if (end !== -1) throw new PublishError(`${source} links to a local query or anchor. Link to the whole published document instead.`);
        const kind = /\.csv$/i.test(name) ? 'sheet' : 'doc';
        const target = named(files, name) ?? named(files, name.slice(0, name.lastIndexOf('.')));
        if (!target || target.kind !== kind) throw new PublishError(`${source} links to ${name}, which is not in the Published folder.`);
        token.attrSet('href', target.link);
      }
    }
  }
  return `<!doctype html><html><head><meta charset="utf-8"></head><body>${markdown.renderer.render(tokens, markdown.options, {})}</body></html>`;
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

function named(files: FolderFile[], name: string) {
  let found: FolderFile | undefined;
  for (const file of files) {
    if (file.name !== name) continue;
    if (found) throw new PublishError(`More than one file is named ${name}. Rename them in Drive first.`);
    found = file;
  }
  return found;
}

export function createDriveTools(options: { folder?: string; key?: string; fetchGoogle?: typeof fetch }, state: AuthStore): DriveTools | undefined {
  if (!options.folder) return undefined;
  const folder = DriveId.parse(options.folder);
  const drive = driveFolder(folder, options.key, options.fetchGoogle);
  const store = state.driveAudit();
  let writing = false;
  return {
    async list() {
      return { files: await drive.list(await drive.verifyFolder()) };
    },
    async read(name: string) {
      const driveId = await drive.verifyFolder();
      const file = named(await drive.list(driveId), name);
      if (!file) throw new PublishError(`No file named ${name} in Published.`);
      if (file.kind === 'other') throw new PublishError(`${name} is not a Google Doc or Sheet.`);
      return drive.read(driveId, name, file.kind, file.id);
    },
    async write({ name, text, kind }: WriteInput, actor: WriteActor) {
      if (!text.trim() || Buffer.byteLength(text) > MAX_DRIVE_TEXT_BYTES) {
        throw new PublishError(`${name} must contain 1–64 KiB of nonblank text.`);
      }
      if (writing) throw new PublishError('Another Drive write is in progress.');
      writing = true;
      const fact: { name: string; sha256: string; id?: string } = { name, sha256: hash(text) };
      const audit = (status: 'started' | 'completed' | 'failed') => store.audit(folder, actor, status, fact);
      try {
        audit('started');
        const driveId = await drive.verifyFolder(true);
        const files = await drive.list(driveId);
        const existing = named(files, name);
        fact.id = existing?.id;
        if (existing?.kind === 'other' || (existing && kind && existing.kind !== kind)) {
          throw new PublishError(`${name} already exists with a different file type.`);
        }
        const format = kind ?? existing?.kind ?? (/\.csv$/i.test(name) ? 'sheet' : 'doc');
        if (format === 'sheet') validateCsv(name, text);
        const payload = format === 'doc' ? renderMarkdown(name, text, files) : text;
        const file = await drive.upload(driveId, name, format, payload, existing?.id);
        fact.id = file.id;
        await drive.share(driveId, name, format, file.id);
        audit('completed');
        return file;
      } catch (error) {
        audit('failed');
        throw error;
      } finally { writing = false; }
    },
  };
}

async function toolResult<T extends Record<string, unknown>>(work: () => Promise<T>, display: (result: T) => string) {
  try {
    const result = await work();
    return { content: [{ type: 'text' as const, text: display(result) }], structuredContent: result };
  } catch (error) {
    return { isError: true, content: [{ type: 'text' as const, text: error instanceof PublishError ? error.message : 'Drive request failed.' }] };
  }
}

export function registerDriveTools(server: McpServer, auth: AuthInfo, tools: DriveTools | undefined) {
  if (!tools) return;
  const { subject, roles, ownerId } = auth.extra ?? {};
  if (typeof subject !== 'string') return;
  const chiba = subject === 'service:openclaw';
  const organizer = !isServicePrincipal(auth) && Array.isArray(roles) && roles.includes('organizer') &&
    (DiscordId.safeParse(subject).success || (subject.startsWith('agent:') && DiscordId.safeParse(ownerId).success));
  // A read-only service holding "drive-reader" (saturn-agent) may list and read, never write.
  const reader = isReadOnly(auth) && Array.isArray(roles) && roles.includes('drive-reader');
  if (!chiba && !organizer && !reader) return;
  server.registerTool('drive_list', {
    description: 'List the files in the Published Drive folder. Use the exact titles shown with drive_read and drive_write.',
    inputSchema: z.object({}).strict(),
  }, () => toolResult(tools.list, JSON.stringify));
  server.registerTool('drive_read', {
    description: 'Read a file by its exact title in Published. Docs return Markdown; Sheets return the first tab as CSV. '
      + 'Example: {"name":"Kitchen rota"}',
    inputSchema: z.object({ name: nameSchema }).strict(),
  }, ({ name }) => toolResult(() => tools.read(name), result => result.text));
  if (reader && !chiba && !organizer) return;
  server.registerTool('drive_write', {
    description: 'Create or replace a Doc or Sheet by its exact title in Published. Replacing keeps its link; anyone with the link can view it. Use Markdown for Docs and CSV for Sheets. For new files, .csv defaults to Sheet; otherwise the default is Doc.',
    inputSchema: writeSchema,
  }, (args, request) => {
    // Optional, unverified client context. The authenticated subject remains the audit actor.
    const context = z.object({ channel: DiscordId.optional(), message: DiscordId.optional() })
      .safeParse(request._meta?.['mars.college/discord']);
    return toolResult(() => tools.write(args, { principal: subject,
      discordActor: DiscordId.safeParse(ownerId).data ?? DiscordId.safeParse(subject).data ?? subject,
      channel: context.data?.channel ?? null, message: context.data?.message ?? null }), result => result.link);
  });
}
