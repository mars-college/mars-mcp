import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test, type TestContext } from 'node:test';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError,
  type CallToolResult, type ListToolsResult, type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { parseExtensionUrl, remoteExtension } from '../src/extension-remote.js';

const remoteOptions = { trustedLoopback: true, timeoutMs: 5_000, maxBytes: 32_768 };
const echoTool: Tool = {
  name: 'echo_1', title: 'Echo text', description: 'Return the supplied text.',
  inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
  outputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  annotations: { readOnlyHint: true, openWorldHint: false },
  execution: { taskSupport: 'optional' },
  _meta: { 'fixture.example/topic': 'echo' },
};

async function fixture(t: TestContext, options: {
  json?: boolean;
  list?: ListToolsResult;
  page?: (cursor?: string) => ListToolsResult;
  openSseList?: boolean;
} = {}) {
  const requests: { method: string; authorization?: string; session?: string }[] = [];
  let closed = false;
  const mcp = new Server({ name: 'fixture', version: '1.0.0' }, { capabilities: { tools: {} } });
  mcp.setRequestHandler(ListToolsRequestSchema, ({ params }) =>
    options.page?.(params?.cursor) ?? options.list ?? { tools: [echoTool] });
  mcp.setRequestHandler(CallToolRequestSchema, ({ params }): CallToolResult => {
    assert.equal(params.task, undefined);
    const text = String(params.arguments?.text);
    if (text === 'protocol error') throw new McpError(ErrorCode.InternalError, 'private upstream detail');
    if (text === 'tool error') return { content: [{ type: 'text', text: 'Please supply another value.' }], isError: true };
    return { content: [{ type: 'text', text }], structuredContent: { text }, _meta: { source: 'fixture' } };
  });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => 'fixture-session', enableJsonResponse: options.json,
    onsessionclosed: () => { closed = true; },
  });
  await mcp.connect(transport);
  const http = createServer(async (req, res) => {
    let body: { method: string } | undefined;
    if (req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    }
    requests.push({ method: body?.method ?? req.method!, authorization: req.headers.authorization,
      session: req.headers['mcp-session-id'] as string | undefined });
    if (body?.method === 'tools/list' && options.openSseList) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': waiting for the tool list\n\n');
      return;
    }
    await transport.handleRequest(req, res, body);
  }).listen(0, '127.0.0.1');
  t.after(async () => {
    http.close();
    http.closeAllConnections();
    await mcp.close();
  });
  await once(http, 'listening');
  const address = http.address();
  assert(address && typeof address !== 'string');
  return { url: `http://127.0.0.1:${address.port}/mcp`, requests, get closed() { return closed; } };
}

for (const json of [true, false]) {
  test(`remote MCP preserves tool definitions and results over ${json ? 'JSON' : 'SSE'}`, async t => {
    const f = await fixture(t, { json });
    const text = 'Café ☕\nSecond line';
    const result = await remoteExtension(f.url, { ...remoteOptions, assertion: 'fixture-assertion' }, async remote => {
      assert.deepEqual(await remote.list(), [echoTool]);
      assert.deepEqual(f.requests.map(request => request.method), ['initialize', 'notifications/initialized', 'tools/list']);
      assert.deepEqual(await remote.call(echoTool.name, { text: 'tool error' }), {
        content: [{ type: 'text', text: 'Please supply another value.' }], isError: true,
      });
      return remote.call(echoTool.name, { text });
    });
    assert.deepEqual(result, { content: [{ type: 'text', text }], structuredContent: { text }, _meta: { source: 'fixture' } });
    assert(f.closed);
    assert.deepEqual(f.requests, [
      { method: 'initialize', authorization: undefined, session: undefined },
      { method: 'notifications/initialized', authorization: undefined, session: 'fixture-session' },
      { method: 'tools/list', authorization: undefined, session: 'fixture-session' },
      { method: 'tools/call', authorization: 'Bearer fixture-assertion', session: 'fixture-session' },
      { method: 'tools/call', authorization: 'Bearer fixture-assertion', session: 'fixture-session' },
      { method: 'DELETE', authorization: undefined, session: 'fixture-session' },
    ]);
  });
}

test('remote MCP rejects unsupported tool lists without calling a tool', async t => {
  const cases: [string, ListToolsResult, RegExp][] = [
    ['pagination', { tools: [echoTool], nextCursor: 'more' }, /single response/],
    ['too many tools', { tools: Array.from({ length: 21 }, (_, i) => ({ ...echoTool, name: `echo_${i}` })) }, /more than 20/],
    ['invalid name', { tools: [{ ...echoTool, name: 'echo tool' }] }, /invalid tool name/],
    ['duplicate names', { tools: [echoTool, echoTool] }, /duplicate tool names/],
    ['required tasks', { tools: [{ ...echoTool, execution: { taskSupport: 'required' } }] }, /requires MCP tasks/],
  ];
  for (const [name, list, error] of cases) {
    await t.test(name, async sub => {
      const f = await fixture(sub, { list });
      await assert.rejects(remoteExtension(f.url, remoteOptions, remote => remote.list()), error);
      assert(f.closed);
      assert.deepEqual(f.requests.map(entry => entry.method), ['initialize', 'notifications/initialized', 'tools/list', 'DELETE']);
    });
  }
});

test('mounted SDK discovery stops before a repeated, oversized or 33rd cursor request', async t => {
  const options = { ...remoteOptions, mount: { loopback: false, bearer: 'fixture' }, maxBytes: 2 * 1024 * 1024 };
  const cases: [string, (page: number) => ListToolsResult, number, RegExp][] = [
    ['cycle', () => ({ tools: [], nextCursor: 'again' }), 2, /Invalid tool list cursor/],
    ['oversize', () => ({ tools: [], nextCursor: 'a'.repeat(2049) }), 1, /Invalid tool list cursor/],
    ['too many pages', i => ({ tools: [], nextCursor: String(i) }), 32, /32 pages/],
    ['duplicates', i => ({ tools: [echoTool], nextCursor: String(i) }), 2, /duplicate tool names/],
    ['too many tools', i => ({ tools: Array.from({ length: 129 }, (_, j) => ({ ...echoTool, name: `echo_${i}_${j}` })),
      nextCursor: String(i) }), 2, /more than 256/],
    ['cumulative budget', i => ({ tools: [{ ...echoTool, name: `echo_${i}`, description: 'x'.repeat(1_050_000) }],
      nextCursor: String(i) }), 2, /size limit/],
  ];
  for (const [name, next, count, error] of cases) await t.test(name, async sub => {
    let requests = 0;
    const f = await fixture(sub, { page: () => next(++requests) });
    await assert.rejects(remoteExtension(f.url, options, remote => remote.list()), error);
    assert.equal(requests, count);
    assert(f.closed);
  });
  const f = await fixture(t, { openSseList: true });
  await assert.rejects(remoteExtension(f.url, { ...options, timeoutMs: 500 }, remote => remote.list()), /timed out/);
  assert(f.requests.some(r => r.method === 'tools/list'));
});

test('remote MCP bounds cumulative streamed response bytes', async t => {
  const f = await fixture(t, { list: { tools: [{ ...echoTool, description: 'a'.repeat(1_500) }] } });
  await assert.rejects(remoteExtension(f.url, { ...remoteOptions, maxBytes: 3_000 }, async remote => {
    assert.equal((await remote.list()).length, 1);
    return remote.list();
  }), /response exceeded the size limit/);
  assert(f.closed);
});

test('remote MCP deadline applies while reading an open event stream', async t => {
  const f = await fixture(t, { openSseList: true });
  await assert.rejects(remoteExtension(f.url, { ...remoteOptions, timeoutMs: 500 }, remote => remote.list()), /timed out/);
  assert(f.requests.some(entry => entry.method === 'tools/list'));
});

test('remote MCP does not connect after caller cancellation', async t => {
  const f = await fixture(t);
  const signal = AbortSignal.abort(new Error('caller detail'));
  await assert.rejects(remoteExtension(f.url, { ...remoteOptions, signal }, remote => remote.list()), {
    message: 'The extension request was canceled.',
  });
  assert.deepEqual(f.requests, []);
});

test('remote MCP reports protocol errors without exposing upstream detail', async t => {
  const f = await fixture(t, { json: true });
  await assert.rejects(remoteExtension(f.url, remoteOptions,
    remote => remote.call(echoTool.name, { text: 'protocol error' })), {
    message: 'The extension rejected tools/call (MCP -32603).',
  });
  assert(f.closed);
});

test('remote MCP URL policy normalizes public HTTPS and reserves HTTP for trusted loopback', () => {
  assert.equal(parseExtensionUrl('https://MCP.example:443/mcp'), 'https://mcp.example/mcp');
  assert.throws(() => parseExtensionUrl('http://mcp.example/mcp'), /HTTPS/);
  assert.throws(() => parseExtensionUrl('https://127.0.0.1/mcp'), /public address/);
  assert.equal(parseExtensionUrl('http://127.0.0.1:12345/mcp', true), 'http://127.0.0.1:12345/mcp');
});
