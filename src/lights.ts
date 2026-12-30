import { request as httpRequest } from 'node:http';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { Bulbs, type BulbOptions } from './light-bulbs.js';
import { isReadOnly, isServicePrincipal } from './auth-types.js';

/**
 * Chiba building lights through the saturn app's lights bridge: a Unix socket (MARS_LIGHTS_SOCKET) that
 * answers GET /lights and POST /lights/<id> with any of on, brightness, color, temp, scene, speed, segments, gradient,
 * fade_min, identify (the app reads relative words like "+10", "dimmer", "warmer", "toggle" against the light's state
 * and answers 400 with what to send instead). MARS_LIGHTS_API enables direct H7039 bulb colours without a fade.
 * lights_set takes the same arguments and words as home-mcp's lights_set
 * (~/dev/saturn/mcp/server.py; its tests/test_lights_parity.py compares the two). Mars 2027
 * members, organizers and services holding those roles may list and switch the lights; schedules,
 * renaming and discovery stay in the saturn app.
 */

export interface LightState { on?: boolean; brightness?: number; color?: string; temp?: number; mode?: string; scene?: string | number;
  segments?: Array<string | null>; speed?: number; fading?: string }
export interface Light {
  id: string; name: string; kind: string; model?: string | null; state: LightState | null; assumed?: boolean; note?: string | null;
  caps: { on?: boolean; brightness?: boolean; color?: boolean; temp?: [number, number] | null; scenes?: Record<string, string> | null;
    scene_groups?: Array<[string, Array<string | number>]> | null; segments?: number | null; speed?: [number, number] | null };
}
type Call = (method: 'GET' | 'POST', path: string, body?: unknown) => Promise<{ status: number; data: unknown }>;

export interface LightsOptions extends BulbOptions {
  socketPath: string;
  /** Changes per minute across everyone (abuse limit only). */
  perMinute?: number;
  /** Changes per minute for one caller. */
  perCallerPerMinute?: number;
  /** How long the lights app may repeat a command as a Govee light's state (chronicle/lights.py _SETTLE, plus a little). */
  settleMs?: number;
  call?: Call;
  clock?: () => number;
  log?: (line: string) => void;
}

export function lightsEnvironment(env: NodeJS.ProcessEnv): LightsOptions | undefined {
  const socketPath = env.MARS_LIGHTS_SOCKET?.trim();
  if (!socketPath) return;
  if (!socketPath.startsWith('/')) throw new Error('MARS_LIGHTS_SOCKET must be an absolute path');
  const api = env.MARS_LIGHTS_API?.trim();
  return api ? { socketPath, api } : { socketPath };
}

// The same words as home-mcp's COLORS/TEMPS (mcp/server.py) and the dashboard's (chronicle/lights.py).
export const COLORS: Record<string, string> = {
  red: '#ff0000', orange: '#ff7f00', amber: '#ffbf00', yellow: '#ffff00', green: '#00ff00', teal: '#00b3a4', cyan: '#00ffff',
  blue: '#0000ff', purple: '#8000ff', violet: '#8f00ff', magenta: '#ff00ff', pink: '#ff69b4', white: '#ffffff',
  gold: '#ffb000', lime: '#80ff00', turquoise: '#00ffc0', indigo: '#4b00ff', lavender: '#b080ff',
  coral: '#ff5030', crimson: '#dc143c', rose: '#ff3070', 'warm orange': '#ff6000', 'sky blue': '#40a0ff',
};
export const TEMPS: Record<string, number> = { candle: 2000, warm: 2700, 'warm white': 2700, 'soft white': 3000, neutral: 4000,
  daylight: 5500, cool: 6500, 'cool white': 6500 };
/** lights_set's arguments: the same set as home-mcp's LIGHT_ARGS. */
export const LIGHT_ARGS = ['lights', 'light', 'name', 'on', 'brightness', 'color', 'temp', 'scene', 'speed', 'segments', 'gradient',
  'fade_min', 'identify'] as const;

export interface LightChange {
  on?: boolean | string; brightness?: number | string; color?: string; temp?: number | string; scene?: string | number;
  speed?: number | string; segments?: string[] | Record<string, string> | string; gradient?: string[] | string;
  fade_min?: number | string; identify?: boolean | string;
}

/** The words both MCP paths turn into values before sending (home-mcp's light_request); the rest goes to the app as given. */
export function lightRequest(change: LightChange): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (change.on !== undefined) {
    const s = String(change.on).trim().toLowerCase();
    body.on = typeof change.on === 'boolean' ? change.on : ['true', 'on', 'yes', '1'].includes(s) ? true
      : ['false', 'off', 'no', '0'].includes(s) ? false : s === 'toggle' ? 'toggle' : undefined;
    if (body.on === undefined) throw new LightsError('on must be true, false or "toggle".');
  }
  if (change.brightness !== undefined) {
    const s = String(change.brightness).trim().replace(/%$/, '').trim();
    if (/^\d+(\.\d+)?$/.test(s)) {
      if (Number(s) < 1 || Number(s) > 100) throw new LightsError("Brightness must be 1–100 (or '+10'/'-10', 'dimmer'/'brighter').");
      body.brightness = Math.round(Number(s));
    } else body.brightness = String(change.brightness).trim();
  }
  if (change.color !== undefined) {
    const c = String(change.color).trim().toLowerCase();
    if (COLORS[c] || /^#[0-9a-f]{6}$/.test(c)) body.color = COLORS[c] ?? c;
    else if (/^[#0-9a-f,()rgb\s]+$/.test(c) && /\d|#/.test(c)) body.color = c;
    else throw new LightsError(`Use a color like #ff8800 or one of: ${Object.keys(COLORS).join(', ')}.`);
  }
  if (change.temp !== undefined) {
    const s = String(change.temp).trim().toLowerCase();
    if (/^\d+(\.\d+)?\s*k?$/.test(s)) {
      const k = Math.trunc(Number(s.replace(/k$/, '').trim()));
      if (k < 1000 || k > 10000) throw new LightsError('Use temp in kelvin, 1000–10000 (2700 warm, 4000 neutral, 6500 cool).');
      body.temp = k;
    } else if (TEMPS[s] !== undefined) body.temp = TEMPS[s];
    else if (/warmer|cooler|colder|whiter|yellower|^[+-]\s*\d/.test(s)) body.temp = s;
    else throw new LightsError(`Use temp in kelvin, warmer/cooler, or one of: ${Object.keys(TEMPS).join(', ')}.`);
  }
  for (const key of ['speed', 'segments', 'gradient', 'fade_min', 'identify'] as const) {
    const value = change[key];
    if (value !== undefined && value !== '' && !(Array.isArray(value) && !value.length)) body[key] = value;
  }
  return body;
}

/** A scene id by id or name (any case), or by a part of a name that fits one scene name (home-mcp's pick_scene). */
export function pickScene(scene: string | number, light: Light): string | undefined {
  const scenes = Object.entries(light.caps.scenes ?? {});
  const s = String(scene).trim().toLowerCase();
  const exact = scenes.find(([id, name]) => id.toLowerCase() === s || name.toLowerCase() === s);
  if (exact) return exact[0];
  const part = scenes.filter(([, name]) => s && name.toLowerCase().includes(s));
  return part.length && new Set(part.map(([, name]) => name.toLowerCase())).size === 1 ? part[0]![0] : undefined;
}

/** {kind: [scene names]}, Govee's own categories (WiZ: one group). */
export function sceneGroups(light: Light): Record<string, string[]> {
  const scenes = light.caps.scenes ?? {};
  const groups = light.caps.scene_groups ?? [['Scenes', Object.keys(scenes)]];
  const out: Record<string, string[]> = {};
  for (const [kind, ids] of groups) {
    for (const id of ids) {
      const name = scenes[String(id)];
      if (name && !(out[kind] ??= []).includes(name)) out[kind]!.push(name);
    }
  }
  for (const kind of Object.keys(out)) if (!out[kind]!.length) delete out[kind];
  return out;
}

/** One light by id or name (any case); a part of a name only if it fits exactly one light (home-mcp's match_light). */
function matchLight(name: string, lights: Light[]): Light | undefined {
  const want = name.trim().toLowerCase();
  const exact = lights.find(light => light.id.toLowerCase() === want || light.name.toLowerCase() === want);
  if (exact) return exact;
  const part = lights.filter(light => want && light.name.toLowerCase().includes(want));
  return part.length === 1 ? part[0] : undefined;
}

export class Lights {
  readonly bulbs?: Bulbs;
  private readonly call: Call;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly changes: Array<{ at: number; who: string }> = [];
  /** Until when the lights app may answer with our own command instead of a Govee light's status. */
  private echoUntil = 0;

  constructor(private readonly options: LightsOptions) {
    this.call = options.call ?? ((method, path, body) => unixCall(options.socketPath, method, path, body));
    this.now = options.clock ?? Date.now;
    if (options.api) this.bulbs = new Bulbs(options.api, options);
    this.log = options.log ?? (line => console.log(line));
  }

  /** list(), but never the echo of a command just sent: Govee lights don't acknowledge, and for 3 s the app repeats
   * the command as their state (21 Dec: "it's holding at red" was the command read back; the strip was white). */
  async read(): Promise<Light[]> {
    const left = Math.min(this.echoUntil - this.now(), this.options.settleMs ?? 3_200);
    this.echoUntil = 0;
    if (left > 0) await new Promise(resolve => setTimeout(resolve, left));
    return this.list();
  }

  async list(): Promise<Light[]> {
    const lights = await this.reported();
    return this.bulbs ? lights.map(light => this.bulbs!.display(light)) : lights;
  }

  private async reported(): Promise<Light[]> {
    const { status, data } = await this.call('GET', '/lights');
    if (status !== 200) throw new LightsError(errorText(data) ?? 'The lights are unavailable right now.');
    return (data as { lights: Light[] }).lights;
  }

  /** Changes every named light; returns one line per light, and the lights that took it without confirming (Govee). Names match case-insensitively; "all" means every light. */
  async set(who: string, names: readonly string[], change: LightChange) {
    const body = lightRequest(change);
    if (!Object.keys(body).length && change.scene === undefined) {
      throw new LightsError('Say what to change: on, brightness, color, temp, scene, segments, gradient, speed, fade_min or identify.');
    }
    if ([change.color, change.temp, change.scene, change.segments, change.gradient].filter(value => value !== undefined && value !== '').length > 1) {
      throw new LightsError('Pick one of color, temp, scene, segments or gradient.');
    }
    const lights = await this.reported();
    const wanted = names.some(name => name.trim().toLowerCase() === 'all') ? lights : names.map(name => matchLight(name, lights));
    const missing = names.filter((_, index) => wanted[index] === undefined && !names.some(name => name.trim().toLowerCase() === 'all'));
    if (missing.length) throw new LightsError(`No light called ${missing.join(', ')}. Lights: ${lights.map(light => light.name).join(', ')}.`);
    const now = this.now();
    while (this.changes.length && now - this.changes[0]!.at > 60_000) this.changes.shift();
    const targets = [...new Set(wanted as Light[])];
    const mine = this.changes.filter(item => item.who === who).length;
    if (this.changes.length + targets.length > (this.options.perMinute ?? 60) || mine + targets.length > (this.options.perCallerPerMinute ?? 20)) {
      throw new LightsError('Too many light changes in the last minute; try again shortly.');
    }
    if (this.bulbs) for (const light of targets) this.bulbs.cancel(light.id);
    const results: string[] = [];
    const unconfirmed: string[] = [];
    for (const light of targets) {
      const request = { ...body };
      if (change.scene !== undefined) {
        const scene = pickScene(change.scene, light);
        if (scene === undefined) {
          const names = Object.values(light.caps.scenes ?? {});
          const near = [...new Set(names.filter(name => name.toLowerCase().includes(String(change.scene).trim().toLowerCase().slice(0, 4))))].slice(0, 10);
          results.push(`${light.name}: no scene "${change.scene}" (${names.length ? `${near.length ? `similar: ${near.join(', ')}; ` : ''}`
            + `lights_list {"light": "${light.name}"} lists its ${names.length}` : 'it has none'})`);
          continue;
        }
        request.scene = scene;
      }
      this.changes.push({ at: now, who });
      const bulbs = light.model === 'H7039' ? this.bulbs : undefined;
      const keys = Object.keys(request);
      let state = light.state;
      try {
        const paint = bulbs && await bulbs.prepare(light, change, request);
        if (!paint || Object.keys(request).length) {
          const { status, data } = await this.call('POST', `/lights/${encodeURIComponent(light.id)}`, request);
          if (status !== 200) {
            results.push(`${light.name}: failed (${errorText(data) ?? `error ${status}`})`);
            this.log(`[mars-mcp] lights ${light.id} change failed (${status}) for ${who}`);
            continue;
          }
          state = data && typeof data === 'object' && 'state' in data && data.state && typeof data.state === 'object'
            ? data.state : null;
        }
        if (paint) await paint(state);
        if (bulbs) state = bulbs.display({ ...light, state }).state;
      } catch (error) {
        if (!(error instanceof LightsError)) throw error;
        results.push(`${light.name}: failed (${error.message})`);
        continue;
      }
      this.log(`[mars-mcp] lights ${light.id} ${keys.join(',')} by ${who}`);
      results.push(`${light.name}: ${describe(state, light)}`);
      if (light.kind === 'govee') {
        unconfirmed.push(light.name);
        this.echoUntil = this.now() + (this.options.settleMs ?? 3_200);
      }
    }
    return { results, unconfirmed };
  }
}

export class LightsError extends Error {}

function errorText(data: unknown): string | undefined {
  return data && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string' ? (data as { error: string }).error : undefined;
}

function sceneName(light: Light, scene: string | number | undefined) {
  return scene === undefined ? undefined : light.caps.scenes?.[String(scene)] ?? String(scene);
}

export function describe(state: LightState | null, light: Light): string {
  if (!state) return 'state unknown';
  if (state.on === false) return 'off';
  const parts = ['on'];
  if (state.brightness !== undefined) parts.push(`${state.brightness}%`);
  if (state.mode === 'scene' || state.scene !== undefined) {
    parts.push(`scene ${sceneName(light, state.scene)}${state.speed && state.speed !== 100 ? ` at ${state.speed}% speed` : ''}`);
  } else if (state.mode === 'segments' && state.segments) parts.push(`segments ${[...new Set(state.segments.filter(Boolean))].join(' ')}`);
  else if (state.mode === 'color' && state.color) parts.push(`color ${state.color}`);
  else if (state.temp) parts.push(`${state.temp}K white`);
  if (state.fading) parts.push(`fading ${state.fading}`);
  return parts.join(', ');
}

function unixCall(socketPath: string, method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; data: unknown }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = httpRequest({ socketPath, path, method, timeout: 20_000,
      headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {} }, res => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 1_000_000) req.destroy(new Error('lights bridge reply too large'));
        else chunks.push(chunk);
      });
      res.on('end', () => {
        try { resolve({ status: res.statusCode ?? 502, data: JSON.parse(Buffer.concat(chunks).toString() || '{}') }); }
        catch { resolve({ status: 502, data: {} }); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('lights bridge timed out')));
    req.on('error', reject);
    req.end(payload);
  });
}

const ALLOWED_ROLES = new Set(['mars-2027', 'organizer']);

export function registerLightsTools(server: McpServer, principal: AuthInfo, lights: Lights): void {
  const roles = principal.extra?.roles;
  if (!Array.isArray(roles) || !roles.some(role => typeof role === 'string' && ALLOWED_ROLES.has(role))) return;
  const extra = principal.extra!;
  const who = isServicePrincipal(principal)
    ? (typeof extra.serviceName === 'string' ? `service:${extra.serviceName}` : String(extra.subject))
    : `member:${String(extra.ownerId ?? extra.subject ?? 'unknown')}`;
  const unavailable = (error: unknown) => ({ isError: true as const, content: [{ type: 'text' as const,
    text: error instanceof LightsError ? error.message : 'The lights are unavailable right now.' }] });
  server.registerTool('lights_list', {
    title: 'List the Chiba lights',
    description: 'List the smart lights in the Chiba building (Co-working, Gallery, Kitchen, Patio, Water trailer…) with their current '
      + 'state and what each can do (color, white range, segments, scenes). light="Patio" lists that light\'s scene names by kind; '
      + 'scenes="fire" lists the scene names containing a word; include_scenes lists every light\'s scenes. '
      + 'Example: {"light":"Patio"}',
    inputSchema: {
      light: z.union([z.string().trim().min(1).max(60), z.array(z.string().trim().min(1).max(60)).max(10)]).optional(),
      scenes: z.string().trim().min(1).max(40).optional(),
      include_scenes: z.union([z.boolean(), z.string()]).optional(),
    },
    annotations: { readOnlyHint: true },
  }, async ({ light: only, scenes: find, include_scenes }) => {
    try {
      let list = await lights.read();
      const full = include_scenes === true || String(include_scenes).toLowerCase() === 'true' || only !== undefined;
      if (only !== undefined) {
        const names = Array.isArray(only) ? only : [only];
        const picked = names.map(name => matchLight(name, list));
        if (picked.some(light => !light)) throw new LightsError(`No light called ${names.filter((_, i) => !picked[i]).join(', ')}. Lights: ${list.map(light => light.name).join(', ')}.`);
        list = picked as Light[];
      }
      const lines = list.map(light => {
        const temp = light.caps.temp ? `, white ${light.caps.temp[0]}–${light.caps.temp[1]}K` : '';
        const groups = sceneGroups(light);
        const all = Object.values(groups).flat();
        const hits = find ? [...new Set(all.filter(name => name.toLowerCase().includes(find.toLowerCase())))] : [];
        const kinds = light.caps.scene_groups ? Object.keys(groups) : [];
        const sceneText = !all.length ? '' : `, ${all.length} scenes`
          + (full ? ` (${kinds.length ? Object.entries(groups).map(([kind, names]) => `${kind}: ${names.join(', ')}`).join('; ') : all.join(', ')})`
            : find ? ` (with "${find}": ${hits.length ? hits.slice(0, 40).join(', ') : 'none'})` : kinds.length ? ` (kinds: ${kinds.join(', ')})` : '');
        return `${light.name}: ${describe(light.state, light)}${light.assumed ? ` (NOT read from the light, only the last command sent. ${light.note ?? 'It does not report its state.'})` : ''}`
          + ` — can: on/off${light.caps.brightness ? ', brightness 1–100' : ''}${light.caps.color ? ', color' : ''}${temp}`
          + `${light.caps.segments ? `, ${light.caps.segments} segments` : ''}${light.caps.speed ? ', scene speed' : ''}${sceneText}`;
      });
      return { content: [{ type: 'text', text: lines.join('\n') }],
        structuredContent: { lights: list.map(light => ({ id: light.id, name: light.name, model: light.model ?? null, state: light.state,
          assumed: Boolean(light.assumed), ...(light.assumed && light.note ? { note: light.note } : {}), segments: light.caps.segments ?? undefined,
          scenes: full ? sceneGroups(light) : undefined })) } };
    } catch (error) { return unavailable(error); }
  });
  if (isReadOnly(principal)) return;
  const example = '{"lights":["Patio"],"on":true,"brightness":60,"color":"orange"}';
  const name = z.string().trim().min(1).max(60);
  const segmentsHelp = lights.bulbs
    ? 'On string lights one segment is one bulb. Bulb 1 is nearest the plug. {"20":"blue"} keeps other bulbs unchanged. Use {"1-5":"red"} for a range or a list spread end to end'
    : 'colours along the light: ["red","blue"] or {"1-5":"red"}';
  server.registerTool('lights_set', {
    title: 'Change the Chiba lights',
    description: 'Switch or adjust Chiba building lights: name them (or "all") and give any of: on true/false/"toggle"; brightness 1–100 '
      + 'or "+10"/"-20"/"dimmer"/"a bit brighter"/"max"; color #rrggbb or a name (red, orange, amber, yellow, green, teal, cyan, blue, '
      + 'purple, violet, magenta, pink, white, gold, lime, turquoise, indigo, lavender, coral, crimson, rose); temp kelvin (2000 warm – '
      + '6500 cool), "warm"/"neutral"/"cool" or "warmer"/"cooler"; scene, a scene name from lights_list (part of a name works if it fits '
      + (lights.bulbs ? `one); segments: ${segmentsHelp}; gradient, `
        : 'one); segments, colours along a light that has segments (a list spread end to end, or {"1-5":"red","6-15":"blue"}); gradient, ')
      + 'two or more colours blended along it; speed 10–200 or slow/normal/fast (WiZ scenes only); fade_min, change slowly over that many '
      + 'minutes; identify true, two gentle pulses. One of color, temp, scene, segments, gradient per call. '
      + 'People are in these spaces: change them when someone asks, or on a schedule a lead set. '
      + `Example: ${example}`,
    inputSchema: {
      lights: z.union([name, z.array(name).min(1).max(10)]).optional().describe('Light names or IDs (one or a list), or "all". Required.'),
      light: name.optional().describe('Same as lights, for one light.'),
      name: name.optional().describe('Same as light.'),
      on: z.union([z.boolean(), z.string().trim().min(1).max(10)]).optional().describe('true, false or "toggle"'),
      brightness: z.union([z.number(), z.string().trim().min(1).max(30)]).optional().describe('1–100, or "+10", "-20", "dimmer", "max"'),
      color: z.string().trim().min(1).max(30).optional(),
      temp: z.union([z.number(), z.string().trim().min(1).max(30)]).optional().describe('kelvin, "warm", "neutral", "cool", "warmer", "cooler"'),
      scene: z.union([z.string().trim().min(1).max(60), z.number()]).optional(),
      speed: z.union([z.number(), z.string().trim().min(1).max(20)]).optional().describe('10–200 or slow/normal/fast; WiZ scenes'),
      segments: z.union([z.array(z.string().trim().min(1).max(30)).min(1).max(lights.bulbs ? 45 : 16), z.record(z.string().max(10), z.string().max(30)),
        z.string().trim().min(1).max(lights.bulbs ? 405 : 200)]).optional().describe(segmentsHelp),
      gradient: z.union([z.array(z.string().trim().min(1).max(30)).min(2).max(16), z.string().trim().min(1).max(200)]).optional(),
      fade_min: z.union([z.number(), z.string().trim().min(1).max(20)]).optional().describe('minutes to get there slowly'),
      identify: z.union([z.boolean(), z.string().trim().min(1).max(10)]).optional(),
    },
  }, async ({ lights: many, light, name: alias, on, brightness, color, temp, scene, speed, segments, gradient, fade_min, identify }) => {
    const names = [...new Set([...(many === undefined ? [] : Array.isArray(many) ? many : [many]),
      ...(light ? [light] : []), ...(alias ? [alias] : [])])];
    if (!names.length) {
      return { isError: true as const, content: [{ type: 'text' as const,
        text: `lights is missing: name the lights to change (see lights_list), or "all". Example: ${example}` }] };
    }
    if (names.length > 10) {
      return { isError: true as const, content: [{ type: 'text' as const, text: 'Name at most 10 lights per call, or "all".' }] };
    }
    try {
      const { results, unconfirmed } = await lights.set(who, names, { on, brightness, color, temp, scene, speed, segments, gradient, fade_min, identify });
      const note = unconfirmed.length ? `(Sent to ${unconfirmed.join(', ')}, not confirmed: ${unconfirmed.length > 1 ? 'these lights don\'t' : 'this light doesn\'t'} acknowledge a command, `
        + 'so the state above is what was asked for. If someone says a light looks different, believe them and call lights_list, which reads the light.)' : '';
      return { content: [{ type: 'text', text: [...results, ...(note ? [note] : [])].join('\n') }], structuredContent: { results, unconfirmed } };
    } catch (error) { return unavailable(error); }
  });
}
