import { createHash } from 'node:crypto';
import type { RequestHandler, Response } from 'express';
import { AuthStore, hash, now } from './auth-store.js';

export const authHeaders: RequestHandler = (_req, res, next) => {
  res.set({
    'Cache-Control': 'no-store',
    'Pragma': 'no-cache',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  });
  next();
};

export function authRateLimit(store: AuthStore, action: string, maximum: number): RequestHandler {
  return (req, res, next) => {
    // Do not trust caller-supplied forwarding headers. Behind Caddy this budget
    // is shared by its source address; edge limits can distinguish clients.
    const key = hash(`${action}:${req.socket.remoteAddress || 'unknown'}`);
    const accepted = store.transaction(() => {
      const rate = store.get<{ count: number; expires: number }>('rate', key)
        || { count: 0, expires: now() + 60 };
      if (rate.count >= maximum) return false;
      rate.count++;
      store.put('rate', key, rate, rate.expires);
      return true;
    });
    if (!accepted) {
      res.status(429).set('Retry-After', '60').json({ error: 'slow_down' });
      return;
    }
    next();
  };
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
}

const FILES_STYLE = `body{color:#242424;background:#fff;font:1rem/1.55 system-ui,sans-serif;margin:0}main{max-width:52rem;margin:3rem auto;padding:0 1.25rem}h1,h2,h3{line-height:1.2}nav{margin-bottom:1.5rem}article{overflow:auto}table{border-collapse:collapse;margin:1rem 0}th,td{padding:.45rem .75rem;border:1px solid #ccc;text-align:left;white-space:pre-wrap}th{background:#f4f4f4}a{color:#23568f}pre{white-space:pre-wrap}`;
const FILES_STYLE_HASH = createHash('sha256').update(FILES_STYLE).digest('base64');

export function htmlPage(res: Response, title: string, content: string, status = 200, formRedirect?: string, styled = false): void {
  const target = formRedirect ? ` ${new URL(formRedirect).origin}` : '';
  const style = styled ? `; style-src 'sha256-${FILES_STYLE_HASH}'` : '';
  res.status(status).set('Content-Security-Policy', `default-src 'none'; form-action 'self'${target}; frame-ancestors 'none'; base-uri 'none'${style}`)
    .type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title>${styled ? `<style>${FILES_STYLE}</style>` : ''}</head><body><main><h1>${escapeHtml(title)}</h1>${content}</main></body></html>`);
}
