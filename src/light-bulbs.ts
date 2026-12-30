import { createSocket } from 'node:dgram';
import { isIPv4 } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { COLORS, LightsError, type Light, type LightChange, type LightState } from './lights.js';

const count = 45;

function colour(text: string): string {
  const value = text.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(value)) return value;
  if (Object.hasOwn(COLORS, value)) return COLORS[value]!;
  throw new LightsError(`Unknown colour "${text}". Use a name like blue or #0088ff.`);
}

function blend(a: number, b: number, part: number) {
  const value = a + (b - a) * part / (count - 1);
  // Match Python's round-to-even at an exact half.
  return value % 2 === 0.5 ? Math.floor(value) : Math.round(value);
}

function coloursFor(change: LightChange, state: LightState | null, previous?: string[]): string[] {
  const input = change.gradient ?? change.segments!;
  if (typeof input === 'string' || Array.isArray(input)) {
    const stops = (typeof input === 'string' ? input.split(',') : input).map(colour);
    if (change.gradient === undefined) {
      if (stops.length > count) throw new LightsError(`Use at most ${count} colours.`);
      return Array.from({ length: count }, (_, i) => stops[Math.floor(i * stops.length / count)]!);
    }
    if (stops.length < 2) throw new LightsError('Give at least two gradient colours.');
    const rgb = stops.map(stop => Buffer.from(stop.slice(1), 'hex'));
    return Array.from({ length: count }, (_, i) => {
      const position = i * (rgb.length - 1);
      const index = Math.floor(position / (count - 1));
      const part = position % (count - 1);
      if (!part) return stops[index]!;
      const mixed = Buffer.alloc(3);
      for (let c = 0; c < 3; c++) mixed[c] = blend(rgb[index]![c]!, rgb[index + 1]![c]!, part);
      return '#' + mixed.toString('hex');
    });
  }
  const solid = state?.color && state.mode !== 'scene' && state.scene == null && state.mode !== 'white' && (state.mode === 'color' || !state.temp)
    ? colour(state.color) : '#ffa757';
  const result = previous?.slice() ?? Array<string>(count).fill(solid);
  if (!Object.keys(input).length) throw new LightsError('Give a bulb and colour, like {"20":"blue"}.');
  for (const [key, text] of Object.entries(input)) {
    const match = /^(\d+)(?:-(\d+))?$/.exec(key);
    const first = Number(match?.[1]);
    const last = Number(match?.[2] ?? first);
    if (!(1 <= first && first <= last && last <= count)) throw new LightsError(`Use bulbs 1–${count}, not "${key}".`);
    result.fill(colour(text), first - 1, last);
  }
  return result;
}

/** One ptReal packet per colour. Index zero is the bulb nearest the plug. */
export function bulbPackets(colours: readonly (string | null)[]): string[] {
  const packets = new Map<string, Buffer>();
  colours.forEach((rgb, i) => {
    if (!rgb) return;
    let packet = packets.get(rgb);
    if (!packet) {
      packet = Buffer.alloc(20);
      packet.writeUInt32BE(0x33051501);
      packet.write(rgb.slice(1), 4, 'hex');
      packets.set(rgb, packet);
    }
    const offset = 12 + (i >> 3);
    packet[offset] = packet[offset]! | (1 << (i & 7));
  });
  return Array.from(packets.values(), packet => {
    packet[19] = packet.reduce((xor, byte) => xor ^ byte, 0);
    return packet.toString('base64');
  });
}

async function sendUdp(ip: string, message: string) {
  const socket = createSocket('udp4');
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.send(message, 4003, ip, error => error ? reject(error) : resolve());
    });
  } finally {
    socket.close();
  }
}

export interface BulbOptions {
  api?: string;
  fetch?: typeof fetch;
  send?: typeof sendUdp;
  delay?: (ms: number, background: boolean) => Promise<void>;
}

function base(state: LightState | null) {
  return JSON.stringify([state?.mode, state?.color, state?.temp, state?.scene]);
}

export class Bulbs {
  private readonly painted = new Map<string, { base: string; colours: string[] }>();
  private readonly pending = new Map<string, AbortController>();

  constructor(private readonly api: string, private readonly options: BulbOptions) {}

  private previous(id: string, state: LightState | null) {
    const saved = this.painted.get(id);
    if (!saved) return;
    if (saved.base === base(state)) return saved.colours;
    this.painted.delete(id);
  }

  display(light: Light): Light {
    if (light.model !== 'H7039') return light;
    const segments = this.previous(light.id, light.state);
    return { ...light, caps: { ...light.caps, segments: count }, ...(segments && {
      state: { ...light.state, mode: 'segments', segments, scene: undefined, color: undefined, temp: undefined },
      assumed: true, note: 'The string does not report bulb colours.',
    }) };
  }

  private async address(id: string) {
    let ip: string | undefined;
    try {
      const response = await (this.options.fetch ?? fetch)(this.api, { signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error(String(response.status));
      const data = await response.json();
      if (!data || typeof data !== 'object' || !('lights' in data) || !Array.isArray(data.lights)) throw new Error('Missing lights');
      ip = data.lights.find(light => light.id === id)?.ip;
    } catch {
      throw new LightsError('Could not get the light’s address from the dashboard.');
    }
    if (typeof ip !== 'string' || !isIPv4(ip)) throw new LightsError('The dashboard has no IP address for this light.');
    return ip;
  }

  cancel(id: string) {
    this.pending.get(id)?.abort();
    this.pending.delete(id);
  }

  async prepare(light: Light, change: LightChange, request: Record<string, unknown>) {
    const { id, state } = light;
    if (['color', 'temp', 'scene', 'identify', 'fade_min'].some(key => key in request)) this.painted.delete(id);
    if ('fade_min' in request || !('segments' in request || 'gradient' in request)) return;
    if ((state?.on === false && request.on !== true) || request.on === false || request.on === 'toggle') {
      throw new LightsError('Turn the light on with on:true to set bulb colours.');
    }
    const colours = coloursFor(change, state, this.previous(id, state));
    const controller = new AbortController();
    this.pending.set(id, controller);
    const ip = await this.address(id);
    const check = () => {
      if (controller.signal.aborted) throw new LightsError('A newer change replaced this one.');
    };
    check();
    delete request.segments;
    delete request.gradient;
    return async (reported: LightState | null) => {
      if (reported?.on === false) throw new LightsError('The light is off.');
      const packets = bulbPackets(colours);
      const messages: string[] = [];
      for (let i = 0; i < packets.length; i += 5) {
        messages.push(JSON.stringify({ msg: { cmd: 'ptReal', data: { command: packets.slice(i, i + 5) } } }));
      }
      const pass = async (background: boolean) => {
        for (const [i, message] of messages.entries()) {
          check();
          if (i || background) {
            if (this.options.delay) await this.options.delay(400, background);
            else await sleep(400, undefined, { ref: !background, signal: background ? controller.signal : undefined });
            check();
          }
          try { await (this.options.send ?? sendUdp)(ip, message); }
          catch { throw new LightsError('Could not send bulb colours to the string.'); }
        }
      };
      await pass(false);
      check();
      this.painted.set(id, { base: base(reported), colours });
      void pass(true).then(() => pass(true)).catch(error => {
        if (!controller.signal.aborted) console.warn(`[mars-mcp] ${id} bulb repeat failed`, error);
      });
    };
  }
}
