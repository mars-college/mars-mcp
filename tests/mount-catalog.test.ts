import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID, sign, verify, type KeyObject } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import { createServer as createTLS } from 'node:https';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { createApp } from '../src/app.js';
import { AuthStore, hash, now, secret } from '../src/auth-store.js';
import { createMounts, isolatedLifecycle, isolatedTune } from '../src/mounts.js';
import { createPeopleNames } from '../src/people-names.js';

const spki = (key: KeyObject) => key.export({ type: 'spki', format: 'der' }).toString('base64url');

test('SDK discovery and calls isolate mounted grants, verified hosts and outages', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const dir = mkdtempSync(`${tmpdir()}/mount-sdk-`), caFile = `${dir}/ca.pem`;
  t.after(() => rmSync(dir, { recursive: true }));
  execFileSync('openssl', ['req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-x509',
    '-subj', '/CN=control.invalid', '-addext', 'subjectAltName=DNS:control.invalid', '-days', '1', '-keyout', `${dir}/key`, '-out', caFile], { stdio: 'ignore' });
  const delegate = generateKeyPairSync('ed25519'), host = generateKeyPairSync('ed25519'), fixture = generateKeyPairSync('ed25519');
  const hostToken = secret(), temporary = secret(), memberId = '123456789012345678';
  const products = {
    cable: ['channels','channel_create','channel_update','channel_retire','channel_delete','lineup_add','lineup_reorder',
      'tune','now_playing','lineup_remove','block_create','skins','channel_audit'],
    cuelight: ['list_nodes','play','import_media','clear_override','now_playing','put_node_assignment','get_node_status','list_releases','list_assets','screenshot'],
  };
  let offline = false;
  const calls: string[] = [];
  const channelId = randomUUID();
  const tune = 'cable__tune', playing = 'cable__now_playing';
  const annotations = {
    tune: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    now_playing: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  };
  const targetScreen = { node: 'mars37' }, selection = { ...targetScreen, channel: 'DooM tv' };
  const report = { ...targetScreen, nodeId: randomUUID(), state: 'playing', confirmed: true, channel: { number: 66, name: 'DooM tv' } };
  async function product(prefix: keyof typeof products) {
    const bearer = secret(), secure = prefix === 'cuelight';
    const listener: RequestListener = async (request, response) => {
      assert(request.headers.authorization === `Bearer ${bearer}`);
      let body = '';
      for await (const chunk of request) body += chunk;
      const message = JSON.parse(body);
      const proof = request.headers['x-mcp-delegation'];
      if (message.method !== 'tools/call') assert.equal(proof, undefined);
      if (!secure && offline) { response.writeHead(503).end('private upstream detail'); return; }
      const server = new Server({ name: prefix, version: '1' }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, ({ params }) => {
        const names = products[prefix];
        const tools = names.map((name): Tool => ({ name, inputSchema: { type: 'object', additionalProperties: false,
          ...(name === 'play' && { properties: { node: { type: 'string' }, url: { type: 'string' },
            mediaId: { type: 'string', format: 'uuid' }, override: { type: 'boolean' }, for_seconds: { type: 'integer' } },
            required: ['node'], oneOf: [{ required: ['url'] }, { required: ['mediaId'] }] }),
          ...(name === 'import_media' && { properties: { url: { type: 'string' }, frameOrigin: { type: 'string' } },
            required: ['url'] }) },
          annotations: name === 'tune' || name === 'now_playing' ? annotations[name] : undefined,
          _meta: { 'mcp/role': name === names.at(-1) ? 'organizer' : 'member' } }));
        if (!params?.cursor) return { tools: [tools[0]!, { name: 'unclassified', inputSchema: { type: 'object' } }],
          nextCursor: prefix + '-more' };
        assert.equal(params.cursor, prefix + '-more');
        return { tools: tools.slice(1) };
      });
      server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
        const [encoded, signature] = String(proof).split('.');
        assert(verify(null, Buffer.from(encoded!), delegate.publicKey, Buffer.from(signature!, 'base64url')));
        const claims = JSON.parse(Buffer.from(encoded!, 'base64url').toString());
        assert.equal(claims.aud, url);
        assert.equal(claims.op, params.name);
        assert.equal(claims.hash, hash(JSON.stringify(params.arguments)));
        assert(!Object.hasOwn(params.arguments!, 'requesterProof'));
        calls.push(`${prefix}__${params.name}:${claims.via}:${claims.role}`);
        const data = params.name === 'tune' || params.name === 'now_playing' ? report
          : params.name === 'channel_create' ? { channelId, version: 1 }
          : params.name === 'channel_retire' ? { channelId, version: 2 }
          : secure ? { items: [{ name: 'mbp-mars' }] } : params.arguments?.offset === 50
          ? { channels: [{ name: 'DooM tv', number: 66, retired: false, description: 'omit from receipt' }], nextOffset: 100 }
          : { channels: [{ name: 'DooM tv', number: 3, retired: true }], nextOffset: 50 };
        return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
      });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: !secure });
      await server.connect(transport);
      try { await transport.handleRequest(request, response, message); }
      finally { await server.close(); }
    };
    const http = secure ? createTLS({ key: readFileSync(`${dir}/key`), cert: readFileSync(caFile) }, listener) : createServer(listener);
    http.listen(0, '127.0.0.1'); await once(http, 'listening');
    t.after(() => { http.closeAllConnections(); http.close(); });
    const address = http.address(); assert(address && typeof address !== 'string');
    const url = `${secure ? 'https://control.invalid' : 'http://127.0.0.1'}:${address.port}/mcp`;
    return { prefix, url, bearer, caFile: secure ? caFile : undefined };
  }
  const [cable, cuelight] = await Promise.all([product('cable'), product('cuelight')]);
  const config = { issuer: 'https://mars.invalid', resource: 'https://mars.invalid/mcp', databasePath: ':memory:',
    discordClientId: '', discordClientSecret: '', discordGuildId: '1', discordBotToken: 'local', roleMap: { '1': 'mars-2027', '2': 'organizer' },
    sessionTtl: 900, servicePrincipals: [{ name: 'openclaw', tokenSha256: hash(hostToken), roles: ['mars-2027','organizer'] }] };
  const mounts = { privateKey: delegate.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url'),
    bridge: { service: 'openclaw', publicKey: spki(host.publicKey) }, upstreams: [cable, cuelight] };
  const publicKey = spki(fixture.publicKey);
  const env = { MARS_MCP_MOUNTS: JSON.stringify(mounts), MARS_MCP_EVAL: JSON.stringify({
    tokenSha256: hash(temporary), publicKey, memberId, expiresAt: now() + 300, catalog: true }) };
  for (const changed of [{ bearer: hostToken }, { bearer: temporary }, { bearer: cuelight.bearer }, { url: cuelight.url }]) {
    assert.throws(() => createApp(config, { mountsEnv: { ...env,
      MARS_MCP_MOUNTS: JSON.stringify({ ...mounts, upstreams: [{ ...cable, ...changed }, cuelight] }) } }), /Invalid MCP mount/);
  }
  let roles = ['1','2'];
  const { app, store, provider, toolChanges } = createApp(config, { mountsEnv: env,
    fetchDiscord: async () => Response.json({ user: { id: memberId, username: 'fixture' }, roles }) });
  const http = app.listen(0, '127.0.0.1'); await once(http, 'listening');
  const address = http.address(); assert(address && typeof address !== 'string');
  const endpoint = new URL(`http://127.0.0.1:${address.port}/mcp`);
  const clients: Client[] = [];
  t.after(async () => {
    await Promise.all(clients.map(c => c.close()));
    toolChanges?.close(); http.closeAllConnections(); http.close(); store.close();
  });
  async function connect(token: string, url = endpoint) {
    const client = new Client({ name: 'catalog', version: '1' });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }));
    return client;
  }
  const oauth = (roles: string[]) => provider.issueAccess('fixture', {
    subject: memberId, guildId: '1', username: 'fixture', membershipAt: now(), roles,
  }).access_token;
  const [chiba, member, organizer, evaluation] = await Promise.all([
    connect(hostToken), connect(oauth(['mars-2027'])), connect(oauth(['organizer'])), connect(temporary),
  ]);
  async function catalog(client: Pick<Client, 'listTools'>) {
    const { tools } = await client.listTools();
    return tools.map(t => t.name).filter(name => /^(?:cable|cuelight)_/.test(name)).sort();
  }
  const active = [...products.cable.slice(0,-2).map(n => `cable__${n}`), 'cuelight__list_nodes', 'cuelight__play', 'cuelight__import_media',
    'cuelight__clear_override', 'cuelight__now_playing',
    'cuelight__put_node_assignment', 'cuelight__get_node_status'].sort();
  const common = [...active, 'cable__skins', 'cuelight__list_releases', 'cuelight__list_assets'].sort();
  // Chiba has full member-level command (19 Dec) but never releases, assets or organizer tools.
  assert.deepEqual(await catalog(chiba), [...active, 'cable__skins'].sort());
  assert.deepEqual(await catalog(member), common);
  assert.deepEqual(await catalog(organizer), [...common, 'cable__channel_audit','cuelight__screenshot'].sort());
  assert.deepEqual(await catalog(evaluation), ['cable__channels','cuelight__list_nodes']);
  function signed(client: Pick<Client, 'callTool'>, name: string, args = {}) {
    const encoded = Buffer.from(JSON.stringify({ type: 'mcp-requester-v1', sub: memberId, op: name,
      hash: hash(JSON.stringify(args)), iat: now(), exp: now() + 30, jti: randomUUID() })).toString('base64url');
    const signature = sign(null, Buffer.from(encoded), (client === chiba ? host : fixture).privateKey);
    return client.callTool({ name, arguments: { ...args, requesterProof: encoded + '.' + signature.toString('base64url') } });
  }
  for (const name of ['cuelight__list_releases','cuelight__list_assets','cuelight__screenshot','cable__channel_audit']) assert((await signed(chiba, name)).isError);
  assert((await member.callTool({ name: 'cuelight__screenshot' })).isError);
  assert((await organizer.callTool({ name: 'cable__unclassified' })).isError);
  for (const name of ['cuelight_nodes','cuelight_play']) {
    const result = await member.callTool({ name });
    assert(result.isError);
  }
  assert(!(await signed(chiba, 'cable__channels')).isError);
  assert(!(await member.callTool({ name: 'cuelight__list_releases' })).isError);
  const compact = await connect(oauth(['mars-2027']), new URL('?tools=compact', endpoint));
  assert.deepEqual(await catalog(compact), ['cuelight__list_nodes', 'cuelight__play']);
  const run = (name: string, target: string) => compact.callTool({ name, arguments: { name: target, arguments: targetScreen } });
  assert((await run('run_mars_read', tune)).isError);
  assert((await run('run_mars_action', playing)).isError);
  assert.deepEqual((await run('run_mars_read', playing)).structuredContent, report);
  assert(!(await compact.callTool({ name: 'cuelight__list_releases' })).isError);
  const hidden = await compact.callTool({ name: 'search_mars_tools', arguments: { query: 'cuelight__screenshot' } });
  assert(!JSON.stringify(hidden).includes('cuelight__screenshot'));
  assert(!(await organizer.callTool({ name: 'cuelight__screenshot' })).isError);
  roles = ['1'];
  assert((await organizer.callTool({ name: 'cuelight__screenshot' })).isError);
  for (const name of ['cable__channel_create','cuelight__play']) assert((await signed(evaluation, name)).isError);
  assert((await signed(evaluation, 'cable__channels', { channelId: randomUUID() })).isError);
  assert((await signed(evaluation, 'cuelight__list_nodes', { cursor: 'unissued' })).isError);
  const listing = (offset: number) => signed(evaluation, 'cable__channels', { offset });
  assert((await listing(50)).isError);
  const first = await signed(evaluation, 'cable__channels');
  assert(first.structuredContent && typeof first.structuredContent === 'object' && 'nextOffset' in first.structuredContent);
  assert.equal(first.structuredContent.nextOffset, 50);
  assert((await signed(evaluation, 'cable__channels')).isError);
  assert((await listing(100)).isError);
  assert(!(await listing(50)).isError);
  assert((await listing(50)).isError);
  assert((await listing(100)).isError);
  assert(!(await signed(evaluation, 'cuelight__list_nodes')).isError);
  for (const name of ['cable__channels','cuelight__list_nodes']) {
    assert((await signed(evaluation, name)).isError);
    const record = store.get('eval-operation', `${hash(publicKey)}:${name}`);
    assert.match(JSON.stringify(record), name === 'cable__channels' ? /DooM tv/ : /mbp-mars/);
    assert.doesNotMatch(JSON.stringify(record), /omit from receipt/);
  }
  assert.deepEqual(calls, ['cable__channels:service:openclaw:organizer','cuelight__list_releases:oauth:member',
    'cable__now_playing:oauth:member','cuelight__list_releases:oauth:member',
    'cuelight__screenshot:oauth:organizer','cable__channels:eval:member','cable__channels:eval:member','cuelight__list_nodes:eval:member']);
  const beforeLifecycle = calls.length;
  const mountsEnv = { ...env, MARS_MCP_EVAL: JSON.stringify({
    tokenSha256: hash(temporary), publicKey, memberId, expiresAt: now() + 300, lifecycle: true }) };
  // Even with AUTH_DATABASE_PATH=:memory: the production entrypoint cannot
  // activate the destructive fixture via MARS_MCP_EVAL.
  assert.throws(() => createApp(config, { mountsEnv }), /Invalid MCP mount/);
  const lab = new AuthStore(':memory:');
  t.after(() => lab.close());
  const grant = createMounts(mountsEnv, config, lab, createPeopleNames({}), () => {},
    async () => Response.json({ user: { id: memberId, username: 'fixture' }, roles }), isolatedLifecycle);
  const target = grant?.evaluation(`Bearer ${temporary}`);
  assert(target);
  const lifecycle = {
    async listTools() { return { tools: await target.list() }; },
    callTool({ name, arguments: args }: { name: string; arguments: Record<string, unknown> }) {
      return target.call(name, args, AbortSignal.timeout(5000));
    },
  };
  const create = 'cable__channel_create', retire = 'cable__channel_retire', remove = 'cable__channel_delete';
  assert.deepEqual(await catalog(lifecycle), [create, remove, retire]);
  const testName = { name: 'chiba-test-dm-dispatch-1234abcd' };
  roles = [];
  assert((await signed(lifecycle, create, testName)).isError);
  roles = ['1'];
  assert((await signed(lifecycle, create, { name: 'DooM tv' })).isError);
  assert((await signed(lifecycle, retire, { channelId, version: 1 })).isError);
  assert(!(await signed(lifecycle, create, testName)).isError);
  assert((await signed(lifecycle, create, testName)).isError);
  assert((await signed(lifecycle, retire, { channelId: randomUUID(), version: 1 })).isError);
  assert((await signed(lifecycle, retire, { channelId, version: 1, restore: true })).isError);
  assert((await signed(lifecycle, remove, { channelId, version: 2 })).isError);
  assert(!(await signed(lifecycle, retire, { channelId, version: 1 })).isError);
  assert((await signed(lifecycle, remove, { channelId, version: 3 })).isError);
  assert(!(await signed(lifecycle, remove, { channelId, version: 2 })).isError);
  assert((await signed(lifecycle, remove, { channelId, version: 2 })).isError);
  assert.deepEqual(calls.slice(beforeLifecycle), [create, retire, remove].map(name => `${name}:eval:member`));
  const hostTools = (await chiba.listTools()).tools;
  for (const [name, args, hints] of [[tune, selection, annotations.tune], [playing, targetScreen, annotations.now_playing]] as const) {
    const tool = hostTools.find(t => t.name === name)!;
    assert.deepEqual(tool.annotations, hints);
    const proof = tool.inputSchema.properties?.requesterProof;
    assert(proof && typeof proof === 'object' && 'readOnly' in proof && proof.readOnly === true);
    assert((await chiba.callTool({ name, arguments: args })).isError);
    assert((await signed(evaluation, name, args)).isError);
    assert.deepEqual((await signed(chiba, name, args)).structuredContent, report);
  }
  assert.deepEqual(calls.slice(-2), [tune, playing].map(name => `${name}:service:openclaw:member`));
  const tuneEnv = { ...env, MARS_MCP_EVAL: JSON.stringify({
    tokenSha256: hash(temporary), publicKey, memberId, expiresAt: now() + 300, tune: selection }) };
  assert.throws(() => createApp(config, { mountsEnv: tuneEnv }), /Invalid MCP mount/);
  const tunes = createMounts(tuneEnv, config, lab, createPeopleNames({}), () => {},
    async () => Response.json({ user: { id: memberId, username: 'fixture' }, roles }), isolatedTune)!.evaluation(`Bearer ${temporary}`)!;
  assert.deepEqual((await tunes.list()).map(t => t.name).sort(), [playing, tune]);
  const labClient = { callTool: ({ name, arguments: args }: { name: string; arguments: Record<string, unknown> }) =>
    tunes.call(name, args, AbortSignal.timeout(5000)) };
  for (const input of [{ ...selection, node: 'other' }, { ...selection, channel: 2 },
    { ...selection, direction: 'guide' }, { ...targetScreen, direction: 'down' }]) {
    assert((await signed(labClient, tune, input)).isError);
  }
  assert((await signed(labClient, playing, { node: 'other' })).isError);
  assert((await signed(labClient, create, testName)).isError);
  const correlations = new Set();
  for (const [op, args, suffix] of [[tune, selection, ''], [playing, targetScreen, ''],
    [tune, { ...targetScreen, direction: 'guide' }, ':guide']] as const) {
    assert(!(await signed(labClient, op, args)).isError);
    assert((await signed(labClient, op, args)).isError);
    const record = lab.get<{correlation: string}>('eval-operation', `${hash(publicKey)}:${op}${suffix}`);
    assert(record?.correlation);
    correlations.add(record.correlation);
  }
  assert.equal(correlations.size, 3);
  assert.deepEqual(calls.slice(-3), [tune, playing, tune].map(name => `${name}:eval:member`));
  const stepEnv = { ...env, MARS_MCP_EVAL: JSON.stringify({
    tokenSha256: hash(temporary), publicKey, memberId, expiresAt: now() + 300, tune: { ...selection, steps: true } }) };
  assert.throws(() => createApp(config, { mountsEnv: stepEnv }), /Invalid MCP mount/);
  const steps = createMounts(stepEnv, config, lab, createPeopleNames({}), () => {},
    async () => Response.json({ user: { id: memberId, username: 'fixture' }, roles }), isolatedTune)!.evaluation(`Bearer ${temporary}`)!;
  const stepClient = { callTool: ({ name, arguments: args }: { name: string; arguments: Record<string, unknown> }) =>
    steps.call(name, args, AbortSignal.timeout(5000)) };
  for (const direction of ['up', 'down']) {
    assert((await signed(stepClient, tune, { node: 'other', direction })).isError);
    assert(!(await signed(stepClient, tune, { ...targetScreen, direction })).isError);
    assert((await signed(stepClient, tune, { ...targetScreen, direction })).isError);
  }
  assert((await signed(stepClient, tune, { ...targetScreen, direction: 'next' })).isError);
  assert.deepEqual(calls.slice(-2), [tune, tune].map(name => `${name}:eval:member`));
  for (const name of ['cuelight__clear_override', 'cuelight__now_playing']) {
    assert((await chiba.callTool({ name, arguments: targetScreen })).isError);
    assert(!(await signed(chiba, name, targetScreen)).isError);
  }
  await t.test('Chiba advertises disjoint write and job status schemas for play and import_media', () => {
    const validator = new AjvJsonSchemaValidator();
    const url = 'https://example.org/page', mediaId = randomUUID(), node = 'gallery';
    const job = 'mj-0123456789abcdef', requesterProof = 'proof';
    for (const name of ['cuelight__play', 'cuelight__import_media']) {
      const advertised = hostTools.find(tool => tool.name === name);
      assert(advertised, name);
      assert.equal(advertised.inputSchema.additionalProperties, false);
      const validate = validator.getValidator(advertised.inputSchema);
      const writes = name === 'cuelight__play' ? [{ node, url }, { node, mediaId }] : [{ url }, { url, frameOrigin: 'https://example.org' }];
      for (const input of [...writes, { job }]) {
        assert(validate(input).valid, name);
        assert(validate({ ...input, requesterProof }).valid, name);
        assert(!validate({ ...input, unexpected: true }).valid, name);
      }
      for (const input of writes) assert(!validate({ ...input, job, requesterProof }).valid, name);
      for (const input of [{}, { node }, { mediaId }, { job, node }, { job, mediaId }, { job, url }, { job: 'bad' }]) {
        assert(!validate(input).valid, name);
      }
      if (name === 'cuelight__play') {
        assert(!validate({ url }).valid);
        assert(!validate({ node, url, mediaId }).valid);
      } else {
        assert(!validate({ node, url }).valid);
        assert(!validate({ job, frameOrigin: url }).valid);
      }
    }
  });
  const play = 'cuelight__play';
  const schema = hostTools.find(t => t.name === play)!.inputSchema.properties!;
  assert('for_seconds' in schema && !('override' in schema));
  assert('override' in (await member.listTools()).tools.find(t => t.name === play)!.inputSchema.properties!);
  assert((await signed(chiba, play, { ...targetScreen, mediaId: randomUUID(), override: false })).isError);
  for (let i = 0; i < 20; i++) {
    assert(!(await signed(chiba, play, { ...targetScreen, mediaId: randomUUID(), for_seconds: 100_000 })).isError);
  }
  const args = { node: 'Other screen', url: 'https://example.org/video.mp4' };
  assert.match(JSON.stringify(await member.callTool({ name: play, arguments: args })), /Too many play requests/);
  assert(!(await signed(chiba, 'cuelight__clear_override', targetScreen)).isError);
  t.mock.timers.tick(60_000);
  assert(!(await member.callTool({ name: play, arguments: args })).isError);
  offline = true;
  const failed = await member.callTool({ name: 'cable__channels' });
  assert(failed.isError); assert.doesNotMatch(JSON.stringify(failed), /private upstream detail/);
  t.mock.timers.tick(31_000);
  // A failed listing keeps the last good tools for five minutes (21 Dec 2026), then drops them.
  assert.deepEqual(await catalog(member), common);
  t.mock.timers.tick(5 * 60_000);
  assert.deepEqual(await catalog(member), common.filter(n => n.startsWith('cuelight__')));
  assert(!(await member.callTool({ name: 'cuelight__list_nodes' })).isError);
  offline = false;
  t.mock.timers.tick(5_001);
  assert.deepEqual(await catalog(member), common);
  assert(!(await member.callTool({ name: 'cable__skins' })).isError);
});
