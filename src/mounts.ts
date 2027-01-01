import { createPrivateKey, createPublicKey, randomUUID, sign, verify, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { hash, now, type AuthStore } from './auth-store.js';
import { isServicePrincipal, type AuthConfig } from './auth-types.js';
import { communityRoles, DiscordMember, fetchGuildMember } from './discord-membership.js';
import { deliverEditorLink, editorSettings, editorTool, mintTool, prepareTool } from './editor-link.js';
import { parseExtensionUrl, remoteExtension } from './extension-remote.js';
import { generatedPlayer } from './generated-play.js';
import { pageSettings } from './generated-page.js';
import type { PeopleNames } from './people-names.js';

const kioskId = z.string().regex(/^kiosk:[a-z0-9][a-z0-9-]{0,63}$/);
const kioskChannelFields = ['name', 'number', 'callsign', 'description', 'first', 'last'];
const configSchema = z.strictObject({
  privateKey: z.string(),
  bridge: z.strictObject({ service: z.string().min(1), publicKey: z.string(),
    pages: pageSettings.optional(),
    kiosk: z.strictObject({ subject: kioskId, publicKey: z.string() }).optional() }).optional(),
  characterBridge: z.strictObject({ service: z.string().min(1), publicKey: z.string() }).optional(),
  editor: editorSettings.optional(),
  // Read-mostly service agents (gene's house agent "saturn-agent"). They act as one fixed Discord member
  // (whose membership is re-checked on every call), never as an organizer, with the readerTools ceiling.
  readers: z.array(z.strictObject({ service: z.string().min(1), actsAs: z.string().regex(/^\d{17,20}$/),
    screens: z.boolean().optional() })).max(4).optional(),
  upstreams: z.array(z.strictObject({ prefix: z.enum(['cable', 'cuelight', 'home']), url: z.string(),
    bearer: z.string().regex(/^[\w-]{43,128}$/), caFile: z.string().optional() })).min(1).max(3),
});
const discordId = z.string().regex(/^\d{17,20}$/);
// A short-lived fixture can test the actual mount but can never speak as a
// member. Membership is checked live, attribution is a separate eval actor.
const evalWindow = z.strictObject({ tokenSha256: z.string().regex(/^[a-f0-9]{64}$/),
  publicKey: z.string(), memberId: discordId, expiresAt: z.int(),
  screen: z.strictObject({ url: z.url({ protocol: /^https$/ }).max(2048) }).optional(),
  lifecycle: z.literal(true).optional(),
  tune: z.strictObject({ node: z.string().min(1), channel: z.union([z.int().positive(), z.string().min(1)]),
    steps: z.literal(true).optional() }).optional(),
  catalog: z.literal(true).optional() }).refine(window =>
    [window.catalog, window.screen, window.lifecycle, window.tune].filter(Boolean).length <= 1);
// Passed directly by the disposable harness. Not expressible in env or JSON.
export const isolatedLifecycle = Symbol('isolated Cable lifecycle');
export const isolatedTune = Symbol('isolated Cable tuning');
export const isolatedGenerated = Symbol('isolated generated media');
type GeneratedLab = { kind: typeof isolatedGenerated; root: string; screens: readonly string[] };
const tuneTools = ['cable__tune', 'cable__now_playing'];
const lifecycleTools = ['cable__channel_create', 'cable__channel_retire', 'cable__channel_delete'];
const lifecycleResult = z.object({ channelId: z.uuid(), version: z.int() });
const screenTools = ['cuelight__list_nodes', 'cuelight__play'];
const cableFixture = ['cable__channels', 'cable__channel_create'];
const catalogFixture = ['cable__channels', 'cuelight__list_nodes'];
// Chiba's prompt and dispatcher share the same ceiling, independent of new
// product releases. Other clients discover the full role/grant intersection.
// The home layer (gene's home-mcp for the Chiba building, prefix "home"): HOME-LAYER.md.
const homeSelf = 'agent:chiba';   // the delegation subject when Chiba acts for itself (home-mcp accepts it)
export const homeTools = ['lights_list', 'lights_set', 'light_schedule', 'light_schedule_add', 'light_schedule_remove',
  'weather', 'home_now', 'events', 'days', 'digest', 'search', 'timeline', 'recall', 'similar', 'power', 'air',
  'power_watch', 'power_alert_rule', 'power_switch', 'power_bank_setting', 'campus', 'campus_view', 'campus_edit',
  'camera_look', 'event', 'look_back', 'evidence_save'].map(name => `home__${name}`);
// Camera pictures (gene, 21 Dec 2026: "Allow pictures" for Chiba): a live still, an event's key frame, frames from the
// recording, a still or clip saved into Chiba's workspace. Chiba only: members' own agents (OAuth) keep captions.
// power_switch (gene, 28 Dec 2026): a battery bank's AC or DC output, through Chiba only; home-mcp lets through only
// gene, Freeman and jmill, by the verified Discord sender, never a job or the kiosk (agent:chiba).
// power_bank_setting (gene, 31 Dec 2026): a bank's other settings (e.g. AC charging speed), same three people.
export const chibaOnlyHomeTools = new Set(['home__camera_look', 'home__event', 'home__look_back', 'home__evidence_save', 'home__power_switch',
  'home__power_bank_setting']);
// A mounted call gets 30 s; home-mcp's campus pictures and what-if edits get 75 s (a CPU render, which home-mcp
// waits for up to 50 s before it hands back a job id to ask again with); a saved clip (cut, re-encoded, installed) 75 s.
const slowHomeTools = new Set(['home__campus_view', 'home__campus_edit', 'home__evidence_save']);
export const callTimeoutMs = (name: string) => slowHomeTools.has(name) ? 75_000 : 30_000;
// Long mounted calls follow the job contract (20 Dec; gene's mcp/README.md "Long work: the job contract"). A web
// import (cuelight__play / import_media of a URL, cable__lineup_add with webUrl) can outlast OpenClaw's 60 s MCP
// request limit, so mars-mcp waits at most jobWaitMs; if the remote call isn't done it answers
// {job, status: "working", say} and keeps the call running here. The same tool with only {"job": id} answers at once
// from the store (chiba-social's owed results check that way and post the outcome in the conversation). Jobs live
// in the auth store's database, so a restart keeps them; a call cut off by a restart reads as "interrupted".
export const jobTools = new Set(['cuelight__play', 'cuelight__import_media', 'cable__lineup_add']);
export const isJobTool = (name: string, args: Record<string, unknown>) =>
  jobTools.has(name) && (name !== 'cable__lineup_add' || Object.hasOwn(args, 'webUrl'));
const jobId = /^mj-[a-f0-9]{16}$/;
const jobKeepSeconds = 2 * 86_400;
// An identical request (same caller, member, tool and arguments) while the first is still running joins it, and one
// that finished in the last minute gets the same answer: a retry after a timeout must not play or import twice.
const jobSameWindowSeconds = 60;
type MountJob = { id: string; tool: string; owner: string; boot: string; shows?: string; status: 'working' | 'done' | 'failed';
  startedAt: number; finishedAt?: number; result?: CallToolResult; error?: string; interrupted?: boolean };
const jobWhat = (tool: string) => tool === 'cuelight__play' ? 'putting that on the screen (the video is fetched first)'
  : tool === 'cuelight__import_media' ? 'importing that media' : 'adding that web page or video to the lineup';
const jobText = (body: Record<string, unknown>): CallToolResult => ({ content: [{ type: 'text', text: JSON.stringify(body) }] });
const kioskTools = ['cuelight__list_nodes', 'cuelight__clear_override', 'cable__channels', 'cable__channel_create',
  'cable__lineup_add', 'cable__lineup_reorder', 'cable__tune', 'cable__now_playing'];
const chibaTools = [...kioskTools, 'cuelight__play', 'cuelight__now_playing',
  'cable__channel_update', 'cable__channel_retire', 'cable__channel_delete', ...homeTools,
  // Full member-level command of Cable and Cuelight (19 Dec audit, docs/devices/screens.md in gene's repo).
  // Organizer-only tools stay out through allowed(); uploads, byte reads, software, releases and audit are left out.
  ...['channel_get', 'channel_standby', 'lineup_get', 'lineup_remove', 'presentation', 'skins', 'deployment_get',
    'screen_get', 'screen_update', 'media', 'media_get', 'playlists', 'playlist_get', 'blocks', 'block_get',
    'block_create', 'block_update', 'block_delete', 'programs', 'program_get', 'program_create', 'program_update',
    'program_delete'].map(name => `cable__${name}`),
  ...['get_node', 'get_node_status', 'get_node_capabilities', 'get_node_assignment', 'put_node_assignment',
    'list_assignments', 'get_node_placements', 'create_node_placement', 'delete_node_placement',
    'update_screen_preferences', 'list_media', 'get_media', 'import_media', 'update_media', 'list_playlists',
    'get_playlist', 'create_playlist', 'update_playlist', 'list_compositions', 'get_composition',
    'create_composition', 'update_composition', 'delete_composition', 'list_profiles', 'get_profile']
    .map(name => `cuelight__${name}`)];
// A reader sees the screens and the catalog; with screens: true it may also play and tune. Never home__*.
const readerTools = ['cuelight__list_nodes', 'cable__channels', 'cable__now_playing'];
const readerScreenTools = [...readerTools, 'cuelight__play', 'cable__tune'];
const guide = z.object({
  channels: z.array(z.object({ name: z.string(), number: z.int(), retired: z.boolean() })),
  nextOffset: z.int().positive().nullish(),
});
// Consume only the latest server-issued offset or cursor. Stop at the target
// or the traversal bound, even when the upstream advertises another page.
const maxListingPages = 32;
const screenPage = z.object({
  items: z.array(z.object({ name: z.string() })),
  page: z.object({ nextCursor: z.string().max(2048).nullish() }).optional(),
});
const playback = z.object({
  node: z.object({ name: z.literal('QA screen') }), playing: z.boolean(), mediaId: z.uuid(),
  mediaKind: z.literal('file'), assignedGeneration: z.int().positive(),
});
const attestation = z.strictObject({ type: z.literal('mcp-requester-v1'), sub: discordId.or(kioskId), op: z.string(),
  hash: z.string(), iat: z.int(), exp: z.int(), jti: z.uuid() });
interface MountedTools {
  matches(name: string): boolean;
  list(): Promise<Tool[]>;
  call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<CallToolResult>;
}
export interface Mounts {
  forPrincipal(auth: AuthInfo): MountedTools | undefined;
  evaluation(header: string | undefined): MountedTools | undefined;
  /** The Discord member in the bridge's signed requester proof for this exact first-party call (e.g. calendar writes). Throws if invalid. */
  verifyRequester(auth: AuthInfo, op: string, args: Record<string, unknown>, proof: string): string;
}

// A community submission can never supply this configuration, receive a real
// Discord subject or select an address for a first-party request.
export function createMounts(env: NodeJS.ProcessEnv, config: AuthConfig, store: AuthStore, people: PeopleNames,
  changed: () => void, discord: typeof fetch = fetch,
  capability?: typeof isolatedLifecycle | typeof isolatedTune | GeneratedLab): Mounts | undefined {
  if (env.MARS_MCP_MOUNTS === undefined) return;
  try {
    const settings = configSchema.parse(JSON.parse(env.MARS_MCP_MOUNTS));
    const key = createPrivateKey({ key: Buffer.from(settings.privateKey, 'base64url'), format: 'der', type: 'pkcs8' });
    const verifiers = new Map<string, KeyObject>();
    const signer = createPublicKey(key);
    if (key.asymmetricKeyType !== 'ed25519') throw new Error();
    for (const bridge of [settings.bridge, settings.characterBridge]) {
      if (!bridge) continue;
      const subject = `service:${bridge.service}`;
      const verifier = createPublicKey({ key: Buffer.from(bridge.publicKey, 'base64url'), format: 'der', type: 'spki' });
      if (verifier.asymmetricKeyType !== 'ed25519' || verifier.equals(signer) || verifiers.has(subject) ||
          [...verifiers.values()].some(k => k.equals(verifier))) throw new Error();
      verifiers.set(subject, verifier);
    }
    const kiosk = settings.bridge?.kiosk;
    const kioskKey = kiosk && createPublicKey({ key: Buffer.from(kiosk.publicKey, 'base64url'), format: 'der', type: 'spki' });
    if (kioskKey && (kioskKey.asymmetricKeyType !== 'ed25519' || kioskKey.equals(signer) ||
        [...verifiers.values()].some(k => k.equals(kioskKey)))) throw new Error();
    if (new Set(settings.upstreams.map(u => u.prefix)).size !== settings.upstreams.length) throw new Error();
    const readers = settings.readers ?? [];
    const bridgeNames = [settings.bridge?.service, settings.characterBridge?.service];
    if (new Set(readers.map(r => r.service)).size !== readers.length || readers.some(r => bridgeNames.includes(r.service))) throw new Error();
    const gateway = env.MARS_MCP_MEMBER_GATEWAY === '1';
    if (settings.editor && (gateway || !settings.bridge || !settings.upstreams.some(u => u.prefix === 'cable') ||
        !settings.upstreams.some(u => u.prefix === 'cuelight'))) throw new Error();
    if (gateway ? config.discordBotToken || !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(env.MARS_GATEWAY_URL ?? '') ||
        !env.MARS_GATEWAY_TOKEN || !/^\d+$/.test(config.discordGuildId) : !config.discordBotToken) throw new Error();
    async function membership(sub: string) {
      if (!gateway) return fetchGuildMember(discord, config, sub);
      // The dev gateway owns its bot credential. Neither a caller nor the
      // upstream receives it, or selects the guild, route or HTTP method.
      const response = await discord(`${env.MARS_GATEWAY_URL}/v1/guilds/${config.discordGuildId}/members/${sub}`, {
        headers: { Authorization: `Bearer ${env.MARS_GATEWAY_TOKEN}` }, redirect: 'error', signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) { await response.body?.cancel(); return null; }
      const member = DiscordMember.parse(await response.json());
      return member.pending ? null : member;
    }
    const fixture = env.MARS_MCP_EVAL === undefined ? undefined : evalWindow.parse(JSON.parse(env.MARS_MCP_EVAL));
    // Only a disposable, in-process lab may exercise destructive operations.
    if (fixture?.lifecycle && (capability !== isolatedLifecycle || config.databasePath !== ':memory:')) throw new Error();
    if (fixture?.tune && (capability !== isolatedTune || config.databasePath !== ':memory:')) throw new Error();
    const lab = typeof capability === 'object' && capability.kind === isolatedGenerated ? capability : undefined;
    if (lab && (!fixture || config.databasePath !== ':memory:' || fixture.catalog || fixture.screen ||
        !lab.screens.length || lab.screens.length > 8)) throw new Error();
    const playGenerated = generatedPlayer(lab?.root, settings.bridge?.pages);
    const fixtureKey = fixture && createPublicKey({ key: Buffer.from(fixture.publicKey, 'base64url'), format: 'der', type: 'spki' });
    if (fixture && (fixture.expiresAt > now() + 480 || fixtureKey?.asymmetricKeyType !== 'ed25519' ||
        fixtureKey.equals(signer) || kioskKey?.equals(fixtureKey) || [...verifiers.values()].some(k => k.equals(fixtureKey)))) throw new Error();
    const credentials = new Set(config.servicePrincipals?.flatMap(p => [p.tokenSha256, p.previous?.tokenSha256]));
    if (config.discordBotToken) credentials.add(hash(config.discordBotToken));
    if (env.MARS_GATEWAY_TOKEN) credentials.add(hash(env.MARS_GATEWAY_TOKEN));
    if (fixture) {
      if (credentials.has(fixture.tokenSha256)) throw new Error();
      credentials.add(fixture.tokenSha256);
    }
    const destinations = new Set<string>();
    const sources = settings.upstreams.map(source => {
      const url = parseExtensionUrl(source.url, true);
      const endpoint = new URL(url);
      const loopback = source.prefix === 'cuelight';
      if (endpoint.search || loopback && (endpoint.protocol !== 'https:' || endpoint.pathname !== '/mcp' || !source.caFile)) throw new Error();
      const digest = hash(source.bearer);
      if (credentials.has(digest) || destinations.has(url)) throw new Error();
      credentials.add(digest);
      destinations.add(url);
      const prefix = source.prefix + '__';
      const mount = { bearer: source.bearer, ca: source.caFile ? readFileSync(source.caFile) : undefined, loopback };
      const options = { trustedLoopback: true, timeoutMs: 5000, maxBytes: 2 * 1024 * 1024, mount };
      let cached: Tool[] = [];
      let until = 0;
      // gene, 21 Dec 2026: one slow or failed listing (heavy IO on saturn) must not empty the catalog, or Chiba
      // gets "Unknown tool id". Keep the last good list for keepMs after the last success; calls then fail with a
      // clear "could not reach" until the mount answers again or the window ends.
      const keepMs = 5 * 60_000;
      let lastGood = 0;
      let pending: Promise<Tool[]> | undefined;
      async function list(): Promise<Tool[]> {
        if (Date.now() < until) return cached;
        pending ??= remoteExtension(url, options, remote => remote.list()).then(tools => {
          const next = tools.map(tool => ({ ...tool, name: prefix + tool.name }));
          const notify = until && JSON.stringify(cached) !== JSON.stringify(next);
          cached = next;
          lastGood = Date.now();
          until = Date.now() + 30_000;
          if (notify) changed();
          return cached;
        }, () => {
          until = Date.now() + 5000;
          if (cached.length && Date.now() - lastGood < keepMs) return cached;
          const notify = cached.length;
          cached = [];
          if (notify) changed();
          return cached;
        }).finally(() => { pending = undefined; });
        return pending;
      }
      return { prefix, url, options, list };
    });
    const editor = settings.editor && {
      settings: settings.editor, token: config.discordBotToken!,
      control: sources.find(source => source.prefix === 'cuelight__')!,
    };
    async function mountedCatalog() {
      const pages = await Promise.all(sources.map(source => source.list()));
      const editorGranted = editor && pages.some(page => page.some(t => t.name === prepareTool)) &&
        pages.some(page => page.some(t => t.name === mintTool));
      return { pages, editorGranted };
    }
    function requester(verifier: KeyObject | undefined, proof: unknown, name: string, args: Record<string, unknown>, allowKiosk: boolean): string {
      if (!verifier || typeof proof !== 'string' || proof.length > 2048) throw new Error();
      const parts = proof.split('.');
      if (parts.length !== 2) throw new Error();
      const data = attestation.parse(JSON.parse(Buffer.from(parts[0]!, 'base64url').toString()));
      const key = data.sub.startsWith('kiosk:') ? allowKiosk && data.sub === kiosk?.subject && kioskKey : verifier;
      if (!key || !verify(null, Buffer.from(parts[0]!), key, Buffer.from(parts[1]!, 'base64url'))) throw new Error();
      const time = now();
      if (data.op !== name || data.hash !== hash(JSON.stringify(args)) || data.iat > time + 5 || data.exp <= time ||
          data.exp <= data.iat || data.exp - data.iat > 60) throw new Error();
      store.transaction(() => {
        if (store.get('mount-proof', data.jti)) throw new Error();
        store.put('mount-proof', data.jti, true, data.exp);
      });
      return data.sub;
    }
    // ---- long calls: the job store (see jobTools) ----
    const boot = randomUUID();
    const jobWaitMs = Math.max(100, Number(env.MARS_MCP_JOB_WAIT_MS) || 40_000);
    const jobCeilingMs = Math.max(jobWaitMs, Number(env.MARS_MCP_JOB_CEILING_MS) || 30 * 60_000);
    const saveJob = (job: MountJob) => store.put('mount-job', job.id, job, job.startedAt + jobKeepSeconds);
    function pendingShape(job: MountJob, joined = false): CallToolResult {
      return jobText({ job: job.id, status: 'working', tool: job.tool, ...(job.shows && { shows: job.shows }),
        startedAt: new Date(job.startedAt * 1000).toISOString(),
        ...(joined && { note: 'the same request was already running; this is that job, not a second one' }),
        say: `Still ${jobWhat(job.tool)}: it takes a while. Tell them it's under way and that the outcome will be ` +
          `posted here when it's done. Don't call it again and don't say it failed or timed out; to check yourself, ` +
          `call this tool with only {"job": "${job.id}"}.` });
    }
    // What a check returns: the pending shape, the finished result led by a contract line, or {status: "failed"}.
    function answer(job: MountJob): CallToolResult {
      if (job.status === 'working') return pendingShape(job);
      if (job.status === 'failed') return jobText({ job: job.id, status: 'failed', tool: job.tool, error: job.error,
        ...(job.interrupted && { interrupted: true }) });
      const result = job.result ?? { content: [] };
      const words = result.content.filter(c => c.type === 'text').map(c => (c as { text: string }).text).join(' ');
      if (result.isError) return jobText({ job: job.id, status: 'failed', tool: job.tool, error: words.slice(0, 600) || 'the tool returned an error' });
      let summary: unknown = result.structuredContent;
      if (summary === undefined) { try { summary = JSON.parse(words); } catch { summary = words.slice(0, 2000); } }
      return { ...result, content: [{ type: 'text', text: JSON.stringify({ job: job.id, status: 'done', tool: job.tool,
        ok: true, finishedAt: new Date((job.finishedAt ?? now()) * 1000).toISOString(), result: summary }) }, ...result.content] };
    }
    function readJob(id: string, owner: string): MountJob | undefined {
      const job = store.get<MountJob>('mount-job', id);
      if (!job || job.owner !== owner) return undefined;
      if (job.status === 'working' && job.boot !== boot) {
        // mars-mcp restarted while the remote call was running: its answer is lost. Say so, never guess.
        Object.assign(job, { status: 'failed', interrupted: true, finishedAt: now(), error: 'mars-mcp restarted while ' +
          'this was running, so its outcome is unknown: it may or may not have happened. Look before trying again ' +
          '(the screen, or the media list).' });
        saveJob(job);
      } else if (job.status === 'working' && (now() - job.startedAt) * 1000 > jobCeilingMs + 60_000) {
        Object.assign(job, { status: 'failed', finishedAt: now(), error: `no answer after ${Math.round(jobCeilingMs / 60_000)} minutes` });
        saveJob(job);
      }
      return job;
    }
    // Run a slow remote call as a job: wait up to jobWaitMs, else hand back the pending shape and finish in the
    // background. The remote call gets its own deadline, never the request's signal (the caller leaving must not
    // cancel work a member asked for).
    async function runAsJob(name: string, owner: string, same: string, shows: string,
      call: (signal: AbortSignal) => Promise<CallToolResult>): Promise<CallToolResult> {
      const sameKey = hash(same);
      const prior = store.get<string>('mount-job-same', sameKey);
      const previous = prior ? readJob(prior, owner) : undefined;
      if (previous?.status === 'working') return pendingShape(previous, true);
      if (previous?.status === 'done' && now() - (previous.finishedAt ?? 0) <= jobSameWindowSeconds) return previous.result!;
      const job: MountJob = { id: 'mj-' + randomUUID().replace(/-/g, '').slice(0, 16), tool: name, owner, boot, shows: shows || undefined, status: 'working', startedAt: now() };
      saveJob(job);
      store.put('mount-job-same', sameKey, job.id, job.startedAt + jobKeepSeconds);
      let full: CallToolResult | undefined;
      const work = call(AbortSignal.timeout(jobCeilingMs)).then(result => {
        full = result;
        // Keep what a check needs; a huge answer is cut to its text.
        const size = JSON.stringify(result).length;
        const kept: CallToolResult = size <= 256 * 1024 ? result : { isError: result.isError,
          content: [{ type: 'text', text: result.content.filter(c => c.type === 'text').map(c => (c as { text: string }).text).join(' ').slice(0, 8000) }] };
        Object.assign(job, { status: 'done', finishedAt: now(), result: kept });
      }, (error: unknown) => {
        Object.assign(job, { status: 'failed', finishedAt: now(),
          error: error instanceof Error && error.message ? error.message.slice(0, 300) : 'the mounted tool could not be reached' });
      }).then(() => {
        saveJob(job);
        console.info(JSON.stringify({ mountJob: job.id, tool: name, status: job.status, seconds: (job.finishedAt ?? now()) - job.startedAt }));
      }).catch(() => console.error(`[mars-mcp] mount job ${job.id} could not be saved`));
      let timer: NodeJS.Timeout | undefined;
      const settled = await Promise.race([work.then(() => true), new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), jobWaitMs); })]);
      clearTimeout(timer);
      if (settled) {
        if (job.status === 'done') return full ?? job.result!;
        throw new Error(job.error);
      }
      console.info(JSON.stringify({ mountJob: job.id, tool: name, status: 'working', waitedMs: jobWaitMs }));
      return pendingShape(job);
    }
    // Share the rolling limit across clients and screens for one verified
    // requester. Never hold the store transaction during an upstream call.
    function admit(bucket: string, subject: string) {
      return store.transaction(() => {
        const time = Date.now();
        const recent = (store.get<number[]>(bucket, subject) ?? []).filter(at => at > time - 60_000);
        if (recent.length >= 20) return false;
        recent.push(time);
        store.put(bucket, subject, recent, Math.ceil(time / 1000) + 60);
        return true;
      });
    }
    function tools(auth: AuthInfo, window?: z.output<typeof evalWindow>): MountedTools | undefined {
      const { subject, ownerId, roles } = auth.extra ?? {};
      const service = isServicePrincipal(auth);
      const character = service && settings.characterBridge && subject === `service:${settings.characterBridge.service}`;
      const verifier = service && subject === auth.clientId ? verifiers.get(auth.clientId) : undefined;
      const reader = service && !window && subject === auth.clientId
        ? readers.find(entry => subject === `service:${entry.service}`) : undefined;
      if (!Array.isArray(roles) || !(roles.includes('mars-2027') || roles.includes('organizer') ||
          character && roles.includes('character-screens'))) return;
      if (service && !window && !verifier && !reader) return;
      const user = discordId.safeParse(ownerId ?? subject);
      if (!service && !user.success) return;
      const find = (name: string) => sources.find(source => name.startsWith(source.prefix));
      const generatedLab = window && lab;
      const chiba = service && !window && subject === `service:${settings.bridge?.service}` && !character;
      const limitedTools = generatedLab ? ['cuelight__play'] : window?.tune ? tuneTools : window?.lifecycle ? lifecycleTools
        : window?.catalog ? catalogFixture : character || window?.screen ? screenTools
        : window ? cableFixture : reader ? (reader.screens ? readerScreenTools : readerTools) : service ? chibaTools : undefined;
      const allowed = (tool: Tool, organizer: boolean) => {
        const role = tool._meta?.['mcp/role'];
        // Never publish or pass through a credential-producing operation, even
        // if a product marks it as member-accessible or uses our local alias.
        if (tool.name === prepareTool || tool.name === mintTool || tool.name === editorTool.name) return false;
        if (chibaOnlyHomeTools.has(tool.name) && !chiba) return false;
        return (!limitedTools || limitedTools.includes(tool.name)) &&
          (role === 'member' || role === 'organizer' && organizer && !service);
      };
      return {
        matches: name => !!find(name) && /^[a-z]+__[a-z][a-z0-9_]{0,44}$/.test(name),
        async list() {
          const { pages, editorGranted } = await mountedCatalog();
          const tools = pages.flat().filter(tool => allowed(tool, roles.includes('organizer')));
          if (chiba && editorGranted) tools.push(editorTool);
          // OpenClaw revalidates the resolved tool after its requester hook.
          // Keep upstream schemas strict and unchanged for every other client.
          if (!service || reader) return tools;
          return tools.map(tool => {
            if (tool.name === 'cuelight__play') {
              const properties = { ...tool.inputSchema.properties };
              delete properties.override;
              let description = 'Play mediaId or a public HTTPS url on one named screen until cleared. Choose at most one return time. Only playing=true confirms playback.';
              if (chiba && settings.bridge?.pages) {
                properties.url = { type: 'string', minLength: 1, maxLength: 1_048_592 };
                description += ' For a new static page, set url to generated:html: followed by HTML, or generated:files: followed by a JSON object mapping relative filenames to contents, including index.html. Use base64 for images.';
              }
              tool = { ...tool, description, inputSchema: { ...tool.inputSchema, properties } };
            }
            // A long call may answer {job, status: "working"}; the same tool with only {"job": id} checks on it.
            const long = !window && jobTools.has(tool.name);
            const required = long ? (tool.inputSchema.required ?? []) : undefined;
            const generatedHint = (chiba || generatedLab) && tool.name === 'cuelight__play';
            const description = !generatedHint && !long ? tool.description : (generatedHint
              ? tool.description + ' For the latest image or video generated here for this person within 10 minutes, set url to generated:current.'
              : tool.description ?? '') + (long ? ` A web import can take minutes: then the answer is {job, status: "working", say} and ` +
                `the outcome is posted in the conversation by itself. To check on it, send only {"job": "<id>"}` +
                (required!.length ? ` (otherwise ${required!.join(', ')} ${required!.length > 1 ? 'are' : 'is'} required).` : '.') : '');
            const { required: _dropped, ...schema } = tool.inputSchema;
            return { ...tool, description, inputSchema: {
              ...(long ? {
                ...schema,
                // Preserve the upstream write requirements (including play's
                // source selector) without applying them to status requests.
                oneOf: [
                  { required, ...(schema.oneOf !== undefined && { oneOf: schema.oneOf }), not: { required: ['job'] } },
                  { required: ['job'], propertyNames: { enum: ['job', 'requesterProof'] } },
                ],
              } : tool.inputSchema), properties: { ...tool.inputSchema.properties,
                ...(long && { job: { type: 'string', pattern: jobId.source, description: 'Only to check on a long call: the job id it returned. Send nothing else with it.' } }),
                requesterProof: { type: 'string', readOnly: true, description: 'Supplied by the host. Omit this field.' } },
            } };
          });
        },
        async call(name, input, signal) {
          const fail = (text: string): CallToolResult => ({ isError: true, content: [{ type: 'text', text }] });
          const source = find(name);
          const delivery = name === editorTool.name;
          if (!source || (delivery ? !chiba || !editor : limitedTools && !limitedTools.includes(name))) return fail('Tool unavailable.');
          if ((!service || reader) && Object.hasOwn(input, 'requesterProof')) return fail('Only a trusted service may supply a requester proof.');
          const { requesterProof, ...args } = input;
          if (service && name === 'cuelight__play' && Object.hasOwn(args, 'override')) return fail('Use play for temporary playback only.');
          // A check on a long call: only {"job": id}, answered from the store for the caller that started it. It
          // starts nothing and reaches no remote, so it needs no fresh requester proof (owed results check this way).
          const owner = service ? `service:${String(subject)}` : `member:${user.data}`;
          if (!window && jobTools.has(name) && Object.keys(args).length === 1 && Object.hasOwn(args, 'job')) {
            const job = typeof args.job === 'string' && jobId.test(args.job) ? readJob(args.job, owner) : undefined;
            return job ? answer(job) : fail(`No mount job ${String(args.job).slice(0, 40)} (jobs are kept 2 days).`);
          }
          const generated = name === 'cuelight__play' && typeof args.url === 'string' && args.url.startsWith('generated:');
          if (generatedLab && (!generated || !generatedLab.screens.includes(String(args.node)))) return fail('Outside the evaluation grant.');
          if (generated && !chiba && !generatedLab) return fail('Generated playback is unavailable.');
          if (generatedLab && /\.(html|page):/.test(String(args.url))) return fail('Outside the evaluation grant.');
          const direction = window?.tune && (args.direction === 'guide' ||
            window.tune.steps && (args.direction === 'up' || args.direction === 'down')) ? args.direction : undefined;
          if (window?.tune && (args.node !== window.tune.node ||
              (name === 'cable__now_playing' ? Object.keys(args).length !== 1 :
                Object.keys(args).length !== 2 || !direction && args.channel !== window.tune.channel))) {
            return fail('Outside the evaluation grant.');
          }
          const continuation = name === 'cable__channels' ? 'offset' : 'cursor';
          if (window?.catalog && Object.keys(args).some(key => key !== continuation)) {
            return fail('Only unfiltered listings are allowed.');
          }
          if (window?.screen && name === 'cuelight__play' &&
              (args.node !== 'QA screen' || args.url !== window.screen.url || Object.keys(args).length !== 2)) {
            return fail('Only the requested video on the QA screen is allowed.');
          }
          // Chiba acting for itself on its own building's home layer: a scheduled job, the voice kiosk, or any turn
          // with no Discord sender. gene's rule: Chiba may use these like a member (never an organizer).
          const home = source.prefix === 'home__';
          let self = !!chiba && home && requesterProof === undefined;
          let sub: string;
          try {
            sub = self ? homeSelf : reader ? reader.actsAs : service ? requester(window ? fixtureKey : verifier, requesterProof, name, args, chiba && !delivery) : user.data!;
            if (window && (sub !== window.memberId || window.expiresAt <= now())) throw new Error();
          } catch { return fail('A verified Discord requester is required.'); }
          if (home && sub === kiosk?.subject) { self = true; sub = homeSelf; }
          const isKiosk = sub === kiosk?.subject;
          const jti = randomUUID();
          const audit = (outcome: string) => {
            if (isKiosk) console.info(JSON.stringify({ actor: sub, operation: name, correlation: jti, outcome }));
          };
          try {
            let organizer = false;
            let displayName: string;
            if (isKiosk) {
              if (!admit('kiosk-actions', sub)) { audit('limited'); return fail('Too many kiosk requests. Try again in a minute.'); }
              if (!kioskTools.includes(name) ||
                  (name === 'cable__channel_create' && Object.keys(args).some(key => !kioskChannelFields.includes(key))) ||
                  !(await source.list()).some(tool =>
                    tool.name === name && allowed(tool, false) && tool._meta?.['mcp/kiosk'] === true)) {
                audit('denied');
                return fail('Ask me on Discord for that.');
              }
              displayName = sub;
            } else if (self) {
              if (!(await source.list()).some(tool => tool.name === name && allowed(tool, false))) return fail('Tool unavailable.');
              displayName = 'Chiba';
            } else {
              const member = await membership(sub);
              if (!member || member.user?.id !== sub) return fail('Membership required.');
              const current = communityRoles(config.roleMap, member.roles);
              organizer = !window && !reader && current.includes('organizer') && (service || roles.includes('organizer'));
              if (!organizer && !current.includes('mars-2027')) return fail('Membership required.');
              if (delivery) {
                if (!(await mountedCatalog()).editorGranted) return fail('Tool unavailable.');
              } else if (!(await source.list()).some(tool => tool.name === name && allowed(tool, organizer))) return fail('Tool unavailable.');
              if (!window && name === 'cuelight__play' && !admit('screen-plays', sub)) {
                return fail('Too many play requests. Try again in a minute.');
              }
              const preferred = !window && people.permits(auth) ? await people.lookup(member.user.username) : null;
              displayName = (preferred || member.nick || member.user.global_name || member.user.username).slice(0, 128);
            }
            const op = name.slice(source.prefix.length);
            const time = now();
            if (window && window.expiresAt <= time) return fail('Evaluation expired.');
            const receipt = window && name === 'cable__channel_create' ? {
              correlation: jti, name: typeof args.name === 'string' ? args.name.trim().slice(0, 100) : null,
              optionKeys: ['number', 'callsign', 'description', 'first', 'last'].filter(key => Object.hasOwn(args, key)),
            } : undefined;
            const quota = window && hash(window.publicKey) + ':' + name +
              (generatedLab ? ':' + args.node : direction ? ':' + direction : '');
            if (window?.lifecycle) {
              if (name === 'cable__channel_create') {
                if (Object.keys(args).length !== 1 || typeof args.name !== 'string' ||
                    !/^chiba-test-(dm|channel)-(direct|dispatch)-[a-f0-9]{8}$/.test(args.name)) return fail('Expected a test channel.');
              } else {
                const retiring = name === 'cable__channel_retire';
                const prior = retiring ? 'cable__channel_create' : 'cable__channel_retire';
                const target = store.get<{ channelId?: string }>('eval-operation', `${hash(window.publicKey)}:${prior}`);
                if (!target?.channelId || args.channelId !== target.channelId || args.version !== (retiring ? 1 : 2) ||
                    Object.keys(args).length !== 2) return fail('Only the unchanged test channel is allowed.');
              }
            }
            if (window?.screen && name === 'cuelight__play' &&
                !store.get<{ listed: boolean }>('eval-operation', `${hash(window.publicKey)}:cuelight__list_nodes`)?.listed) {
              return fail('List the QA screen first.');
            }
            let page = 1;
            if (window && quota && !store.transaction(() => {
              const previous = store.get<true | { page: number; next?: string | number }>('eval-operation', quota);
              if (window.catalog || window.screen && name === 'cuelight__list_nodes') {
                if (!previous) {
                  if (args[continuation] !== undefined) return false;
                } else {
                  if (previous === true || !previous.next || previous.page >= maxListingPages) return false;
                  const supplied = continuation === 'offset' ? args.offset :
                    typeof args.cursor === 'string' ? hash(args.cursor) : undefined;
                  if (supplied !== previous.next) return false;
                  page = previous.page + 1;
                }
              } else if (previous) return false;
              store.put('eval-operation', quota, window.tune ? { correlation: jti } : receipt ?? true, window.expiresAt);
              return true;
            })) return fail('Evaluation operation already used.');
            const actor = window ? `eval:${hash(window.publicKey)}` : sub;
            const delegate = (target: typeof sources[number], op: string, args: Record<string, unknown>, correlation: string, timeoutMs: number,
              ownSignal?: AbortSignal) => {
              const iat = now();
              if (window && window.expiresAt <= iat) throw new Error('Evaluation expired');
              const claims = { type: 'mcp-delegation-v1', iss: config.issuer, aud: target.url, sub: actor,
                name: window ? 'Evaluation fixture' : displayName,
                via: window ? 'eval' : service ? subject : ownerId ? 'member-agent' : 'oauth', role: isKiosk ? 'kiosk' : organizer ? 'organizer' : 'member',
                iat, exp: Math.min(iat + 45, window?.expiresAt ?? Infinity), jti: correlation, op, hash: hash(JSON.stringify(args)) };
              const encoded = Buffer.from(JSON.stringify(claims)).toString('base64url');
              const delegation = encoded + '.' + sign(null, Buffer.from(encoded), key).toString('base64url');
              return remoteExtension(target.url, { ...target.options, signal: ownSignal ?? signal, timeoutMs,
                mount: { ...target.options.mount, delegation } }, remote => remote.call(op, args));
            };
            if (delivery && editor) {
              return await deliverEditorLink(editor.settings, editor.token, discord, signal, sub, args,
                body => delegate(source, prepareTool.slice(source.prefix.length), body, jti, 30_000),
                body => delegate(editor.control, mintTool.slice(editor.control.prefix.length), body, randomUUID(), 30_000));
            }
            if (generated) {
              const catalog = await source.list();
              return await playGenerated(actor, args, signal, (operation, body) => {
                if (!catalog.some(t => t.name === source.prefix + operation && t._meta?.['mcp/role'] === 'member')) throw new Error('Not granted');
                return delegate(source, operation, body, randomUUID(), operation === 'play' ? 250_000 : 30_000);
              });
            }
            if (!window && isJobTool(name, args)) {
              // A long call (a web import): a job past jobWaitMs. The delegation is signed now, before the wait.
              const text = (value: unknown) => typeof value === 'string' || typeof value === 'number' ? String(value).slice(0, 120) : '';
              const where = text(args.node) ? ` on ${text(args.node)}` : text(args.channel ?? args.channelId) ? ` in channel ${text(args.channel ?? args.channelId)}` : '';
              const shows = (text(args.url ?? args.webUrl ?? args.source) || 'that media') + where;
              const result = await runAsJob(name, owner, JSON.stringify([owner, sub, name, args]), shows,
                jobSignal => delegate(source, op, args, jti, jobCeilingMs, jobSignal));
              audit(result.isError ? 'refused' : 'ok');
              return result;
            }
            const result = await delegate(source, op, args, jti, isJobTool(name, args) ? 250_000 : callTimeoutMs(name));
            if (window?.lifecycle && quota && !result.isError && name !== 'cable__channel_delete') {
              const { channelId, version } = lifecycleResult.parse(result.structuredContent);
              if (version === (receipt ? 1 : 2) && (receipt || channelId === args.channelId)) {
                store.put('eval-operation', quota, { correlation: jti, channelId }, window.expiresAt);
              }
            }
            if ((window?.screen || window?.catalog) && quota && !result.isError && result.content[0]?.type === 'text') {
              const data = result.structuredContent ?? JSON.parse(result.content[0].text);
              if (name === 'cable__channels') {
                const { channels, nextOffset } = guide.parse(data);
                const channel = channels.find(row => !row.retired && row.name === 'DooM tv');
                const next = !channel && nextOffset && nextOffset > (Number(args.offset) || 0) ? nextOffset : undefined;
                store.put('eval-operation', quota, { correlation: jti, channel, page, next }, window.expiresAt);
              } else if (name === 'cuelight__play') {
                store.put('eval-operation', quota, { correlation: jti, ...playback.parse(data) }, window.expiresAt);
              } else {
                const nodes = screenPage.parse(data);
                const target = window.catalog ? 'mbp-mars' : 'QA screen';
                const listed = nodes.items.some(item => item.name === target);
                const cursor = nodes.page?.nextCursor;
                const next = !listed && cursor ? hash(cursor) : undefined;
                store.put('eval-operation', quota, { correlation: jti, listed, page, next, screen: listed ? target : undefined }, window.expiresAt);
              }
            }
            if (window && quota && receipt && result.isError && result.content[0]?.type === 'text') {
              const duplicate = /^Channel already exists at number (\d+)$/.exec(result.content[0].text);
              if (duplicate) store.put('eval-operation', quota, { ...receipt, duplicate: Number(duplicate[1]) }, window.expiresAt);
            }
            audit(result.isError ? 'refused' : 'ok');
            return result;
          } catch { audit('failed'); return fail('Could not verify membership or reach the mounted tool.'); }
        },
      };
    }
    return { forPrincipal: auth => tools(auth), verifyRequester(auth, op, args, proof) {
      const subject = auth.extra?.subject;
      const verifier = isServicePrincipal(auth) && subject === auth.clientId && settings.bridge && subject === `service:${settings.bridge.service}`
        ? verifiers.get(subject) : undefined;
      if (!verifier || !/^[a-z][a-z0-9_]{0,63}$/.test(op)) throw new Error('A verified Discord requester is required.');
      const sub = requester(verifier, proof, op, args, false);
      if (!discordId.safeParse(sub).success) throw new Error('A verified Discord requester is required.');
      return sub;
    }, evaluation(header) {
      if (!fixture || fixture.expiresAt <= now() || !header?.startsWith('Bearer ') || hash(header.slice(7)) !== fixture.tokenSha256) return;
      return tools({ token: '', clientId: 'service:eval', scopes: [], extra: { subject: 'service:eval', roles: ['mars-2027'] } }, fixture);
    } };
  } catch { throw new Error('Invalid MCP mount configuration'); }
}
