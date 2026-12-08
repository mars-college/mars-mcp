import { createHash, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns';
import { once } from 'node:events';
import { access, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { get, type RequestOptions } from 'node:https';
import { BlockList, isIP, type TcpNetConnectOpts } from 'node:net';
import { join, resolve } from 'node:path';
import type { RequestHandler } from 'express';

const maxBytes = 1024 * 1024;
export const maxAvatarBase64Length = Math.ceil(maxBytes / 3) * 4;
const types = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' } as const;
const png = Buffer.from('89504e470d0a1a0a', 'hex');
const pngEnd = Buffer.from('0000000049454e44ae426082', 'hex');

function imageExtension(data: Buffer): keyof typeof types {
  if (data.length >= 45 && data.subarray(0, 8).equals(png) && data.toString('ascii', 12, 16) === 'IHDR' && data.subarray(-12).equals(pngEnd)) return 'png';
  if (data.length >= 8 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff && data.readUInt16BE(data.length - 2) === 0xffd9) return 'jpg';
  if (data.length >= 20 && data.toString('ascii', 0, 4) === 'RIFF' && data.readUInt32LE(4) === data.length - 8 &&
      ['WEBPVP8 ', 'WEBPVP8L', 'WEBPVP8X'].includes(data.toString('ascii', 8, 16))) return 'webp';
  throw new Error('Upload a PNG, JPEG or WebP image');
}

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

async function download(value: string): Promise<Buffer> {
  const url = new URL(value);
  const literal = url.hostname.replace(/^\[|\]$/g, '');
  const family = isIP(literal);
  if (url.protocol !== 'https:' || url.port || url.username || url.password || (family && !publicAddress(literal, family))) {
    throw new Error('Use a direct public HTTPS image URL');
  }
  const options: RequestOptions & Pick<TcpNetConnectOpts, 'autoSelectFamily'> = {
    agent: false, autoSelectFamily: false, signal: AbortSignal.timeout(10_000),
    // Use a vetted address for the actual connection, without a second DNS lookup.
    lookup(host, _options, done) {
      lookup(host, { all: true }, (error, addresses) => {
        const address = error ? undefined : addresses.find(item => publicAddress(item.address, item.family));
        if (address) done(null, address.address, address.family);
        else done(new Error('Host has no public addresses'), '', 0);
      });
    },
  };
  const request = get(url, options);
  let activeResponse: IncomingMessage | undefined;
  request.on('error', error => activeResponse?.destroy(error));
  const [response] = await once(request, 'response')
    .catch(() => { throw new Error('Could not download the avatar from that URL'); }) as [IncomingMessage];
  activeResponse = response;
  try {
    if (response.statusCode !== 200) throw new Error('Use a direct public HTTPS image URL');
    const chunks: Buffer[] = [];
    let size = 0;
    if (Number(response.headers['content-length']) > maxBytes) throw new Error('Avatar must be at most 1 MiB');
    for await (const chunk of response) {
      size += chunk.length;
      if (size > maxBytes) throw new Error('Avatar must be at most 1 MiB');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
  } finally { response.destroy(); }
}

export type UploadAvatar = (input: { imageBase64?: string; imageUrl?: string }) => Promise<{ avatarUrl: string }>;

export function characterAvatars(directory: string, origin: string) {
  if (new URL(origin).protocol !== 'https:') throw new Error('Character avatars require an HTTPS PUBLIC_URL');
  const root = resolve(directory);
  const serve: RequestHandler = (req, res, next) => {
    const match = /^\/([0-9a-f]{64})\.(png|jpg|webp)$/.exec(req.path);
    if (!match || (req.method !== 'GET' && req.method !== 'HEAD')) { next(); return; }
    const ext = match[2] as keyof typeof types;
    res.removeHeader('Pragma');
    res.type(types[ext]).sendFile(`${match[1]}.${ext}`, {
      root, headers: { 'Cache-Control': 'public, max-age=31536000, immutable' },
    }, error => {
      if (!error) return;
      if (!res.headersSent && 'status' in error && error.status === 404) { res.sendStatus(404); return; }
      next(error);
    });
  };
  const upload: UploadAvatar = async ({ imageBase64, imageUrl }) => {
    if ((imageBase64 === undefined) === (imageUrl === undefined)) throw new Error('Supply either imageBase64 or imageUrl');
    if (imageBase64 !== undefined && (!/^[A-Za-z0-9+/]+={0,2}$/.test(imageBase64) || imageBase64.length % 4 !== 0)) {
      throw new Error('Use standard Base64 without a data URL prefix');
    }
    const data = imageBase64 === undefined ? await download(imageUrl!) : Buffer.from(imageBase64, 'base64');
    if (data.length > maxBytes) throw new Error('Avatar must be at most 1 MiB');
    const name = `${createHash('sha256').update(data).digest('hex')}.${imageExtension(data)}`;
    await mkdir(root, { recursive: true, mode: 0o700 });
    const destination = join(root, name);
    try { await access(destination); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const temp = join(root, `.${randomUUID()}`);
      try {
        await writeFile(temp, data, { mode: 0o600, flag: 'wx' });
        await rename(temp, destination);
      } finally { await rm(temp, { force: true }); }
    }
    return { avatarUrl: new URL(`/avatars/${name}`, origin).href };
  };
  return { serve, upload };
}
