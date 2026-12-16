import { lookup } from 'node:dns/promises';
import * as http from 'node:http';
import * as https from 'node:https';
import { isIP } from 'node:net';
import { checkServerIdentity } from 'node:tls';
import {
  CallToolResultSchema, InitializeResultSchema, JSONRPCErrorResponseSchema, JSONRPCResultResponseSchema,
  LATEST_PROTOCOL_VERSION, ListToolsResultSchema, SUPPORTED_PROTOCOL_VERSIONS,
  type CallToolResult, type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { hostnameOf, isPublicAddress } from './public-address.js';

const MAX_TOOLS = 20;
const TOOL_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,35}$/;

function loopbackAddress(hostname: string): string | undefined {
  if (hostname === 'localhost' || hostname === 'localhost.') return '127.0.0.1';
  if (hostname === '::1' || (isIP(hostname) === 4 && hostname.startsWith('127.'))) return hostname;
}

class RemoteError extends Error {}

export function parseExtensionUrl(url: string, trustedLoopback = false): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new RemoteError('Enter a valid extension URL.');
  }
  if (parsed.username || parsed.password || url.includes('#') || /[\u0000-\u0020\u007f]/.test(url)) {
    throw new RemoteError('The extension URL must not contain credentials, a fragment, or whitespace.');
  }
  const hostname = hostnameOf(parsed);
  if (trustedLoopback && loopbackAddress(hostname) && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
    return parsed.href;
  }
  if (parsed.protocol !== 'https:') throw new RemoteError('Extension URLs must use HTTPS.');
  if (isIP(hostname) ? !isPublicAddress(hostname) :
    !hostname.replace(/\.$/, '').includes('.') || /(?:^|\.)(?:localhost|local|internal|home\.arpa)\.?$/.test(hostname)) {
    throw new RemoteError('The extension URL must point to a public address.');
  }
  return parsed.href;
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    void promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new RemoteError('The extension returned invalid JSON.');
  }
}

// Parse only data for completed SSE message events; never dispatch server requests.
async function* sseMessages(chunks: AsyncIterable<Buffer>): AsyncGenerator<unknown> {
  const decoder = new TextDecoder();
  let partial: string[] = [];
  let data: string[] = [];
  let event = '';
  let skipLF = false;
  for await (const chunk of chunks) {
    const text = decoder.decode(chunk, { stream: true });
    if (!text) continue;
    let start: number = skipLF && text[0] === '\n' ? 1 : 0;
    skipLF = false;
    const breaks = /\r\n|\r|\n/g;
    breaks.lastIndex = start;
    for (const match of text.matchAll(breaks)) {
      const end = match.index;
      const piece = text.slice(start, end);
      const line = partial.length ? partial.join('') + piece : piece;
      partial = [];
      start = end + match[0].length;
      skipLF = match[0] === '\r' && start === text.length;
      if (line === '') {
        const payload = data.join('\n');
        if ((!event || event === 'message') && payload) yield parseJson(payload);
        data = [];
        event = '';
        continue;
      }
      const colon = line.indexOf(':');
      const field = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? '' : line.slice(colon + (line[colon + 1] === ' ' ? 2 : 1));
      if (field === 'data') data.push(value);
      else if (field === 'event') event = value;
    }
    if (start < text.length) partial.push(text.slice(start));
  }
}

function resultFor(message: unknown, id: number, method: string) {
  if (!message || typeof message !== 'object' || 'method' in message || !('id' in message) || message.id !== id) {
    return undefined;
  }
  const result = JSONRPCResultResponseSchema.safeParse(message);
  if (result.success) return result.data.result;
  const error = JSONRPCErrorResponseSchema.safeParse(message);
  if (error.success) throw new RemoteError(`The extension rejected ${method} (MCP ${error.data.error.code}).`);
  throw new RemoteError(`The extension returned an invalid ${method} response.`);
}

type RemoteOptions = {
  timeoutMs: number; maxBytes: number; trustedLoopback?: boolean; assertion?: string; signal?: AbortSignal;
  mount?: { bearer: string; ca?: Buffer; delegation?: string; loopback: boolean };
};
type Remote = { list: () => Promise<Tool[]>; call: (name: string, args: Record<string, unknown>) => Promise<CallToolResult> };

export async function remoteExtension<T>(url: string, options: RemoteOptions, run: (remote: Remote) => Promise<T>): Promise<T> {
  const endpoint = new URL(parseExtensionUrl(url, options.trustedLoopback));
  const hostname = hostnameOf(endpoint);
  const tls = endpoint.protocol === 'https:';
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
  const timeout = new RemoteError('The extension request timed out.');
  const deadline = performance.now() + options.timeoutMs;
  const timer = setTimeout(() => controller.abort(timeout), options.timeoutMs);
  function checkActive(): void {
    if (!signal.aborted && performance.now() >= deadline) controller.abort(timeout);
    if (signal.aborted) throw signal.reason === timeout ? timeout : new RemoteError('The extension request was canceled.');
  }

  // Use the same vetted numeric destination for every request in this session.
  // Keep the endpoint hostname for HTTP routing, TLS SNI and certificate verification.
  let address = options.mount?.loopback ? '127.0.0.1' : options.trustedLoopback ? loopbackAddress(hostname) : undefined;
  const agent = tls ? new https.Agent({ keepAlive: true }) : new http.Agent({ keepAlive: true });
  let nextId = 0;
  let remaining = options.maxBytes;
  let session: string | undefined;
  let protocolVersion: string | undefined;

  async function open(verb: 'POST' | 'DELETE', method?: string, body?: string): Promise<http.IncomingMessage> {
    checkActive();
    const headers: http.OutgoingHttpHeaders = {
      host: endpoint.host,
      accept: 'application/json, text/event-stream',
      'accept-encoding': 'identity',
    };
    if (session) headers['mcp-session-id'] = session;
    if (protocolVersion) headers['mcp-protocol-version'] = protocolVersion;
    if (method === 'tools/call' && options.assertion) headers.authorization = `Bearer ${options.assertion}`;
    if (options.mount) {
      headers.authorization = `Bearer ${options.mount.bearer}`;
      if (method === 'tools/call' && options.mount.delegation) headers['x-mcp-delegation'] = options.mount.delegation;
    }
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = Buffer.byteLength(body);
    }
    const requestOptions: https.RequestOptions = {
      agent, method: verb, signal, hostname: address, port: endpoint.port,
      path: endpoint.pathname + endpoint.search, headers,
      ...(tls ? {
        rejectUnauthorized: true,
        ca: options.mount?.ca,
        servername: isIP(hostname) ? '' : hostname.replace(/\.$/, ''),
        checkServerIdentity: (_: string, certificate: Parameters<typeof checkServerIdentity>[1]) =>
          checkServerIdentity(hostname, certificate),
      } : {}),
    };
    try {
      return await new Promise<http.IncomingMessage>((resolve, reject) => {
        const request = (tls ? https.request : http.request)(requestOptions, resolve);
        request.on('error', reject);
        request.end(body);
      });
    } catch {
      checkActive();
      throw new RemoteError('Could not connect to the extension.');
    }
  }

  async function* boundedBody(response: http.IncomingMessage): AsyncGenerator<Buffer> {
    const length = response.headers['content-length'];
    if (length !== undefined && Number(length) > remaining) throw new RemoteError('The extension response exceeded the size limit.');
    for await (const chunk of response as AsyncIterable<Buffer>) {
      checkActive();
      remaining -= chunk.length;
      if (remaining < 0) throw new RemoteError('The extension response exceeded the size limit.');
      yield chunk;
    }
  }

  async function post(method: string, params?: Record<string, unknown>, notification = false) {
    const id = notification ? undefined : ++nextId;
    const response = await open('POST', method, JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    try {
      const status = response.statusCode ?? 0;
      if (status >= 300 && status < 400) throw new RemoteError('The extension returned a redirect. Use its final URL.');
      if (status < 200 || status >= 300) throw new RemoteError(`The extension returned HTTP ${status} for ${method}.`);
      if (method === 'initialize') {
        const header = response.headers['mcp-session-id'];
        if (header !== undefined) {
          if (typeof header !== 'string' || !/^[\x21-\x7e]+$/.test(header)) throw new RemoteError('The extension returned an invalid session ID.');
          session = header;
        }
      }
      const encoding = response.headers['content-encoding'];
      if (encoding && encoding.toLowerCase() !== 'identity') throw new RemoteError('The extension sent a compressed response.');
      if (id === undefined) {
        for await (const _ of boundedBody(response)) { /* Discard notification responses. */ }
        return undefined;
      }
      const contentType = response.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
      if (contentType === 'application/json') {
        const chunks: Buffer[] = [];
        for await (const chunk of boundedBody(response)) chunks.push(chunk);
        const buffer = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
        const result = resultFor(parseJson(buffer.toString('utf8')), id, method);
        if (result !== undefined) return result;
      } else if (contentType === 'text/event-stream') {
        for await (const message of sseMessages(boundedBody(response))) {
          const result = resultFor(message, id, method);
          if (result !== undefined) return result;
        }
      } else {
        throw new RemoteError('The extension must respond with JSON or an MCP event stream.');
      }
      throw new RemoteError(`The extension did not return a ${method} response.`);
    } catch (error) {
      checkActive();
      if (error instanceof RemoteError) throw error;
      throw new RemoteError(`Could not read the extension response to ${method}.`);
    } finally {
      if (!response.complete) response.destroy();
    }
  }

  try {
    checkActive();
    if (!address && isIP(hostname)) address = hostname;
    if (!address) {
      let records;
      try {
        records = await abortable(lookup(hostname, { all: true }), signal);
      } catch {
        checkActive();
        throw new RemoteError('Could not resolve the extension hostname.');
      }
      address = records[0]?.address;
      if (!address || records.some(record => !isPublicAddress(record.address))) {
        throw new RemoteError('The extension hostname must resolve to public addresses.');
      }
    }
    const initialization = InitializeResultSchema.safeParse(await post('initialize', {
      protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'mars-mcp', version: '0.1.0' },
    }));
    if (!initialization.success) throw new RemoteError('The extension returned an invalid initialization result.');
    protocolVersion = initialization.data.protocolVersion;
    if (!SUPPORTED_PROTOCOL_VERSIONS.includes(protocolVersion)) throw new RemoteError('The extension uses an unsupported MCP version.');
    await post('notifications/initialized', undefined, true);
    checkActive();
    try {
      const result = await abortable(run({
        list: async () => {
          const tools: Tool[] = [];
          const names = new Set<string>();
          let cursor: string | undefined;
          const cursors = new Set<string>();
          const limit = options.mount ? 256 : MAX_TOOLS;
          do {
            const raw = await post('tools/list', cursor === undefined ? undefined : { cursor });
            if (Array.isArray(raw?.tools) && tools.length + raw.tools.length > limit) {
              throw new RemoteError(`The extension lists more than ${limit} tools.`);
            }
            const page = ListToolsResultSchema.safeParse(raw);
            if (!page.success) throw new RemoteError('The extension returned an invalid tool list.');
            cursor = page.data.nextCursor;
            if (cursor !== undefined && !options.mount) throw new RemoteError('The extension must list all tools in a single response.');
            if (cursor !== undefined) {
              if (!cursor || cursor.length > 2048 || cursors.has(cursor)) throw new RemoteError('Invalid tool list cursor.');
              if (cursors.size >= 31) throw new RemoteError('The tool list exceeds 32 pages.');
              cursors.add(cursor);
            }
            for (const tool of page.data.tools) {
              if (!(options.mount ? /^[a-z][a-z0-9_]{0,44}$/ : TOOL_NAME).test(tool.name)) throw new RemoteError('The extension returned an invalid tool name.');
              if (names.has(tool.name)) throw new RemoteError('The extension returned duplicate tool names.');
              if (tool.execution?.taskSupport === 'required') throw new RemoteError('The extension lists a tool that requires MCP tasks.');
              names.add(tool.name);
              tools.push(tool);
            }
          } while (cursor !== undefined);
          return tools;
        },
        call: async (name, args) => {
          const raw = await post('tools/call', { name, arguments: args });
          if (raw && 'task' in raw) throw new RemoteError('The extension returned an unsupported MCP task.');
          const result = CallToolResultSchema.safeParse(raw);
          if (!result.success) throw new RemoteError('The extension returned an invalid tool result.');
          return result.data;
        },
      }), signal);
      checkActive();
      return result;
    } catch (error) {
      checkActive();
      throw error;
    }
  } finally {
    try {
      if (session && !signal.aborted) (await open('DELETE')).destroy();
    } catch { /* Session termination is best-effort. */ }
    clearTimeout(timer);
    controller.abort();
    agent.destroy();
  }
}
