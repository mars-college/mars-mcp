import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.js';
import { hash, now } from '../src/auth-store.js';
import type { AuthConfig } from '../src/auth-types.js';
import { LIGHT_ARGS, Lights, lightsEnvironment, type Light } from '../src/lights.js';
import { bulbPackets } from '../src/light-bulbs.js';

const config: AuthConfig = {
  issuer: 'http://localhost:4400', resource: 'http://localhost:4400/mcp', databasePath: ':memory:',
  discordClientId: '', discordClientSecret: '', discordGuildId: '100', roleMap: {}, sessionTtl: 900,
  servicePrincipals: [
    { name: 'chiba', tokenSha256: hash('chiba'), roles: ['member', 'mars-2027'] },
    { name: 'screens', tokenSha256: hash('screens'), roles: ['character-screens'] },
    { name: 'house', tokenSha256: hash('house'), roles: ['member', 'mars-2027', 'read-only'] },
  ],
};

async function running(t: TestContext, lights: Lights) {
  const created = createApp(config, { lights });
  const server = createServer(created.app).listen(0, '127.0.0.1');
  t.after(() => { server.close(); created.store.close(); });
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  return async (subject: string, service = false, roles = ['member', 'mars-2027']) => {
    const token = service ? subject : created.provider.issueAccess('fixture-client', {
      subject, guildId: '100', username: 'fixture-user', roles, membershipAt: now(),
    }).access_token;
    const client = new Client({ name: 'fixture', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }));
    t.after(() => client.close());
    return client;
  };
}

test('lights tools list and change Chiba lights for 2027 members and Chiba, by name, with limits and clear errors', async t => {
  assert.equal(lightsEnvironment({}), undefined);
  assert.throws(() => lightsEnvironment({ MARS_LIGHTS_SOCKET: 'relative.sock' }), /absolute/);
  const caps = { on: true, brightness: true, color: true, temp: [2000, 9000] as [number, number], scenes: { '16759': 'White Light', '16772': 'Romantic' } };
  const lights: Light[] = [
    { id: 'govee:aa:aa:aa:aa:aa:01', name: 'Kitchen', kind: 'govee', model: 'H7039', state: { on: true, brightness: 100, temp: 6500, mode: 'white' }, caps },
    { id: 'govee:aa:aa:aa:aa:aa:02', name: 'Patio', kind: 'govee', model: 'H7039', state: { on: true, brightness: 99, color: '#ed34a5', mode: 'color' }, caps },
    { id: 'govee:aa:aa:aa:aa:aa:03', name: 'Gallery', kind: 'govee', model: 'H7039', state: null, caps: { on: true } },
  ];
  const posts: Array<[string, unknown]> = [];
  const logs: string[] = [];
  let bridgeDown = false;
  const lightsApi = new Lights({ socketPath: '/unused', perMinute: 8, perCallerPerMinute: 6, settleMs: 0, clock: () => 0, log: line => logs.push(line),
    call: async (method, path, body) => {
      if (bridgeDown) return { status: 502, data: { error: 'the lights app is unreachable' } };
      if (method === 'GET') return { status: 200, data: { lights } };
      posts.push([decodeURIComponent(path), body]);
      const target = lights.find(light => path.endsWith(encodeURIComponent(light.id)))!;
      if (target.name === 'Gallery') return { status: 504, data: { error: "the light didn't answer" } };
      return { status: 200, data: { state: { ...target.state, ...(body as object), mode: (body as { scene?: string }).scene ? 'scene' : 'color' } } };
    } });
  const connect = await running(t, lightsApi);
  const member = await connect('201');
  const outsider = await connect('202', false, ['member']);
  const chiba = await connect('chiba', true);
  const screens = await connect('screens', true);
  assert((await member.listTools()).tools.some(tool => tool.name === 'lights_set'));
  assert((await chiba.listTools()).tools.some(tool => tool.name === 'lights_list'));
  assert(!(await outsider.listTools()).tools.some(tool => tool.name.startsWith('lights_')));
  assert(!(await screens.listTools()).tools.some(tool => tool.name.startsWith('lights_')));

  const text = (result: Awaited<ReturnType<Client['callTool']>>) => (result.content as Array<{ text: string }>)[0]!.text;
  const listed = text(await member.callTool({ name: 'lights_list', arguments: {} }));
  assert.match(listed, /^Kitchen: on, 100%, 6500K white — can: on\/off, brightness 1–100, color, white 2000–9000K, 2 scenes$/m);
  assert.match(listed, /^Patio: on, 99%, color #ed34a5/m);
  assert.match(listed, /^Gallery: state unknown — can: on\/off$/m);
  assert.match(text(await member.callTool({ name: 'lights_list', arguments: { include_scenes: true } })), /2 scenes \(White Light, Romantic\)/);

  const set = await chiba.callTool({ name: 'lights_set', arguments: { lights: ['kitchen'], color: 'Orange', brightness: 40 } });
  assert(!set.isError, JSON.stringify(set));
  assert.deepEqual(posts.at(-1), ['/lights/govee:aa:aa:aa:aa:aa:01', { brightness: 40, color: '#ff7f00' }]);
  assert.match(text(set), /^Kitchen: on, 40%, color #ff7f00\n\(Sent to Kitchen, not confirmed: this light doesn't acknowledge a command/);
  assert.deepEqual((set.structuredContent as { results: string[] }).results, ['Kitchen: on, 40%, color #ff7f00']);
  assert.match(logs.at(-1)!, /^\[mars-mcp\] lights govee:aa:aa:aa:aa:aa:01 brightness,color by service:chiba$/);

  await member.callTool({ name: 'lights_set', arguments: { lights: ['Patio'], scene: 'romantic' } });
  assert.deepEqual(posts.at(-1), ['/lights/govee:aa:aa:aa:aa:aa:02', { scene: '16772' }]);
  await member.callTool({ name: 'lights_set', arguments: { lights: ['Patio'], temp: 'warm' } });
  assert.deepEqual(posts.at(-1), ['/lights/govee:aa:aa:aa:aa:aa:02', { temp: 2700 }]);

  const all = text(await member.callTool({ name: 'lights_set', arguments: { lights: ['all'], on: false } }));
  assert.match(all, /^Kitchen: off\nPatio: off\nGallery: failed \(the light didn't answer\)\n\(Sent to Kitchen, Patio, not confirmed/);

  const unknown = await member.callTool({ name: 'lights_set', arguments: { lights: ['Garage'], on: true } });
  assert.equal(unknown.isError, true);
  assert.match(text(unknown), /No light called Garage\. Lights: Kitchen, Patio, Gallery\./);
  assert.match(text(await member.callTool({ name: 'lights_set', arguments: { lights: ['Kitchen'], color: 'chartreuse-ish' } })), /Use a color like/);
  assert.match(text(await member.callTool({ name: 'lights_set', arguments: { lights: ['Kitchen'] } })), /Say what to change/);
  assert.match(text(await member.callTool({ name: 'lights_set', arguments: { lights: ['Kitchen'], scene: 'Disco' } })), /no scene "Disco"/);
  assert.equal((await member.callTool({ name: 'lights_set', arguments: { lights: ['Kitchen'], brightness: 0 } })).isError, true);

  // The member has made 5 changes this minute (limit 6), everyone 6 (limit 8): two more lights is over the member's limit.
  const limited = await member.callTool({ name: 'lights_set', arguments: { lights: ['Kitchen', 'Patio'], on: true } });
  assert.match(text(limited), /Too many light changes/);
  bridgeDown = true;
  const down = await chiba.callTool({ name: 'lights_list', arguments: {} });
  assert.equal(down.isError, true);
  assert.equal(text(down), 'the lights app is unreachable');
});

test('lights_set takes the shapes a small model sends (light, name, one string) and says what is missing; read-only services only list', async t => {
  const caps = { on: true, brightness: true, color: true };
  const lights: Light[] = [
    { id: 'govee:aa:aa:aa:aa:aa:01', name: 'Kitchen', kind: 'govee', state: { on: true, brightness: 100, mode: 'white' }, caps },
    { id: 'govee:aa:aa:aa:aa:aa:02', name: 'Co-working', kind: 'govee', state: { on: true, brightness: 50, mode: 'white' }, caps },
  ];
  const posts: Array<[string, unknown]> = [];
  const api = new Lights({ socketPath: '/unused', perMinute: 100, perCallerPerMinute: 100, clock: () => 0, log: () => {},
    call: async (method, path, body) => {
      if (method === 'GET') return { status: 200, data: { lights } };
      posts.push([decodeURIComponent(path), body]);
      const target = lights.find(light => path.endsWith(encodeURIComponent(light.id)))!;
      return { status: 200, data: { state: { ...target.state, ...(body as object) } } };
    } });
  const connect = await running(t, api);
  const chiba = await connect('chiba', true);
  const house = await connect('house', true);
  const text = (result: Awaited<ReturnType<Client['callTool']>>) => (result.content as Array<{ text: string }>)[0]!.text;
  const tool = (await chiba.listTools()).tools.find(item => item.name === 'lights_set')!;
  assert.match(tool.description!, /when someone asks, or on a schedule a lead set/);
  assert.doesNotMatch(tool.description!, /not on your own/);
  assert.match(tool.description!, /Example: \{"lights":\["Patio"\]/);
  assert.equal(tool.inputSchema.required, undefined);

  // The exact failing call from 19 Dec 07:00 UTC: {"name":"Co-working","brightness":20,"color":"#d4a017"}.
  const named = await chiba.callTool({ name: 'lights_set', arguments: { name: 'Co-working', brightness: 20, color: '#d4a017' } });
  assert(!named.isError, JSON.stringify(named));
  assert.deepEqual(posts.at(-1), ['/lights/govee:aa:aa:aa:aa:aa:02', { brightness: 20, color: '#d4a017' }]);
  assert(!(await chiba.callTool({ name: 'lights_set', arguments: { light: 'Kitchen', on: false } })).isError);
  assert.deepEqual(posts.at(-1), ['/lights/govee:aa:aa:aa:aa:aa:01', { on: false }]);
  assert(!(await chiba.callTool({ name: 'lights_set', arguments: { lights: 'Kitchen', on: true } })).isError);
  assert.deepEqual(posts.at(-1), ['/lights/govee:aa:aa:aa:aa:aa:01', { on: true }]);
  // The correct shape is unchanged.
  assert(!(await chiba.callTool({ name: 'lights_set', arguments: { lights: ['Kitchen', 'Co-working'], brightness: 30 } })).isError);
  assert.equal(posts.length, 5);
  const missing = await chiba.callTool({ name: 'lights_set', arguments: { on: true } });
  assert.equal(missing.isError, true);
  assert.match(text(missing), /^lights is missing: .*Example: \{"lights":\["Patio"\],"on":true/);
  assert.equal(posts.length, 5);

  const houseTools = (await house.listTools()).tools.map(item => item.name);
  assert(houseTools.includes('lights_list'));
  assert(!houseTools.includes('lights_set'));
});

test('lights_set takes the same arguments and words as home-mcp: relative changes, toggle, segments, fade, identify go to the app as given', async t => {
  const caps = { on: true, brightness: true, color: true, temp: [2000, 9000] as [number, number], segments: 15,
    scenes: { '101': 'Sunrise', '102': 'Sunset glow', '103': 'Fireplace' }, scene_groups: [['Natural', ['101', '102']], ['Cozy', ['103']]] as Array<[string, string[]]> };
  const lights: Light[] = [
    { id: 'govee:aa:aa:aa:aa:aa:01', name: 'Patio', kind: 'govee', model: 'H7039', state: { on: true, brightness: 50, mode: 'white', temp: 3000 }, caps },
    { id: 'wiz:aa:aa:aa:aa:aa:02', name: 'Lamp', kind: 'wiz', state: { on: true, brightness: 80, mode: 'color', color: '#0000ff' }, caps: { on: true, brightness: true, color: true, speed: [10, 200] } },
  ];
  const posts: Array<[string, unknown]> = [];
  const api = new Lights({ socketPath: '/unused', perMinute: 100, perCallerPerMinute: 100, clock: () => 0, log: () => {},
    call: async (method, path, body) => {
      if (method === 'GET') return { status: 200, data: { lights } };
      posts.push([decodeURIComponent(path), body]);
      if ((body as { segments?: unknown }).segments && path.includes('wiz')) return { status: 400, data: { error: "Lamp can't colour its segments separately" } };
      return { status: 200, data: { state: { on: true, brightness: 40, mode: 'segments', segments: ['#ff0000', '#0000ff'] } } };
    } });
  const connect = await running(t, api);
  const chiba = await connect('chiba', true);
  const text = (result: Awaited<ReturnType<Client['callTool']>>) => (result.content as Array<{ text: string }>)[0]!.text;
  const tool = (await chiba.listTools()).tools.find(item => item.name === 'lights_set')!;
  assert.deepEqual(Object.keys(tool.inputSchema.properties!).sort(), [...LIGHT_ARGS].sort());

  await chiba.callTool({ name: 'lights_set', arguments: { lights: 'pat', brightness: 'a bit dimmer', on: 'toggle' } });
  assert.deepEqual(posts.at(-1), ['/lights/govee:aa:aa:aa:aa:aa:01', { on: 'toggle', brightness: 'a bit dimmer' }]);
  await chiba.callTool({ name: 'lights_set', arguments: { light: 'Patio', temp: 'warmer', fade_min: '10' } });
  assert.deepEqual(posts.at(-1)![1], { temp: 'warmer', fade_min: '10' });
  await chiba.callTool({ name: 'lights_set', arguments: { light: 'Patio', brightness: '60%', temp: '2700K', on: 'yes' } });
  assert.deepEqual(posts.at(-1)![1], { on: true, brightness: 60, temp: 2700 });
  await chiba.callTool({ name: 'lights_set', arguments: { light: 'Patio', scene: 'fire' } });
  assert.deepEqual(posts.at(-1)![1], { scene: '103' });
  const sun = text(await chiba.callTool({ name: 'lights_set', arguments: { light: 'Patio', scene: 'sun' } }));
  assert.match(sun, /no scene "sun" \(similar: Sunrise, Sunset glow/);
  const both = text(await chiba.callTool({ name: 'lights_set', arguments: { lights: 'all', segments: ['red', 'blue'] } }));
  assert.match(both, /^Patio: on, 40%, segments #ff0000 #0000ff\nLamp: failed \(Lamp can't colour its segments separately\)\n\(Sent to Patio, not confirmed/);
  await chiba.callTool({ name: 'lights_set', arguments: { light: 'Lamp', identify: true } });
  assert.deepEqual(posts.at(-1)![1], { identify: true });
  assert.match(text(await chiba.callTool({ name: 'lights_set', arguments: { light: 'Lamp', color: 'red', scene: 'fire' } })), /Pick one of/);
  assert.match(text(await chiba.callTool({ name: 'lights_set', arguments: { light: 'Lamp', brightness: 0 } })), /1–100/);

  const listed = text(await chiba.callTool({ name: 'lights_list', arguments: {} }));
  assert.match(listed, /^Patio: .* 15 segments, 3 scenes \(kinds: Natural, Cozy\)$/m);
  assert.match(listed, /^Lamp: .*scene speed$/m);
  assert.match(text(await chiba.callTool({ name: 'lights_list', arguments: { light: 'patio' } })), /^Patio: .*3 scenes \(Natural: Sunrise, Sunset glow; Cozy: Fireplace\)$/);
  assert.match(text(await chiba.callTool({ name: 'lights_list', arguments: { scenes: 'sun' } })), /with "sun": Sunrise, Sunset glow/);
});

test('after a command to a Govee light, a read waits until the light speaks for itself; WiZ bulbs confirm at once', async () => {
  const light = (id: string, kind: string): Light => ({ id: `${kind}:${id}`, name: id, kind, state: { on: true }, caps: { on: true, color: true } });
  const api = new Lights({ socketPath: '/unused', settleMs: 120, log: () => {},
    call: async method => ({ status: 200, data: method === 'GET' ? { lights: [light('Strip', 'govee'), light('Bulb', 'wiz')] } : { state: { on: true } } }) });
  const took = async (work: () => Promise<unknown>) => { const from = Date.now(); await work(); return Date.now() - from; };
  assert.deepEqual((await api.set('a', ['Bulb'], { on: true })).unconfirmed, []);
  assert(await took(() => api.read()) < 60);
  assert.deepEqual((await api.set('a', ['Strip'], { on: true })).unconfirmed, ['Strip']);
  assert(await took(() => api.set('a', ['Strip'], { on: true })) < 60, 'another change never waits');
  assert(await took(() => api.read()) >= 100);
  assert(await took(() => api.read()) < 60, 'only once');
});

test('H7039 packets match bulbs.py for each bulb and a two-colour pattern', () => {
  const vectors = [
    'MwUVAQCA/wAAAAAAAQAAAAAAAFw=', 'MwUVAQCA/wAAAAAAAgAAAAAAAF8=', 'MwUVAQCA/wAAAAAABAAAAAAAAFk=',
    'MwUVAQCA/wAAAAAACAAAAAAAAFU=', 'MwUVAQCA/wAAAAAAEAAAAAAAAE0=', 'MwUVAQCA/wAAAAAAIAAAAAAAAH0=',
    'MwUVAQCA/wAAAAAAQAAAAAAAAB0=', 'MwUVAQCA/wAAAAAAgAAAAAAAAN0=', 'MwUVAQCA/wAAAAAAAAEAAAAAAFw=',
    'MwUVAQCA/wAAAAAAAAIAAAAAAF8=', 'MwUVAQCA/wAAAAAAAAQAAAAAAFk=', 'MwUVAQCA/wAAAAAAAAgAAAAAAFU=',
    'MwUVAQCA/wAAAAAAABAAAAAAAE0=', 'MwUVAQCA/wAAAAAAACAAAAAAAH0=', 'MwUVAQCA/wAAAAAAAEAAAAAAAB0=',
    'MwUVAQCA/wAAAAAAAIAAAAAAAN0=', 'MwUVAQCA/wAAAAAAAAABAAAAAFw=', 'MwUVAQCA/wAAAAAAAAACAAAAAF8=',
    'MwUVAQCA/wAAAAAAAAAEAAAAAFk=', 'MwUVAQCA/wAAAAAAAAAIAAAAAFU=', 'MwUVAQCA/wAAAAAAAAAQAAAAAE0=',
    'MwUVAQCA/wAAAAAAAAAgAAAAAH0=', 'MwUVAQCA/wAAAAAAAABAAAAAAB0=', 'MwUVAQCA/wAAAAAAAACAAAAAAN0=',
    'MwUVAQCA/wAAAAAAAAAAAQAAAFw=', 'MwUVAQCA/wAAAAAAAAAAAgAAAF8=', 'MwUVAQCA/wAAAAAAAAAABAAAAFk=',
    'MwUVAQCA/wAAAAAAAAAACAAAAFU=', 'MwUVAQCA/wAAAAAAAAAAEAAAAE0=', 'MwUVAQCA/wAAAAAAAAAAIAAAAH0=',
    'MwUVAQCA/wAAAAAAAAAAQAAAAB0=', 'MwUVAQCA/wAAAAAAAAAAgAAAAN0=', 'MwUVAQCA/wAAAAAAAAAAAAEAAFw=',
    'MwUVAQCA/wAAAAAAAAAAAAIAAF8=', 'MwUVAQCA/wAAAAAAAAAAAAQAAFk=', 'MwUVAQCA/wAAAAAAAAAAAAgAAFU=',
    'MwUVAQCA/wAAAAAAAAAAABAAAE0=', 'MwUVAQCA/wAAAAAAAAAAACAAAH0=', 'MwUVAQCA/wAAAAAAAAAAAEAAAB0=',
    'MwUVAQCA/wAAAAAAAAAAAIAAAN0=', 'MwUVAQCA/wAAAAAAAAAAAAABAFw=', 'MwUVAQCA/wAAAAAAAAAAAAACAF8=',
    'MwUVAQCA/wAAAAAAAAAAAAAEAFk=', 'MwUVAQCA/wAAAAAAAAAAAAAIAFU=', 'MwUVAQCA/wAAAAAAAAAAAAAQAE0=',
  ];
  for (let i = 0; i < 45; i++) {
    const bulbs = Array<string | null>(45).fill(null);
    bulbs[i] = '#0080ff';
    assert.deepEqual(bulbPackets(bulbs), [vectors[i]], `bulb ${i + 1}`);
  }
  const mixed = Array<string | null>(45).fill(null);
  mixed[0] = mixed[19] = mixed[44] = '#0000ff';
  mixed[8] = mixed[39] = '#ff0000';
  assert.deepEqual(bulbPackets(mixed), ['MwUVAQAA/wAAAAAAAQAIAAAQAMQ=', 'MwUVAf8AAAAAAAAAAAEAAIAAAFw=']);
});

function stringLights(enabled = true) {
  const light: Light = { id: 'govee:1', name: 'Gallery', model: 'H7039', kind: 'govee',
    state: { on: true, mode: 'color', color: '#ff0000' }, caps: { segments: 15 } };
  const lamp: Light = { id: 'wiz:2', name: 'Lamp', kind: 'wiz', state: { on: true }, caps: {} };
  const dashboard = { ip: '192.0.2.10', status: 200 };
  const commands: string[][] = [];
  const posts: unknown[] = [];
  const waits: number[] = [];
  const resume = Promise.withResolvers<void>();
  const api = new Lights({
    ...lightsEnvironment({ MARS_LIGHTS_SOCKET: '/unused', MARS_LIGHTS_API: enabled ? 'https://example.org/lights' : undefined })!,
    settleMs: 0, log: () => {},
    fetch: async () => Response.json({ lights: [{ id: light.id, ip: dashboard.ip }] }),
    call: async (method, path, body) => {
      if (method === 'GET') return { status: 200, data: { lights: [light, lamp] } };
      posts.push([path, body]);
      if (dashboard.status !== 200) return { status: dashboard.status, data: { error: 'bridge failed' } };
      if (path.includes('govee')) Object.assign(light.state!, body);
      return { status: 200, data: { state: light.state } };
    },
    send: async (ip, message) => {
      assert.equal(ip, dashboard.ip);
      const { msg } = JSON.parse(message);
      assert.equal(msg.cmd, 'ptReal');
      commands.push(msg.data.command);
    },
    delay: async (ms, background) => {
      waits.push(ms);
      if (background) await resume.promise;
    },
  });
  return { api, light, posts, commands, dashboard, waits, resume };
}

test('bulb edits keep other bulbs until the bridge or a member changes the base colour', async () => {
  const { api, light, commands, posts } = stringLights();
  const first = await api.set('a', ['Gallery'], { segments: { 20: 'blue' } });
  assert.match(first.results[0]!, /segments #ff0000 #0000ff/);
  const expected = Array<string>(45).fill('#ff0000');
  expected[19] = '#0000ff';
  assert.deepEqual(commands[0], bulbPackets(expected));
  await api.set('a', ['Gallery'], { segments: { '40-45': 'cyan' } });
  expected.fill('#00ffff', 39);
  assert.deepEqual(commands[1], bulbPackets(expected));
  const [listed] = await api.list();
  assert.equal(listed!.caps.segments, 45);
  assert.deepEqual(listed!.state?.segments, expected);
  assert.equal(posts.length, 0);
  await api.set('a', ['Gallery'], { color: 'red' });
  await api.set('a', ['Gallery'], { segments: { 1: 'white' } });
  assert.deepEqual(commands[2], bulbPackets(expected.fill('#ff0000').fill('#ffffff', 0, 1)));
  light.state!.color = '#00ff00';
  assert.equal((await api.list())[0]!.state?.mode, 'color');
  await api.set('a', ['Gallery'], { segments: { 45: 'blue' } });
  assert.deepEqual(commands[3], bulbPackets(expected.fill('#00ff00').fill('#0000ff', 44)));
});

test('gradient hits its stops and sends three spaced passes of five packets per message', async () => {
  const { api, commands, waits, resume } = stringLights();
  await api.set('a', ['Gallery'], { gradient: ['red', 'blue', 'green'] });
  const colours = (await api.list())[0]!.state!.segments!;
  assert.deepEqual([colours[0], colours[11], colours[22], colours[44]], ['#ff0000', '#800080', '#0000ff', '#00ff00']);
  assert.equal(commands.length, 9);
  resume.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(commands.length, 27);
  assert(commands.every(batch => batch.length === 5));
  assert.deepEqual(commands.slice(9), [...commands.slice(0, 9), ...commands.slice(0, 9)]);
  assert.deepEqual(waits, Array(26).fill(400));
});

test('a new change cancels pending repeats; power and brightness must succeed before painting', async () => {
  const { api, light, posts, commands, dashboard, resume } = stringLights();
  light.state!.on = false;
  const segments = 'blue, red, yellow';
  assert.match((await api.set('a', ['Gallery'], { segments })).results[0]!, /on:true/);
  assert.equal(commands.length, 0);
  dashboard.status = 400;
  const change = { segments, on: true, brightness: 25 };
  assert.match((await api.set('a', ['Gallery'], change)).results[0]!, /bridge failed/);
  assert.equal(commands.length, 0);
  dashboard.status = 200;
  await api.set('a', ['Gallery'], change);
  assert.deepEqual(posts.at(-1), ['/lights/govee%3A1', { on: true, brightness: 25 }]);
  assert.deepEqual(commands[0], bulbPackets(Array(45).fill('#0000ff').fill('#ff0000', 15).fill('#ffff00', 30)));
  await api.set('a', ['Gallery'], { brightness: 30 });
  resume.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(commands.length, 1);
});

test('invalid bulbs, unknown colours and missing addresses send nothing', async () => {
  const { api, posts, commands, dashboard } = stringLights();
  for (const segments of [{ 46: 'red' }, { '5-1': 'blue' }, { 1: 'blurple' }]) {
    assert.match((await api.set('a', ['Gallery'], { segments })).results[0]!, /failed/);
  }
  dashboard.ip = '';
  assert.match((await api.set('a', ['Gallery'], { segments: ['red'], on: true })).results[0]!, /no IP/);
  assert.deepEqual([posts, commands], [[], []]);
});

test('without the dashboard, with a fade or on WiZ the socket still handles segments', async () => {
  const segments = { '1-5': 'red' };
  const legacy = stringLights(false);
  assert.equal((await legacy.api.list())[0]!.caps.segments, 15);
  await legacy.api.set('a', ['Gallery'], { segments });
  assert.deepEqual(legacy.posts, [['/lights/govee%3A1', { segments }]]);
  const { api, commands, posts } = stringLights();
  await api.set('a', ['Gallery'], { segments, fade_min: 5 });
  await api.set('a', ['Lamp'], { segments });
  assert.deepEqual(posts, [['/lights/govee%3A1', { segments, fade_min: 5 }], ['/lights/wiz%3A2', { segments }]]);
  assert.equal(commands.length, 0);
});

test('lights_set accepts 45 colours as a list or text and rejects a 46th list entry', async t => {
  const { api, commands } = stringLights();
  const client = await (await running(t, api))('chiba', true);
  const colours = Array.from({ length: 45 }, (_, i) => `#${i.toString(16).padStart(6, '0')}`);
  for (const segments of [colours, colours.join(', ')]) {
    const result = await client.callTool({ name: 'lights_set', arguments: { light: 'Gallery', segments } });
    assert(!result.isError);
    assert.deepEqual(commands.slice(-9).flat(), bulbPackets(colours));
  }
  assert((await client.callTool({ name: 'lights_set', arguments: { light: 'Gallery', segments: [...colours, 'red'] } })).isError);
  assert.equal(commands.length, 18);
});
