import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { publishPage, type pageSettings } from './generated-page.js';

// Only the Discord guard can mint this reference. No path, extension or
// directory from the caller is passed through to a filesystem operation.
const reference = /^generated:(chiba-[a-f0-9]{32}---[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.(jpg|jpeg|png|webp|mp4|webm|html|page)):(\d+:\d+:\d+)$/;
const input = z.strictObject({
  node: z.string().min(1).max(200), url: z.string().max(256),
  for_seconds: z.int().positive().optional(), until_time: z.iso.datetime({ offset: true }).optional(),
  until_end: z.literal(true).optional(),
}).refine(({ for_seconds, until_time, until_end }) => [for_seconds, until_time, until_end].filter(Boolean).length <= 1);
const node = z.object({
  id: z.uuid(), name: z.string(), desiredGeneration: z.int().nonnegative().optional(), choiceRevision: z.int().nonnegative(),
});
const nodes = z.object({ items: z.array(node), page: z.object({ nextCursor: z.string().nullish() }).optional() });
const upload = z.object({ id: z.uuid(), maxChunkBytes: z.int().positive() });
const appended = z.object({ uploadOffset: z.int().positive() });
const asset = z.object({ id: z.uuid(), artifact: z.object({ digest: z.string() }) });
const media = z.object({ id: z.uuid(), kind: z.literal('file') });

type Delegate = (op: string, args: Record<string, unknown>) => Promise<CallToolResult>;
type Invoke = (op: string, args: Record<string, unknown>) => Promise<unknown>;
const refused = (text: string): CallToolResult => ({ isError: true, content: [{ type: 'text', text }] });

function sniff(bytes: Buffer, ext: string) {
  switch (ext) {
    case 'jpg': case 'jpeg': return bytes.readUIntBE(0, 3) === 0xffd8ff && 'image/jpeg';
    case 'png': return bytes.readBigUInt64BE() === 0x89504e470d0a1a0an && 'image/png';
    case 'webp': return bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP' && 'image/webp';
    case 'mp4': return bytes.toString('latin1', 4, 8) === 'ftyp' && /^(isom|iso[2-9]|mp4[12]|avc1|M4V )$/.test(bytes.toString('latin1', 8, 12)) && 'video/mp4';
    case 'webm': return bytes.readUInt32BE() === 0x1a45dfa3 && bytes.subarray(0, 128).includes('webm') && 'video/webm';
  }
}

async function publish(root: string, file: string, ext: string, stamp: string, invoke: Invoke, pages?: z.infer<typeof pageSettings>) {
  const provenance = { entryPoint: 'chiba-generated', generationRef: file.slice(file.indexOf('---') + 3, file.lastIndexOf('.')) };
  if (ext === 'html' || ext === 'page') {
    if (!pages) throw new Error('Page publishing disabled');
    const url = await publishPage(root, file, stamp, pages);
    const web = z.object({ id: z.uuid(), kind: z.literal('web'), appAccess: z.literal(false), url: z.literal(url) });
    return web.parse(await invoke('create_media', { idempotencyKey: randomUUID(), body: {
      kind: 'web', title: 'Chiba page', url, appAccess: false, ...provenance,
    } }));
  }
  const video = ext === 'mp4' || ext === 'webm';
  const path = `${root}/tool-${video ? 'video' : 'image'}-generation`;
  // Pin the directory as well as the file. Reject a symlink anywhere in the
  // root and check the opened inode against the guard's signed snapshot.
  const dir = await open(path, constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const base = `/proc/self/fd/${dir.fd}`;
    if (await realpath(base) !== path) throw new Error('Unexpected generation root');
    const fd = await open(`${base}/${file}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      async function check() {
        const stat = await fd.stat({ bigint: true });
        if (!stat.isFile() || stat.nlink !== 1n || `${stat.dev}:${stat.ino}:${stat.ctimeNs}` !== stamp ||
            stat.size < 12n || stat.size > (video ? 128n : 20n) * 1024n * 1024n) throw new Error('Invalid generated file');
        return Number(stat.size);
      }
      const length = await check();
      const buffer = Buffer.allocUnsafe(Math.min(length, 750_000));
      const first = await fd.read(buffer, 0, buffer.length, 0);
      const mediaType = first.bytesRead >= 12 && sniff(buffer.subarray(0, first.bytesRead), ext);
      if (!mediaType) throw new Error('Unexpected file format');
      const job = upload.parse(await invoke('create_upload', { idempotencyKey: randomUUID(),
        body: { name: `chiba.${ext}`, mediaType, length, ...provenance } }));
      const digest = createHash('sha256');
      for (let offset = 0; offset < length;) {
        const count = Math.min(length - offset, buffer.length, job.maxChunkBytes);
        const n = offset ? (await fd.read(buffer, 0, count, offset)).bytesRead : Math.min(first.bytesRead, count);
        if (!n) throw new Error('Truncated generated file');
        const chunk = buffer.subarray(0, n);
        digest.update(chunk);
        const ack = appended.parse(await invoke('append_upload', { uploadId: job.id, uploadOffset: offset, data: chunk.toString('base64') }));
        offset += n;
        if (ack.uploadOffset !== offset) throw new Error('Upload offset mismatch');
      }
      await check();
      const saved = asset.parse(await invoke('complete_upload', { uploadId: job.id, idempotencyKey: randomUUID() }));
      if (saved.artifact.digest !== digest.digest('hex')) throw new Error('Upload digest mismatch');
      return media.parse(await invoke('create_media', { idempotencyKey: randomUUID(), body: {
        kind: 'file', title: video ? 'Chiba video' : 'Chiba image', assetId: saved.id, ...provenance,
        playback: { fit: 'fit', loop: true, muted: true, volume: 0, orientation: 0 },
      } }));
    } finally { await fd.close(); }
  } finally { await dir.close(); }
}

export function generatedPlayer(root = '/data/mars/.openclaw/media', pages?: z.infer<typeof pageSettings>) {
  // Parallel screen requests by the same member share exactly one upload.
  const published = new Map<string, Promise<{ id: string }>>();
  return async (subject: string, args: Record<string, unknown>, signal: AbortSignal, delegate: Delegate): Promise<CallToolResult> => {
    const request = input.safeParse(args);
    const match = request.success && reference.exec(request.data.url);
    if (!request.success || !match) return refused('A verified generated file is required.');
    const { node: name, url, ...policy } = request.data;
    const invoke: Invoke = async (op, args) => {
      signal.throwIfAborted();
      const result = await delegate(op, args);
      if (result.isError || result.content[0]?.type !== 'text') throw new Error('Cuelight refused the operation');
      return JSON.parse(result.content[0].text);
    };
    let target: z.infer<typeof node> | undefined;
    let cursor: string | undefined;
    for (let page = 0; page < 32; page++) {
      const list = nodes.parse(await invoke('list_nodes', { limit: 100, ...(cursor && { cursor }) }));
      for (const item of list.items) {
        if (item.name.toLowerCase() !== name.toLowerCase()) continue;
        if (target) return refused('More than one screen has that name.');
        target = item;
      }
      cursor = list.page?.nextCursor ?? undefined;
      if (!cursor) break;
    }
    if (!target || cursor) return refused('Could not identify one screen by that name.');
    if (!target.desiredGeneration) return refused('Assign content to that screen before playing a generated file.');
    // Pin each choice before the shared upload. A tune can change the
    // channel without changing the screen's assignment generation.
    const { name: screen, id: nodeId, desiredGeneration: expectedGeneration, choiceRevision: expectedChoiceRevision } = target;
    const key = `${subject}:${url}`;
    let pending = published.get(key);
    if (!pending) {
      pending = publish(root, match[1]!, match[2]!, match[3]!, invoke, pages);
      published.set(key, pending);
      const clear = () => { if (published.get(key) === pending) published.delete(key); };
      pending.then(() => setTimeout(clear, 10 * 60_000).unref(), clear);
    }
    let item;
    try { item = await pending; } catch { return refused('Could not upload this generated file.'); }
    signal.throwIfAborted();
    return delegate('play', { node: screen, nodeId, expectedGeneration, expectedChoiceRevision, mediaId: item.id, ...policy });
  };
}
