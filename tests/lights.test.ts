import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.js';
import { hash, now } from '../src/auth-store.js';
import type { AuthConfig } from '../src/auth-types.js';
import { Lights, lightsEnvironment, type Light } from '../src/lights.js';

const config: AuthConfig = {
  issuer: 'http://localhost:4400', resource: 'http://localhost:4400/mcp', databasePath: ':memory:',
  discordClientId: '', discordClientSecret: '', discordGuildId: '100', roleMap: {}, sessionTtl: 900,
  servicePrincipals: [
    { name: 'chiba', tokenSha256: hash('chiba'), roles: ['member', 'mars-2027'] },
    { name: 'screens', tokenSha256: hash('screens'), roles: ['character-screens'] },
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
  const lightsApi = new Lights({ socketPath: '/unused', perMinute: 8, perCallerPerMinute: 6, clock: () => 0, log: line => logs.push(line),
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
  assert.equal(text(set), 'Kitchen: on, 40%, color #ff7f00');
  assert.match(logs.at(-1)!, /^\[mars-mcp\] lights govee:aa:aa:aa:aa:aa:01 brightness,color by service:chiba$/);

  await member.callTool({ name: 'lights_set', arguments: { lights: ['Patio'], scene: 'romantic' } });
  assert.deepEqual(posts.at(-1), ['/lights/govee:aa:aa:aa:aa:aa:02', { scene: '16772' }]);
  await member.callTool({ name: 'lights_set', arguments: { lights: ['Patio'], temp: 'warm' } });
  assert.deepEqual(posts.at(-1), ['/lights/govee:aa:aa:aa:aa:aa:02', { temp: 2700 }]);

  const all = text(await member.callTool({ name: 'lights_set', arguments: { lights: ['all'], on: false } }));
  assert.match(all, /^Kitchen: off\nPatio: off\nGallery: failed \(the light didn't answer\)$/);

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
