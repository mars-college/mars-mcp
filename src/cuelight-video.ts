import { createHash, randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { mkdtemp, mkdir, open, rm, stat } from 'node:fs/promises';
import { BlockList, isIP } from 'node:net';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { z } from 'zod';

// Block requests to non-public addresses (SSRF). The avatar and extension
// fetchers already do this; cuelight_play did not. Keep the same ranges.
const nonPublic = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) nonPublic.addSubnet(address, prefix);
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  nonPublic.addSubnet(address, prefix, 'ipv6');
}
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
function publicAddress(address: string, family: number): boolean {
  if (family === 4) return !nonPublic.check(address, 'ipv4');
  return family === 6 && globalV6.check(address, 'ipv6') && !nonPublic.check(address, 'ipv6');
}

// Reject a URL whose host is a literal internal/link-local IP before handing it
// to yt-dlp. This closes the direct SSRF (e.g. http://127.0.0.1, http://10.x,
// http://169.254.169.254). A hostname that *resolves* to an internal address is
// not covered here: yt-dlp does its own DNS, so a resolve-and-pin layer plus a
// network egress policy on the importer is the follow-up for DNS-based SSRF.
function assertPublicVideoUrl(value: string): void {
  const literal = new URL(value).hostname.replace(/^\[|\]$/g, '');
  const family = isIP(literal);
  if (family && !publicAddress(literal, family)) {
    throw new Error('Video URL must point to a public address');
  }
}

const MAX_BYTES = 256 * 1024 * 1024;
const MAX_DURATION = 900;
type Request = (path: string, method?: string, body?: unknown, headers?: Record<string, string>) => Promise<unknown>;
export interface VideoOptions { ytDlpPath?: string; ffmpegPath?: string; ffprobePath?: string; videoScratchDir?: string }
const mediaSchema = z.object({ id: z.string(), kind: z.enum(['file', 'web']), tags: z.array(z.string()).optional(),
  artifact: z.object({ digest: z.string() }).passthrough().optional() }).passthrough();
type Media = z.infer<typeof mediaSchema>;
const runFile = promisify(execFile);
async function extract(binary: string, args: string[], timeout: number): Promise<string> {
  try { return (await runFile(binary, args, { timeout, maxBuffer: 2 * 1024 * 1024 })).stdout; }
  catch (error) {
    const detail = error as { stderr?: string; killed?: boolean };
    if (detail.stderr?.includes('Unsupported URL:')) throw new Error('Unsupported video URL');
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
  assertPublicVideoUrl(url);
  const deadline = Date.now() + 210000;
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
  const source = new URL(url);
  const directMp4 = source.protocol === 'https:' && /\.mp4$/i.test(source.pathname);
  const common = ['--ignore-config', '--no-playlist', '--no-warnings', '--socket-timeout', '15', '--retries', '1',
    '-f', directMp4 ? 'b*[ext=mp4][protocol=https]'
      : 'bv[vcodec^=avc1][height<=720]+ba[acodec^=mp4a]/b[vcodec^=avc1][acodec^=mp4a][height<=720]'];
  let metadata: { duration?: number | null; is_live?: boolean; title?: string; filesize?: number | null; filesize_approx?: number | null };
  try {
    metadata = z.object({ duration: z.number().nullish(), is_live: z.boolean().optional(), title: z.string().optional(),
      filesize: z.number().nullish(), filesize_approx: z.number().nullish() }).parse(JSON.parse(
        await extract(options.ytDlpPath, [...common, '--dump-single-json', '--skip-download', '--', url], 30000)));
  } catch (error) {
    if (error instanceof Error && error.message === 'Unsupported video URL') {
      if (directMp4) throw new Error('Video URL did not return an MP4');
      return mediaSchema.parse(await request('/media', 'POST', { kind: 'web', url, title: `Mars · ${url}` }));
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
