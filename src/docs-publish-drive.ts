import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { googleDriveRequest, readGoogleBounded } from './google-drive.js';

const DRIVE = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER = 'application/vnd.google-apps.folder';
export const DriveId = z.string().max(256).regex(/^[A-Za-z0-9_-]+$/);
const fileFields = 'id,mimeType,parents,trashed,driveId,appProperties';
const remoteFile = z.object({ id: DriveId, mimeType: z.string(), parents: z.array(DriveId).optional(),
  trashed: z.boolean(), driveId: DriveId.optional(), appProperties: z.record(z.string()).optional() });
const permission = z.object({ type: z.string(), role: z.string(), allowFileDiscovery: z.boolean().optional() });
const permissionPage = z.object({ nextPageToken: z.string().optional(), permissions: z.array(permission) });
const fileList = z.object({ nextPageToken: z.string().optional(), incompleteSearch: z.boolean().optional(), files: z.array(remoteFile) });
const folderMeta = remoteFile.extend({ capabilities: z.object({ canAddChildren: z.boolean().optional() }) });

export class PublishError extends Error {}

export function driveFormat(name: string) {
  return name.endsWith('.csv')
    ? { source: 'text/csv', native: 'application/vnd.google-apps.spreadsheet', view: 'spreadsheets' }
    : { source: 'text/html', native: 'application/vnd.google-apps.document', view: 'document' };
}

export function docsLink(name: string, id: string) {
  return `https://docs.google.com/${driveFormat(name).view}/d/${id}/edit`;
}

export function docsPublishDrive(folder: string, key: string | undefined, fetchGoogle?: typeof fetch) {
  const request = googleDriveRequest(key, 'drive', fetchGoogle);
  async function json<T>(schema: z.ZodType<T>, endpoint: string, query: Record<string, string>, init?: RequestInit): Promise<T> {
    const url = new URL(endpoint);
    url.search = new URLSearchParams({ supportsAllDrives: 'true', ...query }).toString();
    let response: Response;
    try { response = await request(url, init); }
    catch { throw new PublishError('Google Drive could not be reached or authorized.'); }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new PublishError(`Google Drive rejected the request (HTTP ${response.status}).`);
    }
    try { return schema.parse(JSON.parse(await readGoogleBounded(response, 128 * 1024))); }
    catch { throw new PublishError('Google Drive returned an unexpected response.'); }
  }
  function post(body: object): RequestInit {
    return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  }
  async function publicAccess(id: string): Promise<'none' | 'reader' | 'broader'> {
    let found = false;
    let pageToken: string | undefined;
    for (let i = 0; i < 10; i++) {
      const page = await json(permissionPage, `${DRIVE}/files/${id}/permissions`, {
        fields: 'nextPageToken,permissions(type,role,allowFileDiscovery)', pageSize: '100', ...(pageToken ? { pageToken } : {}),
      });
      for (const entry of page.permissions) {
        if (entry.type !== 'anyone') continue;
        if (entry.role !== 'reader' || entry.allowFileDiscovery !== false) return 'broader';
        found = true;
      }
      pageToken = page.nextPageToken;
      if (!pageToken) return found ? 'reader' : 'none';
    }
    throw new PublishError('Could not verify all Google Drive permissions.');
  }
  function verify(file: z.infer<typeof remoteFile>, drive: string, name: string, marker: string, id = file.id): string {
    if (file.id !== id || file.driveId !== drive || file.trashed || file.parents?.length !== 1 || file.parents[0] !== folder
      || file.mimeType !== driveFormat(name).native || file.appProperties?.marsPublication !== marker) {
      throw new PublishError(`The registered Drive file for ${name} no longer matches the publish folder or file type.`);
    }
    return id;
  }
  return {
    async verifyFolder(): Promise<string> {
      const file = await json(folderMeta, `${DRIVE}/files/${folder}`, { fields: `${fileFields},capabilities(canAddChildren)` });
      if (file.id !== folder || file.mimeType !== FOLDER || !file.driveId || file.driveId === folder || file.trashed || !file.capabilities.canAddChildren) {
        throw new PublishError('The publish destination must be a writable subfolder in a Google Shared drive.');
      }
      if (await publicAccess(folder) !== 'none') throw new PublishError('The publish folder must not be public.');
      return file.driveId;
    },
    async verifyFile(drive: string, name: string, marker: string, id: string) {
      const file = await json(remoteFile, `${DRIVE}/files/${id}`, { fields: fileFields });
      verify(file, drive, name, marker, id);
    },
    publicAccess,
    async create(drive: string, name: string, marker: string): Promise<string> {
      const file = await json(remoteFile, `${DRIVE}/files`, { fields: fileFields }, post({
        name: name.slice(0, name.lastIndexOf('.')), mimeType: driveFormat(name).native, parents: [folder],
        appProperties: { marsPublication: marker },
      }));
      return verify(file, drive, name, marker);
    },
    async recover(drive: string, name: string, marker: string): Promise<string> {
      const result = await json(fileList, `${DRIVE}/files`, {
        fields: `nextPageToken,incompleteSearch,files(${fileFields})`, includeItemsFromAllDrives: 'true',
        corpora: 'user', pageSize: '2', // The publisher can access this folder without drive-wide membership.
        q: `'${folder}' in parents and trashed = false and appProperties has { key='marsPublication' and value='${marker}' }`,
      });
      if (result.incompleteSearch || result.nextPageToken || result.files.length !== 1) {
        throw new PublishError(`Creation of ${name} was not confirmed. An operator must reconcile it before it can be published.`);
      }
      return verify(result.files[0]!, drive, name, marker);
    },
    async upload(drive: string, name: string, marker: string, id: string, data: string) {
      const { source, native } = driveFormat(name);
      const boundary = `mars_${randomUUID()}`;
      const body = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ mimeType: native })}`
        + `\r\n--${boundary}\r\nContent-Type: ${source}; charset=UTF-8\r\n\r\n${data}\r\n--${boundary}--\r\n`;
      const file = await json(remoteFile, `${UPLOAD}/files/${id}`, { fields: fileFields, uploadType: 'multipart' }, {
        method: 'PATCH', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body,
      });
      verify(file, drive, name, marker, id);
    },
    async share(id: string) {
      const access = await json(permission, `${DRIVE}/files/${id}/permissions`, { fields: 'type,role,allowFileDiscovery' },
        post({ type: 'anyone', role: 'reader', allowFileDiscovery: false }));
      if (access.type !== 'anyone' || access.role !== 'reader' || access.allowFileDiscovery !== false) {
        throw new PublishError('Google Drive did not confirm view-by-link sharing.');
      }
    },
  };
}
