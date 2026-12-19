import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

// Only the Discord guard can mint this reference. No path, extension or
// directory from the caller is passed through to a filesystem operation.
const reference = /^generated:(chiba-[a-f0-9]{32}---[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.(jpg|jpeg|png|webp|mp4|webm)):(\d+:\d+:\d+)$/;
const input = z.strictObject({ node: z.string().min(1).max(200), url: z.string().max(256) });
// Cuelight omits generation zero on unassigned screens.
const node = z.object({ name: z.string(), id: z.uuid(), desiredGeneration: z.int().nonnegative().default(0) });
const nodes = z.object({ items: z.array(node), page: z.object({ nextCursor: z.string().nullish() }).optional() });
const upload = z.object({ id: z.uuid(), maxChunkBytes: z.int().positive() });
const appended = z.object({ uploadOffset: z.int().positive() });
const asset = z.object({ id: z.uuid(), artifact: z.object({ digest: z.string() }) });
const media = z.object({ id: z.uuid(), kind: z.literal('file') });
const assignment = z.object({ desiredGeneration: z.int(), releaseDigest: z.string().min(1) });
const status = z.object({ observedGeneration: z.int(), renderingReleaseDigest: z.string(), reportedAt: z.string(),
  currentContent: z.object({ releaseDigest: z.string(), state: z.string() }) });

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

async function publish(root: string, file: string, ext: string, stamp: string, invoke: Invoke) {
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
        body: { name: `chiba.${ext}`, mediaType, length } }));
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
        kind: 'file', title: video ? 'Chiba video' : 'Chiba image', assetId: saved.id,
        playback: { fit: 'fit', loop: true, muted: true, volume: 0, orientation: 0 },
      } }));
    } finally { await fd.close(); }
  } finally { await dir.close(); }
}

export function generatedPlayer(root = '/data/mars/.openclaw/media') {
  // Parallel screen requests by the same member share exactly one upload.
  const published = new Map<string, Promise<z.infer<typeof media>>>();
  return async (subject: string, args: Record<string, unknown>, signal: AbortSignal, delegate: Delegate): Promise<CallToolResult> => {
    const request = input.safeParse(args);
    const match = request.success && reference.exec(request.data.url);
    if (!request.success || !match) return refused('A verified generated file is required.');
    const { node: name, url } = request.data;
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
    const key = `${subject}:${url}`;
    let pending = published.get(key);
    if (!pending) {
      pending = publish(root, match[1]!, match[2]!, match[3]!, invoke);
      published.set(key, pending);
      const clear = () => { if (published.get(key) === pending) published.delete(key); };
      pending.then(() => setTimeout(clear, 10 * 60_000).unref(), clear);
    }
    let item;
    try { item = await pending; } catch { return refused('Could not upload this generated file.'); }
    const installed = assignment.parse(await invoke('put_node_assignment', { nodeId: target.id, idempotencyKey: randomUUID(),
      ifMatch: `"generation:${target.desiredGeneration}"`, body: { mediaId: item.id,
        expectedGeneration: target.desiredGeneration, deliveryMode: 'stream' } }));
    if (installed.desiredGeneration <= target.desiredGeneration) throw new Error('Assignment did not advance');
    let playing = false;
    // Match Cuelight play: a fresh observation must agree on both generation and release.
    const end = Date.now() + (target.desiredGeneration ? 10_000 : 35_000);
    do {
      // The assignment is committed. A report outage cannot undo it.
      let result;
      try { result = await delegate('get_node_status', { nodeId: target.id }); }
      catch { signal.throwIfAborted(); break; }
      if (!result.isError && result.content[0]?.type === 'text') {
        const report = status.safeParse(JSON.parse(result.content[0].text)).data;
        if (report) {
          const age = Date.now() - Date.parse(report.reportedAt);
          playing = age >= 0 && age < 30_000 && report.observedGeneration === installed.desiredGeneration &&
            report.renderingReleaseDigest === installed.releaseDigest && report.currentContent.releaseDigest === installed.releaseDigest &&
            report.currentContent.state === 'playing';
          if (playing) break;
        }
      }
      await delay(500, undefined, { signal });
    } while (Date.now() < end);
    const data = { node: target, mediaId: item.id, mediaKind: item.kind, assignedGeneration: installed.desiredGeneration, playing };
    return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
  };
}
