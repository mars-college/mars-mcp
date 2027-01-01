import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { createApp } from '../src/app.js';
import { rankTools } from '../src/discovery.js';
import { fuseRanks, ToolEmbeddings, toolEmbeddingEnvironment } from '../src/tool-embeddings.js';

const options = { origin: new URL('http://localhost:8081'), model: 'test' };
const tool = (name: string): Tool => ({ name, inputSchema: { type: 'object' } });
const names = (tools: Tool[]) => tools.map(t => t.name);
const response = (...vectors: number[][]) => Response.json({ data: vectors.map((embedding, index) => ({ index, embedding })).reverse() });

test('embedding requests are opt-in and cannot leave the loopback origin', () => {
  const parse = (url: string) => toolEmbeddingEnvironment({ MARS_TOOL_SEARCH_EMBEDDINGS_URL: url });
  assert.equal(parse(''), undefined);
  for (const url of ['https://example.org', 'http://localhost@remote.example', 'http://localhost/path',
    'http://localhost?query', 'file://localhost/', 'http://a@localhost']) assert.throws(() => parse(url));
  for (const host of ['127.0.0.1', 'localhost', '[::1]']) assert.equal(parse(`http://${host}:8081`)?.origin.hostname, host);
});

test('startup warms core and discovery definitions before any client connects', async t => {
  const sent: string[] = [];
  const embeddings = new ToolEmbeddings(options, async (_, init) => {
    const { input } = JSON.parse(String(init!.body));
    sent.push(...input);
    return response(...input.map(() => [1, 0]));
  });
  const { store } = createApp({
    issuer: 'http://localhost:4400', resource: 'http://localhost:4400/mcp', databasePath: ':memory:',
    discordClientId: '', discordClientSecret: '', discordGuildId: '', roleMap: {}, sessionTtl: 900, servicePrincipals: [],
  }, { embeddings });
  t.after(() => store.close());
  await setImmediate();
  await embeddings.warm([]);
  assert.ok(sent.some(text => text.startsWith('mars lookup\n')));
  assert.ok(sent.some(text => text.startsWith('browse community tools\n')));
  assert.ok(!sent.some(text => text.startsWith('run mars')));
});

test('reciprocal rank fusion favors overlap but keeps the best three semantic matches', () => {
  const semantic = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh'].map(tool);
  assert.deepEqual(names(fuseRanks(semantic.slice(3), semantic)), ['fourth', 'fifth', 'first', 'second', 'third']);
  // 1/11 + 1/14 beats 1/12 + 1/13 even though their rank sums tie.
  assert.deepEqual(names(fuseRanks([semantic[3]!, semantic[2]!], semantic)), ['fourth', 'third', 'first', 'second', 'fifth']);
});

test('partial index uses current definitions only, without waiting for new documents', async () => {
  const requests: string[][] = [];
  const slow = Promise.withResolvers<Response>();
  const index = new ToolEmbeddings(options, async (url, init) => {
    assert.equal(String(url), 'http://localhost:8081/v1/embeddings');
    assert.equal(init?.redirect, 'error');
    const { model, input } = JSON.parse(String(init?.body));
    assert.equal(model, 'test');
    requests.push(input);
    if (requests.length === 1) return response([0, 1], [1, 0], [2, 1]);
    if (requests.length === 2) return slow.promise;
    return response([1, 0]);
  });
  const publicTools = [tool('calendar_events'), tool('discord_search')];
  await index.warm([publicTools[0]!, tool('organizer_private'), publicTools[1]!]);
  const changed = { ...tool('files_search'), title: 'Find files', description: 'z'.repeat(1200) };
  const tools = [...publicTools, changed];
  const query = 'find a file';
  const semantic = await index.rank(tools, query);
  assert.deepEqual(names(semantic), ['discord_search', 'calendar_events']);
  assert.deepEqual(requests[1], ['files search\nFind files\n' + 'z'.repeat(900)]);
  assert.deepEqual(requests[2], ['Instruct: Given a request from a person, find the tool that can do it\nQuery: find a file']);
  const ranked = names(rankTools(tools, query, semantic));
  assert.ok(ranked.includes('files_search'));
  assert.ok(!ranked.includes('organizer_private'));
  slow.resolve(response([1, 0]));
  await index.warm(tools);
  assert.equal((await index.rank(tools, query))[0], changed);
  const revised = { ...changed, title: 'Edited' };
  assert.deepEqual(await index.rank([revised], query), []);
});

for (const failure of ['timeout', 'bad dimension', 'bad index', 'zero vector', 'offline']) {
  test(`keyword fallback and a single warning on ${failure}`, async t => {
    const warnings: unknown[][] = [];
    t.mock.method(console, 'warn', (...args: unknown[]) => warnings.push(args));
    let calls = 0;
    const index = new ToolEmbeddings(options, async (_, init) => {
      if (++calls === 1) return response([1, 0], [0, 1]);
      if (failure === 'timeout') {
        init?.signal?.throwIfAborted();
        return response([1, 0]);
      }
      if (failure === 'bad dimension') return response([1]);
      if (failure === 'bad index') return Response.json({ data: [{ index: -1, embedding: [0, 1] }] });
      if (failure === 'zero vector') return response([0, 0]);
      throw new Error('offline');
    });
    const tools = [tool('home__power'), tool('lights_list')];
    await index.warm(tools);
    const timedOut = AbortSignal.abort(new DOMException('Timed out', 'TimeoutError'));
    if (failure === 'timeout') t.mock.method(AbortSignal, 'timeout', () => timedOut);
    const query = 'battery';
    for (let i = 0; i < 2; i++) {
      const semantic = await index.rank(tools, query);
      assert.deepEqual(names(rankTools(tools, query, semantic)), ['home__power']);
    }
    assert.equal(calls, 2);
    assert.equal(warnings.length, 1);
    assert.doesNotMatch(JSON.stringify(warnings), /battery/);
  });
}
