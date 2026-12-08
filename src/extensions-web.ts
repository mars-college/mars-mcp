import { timingSafeEqual } from 'node:crypto';
import express, { type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { discordConfigured } from './auth-config.js';
import { authHeaders, escapeHtml, htmlPage } from './auth-http.js';
import { hash, type AuthStore } from './auth-store.js';
import { isServicePrincipal, type AuthConfig, type Principal } from './auth-types.js';
import { getWebSession } from './auth-web-session.js';
import { ExtensionError, extensionToolName, type ExtensionAction, type ExtensionEntry, type Extensions } from './extensions.js';

const TITLE = 'Mars extensions';
const SIGN_IN = '<p><a class="button" href="/auth/extensions">Sign in with Discord</a></p>';
const BACK = '<p><a href="/extensions">Back to extensions</a></p>';
const Action = z.enum(['approve', 'reject', 'enable', 'disable']);
const Mutation = z.object({ revision: z.number().int().nonnegative().safe(), action: Action });
const FormMutation = Mutation.extend({
  revision: z.string().regex(/^\d+$/).transform(Number).pipe(Mutation.shape.revision),
});
const LABELS: Record<ExtensionAction, string> = {
  approve: 'Approve', reject: 'Reject', enable: 'Enable', disable: 'Disable',
};

const csrfFor = (token: string, slug: string, revision: number): string => hash(`${token}:extensions:${slug}:${revision}`);

function controls(entry: ExtensionEntry, token: string): string {
  const actions: ExtensionAction[] = entry.state === 'pending' ? ['approve', 'reject'] : [];
  actions.push(entry.enabled ? 'disable' : 'enable');
  const buttons = actions.map(action => `<button name="action" value="${action}"${action === 'reject' || action === 'disable' ? ' class="secondary"' : ''}>${LABELS[action]}</button>`).join('');
  return `<form method="post" action="/extensions/${escapeHtml(encodeURIComponent(entry.slug))}"><input type="hidden" name="revision" value="${entry.revision}"><input type="hidden" name="csrf" value="${csrfFor(token, entry.slug, entry.revision)}">${buttons}</form>`;
}

function render(res: Response, principal: Principal, token: string, extensions: Extensions): void {
  const organizer = principal.roles.includes('organizer');
  const entries = extensions.list(principal);
  const pending = organizer ? entries.filter(entry => entry.state === 'pending').length : 0;
  const rows = entries.map(entry => {
    const privateDetails = organizer || entry.owner === principal.subject;
    const tools = entry.tools?.map(tool => `<li><code>${escapeHtml(extensionToolName(entry.slug, tool.name))}</code></li>`).join('');
    const details = privateDetails
      ? `<div><dt>Server</dt><dd><code>${escapeHtml(entry.url)}</code></dd></div>${entry.report ? `<div><dt>Review · ${escapeHtml(entry.report.recommendation)}</dt><dd>${escapeHtml(entry.report.summary)}</dd></div>` : ''}${entry.issue ? `<div><dt>Issue</dt><dd>${escapeHtml(entry.issue)}</dd></div>` : ''}`
      : '';
    const status = privateDetails ? `<span class="tag">${escapeHtml(entry.state)}</span>${entry.enabled ? '' : '<span class="tag">Disabled</span>'}` : '';
    const metadata = `${tools ? `<div><dt>Tools</dt><dd><ul>${tools}</ul></dd></div>` : ''}${details}`;
    return `<section><h2>${escapeHtml(entry.name)}${status}</h2><p>${escapeHtml(entry.description)}</p>${metadata ? `<dl>${metadata}</dl>` : ''}${organizer ? controls(entry, token) : ''}</section>`;
  }).join('');
  htmlPage(res, TITLE, `${pending ? `<p role="status">${pending} ${pending === 1 ? 'extension' : 'extensions'} awaiting review.</p>` : ''}${rows || '<p>No extensions to show.</p>'}<p>Submit an extension with <code>extension_submit</code> in your MCP client.</p>`, 200, undefined, true);
}

export function extensionsWebRouter(store: AuthStore, config: AuthConfig, extensions: Extensions, bearer: RequestHandler): express.Router {
  const router = express.Router();
  router.use(authHeaders);
  router.get('/', (req, res) => {
    if (!discordConfigured(config)) {
      htmlPage(res, TITLE, '<p>Discord sign-in is not available yet.</p>', 503);
      return;
    }
    const session = getWebSession(req, store, config, 'extensions');
    if (!session) { htmlPage(res, TITLE, SIGN_IN); return; }
    render(res, session.principal, session.token, extensions);
  });

  router.post<'/:slug'>('/:slug', (req, res, next) => {
    if (req.is('application/json')) { next('route'); return; }
    if (!req.is('application/x-www-form-urlencoded')) { res.sendStatus(415); return; }
    next();
  }, express.urlencoded({ extended: false, limit: '8kb', parameterLimit: 3 }), (req, res) => {
    const session = getWebSession(req, store, config, 'extensions');
    if (!session) { htmlPage(res, TITLE, SIGN_IN, 403); return; }
    if (!session.principal.roles.includes('organizer')) {
      htmlPage(res, TITLE, `<p>Only organizers can manage extensions.</p>${BACK}`, 403);
      return;
    }
    const { principal, token } = session;
    const change = FormMutation.safeParse(req.body);
    if (!change.success) {
      htmlPage(res, TITLE, `<p>Invalid extension action.</p>${BACK}`, 400);
      return;
    }
    const { action, revision } = change.data;
    const csrf: unknown = req.body?.csrf;
    if (typeof csrf !== 'string' || !/^[a-f0-9]{64}$/.test(csrf) ||
        !timingSafeEqual(Buffer.from(csrf), Buffer.from(csrfFor(token, req.params.slug, revision)))) {
      htmlPage(res, TITLE, `<p>The form expired. Try again.</p>${BACK}`, 403);
      return;
    }
    try {
      extensions.change(principal, req.params.slug, revision, action);
      res.redirect(303, '/extensions');
    } catch (error) {
      if (!(error instanceof ExtensionError)) throw error;
      htmlPage(res, TITLE, `<p role="alert">${escapeHtml(error.message)}</p>${BACK}`, error.status);
    }
  });

  router.post<'/:slug'>('/:slug', bearer, express.json({ limit: '8kb' }), (req, res) => {
    const auth = req.auth;
    const subject = auth?.extra?.subject;
    const roles: unknown = auth?.extra?.roles;
    if (!auth || isServicePrincipal(auth) || typeof subject !== 'string' || !/^\d+$/.test(subject) ||
        !Array.isArray(roles) || !roles.every((role): role is string => typeof role === 'string') || !roles.includes('organizer')) {
      res.status(403).json({ error: 'Only Discord organizers can manage extensions.' });
      return;
    }
    const change = Mutation.safeParse(req.body);
    if (!change.success) { res.status(400).json({ error: 'Invalid extension action.' }); return; }
    try {
      extensions.change({ subject, roles }, req.params.slug, change.data.revision, change.data.action);
      res.status(204).end();
    } catch (error) {
      if (!(error instanceof ExtensionError)) throw error;
      res.status(error.status).json({ error: error.message });
    }
  });
  return router;
}
