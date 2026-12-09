import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { googleDriveRequest, readGoogleBounded } from './google-drive.js';

const DRIVE = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const IMPORT_TIMEOUT_MS = 25_000; // Native-format conversion can take longer than a metadata request.
const FOLDER = 'application/vnd.google-apps.folder';
export const DriveId = z.string().max(256).regex(/^[A-Za-z0-9_-]+$/);
const formats = {
  doc: { source: 'text/html', export: 'text/markdown', native: 'application/vnd.google-apps.document', view: 'document' },
  sheet: { source: 'text/csv', export: 'text/csv', native: 'application/vnd.google-apps.spreadsheet', view: 'spreadsheets' },
};
export type DriveKind = keyof typeof formats;
export const MAX_DRIVE_TEXT_BYTES = 64 * 1024;

const fileFields = 'id,name,mimeType,parents,trashed,driveId,webViewLink,modifiedTime';
const remoteFile = z.object({ id: DriveId, name: z.string(), mimeType: z.string(), parents: z.array(DriveId).optional(),
  trashed: z.boolean(), driveId: DriveId.optional(), webViewLink: z.string().optional(), modifiedTime: z.string() });
const permission = z.object({ id: DriveId, type: z.string(), role: z.string(), allowFileDiscovery: z.boolean().optional() });
const permissionPage = z.object({ nextPageToken: z.string().optional(), permissions: z.array(permission) });
const fileList = z.object({ nextPageToken: z.string().optional(), incompleteSearch: z.boolean().optional(), files: z.array(remoteFile) });
const folderMeta = remoteFile.extend({ capabilities: z.object({ canAddChildren: z.boolean().optional() }) });
type RemoteFile = z.infer<typeof remoteFile>;
export type FolderFile = { id: string; name: string; kind: DriveKind | 'other'; link: string; modifiedTime: string };
const linkReader = { type: 'anyone', role: 'reader', allowFileDiscovery: false };

export class PublishError extends Error {}

function entry(file: RemoteFile): FolderFile {
  const kind = file.mimeType === formats.doc.native ? 'doc' : file.mimeType === formats.sheet.native ? 'sheet' : 'other';
  const link = file.webViewLink ?? (kind === 'other' ? `https://drive.google.com/open?id=${file.id}`
    : `https://docs.google.com/${formats[kind].view}/d/${file.id}/edit`);
  return { id: file.id, name: file.name, kind, link, modifiedTime: file.modifiedTime };
}

export function driveFolder(folder: string, key: string | undefined, fetchGoogle?: typeof fetch) {
  const request = googleDriveRequest(key, 'drive', fetchGoogle);
  async function google(endpoint: string, query: Record<string, string>, init?: RequestInit): Promise<Response> {
    const url = new URL(endpoint);
    url.search = new URLSearchParams(query).toString();
    let response: Response;
    try { response = await request(url, init); }
    catch { throw new PublishError('Google Drive could not be reached or authorized.'); }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new PublishError(`Google Drive rejected the request (HTTP ${response.status}).`);
    }
    return response;
  }
  async function json<T>(schema: z.ZodType<T>, endpoint: string, query: Record<string, string>, init?: RequestInit): Promise<T> {
    const response = await google(endpoint, { supportsAllDrives: 'true', ...query }, init);
    try { return schema.parse(JSON.parse(await readGoogleBounded(response, 256 * 1024))); }
    catch { throw new PublishError('Google Drive returned an unexpected response.'); }
  }
  async function anyonePermission(id: string) {
    let pageToken: string | undefined;
    for (let i = 0; i < 10; i++) {
      const page = await json(permissionPage, `${DRIVE}/files/${id}/permissions`, {
        fields: 'nextPageToken,permissions(id,type,role,allowFileDiscovery)', pageSize: '100', ...(pageToken ? { pageToken } : {}),
      });
      const anyone = page.permissions.find(p => p.type === 'anyone');
      if (anyone) return anyone;
      pageToken = page.nextPageToken;
      if (!pageToken) return undefined;
    }
    throw new PublishError('Could not verify all Google Drive permissions.');
  }
  function inFolder(file: RemoteFile, drive: string) {
    return file.driveId === drive && !file.trashed && file.parents?.length === 1 && file.parents[0] === folder;
  }
  function verify(file: RemoteFile, drive: string, name: string, kind: DriveKind, id = file.id): FolderFile {
    if (!inFolder(file, drive) || file.name !== name || file.mimeType !== formats[kind].native || file.id !== id) {
      throw new PublishError(`${name} no longer matches the file in the Published folder.`);
    }
    return entry(file);
  }
  async function verifyFile(drive: string, name: string, kind: DriveKind, id: string) {
    return verify(await json(remoteFile, `${DRIVE}/files/${id}`, { fields: fileFields }), drive, name, kind, id);
  }
  function isLinkReader(p: z.infer<typeof permission>) {
    return p.type === 'anyone' && p.role === 'reader' && p.allowFileDiscovery === false;
  }
  return {
    async verifyFolder(write = false): Promise<string> {
      const file = await json(folderMeta, `${DRIVE}/files/${folder}`, { fields: `${fileFields},capabilities(canAddChildren)` });
      if (file.id !== folder || file.mimeType !== FOLDER || !file.driveId || file.driveId === folder || file.trashed ||
        (write && !file.capabilities.canAddChildren)) {
        throw new PublishError('Published must be a subfolder in a Google Shared drive and allow new files for writes.');
      }
      if (await anyonePermission(folder)) throw new PublishError('The Published folder must not be public.');
      return file.driveId;
    },
    async list(drive: string): Promise<FolderFile[]> {
      const files: FolderFile[] = [];
      const tokens = new Set<string>();
      let pageToken: string | undefined;
      do {
        const page = await json(fileList, `${DRIVE}/files`, {
          fields: `nextPageToken,incompleteSearch,files(${fileFields})`, includeItemsFromAllDrives: 'true',
          corpora: 'user', pageSize: '50', q: `'${folder}' in parents and trashed = false`,
          ...(pageToken ? { pageToken } : {}),
        });
        if (page.incompleteSearch || (page.nextPageToken && tokens.has(page.nextPageToken))) {
          throw new PublishError('Google Drive did not return a complete folder listing.');
        }
        for (const file of page.files) {
          if (!inFolder(file, drive)) throw new PublishError('Google Drive returned a file outside the Published folder.');
          files.push(entry(file));
        }
        pageToken = page.nextPageToken;
        if (pageToken) tokens.add(pageToken);
      } while (pageToken);
      return files;
    },
    async read(drive: string, name: string, kind: DriveKind, id: string) {
      const file = await verifyFile(drive, name, kind, id);
      const mimeType = formats[kind].export;
      const response = await google(`${DRIVE}/files/${id}/export`, { mimeType });
      let text: string;
      try { text = await readGoogleBounded(response, MAX_DRIVE_TEXT_BYTES); }
      catch { throw new PublishError(`Could not read ${name} within the 64 KiB export limit.`); }
      return { ...file, mimeType, text };
    },
    async upload(drive: string, name: string, kind: DriveKind, data: string, id?: string) {
      if (id) await verifyFile(drive, name, kind, id);
      const { source, native } = formats[kind];
      const boundary = `mars_${randomUUID()}`;
      const metadata = id ? { mimeType: native } : { name, mimeType: native, parents: [folder] };
      const body = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}`
        + `\r\n--${boundary}\r\nContent-Type: ${source}; charset=UTF-8\r\n\r\n${data}\r\n--${boundary}--\r\n`;
      const file = await json(remoteFile, `${UPLOAD}/files${id ? `/${id}` : ''}`, { fields: fileFields, uploadType: 'multipart' }, {
        method: id ? 'PATCH' : 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body,
        signal: AbortSignal.timeout(IMPORT_TIMEOUT_MS),
      });
      return verify(file, drive, name, kind, id);
    },
    async share(drive: string, name: string, kind: DriveKind, id: string) {
      await verifyFile(drive, name, kind, id);
      const existing = await anyonePermission(id);
      if (existing && isLinkReader(existing)) return;
      const { type, ...change } = linkReader;
      const access = await json(permission, `${DRIVE}/files/${id}/permissions${existing ? `/${existing.id}` : ''}`,
        { fields: 'id,type,role,allowFileDiscovery' }, {
          method: existing ? 'PATCH' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(existing ? change : linkReader),
        });
      if (!isLinkReader(access)) throw new PublishError('Google Drive did not confirm view-by-link sharing.');
    },
  };
}
