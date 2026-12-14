import { createHash, randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { mkdtemp, mkdir, open, rm, stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { z } from 'zod';
import { hostnameOf, isPublicAddress } from './public-address.js';

const NON_PUBLIC_NAME = /(?:^|\.)(?:localhost|localdomain|local|internal|lan|corp|home|home\.arpa|test|invalid|example|onion|alt)$/;
type ResolveHostname = (hostname: string) => Promise<readonly LookupAddress[]>;
const lookupAll: ResolveHostname = hostname => lookup(hostname, { all: true });

async function assertPublicVideoHost(hostname: string, resolveHostname: ResolveHostname): Promise<void> {
  const rejected = 'Video URL must point to a public address';
  if (isIP(hostname)) {
    if (!isPublicAddress(hostname)) throw new Error(rejected);
    return;
  }
  const name = hostname.replace(/\.$/, '');
  if (!name.includes('.') || NON_PUBLIC_NAME.test(name)) throw new Error(rejected);

  const timer = new AbortController();
  let addresses: readonly LookupAddress[] | undefined;
  try {
    // Use the OS resolver (including hosts/NSS) without filtering either address family.
    addresses = await Promise.race([
      resolveHostname(hostname),
      delay(5_000, undefined, { signal: timer.signal, ref: false }),
    ]);
  } catch {
    throw new Error('Video hostname could not be resolved');
  } finally {
    timer.abort();
  }
  if (!addresses?.length) throw new Error('Video hostname could not be resolved');
  if (addresses.some(({ address }) => !isPublicAddress(address))) throw new Error(rejected);
}

const MAX_BYTES = 256 * 1024 * 1024;
const MAX_DURATION = 900;
type Request = (path: string, method?: string, body?: unknown, headers?: Record<string, string>) => Promise<unknown>;
export interface VideoOptions {
  ytDlpPath?: string;
  ffmpegPath?: string;
  ffprobePath?: string;
  videoScratchDir?: string;
  resolveVideoHostname?: ResolveHostname;
}
const mediaSchema = z.object({ id: z.string(), kind: z.enum(['file', 'web']), tags: z.array(z.string()).optional(),
  artifact: z.object({ digest: z.string() }).passthrough().optional() }).passthrough();
type Media = z.infer<typeof mediaSchema>;
const runFile = promisify(execFile);
const html5FormatError = /^ERROR: \[html5\] .+: Requested format is not available\. Use --list-formats for a list of available formats$/;
async function extract(binary: string, args: string[], timeout: number, allowHtml5Page = false): Promise<string> {
  try { return (await runFile(binary, args, { timeout, maxBuffer: 2 * 1024 * 1024 })).stdout; }
  catch (error) {
    const detail = error as { stderr?: string; killed?: boolean };
    if (!detail.killed && detail.stderr) {
      if (detail.stderr.includes('Unsupported URL:') ||
        (allowHtml5Page && detail.stderr.trim().split(/\r?\n/).every(line => html5FormatError.test(line)))) {
        throw new Error('Unsupported video URL');
      }
    }
    throw new Error(`Video extractor failed${detail.killed ? ' (timeout)' : ''}; source may be unavailable or require authentication`);
  }
}

async function downloadDirectMp4(binary: string, args: string[], file: string, url: string): Promise<void> {
  const signal = AbortSignal.timeout(120000);
  // yt-dlp checks --max-filesize against Content-Length. Bound stdout too,
  // so a chunked response cannot grow the scratch file beyond the limit.
  const child = spawn(binary, [...args, '--max-filesize', String(MAX_BYTES),
    '--quiet', '--no-progress', '-o', '-', '--', url], { signal, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'] });
  let bytes = 0;
  try {
    const [[status]] = await Promise.all([
      once(child, 'close'),
      pipeline(child.stdout, async function* (chunks: AsyncIterable<Buffer>) {
        for await (const chunk of chunks) {
          bytes += chunk.length;
          if (bytes > MAX_BYTES) throw new Error('Video size exceeds 256 MiB');
          yield chunk;
        }
      }, createWriteStream(file), { signal }),
    ]);
    if (status !== 0) throw new Error('Video download failed');
  } catch {
    if (bytes > MAX_BYTES) throw new Error('Video size exceeds 256 MiB');
    throw new Error(signal.aborted ? 'Video download timed out' : 'Video download failed');
  } finally {
    child.kill('SIGKILL');
  }
}

async function validateDirectMp4(binary: string, file: string, timeout: number): Promise<void> {
  let probe;
  try {
    const { stdout } = await runFile(binary, ['-v', 'error', '-protocol_whitelist', 'file', '-f', 'mov',
      '-show_entries', 'format=duration:stream=codec_type,codec_name,height:stream_disposition=attached_pic',
      '-of', 'json', file], { timeout, maxBuffer: 64 * 1024 });
    probe = z.object({
      format: z.object({ duration: z.string().optional() }),
      streams: z.array(z.object({ codec_type: z.string(), codec_name: z.string().optional(),
        height: z.number().int().positive().optional(), disposition: z.object({ attached_pic: z.number() }).optional() })),
    }).parse(JSON.parse(stdout));
  } catch {
    throw new Error('Video could not be inspected as MP4; check the file and ffprobe configuration');
  }
  const duration = Number(probe.format.duration);
  if (!Number.isFinite(duration) || duration <= 0 || duration > MAX_DURATION) {
    throw new Error('Video duration exceeds 900 seconds or is unknown');
  }
  const video = probe.streams.filter(stream => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
  if (!video.length || video.some(stream => stream.codec_name !== 'h264')) throw new Error('Video must use H.264');
  if (video.some(stream => !stream.height || stream.height > 720)) throw new Error('Video height must be at most 720 pixels');
  if (probe.streams.some(stream => stream.codec_type === 'audio' && stream.codec_name !== 'aac')) {
    throw new Error('Video audio must use AAC or be absent');
  }
}

export async function videoMedia(url: string, options: VideoOptions, upstream: Request, send: typeof fetch, base?: string, token?: string): Promise<Media> {
  if (!options.ytDlpPath || !options.videoScratchDir) throw new Error('Video importer is not configured');
  const deadline = Date.now() + 210000;
  const source = new URL(url);
  await assertPublicVideoHost(hostnameOf(source), options.resolveVideoHostname ?? lookupAll);
  const remaining = () => {
    const ms = deadline - Date.now();
    if (ms <= 0) throw new Error('Video import exceeded 210 second deadline');
    return Math.min(ms, 15000);
  };
  const request: Request = (...args) => { remaining(); return upstream(...args); };
  const tag = `mars-source:${createHash('sha256').update(url).digest('hex')}`;
  const existing: Media[] = [];
  let cursor: string | undefined;
  do {
    const page = z.object({ items: z.array(mediaSchema), page: z.object({ nextCursor: z.string().nullish() }).optional() })
      .parse(await request(`/media?kind=file&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`));
    existing.push(...page.items);
    cursor = page.page?.nextCursor ?? undefined;
  } while (cursor);
  const reused = existing.find(media => media.tags?.includes(tag));
  if (reused) return reused;
  const directMp4 = source.protocol === 'https:' && /\.mp4$/i.test(source.pathname);
  const directMedia = /\.(?:mp4|m4v|mov|webm|mkv|avi|ogv|mp3|m4a|aac|ogg|opus|wav|flac|m3u8|mpd)$/i.test(source.pathname);
  const common = ['--ignore-config', '--no-playlist', '--no-warnings', '--socket-timeout', '15', '--retries', '1',
    '-f', directMp4 ? 'b*[ext=mp4][protocol=https]'
      : 'bv[vcodec^=avc1][height<=720]+ba[acodec^=mp4a]/b[vcodec^=avc1][acodec^=mp4a][height<=720]'];
  let metadata: { duration?: number | null; is_live?: boolean; title?: string; filesize?: number | null; filesize_approx?: number | null };
  try {
    metadata = z.object({ duration: z.number().nullish(), is_live: z.boolean().optional(), title: z.string().optional(),
      filesize: z.number().nullish(), filesize_approx: z.number().nullish() }).parse(JSON.parse(
        await extract(options.ytDlpPath, [...common, '--dump-single-json', '--skip-download', '--', url], 30000, !directMedia)));
  } catch (error) {
    if (error instanceof Error && error.message === 'Unsupported video URL') {
      if (directMp4) throw new Error('Video URL did not return an MP4');
      if (!directMedia) return mediaSchema.parse(await request('/media', 'POST', { kind: 'web', url, title: `Mars · ${url}` }));
    }
    throw error;
  }
  if (metadata.is_live || (!directMp4 && !metadata.duration) || (metadata.duration ?? 0) > MAX_DURATION) {
    throw new Error('Video duration exceeds 900 seconds, is unknown, or is live');
  }
  if ((metadata.filesize ?? metadata.filesize_approx ?? 0) > MAX_BYTES) throw new Error('Video size exceeds 256 MiB');
  await mkdir(options.videoScratchDir, { recursive: true, mode: 0o700 });
  const scratch = await mkdtemp(join(options.videoScratchDir, 'video-'));
  try {
    const file = join(scratch, 'video.mp4');
    if (directMp4) {
      await downloadDirectMp4(options.ytDlpPath, common, file, url);
    } else {
      await extract(options.ytDlpPath, [...common, '--ffmpeg-location', options.ffmpegPath ?? 'ffmpeg',
        '--merge-output-format', 'mp4', '--max-filesize', String(MAX_BYTES),
        '--match-filter', `duration <= ${MAX_DURATION} & !is_live`, '-o', file, '--', url], 120000);
    }
    const size = (await stat(file).catch(() => { throw new Error('Video size limit prevented download or extractor produced no MP4'); })).size;
    if (size > MAX_BYTES || size === 0) throw new Error('Video size exceeds 256 MiB or file is empty');
    if (directMp4) await validateDirectMp4(options.ffprobePath ?? 'ffprobe', file, remaining());
    const handle = await open(file, 'r');
    const hash = createHash('sha256');
    for await (const chunk of handle.createReadStream()) hash.update(chunk);
    const digest = hash.digest('hex');
    const same = existing.find(media => media.artifact?.digest === digest);
    if (same) return same;
    const upload = z.object({ id: z.string() }).parse(await request('/uploads', 'POST', { name: 'mars-video.mp4', length: size, mediaType: 'video/mp4' }, { 'Idempotency-Key': randomUUID() }));
    const input = await open(file, 'r');
    try {
      const buffer = Buffer.alloc(Math.min(size, 4 * 1024 * 1024));
      let offset = 0;
      while (offset < size) {
        const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
        if (!bytesRead) throw new Error('Video upload could not read file');
        const response = await send(`${base!.replace(/\/$/, '')}/api/v1/uploads/${encodeURIComponent(upload.id)}`, {
          method: 'PATCH', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': String(offset) },
          body: new Uint8Array(buffer.subarray(0, bytesRead)), signal: AbortSignal.timeout(remaining()),
        });
        if (!response.ok) throw new Error(`Upstream HTTP ${response.status}`);
        offset += bytesRead;
      }
    } finally { await input.close(); }
    const asset = z.object({ id: z.string() }).parse(await request(`/uploads/${encodeURIComponent(upload.id)}/complete`, 'POST', undefined, { 'Idempotency-Key': randomUUID() }));
    return mediaSchema.parse(await request('/media', 'POST', { kind: 'file', assetId: asset.id,
      title: (metadata.title ?? 'Mars video').slice(0, 255), description: url, tags: [tag],
      playback: { fit: 'fit', loop: true, muted: true, volume: 0, orientation: 0 },
    }, { 'Idempotency-Key': `mars-video-${digest}` }));
  } finally { await rm(scratch, { recursive: true, force: true }); }
}
