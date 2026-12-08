import express, { type Request, type Response } from 'express';
import MarkdownIt from 'markdown-it';
import type { AuthConfig } from './auth-types.js';
import type { AuthStore } from './auth-store.js';
import { getWebSession } from './auth-web-session.js';
import { discordConfigured } from './auth-config.js';
import { escapeHtml, htmlPage } from './auth-http.js';
import { parseSharedCsv, validFileName, type SharedFiles } from './shared-files.js';

const markdown = new MarkdownIt({ html: false }).disable('image');

export function filesReturnPath(value: unknown): string {
  if (typeof value !== 'string') return '/files';
  const match = /^\/files\/([^/]+)(\/raw)?$/.exec(value);
  return match?.[1] && validFileName(match[1]) ? value : '/files';
}
export function filesDenied(res: Response, role: string): void {
  htmlPage(res, 'Mars files', `<p>You need the <strong>${escapeHtml(role)}</strong> role in the Mars Discord.</p><p><a class="button" href="/auth/files">Sign in again</a></p>`, 403);
}

function csvTable(text: string): string {
  const [header, ...rows] = parseSharedCsv(text);
  if (!header) return '<p>This file is empty.</p>';
  const headings = header.map(value => `<th scope="col">${escapeHtml(value)}</th>`).join('');
  const body = rows.map(row => `<tr>${row.map(value => `<td>${escapeHtml(value)}</td>`).join('')}</tr>`).join('');
  return `<table><thead><tr>${headings}</tr></thead><tbody>${body}</tbody></table>`;
}

export function filesRouter(store: AuthStore, config: AuthConfig, files: SharedFiles): express.Router {
  const router = express.Router();
  router.use((req, res, next) => {
    if (!discordConfigured(config)) {
      htmlPage(res, 'Mars files', '<p>Discord sign-in is not available yet.</p>', 503);
      return;
    }
    const session = getWebSession(req, store, config, 'files');
    if (!session) {
      const path = encodeURIComponent(filesReturnPath(`/files${req.path}`));
      htmlPage(res, 'Mars files', `<p><a class="button" href="/auth/files?return=${path}">Sign in with Discord</a></p>`);
      return;
    }
    if (!session.principal.roles.includes(files.role)) { filesDenied(res, files.role); return; }
    next();
  });
  router.get('/', (_req, res) => {
    const entries = files.list().map(file => `<li><a href="/files/${file.name}">${file.name}</a></li>`).join('');
    htmlPage(res, 'Mars files', entries ? `<ul>${entries}</ul>` : '<p>No shared files yet.</p>', 200, undefined, true);
  });
  const notFound = (res: Response) => htmlPage(res, 'File not found', '<p><a href="/files">All files</a></p>', 404);
  function show(req: Request<{ name: string }>, res: Response, raw: boolean) {
    const name = req.params.name;
    if (!validFileName(name)) { notFound(res); return; }
    let text: string;
    try { text = files.read(name); } catch (error) {
      if (error instanceof Error && error.message === 'File not found.') { notFound(res); return; }
      throw error;
    }
    const { mimeType } = files.metadata(name);
    if (raw) {
      res.attachment(name).type(mimeType).send(text);
      return;
    }
    const body = mimeType === 'text/csv' ? csvTable(text) : markdown.render(text);
    htmlPage(res, name, `<nav><a href="/files">All files</a> · <a href="/files/${name}/raw">Download</a></nav><article>${body || '<p>This file is empty.</p>'}</article>`, 200, undefined, true);
  }
  router.get('/:name/raw', (req, res) => show(req, res, true));
  router.get('/:name', (req, res) => show(req, res, false));
  router.use((_req, res) => notFound(res));
  return router;
}
