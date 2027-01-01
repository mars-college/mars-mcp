import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { createApp } from '../src/app.js';
import { hash, now, secret } from '../src/auth-store.js';
import type { AuthConfig } from '../src/auth-types.js';

// Long mounted calls follow the job contract (20 Dec): a slow web import answers {job, status: "working"} after
// MARS_MCP_JOB_WAIT_MS, keeps running inside mars-mcp, and the same tool with only {"job": id} answers from the
// store. A fake slow remote stands in for Cable; nothing real is touched.
test('slow mounted calls become jobs: checkable, never duplicated, and honest about a restart', async t => {
  const bridge = generateKeyPairSync('ed25519');
  const delegation = generateKeyPairSync('ed25519');
  const bearer = secret();
  const user = '123456789012345678';
  const service = secret();
  const calls: { args: Record<string, unknown>; at: number }[] = [];
  let delayMs = 0;
  let failNext = false;
  const upstream = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { id, method, params } = JSON.parse(body);
    if (id === undefined) { res.writeHead(202).end(); return; }
    let result;
    if (method === 'initialize') result = { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } };
    if (method === 'tools/list') result = { tools: [
      { name: 'lineup_add', description: 'Add a web video.', _meta: { 'mcp/role': 'member' },
        inputSchema: { type: 'object', properties: { channel: { type: 'string' }, webUrl: { type: 'string' } }, required: ['channel'], additionalProperties: false } },
      { name: 'channels', description: 'List channels.', _meta: { 'mcp/role': 'member' },
        inputSchema: { type: 'object', properties: {}, additionalProperties: false } }] };
    if (method === 'tools/call') {
      calls.push({ args: params.arguments, at: Date.now() });
      const wait = delayMs;
      const failing = failNext;
      failNext = false;
      await sleep(wait);
      result = failing ? { isError: true, content: [{ type: 'text', text: 'webUrl: the site refused the import' }] }
        : { content: [{ type: 'text', text: JSON.stringify({ added: params.arguments.webUrl, position: calls.length }) }],
          structuredContent: { added: params.arguments.webUrl, position: calls.length } };
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  }).listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const address = upstream.address(); assert(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/mcp`;
  const dir = mkdtempSync(join(tmpdir(), 'mount-jobs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config: AuthConfig = { issuer: 'https://example.org', resource: 'https://example.org/mcp', databasePath: join(dir, 'state.sqlite'),
    sessionTtl: 900, discordGuildId: '1', discordBotToken: 'fixture', discordClientId: '', discordClientSecret: '',
    roleMap: { '10': 'mars-2027', '20': 'organizer' }, servicePrincipals: [
      { name: 'host', tokenSha256: hash(service), roles: ['mars-2027'] }, { name: 'untrusted', tokenSha256: hash('untrusted'), roles: ['organizer'] }] };
  const start = async () => {
    const { app, store, provider, extensions, toolChanges } = createApp(config, { fetchDiscord: async () =>
      Response.json({ roles: ['10'], user: { id: user, username: 'fixture' } }),
    mountsEnv: { MARS_MCP_JOB_WAIT_MS: '400', MARS_MCP_MOUNTS: JSON.stringify({
      privateKey: delegation.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'),
      bridge: { service: 'host', publicKey: bridge.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') },
      upstreams: [{ prefix: 'cable', bearer, url }],
    }) } });
    const server = createServer(app).listen(0, '127.0.0.1'); await once(server, 'listening');
    const bound = server.address(); assert(bound && typeof bound !== 'string');
    const stop = async () => { toolChanges?.close(); await extensions?.close(); server.closeAllConnections(); server.close(); store.close(); };
    const rpc = async (token: string, name?: string, args?: object) => {
      const response = await fetch(`http://127.0.0.1:${bound.port}/mcp${name === 'run_mars_action' ? '?tools=compact' : ''}`, { method: 'POST', headers: {
        Authorization: `Bearer ${token}`, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: name ? 'tools/call' : 'tools/list', params: name ? { name, arguments: args } : {} }) });
      assert.equal(response.status, 200);
      return JSON.parse((await response.text()).match(/^data: (.*)$/m)![1]!).result;
    };
    return { rpc, stop, provider };
  };
  const proof = (op: string, input: object) => {
    const encoded = Buffer.from(JSON.stringify({ type: 'mcp-requester-v1', sub: user, op, hash: hash(JSON.stringify(input)),
      iat: now(), exp: now() + 30, jti: randomUUID() })).toString('base64url');
    return encoded + '.' + sign(null, Buffer.from(encoded), bridge.privateKey).toString('base64url');
  };
  const signed = (input: Record<string, unknown>) => ({ ...input, requesterProof: proof('cable__lineup_add', input) });
  const body = (result: { content: { text: string }[] }) => JSON.parse(result.content[0]!.text);

  let app = await start();
  // The schema Chiba sees: `job` is offered and nothing is required (a check sends only the job); others unchanged.
  const listed = (await app.rpc(service)).tools;
  const lineup = listed.find((tool: { name: string }) => tool.name === 'cable__lineup_add');
  assert.equal(lineup.inputSchema.properties.job.type, 'string');
  assert.equal(lineup.inputSchema.required, undefined);
  assert.match(lineup.description, /send only \{"job": "<id>"\} \(otherwise channel is required\)/);
  const channels = listed.find((tool: { name: string }) => tool.name === 'cable__channels');
  assert.equal(channels.inputSchema.properties.job, undefined);
  assert.equal(channels.description, 'List channels.');

  // 1. A fast call answers as before, with no job.
  const fast = { channel: 'DooM tv', webUrl: 'https://example.org/fast' };
  assert.deepEqual(body(await app.rpc(service, 'cable__lineup_add', signed(fast))), { added: fast.webUrl, position: 1 });
  // A call without webUrl is never a job (and goes through the normal path).
  delayMs = 0;

  // 2. A slow call: the pending shape after the wait, the remote call still running.
  delayMs = 4000;
  const slow = { channel: 'DooM tv', webUrl: 'https://example.org/slow' };
  const t0 = Date.now();
  const pending = body(await app.rpc(service, 'cable__lineup_add', signed(slow)));
  assert(Date.now() - t0 < 3000, 'answered after the short wait, not after the remote');
  assert.match(pending.job, /^mj-[a-f0-9]{16}$/);
  assert.equal(pending.status, 'working');
  assert.equal(pending.shows, 'https://example.org/slow in channel DooM tv');
  assert.match(pending.say, /posted here when it's done/);
  assert.match(pending.say, /Don't call it again/);
  assert.equal(calls.length, 2);

  // 3. The same request again while it runs joins the same job: no second import.
  const again = body(await app.rpc(service, 'cable__lineup_add', signed(slow)));
  assert.equal(again.job, pending.job);
  assert.match(again.note, /already running/);
  assert.equal(calls.length, 2);

  // 4. A check (only {"job"}; no requester proof, as owed.js sends it) answers at once: working, then done.
  const t1 = Date.now();
  assert.equal(body(await app.rpc(service, 'cable__lineup_add', { job: pending.job })).status, 'working');
  assert(Date.now() - t1 < 1500);
  await sleep(4000);
  const done = await app.rpc(service, 'cable__lineup_add', { job: pending.job });
  const doneBody = body(done);
  assert.equal(doneBody.status, 'done');
  assert.equal(doneBody.ok, true);
  assert.deepEqual(doneBody.result, { added: slow.webUrl, position: 2 });
  assert.equal(JSON.parse(done.content[1].text).added, slow.webUrl, 'the original answer follows the contract line');
  assert.equal(calls.length, 2, 'a check starts nothing');

  // 5. The same request right after it finished gets the same answer, not a second import.
  assert.deepEqual(body(await app.rpc(service, 'cable__lineup_add', signed(slow))), { added: slow.webUrl, position: 2 });
  assert.equal(calls.length, 2);

  // 6. Another caller can't read it; an unknown id is a plain "no such job".
  const oauth = app.provider.issueAccess('member', { subject: user, guildId: '1', username: 'fixture', membershipAt: now(), roles: ['member', 'mars-2027'] }).access_token;
  const foreign = await app.rpc(oauth, 'cable__lineup_add', { job: pending.job });
  assert(foreign.isError);
  assert.match(foreign.content[0].text, /^No mount job mj-/);
  assert.match((await app.rpc(service, 'cable__lineup_add', { job: 'mj-0000000000000000' })).content[0].text, /No mount job .*kept 2 days/);
  assert((await app.rpc(service, 'cable__lineup_add', { job: '../etc' })).isError);

  // 7. A slow call the remote refuses: the check says failed, with the remote's words.
  failNext = true;
  const refused = body(await app.rpc(service, 'cable__lineup_add', signed({ channel: 'DooM tv', webUrl: 'https://example.org/refused' })));
  assert.equal(refused.status, 'working');
  await sleep(4000);
  const run = (args: object) => app.rpc(oauth, 'run_mars_action', { name: 'cable__lineup_add', arguments: args });
  delayMs = 800;
  const wrapped = body(await run({ channel: 'Test', webUrl: 'https://example.org/clip' }));
  assert.equal(wrapped.status, 'working');
  assert.equal(body(await run({ job: wrapped.job })).status, 'working');
  await sleep(600);
  assert.equal(body(await run({ job: wrapped.job })).status, 'done');
  const refusedCheck = body(await app.rpc(service, 'cable__lineup_add', { job: refused.job }));
  assert.deepEqual([refusedCheck.status, refusedCheck.error], ['failed', 'webUrl: the site refused the import']);

  // 8. mars-mcp restarts while a job runs: after the restart the job reads "failed", interrupted, never lost.
  delayMs = 6000;
  const cut = body(await app.rpc(service, 'cable__lineup_add', signed({ channel: 'DooM tv', webUrl: 'https://example.org/cut' })));
  assert.equal(cut.status, 'working');
  await app.stop();
  app = await start();
  const after = body(await app.rpc(service, 'cable__lineup_add', { job: cut.job }));
  assert.equal(after.status, 'failed');
  assert.equal(after.interrupted, true);
  assert.match(after.error, /restarted while this was running.*may or may not have happened/);
  // Completed jobs survive the restart too.
  assert.equal(body(await app.rpc(service, 'cable__lineup_add', { job: pending.job })).status, 'done');
  await sleep(6200); // let the cut-off remote call drain before the fixture closes
  await app.stop();
});
