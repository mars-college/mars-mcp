import { request as httpRequest } from 'node:http';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { isServicePrincipal } from './auth-types.js';

/**
 * Chiba building lights through the saturn app's lights bridge: a Unix socket (MARS_LIGHTS_SOCKET) that
 * answers GET /lights and POST /lights/<id> with any of on, brightness, color, temp, scene. Mars 2027
 * members, organizers and services holding those roles may list and switch the lights; schedules,
 * renaming and discovery stay in the saturn app.
 */

export interface LightState { on?: boolean; brightness?: number; color?: string; temp?: number; mode?: string; scene?: string | number }
export interface Light {
  id: string; name: string; kind: string; model?: string | null; state: LightState | null; assumed?: boolean; note?: string | null;
  caps: { on?: boolean; brightness?: boolean; color?: boolean; temp?: [number, number] | null; scenes?: Record<string, string> | null };
}
type Call = (method: 'GET' | 'POST', path: string, body?: unknown) => Promise<{ status: number; data: unknown }>;

export interface LightsOptions {
  socketPath: string;
  /** Changes per minute across everyone (abuse limit only). */
  perMinute?: number;
  /** Changes per minute for one caller. */
  perCallerPerMinute?: number;
  call?: Call;
  clock?: () => number;
  log?: (line: string) => void;
}

export function lightsEnvironment(env: NodeJS.ProcessEnv): LightsOptions | undefined {
  const socketPath = env.MARS_LIGHTS_SOCKET?.trim();
  if (!socketPath) return;
  if (!socketPath.startsWith('/')) throw new Error('MARS_LIGHTS_SOCKET must be an absolute path');
  return { socketPath };
}

const COLORS: Record<string, string> = {
  red: '#ff0000', orange: '#ff7f00', amber: '#ffbf00', yellow: '#ffff00', green: '#00ff00', teal: '#00b3a4', cyan: '#00ffff',
  blue: '#0000ff', purple: '#8000ff', violet: '#8f00ff', magenta: '#ff00ff', pink: '#ff69b4', white: '#ffffff',
};
const TEMPS: Record<string, number> = { candle: 2000, warm: 2700, 'warm white': 2700, neutral: 4000, daylight: 5500, cool: 6500, 'cool white': 6500 };

export class Lights {
  private readonly call: Call;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly changes: Array<{ at: number; who: string }> = [];

  constructor(private readonly options: LightsOptions) {
    this.call = options.call ?? ((method, path, body) => unixCall(options.socketPath, method, path, body));
    this.now = options.clock ?? Date.now;
    this.log = options.log ?? (line => console.log(line));
  }

  async list(): Promise<Light[]> {
    const { status, data } = await this.call('GET', '/lights');
    if (status !== 200) throw new LightsError(errorText(data) ?? 'The lights are unavailable right now.');
    return (data as { lights: Light[] }).lights;
  }

  /** Changes every named light; returns one line per light. Names match case-insensitively; "all" means every light. */
  async set(who: string, names: readonly string[], change: { on?: boolean; brightness?: number; color?: string; temp?: number; scene?: string }) {
    const lights = await this.list();
    const wanted = names.some(name => name.trim().toLowerCase() === 'all') ? lights
      : names.map(name => lights.find(light => light.id === name.trim() || light.name.toLowerCase() === name.trim().toLowerCase()));
    const missing = names.filter((_, index) => wanted[index] === undefined && !names.some(name => name.trim().toLowerCase() === 'all'));
    if (missing.length) throw new LightsError(`No light called ${missing.join(', ')}. Lights: ${lights.map(light => light.name).join(', ')}.`);
    const now = this.now();
    while (this.changes.length && now - this.changes[0]!.at > 60_000) this.changes.shift();
    const targets = [...new Set(wanted as Light[])];
    const mine = this.changes.filter(item => item.who === who).length;
    if (this.changes.length + targets.length > (this.options.perMinute ?? 60) || mine + targets.length > (this.options.perCallerPerMinute ?? 20)) {
      throw new LightsError('Too many light changes in the last minute; try again shortly.');
    }
    const body: Record<string, unknown> = {};
    if (change.on !== undefined) body.on = change.on;
    if (change.brightness !== undefined) body.brightness = change.brightness;
    if (change.color !== undefined) {
      const color = COLORS[change.color.trim().toLowerCase()] ?? change.color.trim();
      if (!/^#[0-9a-f]{6}$/i.test(color)) throw new LightsError(`Use a color like #ff8800 or one of: ${Object.keys(COLORS).join(', ')}.`);
      body.color = color.toLowerCase();
    }
    if (change.temp !== undefined) body.temp = change.temp;
    if (!Object.keys(body).length && change.scene === undefined) throw new LightsError('Say what to change: on, brightness, color, temp or scene.');
    const results: string[] = [];
    for (const light of targets) {
      const request = { ...body };
      if (change.scene !== undefined) {
        const scenes = Object.entries(light.caps.scenes ?? {});
        const scene = scenes.find(([id, name]) => id === change.scene!.trim() || name.toLowerCase() === change.scene!.trim().toLowerCase());
        if (!scene) {
          results.push(`${light.name}: no scene "${change.scene}" (it has ${scenes.length ? scenes.slice(0, 12).map(([, name]) => name).join(', ') + '…' : 'none'})`);
          continue;
        }
        request.scene = scene[0];
      }
      this.changes.push({ at: now, who });
      const { status, data } = await this.call('POST', `/lights/${encodeURIComponent(light.id)}`, request);
      if (status !== 200) {
        results.push(`${light.name}: failed (${errorText(data) ?? `error ${status}`})`);
        this.log(`[mars-mcp] lights ${light.id} change failed (${status}) for ${who}`);
        continue;
      }
      this.log(`[mars-mcp] lights ${light.id} ${Object.keys(request).join(',')} by ${who}`);
      results.push(`${light.name}: ${describe((data as { state?: LightState }).state ?? null, light)}`);
    }
    return results;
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
  if (state.mode === 'scene' || state.scene !== undefined) parts.push(`scene ${sceneName(light, state.scene)}`);
  else if (state.mode === 'color' && state.color) parts.push(`color ${state.color}`);
  else if (state.temp) parts.push(`${state.temp}K white`);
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
      + 'state and what each can do. Set include_scenes to list each light\'s named scenes.',
    inputSchema: { include_scenes: z.boolean().default(false) },
    annotations: { readOnlyHint: true },
  }, async ({ include_scenes }) => {
    try {
      const list = await lights.list();
      const lines = list.map(light => {
        const temp = light.caps.temp ? `, white ${light.caps.temp[0]}–${light.caps.temp[1]}K` : '';
        const scenes = Object.values(light.caps.scenes ?? {});
        return `${light.name}: ${describe(light.state, light)}${light.assumed ? ' (last sent; the light does not report its state)' : ''}`
          + ` — can: on/off${light.caps.brightness ? ', brightness 1–100' : ''}${light.caps.color ? ', color' : ''}${temp}`
          + `${scenes.length ? `, ${scenes.length} scenes${include_scenes ? ` (${scenes.join(', ')})` : ''}` : ''}`;
      });
      return { content: [{ type: 'text', text: lines.join('\n') }],
        structuredContent: { lights: list.map(light => ({ id: light.id, name: light.name, model: light.model ?? null, state: light.state,
          assumed: Boolean(light.assumed), scenes: include_scenes ? Object.values(light.caps.scenes ?? {}) : undefined })) } };
    } catch (error) { return unavailable(error); }
  });
  server.registerTool('lights_set', {
    title: 'Change the Chiba lights',
    description: 'Switch or adjust Chiba building lights: name them (or "all") and give any of on, brightness (1–100), color '
      + '(#rrggbb or a name like warm orange → "orange"), temp (kelvin, 2000 warm – 9000 cool, or "warm"/"neutral"/"cool") or a scene name '
      + 'from lights_list. People are in these spaces: change them when asked, not on your own.',
    inputSchema: {
      lights: z.array(z.string().trim().min(1).max(60)).min(1).max(10).describe('Light names or IDs, or ["all"].'),
      on: z.boolean().optional(),
      brightness: z.number().int().min(1).max(100).optional(),
      color: z.string().trim().min(1).max(20).optional(),
      temp: z.union([z.number().int().min(1000).max(10000), z.string().trim().min(1).max(20)]).optional(),
      scene: z.string().trim().min(1).max(60).optional(),
    },
  }, async ({ lights: names, on, brightness, color, temp, scene }) => {
    try {
      let kelvin: number | undefined;
      if (typeof temp === 'string') {
        kelvin = TEMPS[temp.toLowerCase()];
        if (kelvin === undefined) throw new LightsError(`Use temp in kelvin or one of: ${Object.keys(TEMPS).join(', ')}.`);
      } else kelvin = temp;
      const results = await lights.set(who, names, { on, brightness, color, temp: kelvin, scene });
      return { content: [{ type: 'text', text: results.join('\n') }], structuredContent: { results } };
    } catch (error) { return unavailable(error); }
  });
}
