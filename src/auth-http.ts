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

// One shared stylesheet for every server-rendered page. Mars College "Desert
// Almanac" palette: bone paper with a faint dot grain, warm ink, one rust
// accent, heavy system sans headlines and tiny mono labels. System fonts only,
// so a page never makes an external request.
const PAGE_STYLE = `
:root{--paper:#f3ede1;--panel:#fbf8f2;--ink:#1c1714;--ink2:#4a4039;--ink3:#6b5f54;--rule:#c8bca6;--clay:#b6442a;--clay-deep:#8f3320;--on-clay:#fff;--link:#8f3320;--mono:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace}
@media (prefers-color-scheme:dark){:root{--paper:#14110e;--panel:#211c17;--ink:#efe7d7;--ink2:#cfc5b3;--ink3:#a89c8a;--rule:#3a322a;--clay:#d9654a;--clay-deep:#e98266;--on-clay:#14110e;--link:#e98266}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;color-scheme:light dark}
body{margin:0;min-height:100vh;background:var(--paper) radial-gradient(var(--rule) .5px,transparent .5px) -1px -1px/28px 28px;color:var(--ink);font:1.0625rem/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;-webkit-font-smoothing:antialiased}
.top{display:flex;align-items:center;justify-content:space-between;gap:1rem;max-width:var(--w,34rem);margin:0 auto;padding:1.25rem 1.25rem 0}
.top b{font-weight:800;letter-spacing:-.01em}
.top b::before{content:"";display:inline-block;width:.6rem;height:.6rem;margin-right:.55rem;background:var(--clay);border-radius:50%}
.top span,.label,dt,small,th{font-family:var(--mono);font-size:.72rem;letter-spacing:.14em;text-transform:uppercase;color:var(--ink3)}
main{max-width:var(--w,34rem);margin:1rem auto 3rem;padding:1.75rem 1.25rem 2rem;background:var(--panel);border:1px solid var(--rule);border-top:3px solid var(--ink)}
.wide{--w:62rem}
@media (min-width:36rem){main{margin-top:1.5rem;padding:2.25rem 2.25rem 2.5rem}.top{padding-top:2rem}}
@media (max-width:36rem){main{border-inline:0}}
h1,h2,h3{font-weight:800;letter-spacing:-.02em;line-height:1.1;margin:0}
h1{font-size:clamp(1.9rem,6.5vw,2.75rem);margin-bottom:1.25rem}
h2{font-size:1.4rem;margin:2.25rem 0 .75rem}
p{margin:0 0 1rem;max-width:44rem}
a{color:var(--link);text-underline-offset:.2em}
strong{font-weight:700}
dl{margin:0 0 1.5rem;border-block:1px solid var(--rule)}
dl div{display:grid;gap:.15rem;padding:.8rem 0}
dl div+div{border-top:1px solid var(--rule)}
@media (min-width:36rem){dl div{grid-template-columns:9rem 1fr;gap:1rem;align-items:baseline}}
dt{margin:0}dd{margin:0;overflow-wrap:anywhere}
.tag{display:inline-block;margin-left:.5rem;padding:.05rem .45rem;border:1px solid var(--ink3);border-radius:2px;font:.68rem var(--mono);letter-spacing:.1em;text-transform:uppercase;color:var(--ink2);vertical-align:.1em}
button,.button{display:inline-block;margin:.25rem .5rem .25rem 0;padding:.85em 1.5em;border:1px solid var(--clay);border-radius:3px;background:var(--clay);color:var(--on-clay);font:inherit;font-weight:700;line-height:1.2;text-decoration:none;cursor:pointer;transition:background 140ms,color 140ms}
button:hover,.button:hover{background:var(--clay-deep);border-color:var(--clay-deep)}
button.secondary{background:transparent;border-color:var(--ink);color:var(--ink)}
button.secondary:hover{background:var(--ink);color:var(--paper)}
form>button:first-of-type:last-of-type{width:100%}
@media (min-width:36rem){form>button:first-of-type:last-of-type{width:auto}}
:focus-visible{outline:3px solid var(--ink);outline-offset:3px;box-shadow:0 0 0 6px var(--paper)}
label{font-weight:600}
input:not([type=radio]):not([type=checkbox]){display:block;width:100%;max-width:26rem;margin:.35rem 0;padding:.65rem .75rem;border:1px solid var(--ink3);border-radius:3px;background:var(--paper);color:var(--ink);font:inherit}
input[type=radio],input[type=checkbox]{accent-color:var(--clay);margin-right:.5rem}
fieldset{margin:0 0 1rem;padding:.75rem 1rem 1rem;border:1px solid var(--rule)}
fieldset label{font-weight:400}
legend{padding:0 .4rem;font-weight:600}
small{display:block;text-transform:none;letter-spacing:.02em;font-size:.8rem}
[role=alert]{padding:.75rem 1rem;border-left:4px solid var(--clay);background:var(--paper);font-weight:600}
code{font-family:var(--mono);font-size:.95em}
p>code#agent-credential{display:block;padding:1rem;border:1px solid var(--ink);background:var(--paper);font-size:1.1rem;overflow-wrap:anywhere;user-select:all}
nav{margin-bottom:1.5rem;font-family:var(--mono);font-size:.85rem}
article{overflow-x:auto}
table{border-collapse:collapse;margin:1rem 0;min-width:100%}
th,td{padding:.55rem .75rem;border-bottom:1px solid var(--rule);text-align:left;vertical-align:top;white-space:pre-wrap}
thead th{border-bottom:1.5px solid var(--ink)}
tbody th{font-family:inherit;font-size:inherit;letter-spacing:0;text-transform:none;color:var(--ink);font-weight:700}
td button{margin:0;padding:.4em .9em;background:transparent;border-color:var(--ink);color:var(--ink)}
td button:hover,.button:hover{background:var(--ink);color:var(--paper)}
pre{white-space:pre-wrap;overflow-x:auto}
ul{padding-left:1.25rem}
[hidden]{display:none}
`.replace(/\n/g, '');
const PAGE_STYLE_HASH = createHash('sha256').update(PAGE_STYLE).digest('base64');

export function htmlPage(res: Response, title: string, content: string, status = 200, formRedirect?: string, wide = false): void {
  const target = formRedirect ? ` ${new URL(formRedirect).origin}` : '';
  res.status(status).set('Content-Security-Policy', `default-src 'none'; form-action 'self'${target}; frame-ancestors 'none'; base-uri 'none'; style-src 'sha256-${PAGE_STYLE_HASH}'`)
    .type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)} · Mars College</title><style>${PAGE_STYLE}</style></head><body${wide ? ' class="wide"' : ''}><header class="top"><b>Mars College</b><span>MCP</span></header><main><h1>${escapeHtml(title)}</h1>${content}</main></body></html>`);
}
