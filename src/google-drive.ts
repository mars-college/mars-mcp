import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { z } from 'zod';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DRIVE_URL = 'https://www.googleapis.com/drive/v3/files';
const REQUEST_TIMEOUT_MS = 5_000;
const CACHE_TTL_MS = 60_000;
const TRUNCATION_NOTE = '\n[Truncated at 64 KiB]\n';

const Credentials = z.object({ client_email: z.string().email(), private_key: z.string().min(1) });
const Token = z.object({ access_token: z.string().min(1), expires_in: z.number().positive() });
const Metadata = z.object({ name: z.string(), mimeType: z.string(), description: z.string().optional(),
  size: z.string().optional(), modifiedTime: z.string().optional() });

export const GoogleSource = z.object({
  fileId: z.string().max(256).regex(/^[A-Za-z0-9_-]+$/),
  kind: z.enum(['sheet', 'doc', 'file']),
}).strict();

type Source = z.infer<typeof GoogleSource>;

export type GoogleDrive = (source: Source) => {
  webViewLink: string;
  mimeType: string;
  read: () => Promise<string>;
};

function jwtPart(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

export async function readGoogleBounded(response: Response, limit: number, truncate = false): Promise<string> {
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error('Google request failed');
  }
  if (!response.body) return '';
  const bytes = Buffer.allocUnsafe(limit);
  const reader = response.body.getReader();
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return bytes.toString('utf8', 0, length);
      const count = Math.min(value.length, limit - length);
      bytes.set(value.subarray(0, count), length);
      length += count;
      if (count < value.length) {
        void reader.cancel().catch(() => {});
        if (!truncate) throw new Error('Google response exceeds size limit');
        // Leave room for the note and omit any code point split at the boundary.
        const end = limit - Buffer.byteLength(TRUNCATION_NOTE);
        return new TextDecoder().decode(bytes.subarray(0, end), { stream: true }) + TRUNCATION_NOTE;
      }
    }
  } finally { reader.releaseLock(); }
}

export function googleDriveRequest(json: string | undefined, scope: 'drive' | 'drive.readonly', fetchGoogle = fetch) {
  if (!json) throw new Error(`MARS_GOOGLE_SERVICE_ACCOUNT_JSON is required for Google Drive ${scope === 'drive' ? 'publishing' : 'resources'}`);
  let email: string;
  let key: KeyObject;
  try {
    const credentials = Credentials.parse(JSON.parse(json));
    email = credentials.client_email;
    key = createPrivateKey(credentials.private_key);
    if (key.asymmetricKeyType !== 'rsa') throw new Error();
  } catch {
    throw new Error('MARS_GOOGLE_SERVICE_ACCOUNT_JSON must contain a service-account email and RSA private key');
  }

  function request(url: string | URL, init?: RequestInit) {
    return fetchGoogle(url, { ...init, redirect: 'error', signal: init?.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  }

  let cachedToken: { accessToken: string; expiresAt: number } | undefined;
  let pendingToken: Promise<string> | undefined;
  async function exchangeToken(): Promise<string> {
    const now = Date.now();
    const iat = Math.floor(now / 1000);
    const claims = `${jwtPart({ alg: 'RS256', typ: 'JWT' })}.${jwtPart({ iss: email,
      scope: `https://www.googleapis.com/auth/${scope}`, aud: TOKEN_URL, iat, exp: iat + 3600 })}`;
    const signature = sign('RSA-SHA256', Buffer.from(claims), key).toString('base64url');
    const body = new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${claims}.${signature}` });
    const raw = await readGoogleBounded(await request(TOKEN_URL, { method: 'POST', body }), 16_384);
    const token = Token.parse(JSON.parse(raw));
    cachedToken = { accessToken: token.access_token, expiresAt: now + (token.expires_in - 30) * 1000 };
    return cachedToken.accessToken;
  }

  function accessToken(): Promise<string> {
    if (cachedToken && Date.now() < cachedToken.expiresAt) return Promise.resolve(cachedToken.accessToken);
    return pendingToken ??= exchangeToken().finally(() => { pendingToken = undefined; });
  }

  return async (url: URL, init?: RequestInit) => {
    const token = await accessToken();
    const headers = new Headers(init?.headers);
    headers.set('Authorization', `Bearer ${token}`);
    const response = await request(url, { ...init, headers });
    // Clear only the token used by this request.
    if (response.status === 401 && cachedToken?.accessToken === token) cachedToken = undefined;
    return response;
  };
}

export function createGoogleDrive(json: string | undefined, maxResourceBytes: number, fetchGoogle = fetch): GoogleDrive {
  const request = googleDriveRequest(json, 'drive.readonly', fetchGoogle);

  return ({ fileId, kind }: Source) => {
    const webViewLink = kind === 'sheet' ? `https://docs.google.com/spreadsheets/d/${fileId}/edit`
      : kind === 'doc' ? `https://docs.google.com/document/d/${fileId}/edit`
      : `https://drive.google.com/open?id=${fileId}`;
    const mimeType = kind === 'sheet' ? 'text/csv' : kind === 'doc' ? 'text/plain' : 'application/json';
    let cached: { text: string; expiresAt: number } | undefined;
    let pending: Promise<string> | undefined;

    async function fetchText(): Promise<string> {
      const url = new URL(`${DRIVE_URL}/${fileId}${kind === 'file' ? '' : '/export'}`);
      if (kind === 'file') {
        url.searchParams.set('fields', 'name,mimeType,description,size,modifiedTime');
        url.searchParams.set('supportsAllDrives', 'true');
      } else {
        url.searchParams.set('mimeType', mimeType);
      }
      const response = await request(url);
      const raw = await readGoogleBounded(response, maxResourceBytes, kind !== 'file');
      const text = kind === 'file' ? JSON.stringify({ ...Metadata.parse(JSON.parse(raw)), webViewLink }) : raw;
      if (Buffer.byteLength(text) > maxResourceBytes) throw new Error('Google resource exceeds size limit');
      cached = { text, expiresAt: Date.now() + CACHE_TTL_MS };
      return text;
    }

    return { webViewLink, mimeType, read: () => {
      if (cached && Date.now() < cached.expiresAt) return Promise.resolve(cached.text);
      return pending ??= fetchText().finally(() => { pending = undefined; });
    } };
  };
}
