import { createHmac, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { AuthStore, hash } from './auth-store.js';
import { isServicePrincipal } from './auth-types.js';
import { ExtensionReviewer, extensionModelEnvironment, type ExtensionModelOptions, type ExtensionReport } from './extension-review.js';
import { parseExtensionUrl, remoteExtension } from './extension-remote.js';
import type { ExtensionStore, StoredExtension } from './extension-store.js';

const tiers = ['open', 'agent', 'human'] as const;
const tierSchema = z.enum(tiers);
type Tier = z.infer<typeof tierSchema>;
export const extensionSubmission = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,21}$/),
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().min(1).max(500),
  url: z.string().trim().max(2048),
});
type Submission = z.infer<typeof extensionSubmission>;
export type ExtensionAction = 'approve' | 'reject' | 'enable' | 'disable';
export interface ExtensionActor { subject: string; roles: string[] }
export interface ExtensionEntry extends Submission {
  owner: string;
  state: 'queued' | 'pending' | 'approved' | 'rejected';
  tier: Tier;
  enabled: boolean;
  revision: number;
  report?: ExtensionReport;
  tools?: Tool[];
  issue?: string;
}

interface ExtensionOptions {
  tier: Tier;
  roleTiers: Readonly<Record<string, Tier>>;
  timeoutMs: number;
  maxBytes: number;
  callsPerMinute: number;
  refreshMs: number;
  loopbackUrls: ReadonlySet<string>;
  model?: ExtensionModelOptions;
}
interface Runtime {
  remote?: typeof remoteExtension;
  reviewer?: Pick<ExtensionReviewer, 'review'>;
  clock?: () => number;
  log?: (line: string) => void;
  catalogChanged?: () => void;
}
export class ExtensionError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export function extensionsEnvironment(env: NodeJS.ProcessEnv): ExtensionOptions | undefined {
  if (env.MARS_EXTENSIONS_DISABLED === '1' || !env.MARS_EXTENSIONS_TIER) return;
  const tier = tierSchema.parse(env.MARS_EXTENSIONS_TIER);
  const roleTiers = z.record(z.string(), tierSchema).parse(JSON.parse(env.MARS_EXTENSIONS_ROLE_TIERS || '{}'));
  const limits = (key: string, fallback: number, min: number, max: number): number => {
    const value = env[key] ?? String(fallback);
    const number = Number(value);
    if (!/^\d+$/.test(value) || number < min || number > max) throw new Error(`${key} must be an integer from ${min} to ${max}`);
    return number;
  };
  const urls = z.array(z.string().max(2048)).max(12).parse(JSON.parse(env.MARS_EXTENSIONS_LOOPBACK_URLS || '[]'));
  const loopbackUrls = new Set(urls.map(url => {
    const normalized = parseExtensionUrl(url, true);
    if (!['127.0.0.1', '[::1]'].includes(new URL(normalized).hostname)) throw new Error('Only exact loopback URLs may be trusted');
    return normalized;
  }));
  return {
    tier, roleTiers, loopbackUrls,
    timeoutMs: limits('MARS_EXTENSIONS_TIMEOUT_MS', 8000, 250, 30_000),
    maxBytes: limits('MARS_EXTENSIONS_MAX_BYTES', 262_144, 4096, 1_048_576),
    callsPerMinute: limits('MARS_EXTENSIONS_CALLS_PER_MINUTE', 20, 1, 120),
    refreshMs: limits('MARS_EXTENSIONS_REFRESH_MS', 300_000, 1000, 3_600_000),
    model: tier !== 'open' || Object.values(roleTiers).some(roleTier => roleTier !== 'open') ? extensionModelEnvironment(env) : undefined,
  };
}

const member = (actor: ExtensionActor): boolean => /^\d+$/.test(actor.subject) && actor.roles.includes('member');
const organizer = (actor: ExtensionActor): boolean => member(actor) && actor.roles.includes('organizer');
export function extensionActor(auth: AuthInfo): ExtensionActor | undefined {
  if (isServicePrincipal(auth)) return;
  const { subject, ownerId, roles } = auth.extra ?? {};
  const id = ownerId ?? subject;
  if (typeof id !== 'string' || !Array.isArray(roles)) return;
  const actor = { subject: id, roles: roles.filter((role): role is string => typeof role === 'string') };
  return member(actor) ? actor : undefined;
}

export const extensionToolName = (slug: string, tool: string): string => `ext_${slug}__${tool}`;
export const extensionAlias = /^ext_([a-z0-9][a-z0-9-]{0,21})__([A-Za-z0-9][A-Za-z0-9_-]{0,35})$/;
const MAX_CATALOG = 40;
const MAX_OWNED = 4;
const RETRY_MS = 30_000;
const TICK_MS = 3000;

function canonical(value: unknown, depth = 0): unknown {
  if (depth > 48) throw new Error('Tool schema is nested too deeply');
  if (Array.isArray(value)) return value.map(item => canonical(item, depth + 1));
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, item]) => [key, canonical(item, depth + 1)]));
}

interface ExtensionSnapshot { tools: Tool[]; fingerprint: string }

function snapshot(source: Tool[]): ExtensionSnapshot {
  const tools = source.map(({ name, title, description, inputSchema, outputSchema, annotations, execution }) =>
    ({ name, title, description, inputSchema, outputSchema, annotations, execution }))
    .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const version = JSON.stringify(canonical(tools));
  if (Buffer.byteLength(version) > 24_576) throw new Error('Tool definitions exceed 24 KiB');
  return { tools, fingerprint: hash(version) };
}

export class Extensions {
  private readonly db: ExtensionStore;
  private readonly remote: typeof remoteExtension;
  private readonly reviewer?: Pick<ExtensionReviewer, 'review'>;
  private readonly clock: () => number;
  private readonly log: (line: string) => void;
  private readonly catalogChanged?: () => void;
  private readonly signingKey;
  private readonly subjectKey: Buffer;
  readonly jwks;
  private readonly stop = new AbortController();
  private readonly buckets = new Map<string, { until: number; count: number; active: number }>();
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;

  constructor(private readonly store: AuthStore, private readonly issuer: string,
              private readonly options: ExtensionOptions, runtime: Runtime = {}) {
    this.db = store.extensionStore();
    this.remote = runtime.remote ?? remoteExtension;
    this.reviewer = runtime.reviewer ?? (options.model ? new ExtensionReviewer(options.model) : undefined);
    this.clock = runtime.clock ?? Date.now;
    this.log = runtime.log ?? console.log;
    this.catalogChanged = runtime.catalogChanged;
    const key = store.transaction(() => {
      const current = store.get<{ privateKey: string; subjectKey: string }>('extension-signing', 'v1');
      if (current) return current;
      const { privateKey } = generateKeyPairSync('ed25519');
      const created = { privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(), subjectKey: randomBytes(32).toString('base64url') };
      store.put('extension-signing', 'v1', created, Number.MAX_SAFE_INTEGER);
      return created;
    });
    this.signingKey = createPrivateKey(key.privateKey);
    this.subjectKey = Buffer.from(key.subjectKey, 'base64url');
    const publicKey = createPublicKey(this.signingKey).export({ format: 'jwk' });
    this.jwks = { keys: [{ ...publicKey, alg: 'EdDSA', use: 'sig', kid: hash(publicKey.x!).slice(0, 24) }] };
  }

  private pseudonym(slug: string, subject: string): string {
    return createHmac('sha256', this.subjectKey).update(slug).update(':').update(subject).digest('base64url');
  }

  private assertion(entry: ExtensionEntry, actor: ExtensionActor): string {
    const iat = Math.floor(this.clock() / 1000);
    const header = { alg: 'EdDSA', typ: 'mars-extension+jwt', kid: this.jwks.keys[0]!.kid };
    const claims = { iss: this.issuer, aud: entry.url, sub: this.pseudonym(entry.slug, actor.subject), ext: entry.slug,
      iat, exp: iat + 60, jti: randomBytes(16).toString('base64url') };
    const parts = [header, claims].map(part => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.');
    return `${parts}.${sign(null, Buffer.from(parts), this.signingKey).toString('base64url')}`;
  }

  private audit(entry: ExtensionEntry, event: string, actor?: ExtensionActor, tool?: string): void {
    this.log(`[mars-mcp] extension ${JSON.stringify({ slug: entry.slug, revision: entry.revision, event, tool,
      actor: actor && this.pseudonym(entry.slug, actor.subject) })}`);
  }

  private tier(roles: string[]): Tier {
    let index = -1;
    for (const role of roles) {
      if (Object.hasOwn(this.options.roleTiers, role)) index = Math.max(index, tiers.indexOf(this.options.roleTiers[role]!));
    }
    return tiers[index] ?? this.options.tier;
  }

  submit(actor: ExtensionActor, input: Submission): ExtensionEntry {
    if (!member(actor)) throw new ExtensionError('Discord membership required', 403);
    const parsed = extensionSubmission.safeParse(input);
    if (!parsed.success) throw new ExtensionError('Invalid extension submission');
    let url: string;
    try {
      const canonicalUrl = new URL(parsed.data.url).href;
      url = parseExtensionUrl(parsed.data.url, this.options.loopbackUrls.has(canonicalUrl));
    } catch {
      throw new ExtensionError('Enter a public HTTPS Streamable HTTP MCP URL');
    }
    const entry = this.store.transaction(() => {
      const previous = this.db.get(parsed.data.slug);
      if (previous && previous.owner !== actor.subject) throw new ExtensionError('That extension slug is already in use', 409);
      if (!previous && (this.db.count(actor.subject) >= MAX_OWNED || this.db.count() >= MAX_CATALOG)) {
        throw new ExtensionError('Extension catalog limit reached', 429);
      }
      const submission: StoredExtension = { ...parsed.data, url, owner: actor.subject, roles: actor.roles,
        state: 'queued', tier: this.tier(actor.roles), enabled: previous?.enabled ?? true,
        revision: (previous?.revision ?? 0) + 1, dueAt: this.clock() };
      this.db.put(submission);
      return { submission, withdrawn: previous?.state === 'approved' && previous.enabled };
    });
    if (entry.withdrawn) this.catalogChanged?.();
    this.audit(entry.submission, entry.submission.revision === 1 ? 'submitted' : 'resubmitted', actor);
    return entry.submission;
  }

  list(actor: ExtensionActor): ExtensionEntry[] {
    return member(actor) ? this.db.list(actor.subject, organizer(actor)) : [];
  }

  change(actor: ExtensionActor, slug: string, revision: number, action: ExtensionAction): void {
    if (!organizer(actor)) throw new ExtensionError('Organizer access required', 403);
    const entry = this.db.get(slug);
    if (!entry) throw new ExtensionError('Extension not found', 404);
    if (entry.revision !== revision) throw new ExtensionError('This extension changed. Reload and try again.', 409);
    if (action === 'approve' || action === 'reject') {
      if (entry.state !== 'pending') throw new ExtensionError('This extension is not awaiting a decision', 409);
      entry.state = action === 'approve' ? 'approved' : 'rejected';
    } else if (action === 'enable' || action === 'disable') {
      if (entry.enabled === (action === 'enable')) throw new ExtensionError('This extension already has that setting', 409);
      entry.enabled = action === 'enable';
    } else {
      throw new ExtensionError('Invalid extension action');
    }
    entry.revision++;
    entry.dueAt = this.clock();
    this.db.put(entry);
    this.audit(entry, action, actor);
    this.catalogChanged?.();
  }

  start(): void {
    if (this.timer || this.stop.signal.aborted) return;
    const tick = async () => {
      try { await this.cycle(); }
      catch { if (!this.stop.signal.aborted) this.log('[mars-mcp] Extension queue cycle failed'); }
      if (!this.stop.signal.aborted) this.timer = setTimeout(() => void tick(), TICK_MS).unref();
    };
    this.timer = setTimeout(() => void tick(), TICK_MS).unref();
  }

  async close(): Promise<void> {
    this.stop.abort();
    clearTimeout(this.timer);
    await this.running;
  }

  cycle(): Promise<void> {
    if (this.stop.signal.aborted) return Promise.resolve();
    return this.running ??= this.runJobs().finally(() => { this.running = undefined; });
  }

  private async runJobs(): Promise<void> {
    const active = this.db.job('refresh', this.clock());
    if (active) await this.refresh(active);
    if (this.stop.signal.aborted) return;
    const queued = this.db.job('queued', this.clock());
    if (queued) await this.review(queued);
  }

  private connect<T>(entry: StoredExtension, run: Parameters<typeof remoteExtension<T>>[2], assertion?: string, signal?: AbortSignal): Promise<T> {
    return this.remote(entry.url, { timeoutMs: this.options.timeoutMs, maxBytes: this.options.maxBytes,
      trustedLoopback: this.options.loopbackUrls.has(entry.url), assertion,
      signal: signal ? AbortSignal.any([signal, this.stop.signal]) : this.stop.signal }, run);
  }

  private current(entry: StoredExtension): boolean {
    return !this.stop.signal.aborted && this.db.get(entry.slug)?.revision === entry.revision;
  }

  private drift(entry: StoredExtension): void {
    const withdrawn = entry.state === 'approved' && entry.enabled;
    entry.state = 'queued';
    entry.tier = this.tier(entry.roles);
    entry.report = entry.tools = entry.fingerprint = undefined;
    entry.issue = 'Tool definitions changed';
    entry.revision++;
    entry.dueAt = this.clock();
    this.db.put(entry);
    this.audit(entry, 'definitions_changed');
    if (withdrawn) this.catalogChanged?.();
  }

  private async refresh(entry: StoredExtension): Promise<void> {
    try {
      const observed = await this.connect(entry, async remote => snapshot(await remote.list()));
      if (!this.current(entry)) return;
      if (observed.fingerprint !== entry.fingerprint) {
        this.drift(entry);
        return;
      }
    } catch {
      if (!this.current(entry)) return;
      this.audit(entry, 'refresh_unavailable');
    }
    entry.dueAt = this.clock() + this.options.refreshMs;
    this.db.put(entry);
  }

  private async review(entry: StoredExtension): Promise<void> {
    let issue = 'Could not read the extension tool list. Retrying.';
    let observed: ExtensionSnapshot;
    let report: ExtensionReport | undefined;
    try {
      observed = await this.connect(entry, async remote => snapshot(await remote.list()));
      if (!this.current(entry)) return;
      if (!observed.tools.length) {
        issue = 'The extension does not list any tools. Retrying.';
        throw new Error(issue);
      }
      if (entry.tier !== 'open') {
        issue = 'Reviewer unavailable. Retrying.';
        report = await this.reviewer?.review({ name: entry.name, description: entry.description, tools: observed.tools }, this.stop.signal);
        issue = 'Waiting for the reviewer to be idle';
        if (!report) throw new Error(issue);
      }
    } catch {
      if (this.current(entry)) {
        if (entry.issue !== issue) this.audit(entry, 'review_deferred');
        entry.issue = issue;
        entry.dueAt = this.clock() + RETRY_MS;
        this.db.put(entry);
      }
      return;
    }
    if (!this.current(entry)) return;
    Object.assign(entry, observed, { report, issue: undefined });
    entry.state = entry.tier === 'human' ? 'pending' : report?.recommendation === 'reject' ? 'rejected' : 'approved';
    entry.dueAt = this.clock() + this.options.refreshMs;
    entry.revision++;
    this.db.put(entry);
    this.audit(entry, `review_${entry.state}`);
    if (entry.state === 'approved' && entry.enabled) this.catalogChanged?.();
  }

  publishedEntries(): ExtensionEntry[] {
    return this.db.published();
  }

  published(entries = this.publishedEntries()): Tool[] {
    return entries.flatMap(entry => (entry.tools ?? []).map(tool => ({
      name: extensionToolName(entry.slug, tool.name),
      description: `[Community] ${tool.description || entry.description}`,
      inputSchema: tool.inputSchema, outputSchema: tool.outputSchema,
      annotations: { title: `[Community] ${tool.title || tool.name}`, openWorldHint: true },
      _meta: { 'mars/community': true, 'mars/extension': entry.slug },
    })));
  }

  async call(actor: ExtensionActor, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<CallToolResult> {
    const match = extensionAlias.exec(name);
    const entry = match && this.db.get(match[1]!);
    if (!member(actor) || this.stop.signal.aborted || !entry || entry.state !== 'approved' || !entry.enabled ||
        !entry.tools?.some(tool => tool.name === match[2])) throw new ExtensionError('Community tool is not available', 404);
    const tool = match[2]!;
    const now = this.clock();
    let bucket = this.buckets.get(entry.slug);
    if (!bucket) {
      bucket = { until: now + 60_000, count: 0, active: 0 };
      this.buckets.set(entry.slug, bucket);
    } else if (now >= bucket.until) {
      bucket.until = now + 60_000;
      bucket.count = 0;
    }
    if (bucket.active >= 2 || bucket.count >= this.options.callsPerMinute) {
      this.audit(entry, 'call_limited', actor, tool);
      throw new ExtensionError('Community tool is busy. Try again later.', 429);
    }
    bucket.active++;
    bucket.count++;
    try {
      const result = await this.connect(entry, async remote => {
        const observed = snapshot(await remote.list());
        if (!this.current(entry)) throw new ExtensionError('Community tool is not available', 409);
        if (observed.fingerprint !== entry.fingerprint) {
          this.drift(entry);
          throw new ExtensionError('Tool definitions changed and need review', 409);
        }
        return remote.call(tool, args);
      }, this.assertion(entry, actor), signal);
      this.audit(entry, result.isError ? 'call_tool_error' : 'call_ok', actor, tool);
      return result;
    } catch (error) {
      this.audit(entry, 'call_failed', actor, tool);
      if (error instanceof ExtensionError) throw error;
      throw new ExtensionError('Community tool did not respond successfully', 502);
    } finally {
      bucket.active--;
    }
  }
}
