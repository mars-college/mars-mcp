import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, opendir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';

export const pageSettings = z.strictObject({
  directory: z.string().regex(/^\/(?:[\w-]+\/)*chiba-pages$/),
  prefix: z.string().regex(/^https:\/\/[a-z0-9.-]*[a-z0-9-](:\d+)?\/(?:[\w-]+\/)+$/),
});

const directoryFlags = constants.O_DIRECTORY | constants.O_NOFOLLOW;
const allowed = /^(?:index\.html|[a-zA-Z0-9_-]+\.(?:css|js|jpg|jpeg|png|webp|gif))$/;

export function imageType(bytes: Buffer, ext: string) {
  switch (ext) {
    case 'jpg': case 'jpeg': return bytes.length >= 3 && bytes.readUIntBE(0, 3) === 0xffd8ff && 'image/jpeg';
    case 'png': return bytes.length >= 8 && bytes.readBigUInt64BE() === 0x89504e470d0a1a0an && 'image/png';
    case 'webp': return bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP' && 'image/webp';
    case 'gif': return /^GIF8[79]a$/.test(bytes.toString('latin1', 0, 6)) && 'image/gif';
  }
}

// Only called for the guard's opaque, signed filename. Pin each component;
// neither links nor a swapped parent can redirect an open to a host file.
export async function publishPage(root: string, name: string, stamp: string, settings: z.infer<typeof pageSettings>) {
  const source = `${root}/tool-page-generation`;
  const files = new Map<string, Buffer>();
  let left = 1024 * 1024, entries = 64;
  async function collect(path: string, relative: string, folder: boolean) {
    const handle = await open(path, folder ? directoryFlags : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat({ bigint: true });
      if (!relative && `${stat.dev}:${stat.ino}:${stat.ctimeNs}` !== stamp) throw new Error('Page changed');
      if (folder) {
        const base = `/proc/self/fd/${handle.fd}`;
        if (!relative && await realpath(base) !== `${source}/${name}`) throw new Error('Unexpected page root');
        for await (const item of await opendir(base)) {
          const next = relative + item.name;
          if (--entries < 0 || next.length > 160 || (item.isDirectory()
            ? !/^[\w-]+$/.test(item.name) || next.split('/').length > 4
            : !item.isFile() || !allowed.test(item.name))) throw new Error('Invalid page entry');
          await collect(`${base}/${item.name}`, next + (item.isDirectory() ? '/' : ''), item.isDirectory());
        }
      } else {
        if (!stat.isFile() || stat.nlink !== 1n || stat.size > left || (!relative && await realpath(`/proc/self/fd/${handle.fd}`) !== `${source}/${name}`)) throw new Error('Invalid page file');
        const bytes = Buffer.allocUnsafe(Number(stat.size));
        left -= bytes.length;
        if ((await handle.read(bytes)).bytesRead !== bytes.length) throw new Error('Short page file');
        const file = relative || 'index.html';
        if (!/\.(html|css|js)$/.test(file) && !imageType(bytes, file.slice(file.lastIndexOf('.') + 1))) throw new Error('Invalid page image');
        files.set(file, bytes);
      }
      if ((await handle.stat({ bigint: true })).ctimeNs !== stat.ctimeNs) throw new Error('Page changed');
    } finally { await handle.close(); }
  }
  await collect(`${source}/${name}`, '', name.endsWith('.page'));
  if (!files.get('index.html')?.length) throw new Error('Missing index.html');
  const hash = createHash('sha256');
  for (const path of [...files.keys()].sort()) {
    const bytes = files.get(path)!;
    hash.update(`${path}:${bytes.length}:`).update(bytes);
  }
  const digest = hash.digest('hex');
  const url = `${settings.prefix}${digest}/index.html`;
  const output = await open(settings.directory, directoryFlags);
  try {
    const base = `/proc/self/fd/${output.fd}`;
    if (await realpath(base) !== settings.directory) throw new Error('Unexpected publication root');
    const destination = `${base}/${digest}`;
    // POSIX rename can replace an empty directory. Only this publisher writes
    // here, and concurrent installs always rename a complete, nonempty tree.
    const existing = await lstat(destination).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (existing) {
      if (!existing.isDirectory()) throw new Error('Invalid publication directory');
      return url;
    }
    const stage = await mkdtemp(`${base}/.stage-`);
    try {
      for (const [path, bytes] of files) {
        if (path.includes('/')) await mkdir(`${stage}/${dirname(path)}`, { recursive: true, mode: 0o700 });
        await writeFile(`${stage}/${path}`, bytes, { flag: 'wx', mode: 0o600 });
      }
      try { await rename(stage, destination); }
      catch (error) {
        // Only the publisher writes here. Another request already installed this digest.
        if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error;
      }
    } finally { await rm(stage, { recursive: true, force: true }); }
  } finally { await output.close(); }
  return url;
}
