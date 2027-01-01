import express, { type ErrorRequestHandler } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { createOAuthMetadata, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { MarsAuthProvider, validRedirect } from './auth.js';
import { AuthStore } from './auth-store.js';
import { browserAuthRouter } from './auth-browser.js';
import { deviceAuthRouter } from './auth-device.js';
import { authHeaders, authRateLimit } from './auth-http.js';
import type { AuthConfig } from './auth-types.js';
import { registerMarsTools } from './tools.js';
import { loadMarsResources, registerMarsResources, type MarsResourceOptions } from './resources.js';
import { registerIntegrationTools, integrationEnvironment, type IntegrationOptions } from './integrations.js';
import { SharedFiles, registerFileTools } from './shared-files.js';
import { filesRouter } from './files-web.js';
import { DiscordArchive, registerDiscordSearch } from './discord-archive.js';
import { AgentAuth, agentProtocolRouter } from './agent-auth.js';
import { agentsWebRouter } from './agents-web.js';
import { createPeopleNames, registerPeopleNames } from './people-names.js';
import { createCalendarWriter, registerCalendarWrites } from './calendar-write.js';
import { registerDiscordDigest, type DiscordDigest } from './discord-digest.js';
import { characterAvatars } from './character-avatars.js';
import { Extensions, extensionsEnvironment } from './extensions.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { extensionsTransport, registerExtendedTools } from './extensions-mcp.js';
import { compactListing, captureToolHandlers, makerCache, searchDefinitions, type Discovery } from './discovery.js';
import type { ToolEmbeddings } from './tool-embeddings.js';
import { extensionsWebRouter } from './extensions-web.js';
import { McpToolChanges } from './mcp-tool-changes.js';
import { createMounts } from './mounts.js';
import { fetchGuildMember } from './discord-membership.js';
import { createDriveTools, registerDriveTools } from './drive-tools.js';
import { registerLightsTools, type Lights } from './lights.js';

const VERSION = '0.1.0';

/** The arguments of the tools/call in this HTTP body that carries this exact requester proof, as sent. */
function rawToolArguments(body: unknown, name: string, proof: string): Record<string, unknown> | undefined {
  for (const message of Array.isArray(body) ? body : [body]) {
    const params = message?.method === 'tools/call' ? message.params : undefined;
    const args = params?.arguments;
    if (params?.name === name && args && typeof args === 'object' && !Array.isArray(args) && args.requesterProof === proof) return args;
  }
  return undefined;
}
const SERVICE = 'mars-mcp';
const SCOPES = ['mars.read'];

export function createApp(config: AuthConfig, options: MarsResourceOptions & IntegrationOptions & {
  fetchDiscord?: typeof fetch; filesPath?: string; cohortRole?: string; filesExcludedServices?: readonly string[];
  discordArchive?: DiscordArchive;
  peopleNamesEnv?: NodeJS.ProcessEnv;
  fetchCalendarWrite?: typeof fetch;
  discordDigest?: DiscordDigest;
  lights?: Lights;
  avatarDir?: string;
  extensionsEnv?: NodeJS.ProcessEnv;
  mountsEnv?: NodeJS.ProcessEnv;
  driveFolder?: string;
  embeddings?: ToolEmbeddings;
} = {}) {
  const catalog = loadMarsResources(options);
  const writeCalendar = createCalendarWriter(options.calendarEnv ?? {}, () => {
    for (const resource of catalog) resource.calendar?.invalidate();
  }, options.fetchCalendarWrite);
  const peopleNames = createPeopleNames(options.peopleNamesEnv ?? {});
  const files = options.filesPath ? new SharedFiles(options.filesPath, options.cohortRole ?? 'mars-2027', config.issuer,
    new Set(options.filesExcludedServices?.map(name => `service:${name}`))) : undefined;
  const avatars = options.avatarDir ? characterAvatars(options.avatarDir, config.issuer) : undefined;
  if (files && catalog.some(resource => resource.metadata.uri.startsWith('mars://files/'))) {
    throw new Error('The mars://files/ resource namespace is reserved for shared files');
  }
  if (options.discordDigest && catalog.some(resource => /^mars:\/\/discord\/digest(?:\/|$)/.test(resource.metadata.uri))) {
    throw new Error('The mars://discord/digest resource namespace is reserved for Discord digests');
  }
  const extensionOptions = extensionsEnvironment(options.extensionsEnv ?? {});
  const store = new AuthStore(config.databasePath);
  const drive = createDriveTools({ folder: options.driveFolder, key: options.googleServiceAccountJson, fetchGoogle: options.fetchGoogle }, store);
  const toolChanges = options.extensionsEnv?.MARS_EXTENSIONS_TIER || options.mountsEnv?.MARS_MCP_MOUNTS ? new McpToolChanges() : undefined;
  function catalogChanged() {
    toolChanges?.changed();
    if (options.embeddings) void warmSearch(options.embeddings);
  }
  const mounts = createMounts(options.mountsEnv ?? {}, config, store, peopleNames, catalogChanged, options.fetchDiscord);
  const extensions = extensionOptions ? new Extensions(store, config.issuer, extensionOptions, { catalogChanged }) : undefined;
  const agents = new AgentAuth(store, config, options.fetchDiscord);
  const memberName = async (id: string) => {
    const member = await fetchGuildMember(options.fetchDiscord ?? fetch, config, id);
    return member ? (member.nick || member.user?.global_name || member.user?.username || null) : null;
  };
  const maker = makerCache(memberName);

  function registerCore(server: McpServer, auth: AuthInfo, body: unknown, compact: boolean): Discovery | undefined {
    const handlers = compact ? captureToolHandlers(server, () => registerMarsTools(server)) : undefined;
    if (!compact) registerMarsTools(server);
    registerMarsResources(server, auth, catalog, files, options.discordDigest);
    if (files) registerFileTools(server, auth, files);
    registerIntegrationTools(server, auth, { ...integrationEnvironment(), ...options }, avatars?.upload);
    if (options.discordArchive) registerDiscordSearch(server, auth, options.discordArchive);
    registerCalendarWrites(server, auth, writeCalendar, {
      verify: mounts ? (actor, op, args, proof) => mounts.verifyRequester(actor, op, args, proof) : undefined,
      rawArguments: (op, proof) => rawToolArguments(body, op, proof),
      nameOf: config.discordBotToken ? id => memberName(id) : undefined,
    });
    registerDriveTools(server, auth, drive);
    if (options.discordDigest) registerDiscordDigest(server, auth, options.discordDigest);
    registerPeopleNames(server, auth, peopleNames);
    if (options.lights) registerLightsTools(server, auth, options.lights);
    if (handlers) return { handlers, maker, embeddings: options.embeddings };
  }

  async function warmSearch(embeddings: ToolEmbeddings) {
    // List definitions only. This server has no transport or credentials, and
    // none of its handlers or tool names are reused to answer callers.
    const server = new McpServer({ name: SERVICE, version: VERSION });
    const scope = { token: '', clientId: 'catalog', scopes: [], extra: {
      subject: '0'.repeat(18), roles: ['member', 'mars-2027', 'organizer', files?.role].filter(Boolean),
    } };
    try {
      const discovery = registerCore(server, scope, undefined, true)!;
      const listing = registerExtendedTools(server, scope, extensions, undefined, mounts, discovery);
      const core = await searchDefinitions(discovery.handlers);
      void embeddings.warm(core);
      void embeddings.warm((await listing.catalog([])).tools);
    } catch {
      console.warn('[mars-mcp] Could not preload tool definitions; search will index them on demand.');
    } finally {
      await server.close();
    }
  }
  if (options.embeddings) void warmSearch(options.embeddings);

  const provider = new MarsAuthProvider(store, config, agents, options.fetchDiscord);
  const app = express();
  app.disable('x-powered-by');
  app.use(authHeaders);

  const oauthOptions = { provider, issuerUrl: new URL(config.issuer),
    resourceServerUrl: new URL(config.resource), scopesSupported: SCOPES, resourceName: 'Mars College MCP' };
  const metadata = { ...createOAuthMetadata(oauthOptions), issuer: config.issuer,
    grant_types_supported: ['authorization_code', 'refresh_token'], token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'] };
  const protectedMetadata = { resource: config.resource, authorization_servers: [config.issuer],
    scopes_supported: SCOPES, bearer_methods_supported: ['header'], resource_name: 'Mars College MCP' };
  app.get('/.well-known/oauth-authorization-server', (_req, res) => {
    res.set('Access-Control-Allow-Origin', '*').json(metadata);
  });
  for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
    app.get(path, (_req, res) => { res.set('Access-Control-Allow-Origin', '*').json(protectedMetadata); });
  }
  app.get('/healthz', (_req, res) => { res.json({ ok: true, service: SERVICE, version: VERSION }); });
  if (avatars) app.use('/avatars', avatars.serve);

  // Bound parsers before the SDK's endpoints, without parsing unauthenticated MCP bodies.
  app.use(['/authorize', '/token', '/revoke'], express.urlencoded({ extended: false, limit: '16kb', parameterLimit: 30 }));
  app.use('/register', express.json({ limit: '16kb' }));
  // Reject unsafe redirects before SDK error handling can redirect to them.
  app.use('/authorize', (req, res, next) => {
    const value: unknown = req.method === 'POST' ? req.body?.redirect_uri : req.query.redirect_uri;
    if (value !== undefined && (typeof value !== 'string' || !validRedirect(value))) {
      res.status(400).json({ error: 'invalid_request', error_description: 'Invalid redirect URI' }); return;
    }
    next();
  });
  app.use('/token', (req, res, next) => {
    if (req.body?.grant_type === 'authorization_code'
        && (typeof req.body.code_verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(req.body.code_verifier))) {
      res.status(400).json({ error: 'invalid_grant' }); return;
    }
    next();
  });
  app.use(mcpAuthRouter(oauthOptions));
  app.use('/auth', deviceAuthRouter(store, config, provider));
  app.use('/auth', browserAuthRouter(store, config, options.fetchDiscord, files?.role, Boolean(extensions)));
  if (files) app.use('/files', filesRouter(store, config, files));
  app.use('/agents', agentProtocolRouter(store, agents), agentsWebRouter(store, config, agents));

  // Browser MCP clients use explicit bearer credentials, never ambient cookies.
  app.use('/mcp', (req, res, next) => {
    res.set({ 'Access-Control-Allow-Origin': '*',
      'Access-Control-Expose-Headers': 'WWW-Authenticate, MCP-Protocol-Version' });
    if (req.method === 'OPTIONS') {
      res.set({ 'Access-Control-Allow-Methods': 'POST, GET, DELETE',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, MCP-Protocol-Version, MCP-Session-Id, Last-Event-ID' });
      res.status(204).end(); return;
    }
    next();
  });
  const bearer = requireBearerAuth({ verifier: provider, requiredScopes: SCOPES,
    resourceMetadataUrl: `${config.issuer}/.well-known/oauth-protected-resource/mcp` });
  if (extensions) {
    app.get('/extensions/jwks.json', (_req, res) => { res.json(extensions.jwks); });
    app.use('/extensions', extensionsWebRouter(store, config, extensions, bearer));
  }
  const parseJson = express.json({ limit: avatars ? '1536kb' : '1mb' });
  const mcpRate = authRateLimit(store, 'mcp', 300);
  const authenticate: express.RequestHandler = (req, res, next) => {
    if (['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '') &&
        !req.headers.origin && !req.headers.forwarded && !req.headers['x-forwarded-for']) {
      const fixture = mounts?.evaluation(req.headers.authorization);
      if (fixture) { res.locals.fixture = fixture; next(); return; }
    }
    return bearer(req, res, next);
  };
  app.post('/mcp', mcpRate, authenticate, parseJson, async (req, res) => {
    const compact = !res.locals.fixture && compactListing(req.auth!, req.query.tools);
    const server = new McpServer({ name: SERVICE, version: VERSION }, {
      capabilities: { tools: {} }, maxToolInputElements: 1024,
      ...(compact && { instructions: 'Search with search_mars_tools before concluding Mars cannot do something. Use the run tool named in each match.' }),
    });
    const fixture = res.locals.fixture;
    let discovery: Discovery | undefined;
    if (fixture) {
      server.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: await fixture.list() }));
      server.server.setRequestHandler(CallToolRequestSchema, ({ params }, extra) =>
        fixture.call(params.name, params.arguments ?? {}, extra.signal));
    } else {
      discovery = registerCore(server, req.auth!, req.body, compact);
    }
    const transport = !fixture && (extensions || mounts || discovery)
      ? extensionsTransport(server, req.auth!, extensions, req.body, mounts, discovery)
      : new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    // Deliberately avoid serializing transport exceptions or requests containing secrets.
    transport.onerror = () => console.error(`[${SERVICE}] MCP transport error`);
    res.on('close', () => {
      void transport.close().catch(() => {});
      void server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch {
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
    }
  });
  const methodNotAllowed: express.RequestHandler = (_req, res) => {
    res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed: server runs stateless' }, id: null });
  };
  app.get('/mcp', bearer, toolChanges ? (req, res) => {
    toolChanges.listen(req, res, mounts?.forPrincipal(req.auth!)?.list);
  } : methodNotAllowed);
  app.delete('/mcp', bearer, methodNotAllowed);

  app.use((_req, res) => {
    res.status(404).json({ jsonrpc: '2.0', error: { code: -32601, message: 'Not found' }, id: null });
  });
  const errors: ErrorRequestHandler = (error, req, res, next) => {
    if (res.headersSent) { next(error); return; }
    const raw = error && typeof error === 'object' && 'status' in error ? error.status : undefined;
    const status = typeof raw === 'number' && raw >= 400 && raw < 500 ? raw : 500;
    if (status === 500) console.error(`[${SERVICE}] internal request error`);
    if (req.path.startsWith('/auth') || ['/token', '/register', '/revoke', '/authorize', '/agents/enroll', '/agents/token'].includes(req.path)) {
      res.status(status).json({ error: status === 500 ? 'server_error' : 'invalid_request' }); return;
    }
    const parseError = error && typeof error === 'object' && 'type' in error && error.type === 'entity.parse.failed';
    res.status(status).json({ jsonrpc: '2.0', error: {
      code: status === 500 ? -32603 : parseError ? -32700 : -32600,
      message: status === 500 ? 'Internal server error' : parseError ? 'Parse error' : 'Invalid Request',
    }, id: null });
  };
  app.use(errors);
  return { app, store, provider, extensions, toolChanges };
}
