// Example only: run as a separate, unprivileged process. Mars never loads this module.
import { createPublicKey, verify } from 'node:crypto';
import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

const port = Number(process.env.ECHO_MCP_PORT || 4412);
const issuer = process.env.ECHO_MARS_ISSUER;
const audience = process.env.ECHO_MCP_URL || `http://127.0.0.1:${port}/mcp`;
const slug = process.env.ECHO_MARS_SLUG || 'demo-echo';

async function marsCaller(header) {
  if (!issuer) return false;
  const token = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(header ?? '')?.[1];
  if (!token || token.length > 2048) return false;
  try {
    const [protectedHeader, payload, signature] = token.split('.');
    const { alg, typ, kid } = JSON.parse(Buffer.from(protectedHeader, 'base64url').toString());
    const { iss, aud, ext, sub, iat, exp } = JSON.parse(Buffer.from(payload, 'base64url').toString());
    const now = Math.floor(Date.now() / 1000);
    if (alg !== 'EdDSA' || typ !== 'mars-extension+jwt' || iss !== issuer || aud !== audience || ext !== slug ||
        typeof sub !== 'string' || !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) ||
        iat > now + 5 || exp <= now || exp - iat !== 60) return false;
    const response = await fetch(new URL('/extensions/jwks.json', issuer), { redirect: 'error', signal: AbortSignal.timeout(2500) });
    if (!response.ok) return false;
    const { keys } = await response.json();
    const key = keys.find(key => key.kid === kid && key.alg === 'EdDSA' && key.crv === 'Ed25519');
    return key && verify(null, Buffer.from(`${protectedHeader}.${payload}`), createPublicKey({ key, format: 'jwk' }), Buffer.from(signature, 'base64url'));
  } catch {
    return false;
  }
}

const app = express();
app.disable('x-powered-by');
app.post('/mcp', express.json({ limit: '8kb' }), async (req, res) => {
  const mcp = new McpServer({ name: 'community-echo-example', version: '1.0.0' });
  mcp.registerTool('echo', {
    description: 'Return the supplied short text unchanged. Does not store the text or contact third parties.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { text: z.string().max(256) },
  }, async ({ text }) => {
    const verifiedMarsCaller = Boolean(await marsCaller(req.headers.authorization));
    return { content: [{ type: 'text', text }], structuredContent: { echo: text, verifiedMarsCaller } };
  });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { void mcp.close().catch(() => {}); });
  await mcp.connect(transport);
  await transport.handleRequest(req, res, req.body);
});
app.listen(port, '127.0.0.1', () => console.log(`Echo MCP listening on loopback port ${port}`));
