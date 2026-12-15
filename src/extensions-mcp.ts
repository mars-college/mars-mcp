import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { JSONRPCMessage, RequestId } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { extensionActor, extensionAlias, ExtensionError, extensionSubmission, extensionToolName, type Extensions, type ExtensionActor } from './extensions.js';
import type { Mounts } from './mounts.js';

const argsSchema = z.object({}).passthrough().optional();

function registerCommunity(server: McpServer, auth: AuthInfo, extensions: Extensions, actor: ExtensionActor) {

  server.registerTool('extension_submit', {
    description: 'Submit a hosted Streamable HTTP MCP server for the Mars community. Check its status with extensions_list or on /extensions.',
    inputSchema: extensionSubmission,
  }, input => {
    try {
      const { slug, revision, state, tier } = extensions.submit(actor, input);
      return { content: [{ type: 'text', text: `${slug}: ${state}` }], structuredContent: { slug, revision, state, tier } };
    } catch (error) {
      if (!(error instanceof ExtensionError)) throw error;
      return { isError: true, content: [{ type: 'text', text: error.message }] };
    }
  });
  server.registerTool('extensions_list', {
    description: 'List community extensions and their tools. Includes your unpublished submissions; organizers can see the full queue.',
  }, () => {
    const entries = extensions.list(actor).map(entry => ({ slug: entry.slug, name: entry.name, description: entry.description,
      state: entry.state, enabled: entry.enabled, tools: (entry.tools ?? []).map(tool => extensionToolName(entry.slug, tool.name)),
      ...(actor.subject === entry.owner || actor.roles.includes('organizer') ?
        { tier: entry.tier, revision: entry.revision, report: entry.report, issue: entry.issue } : {}) }));
    return { content: [{ type: 'text', text: JSON.stringify(entries) }], structuredContent: { extensions: entries } };
  });
  if (actor.roles.includes('organizer') && auth.extra?.subject === actor.subject) {
    server.registerTool('extension_review', {
      description: 'Approve or reject a community extension awaiting organizer review. Read the report and revision from extensions_list first.',
      inputSchema: { slug: extensionSubmission.shape.slug, revision: z.number().int().positive().safe(), decision: z.enum(['approve', 'reject']) },
    }, ({ slug, revision, decision }) => {
      try {
        extensions.change(actor, slug, revision, decision);
        return { content: [{ type: 'text', text: `${slug}: ${decision === 'approve' ? 'approved' : 'rejected'}` }] };
      } catch (error) {
        if (!(error instanceof ExtensionError)) throw error;
        return { isError: true, content: [{ type: 'text', text: error.message }] };
      }
    });
  }

}

export function extensionsTransport(server: McpServer, auth: AuthInfo, extensions: Extensions | undefined, body: unknown, mounts?: Mounts): StreamableHTTPServerTransport {
  const actor = extensionActor(auth);
  if (actor && extensions) registerCommunity(server, auth, extensions, actor);
  const mounted = mounts?.forPrincipal(auth);
  const listIds = new Set<RequestId>();
  const callNames = new Set<string>();
  for (const request of Array.isArray(body) ? body : [body]) {
    if (request?.method === 'tools/list' && (typeof request.id === 'number' || typeof request.id === 'string')) listIds.add(request.id);
    if (request?.method === 'tools/call' && typeof request.params?.name === 'string' &&
        (actor && extensions && extensionAlias.test(request.params.name) || mounted?.matches(request.params.name))) {
      callNames.add(request.params.name);
    }
  }
  for (const name of callNames) {
    server.registerTool(name, { inputSchema: argsSchema }, async (args, extra) => {
      if (mounted?.matches(name)) return mounted.call(name, args ?? {}, extra.signal);
      try { return await extensions!.call(actor!, name, args ?? {}, extra.signal); }
      catch (error) {
        if (!(error instanceof ExtensionError)) throw error;
        return { isError: true, content: [{ type: 'text', text: error.message }] };
      }
    });
  }
  if (!listIds.size) return new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });

  // McpServer registers tools from Zod, not JSON Schema. Publish the approved
  // upstream schemas unchanged; only requested aliases need SDK call handlers.
  return new class extends StreamableHTTPServerTransport {
    override async send(message: JSONRPCMessage, options?: { relatedRequestId?: RequestId }) {
      if ('result' in message && listIds.has(message.id) && Array.isArray(message.result.tools)) {
        return super.send({ ...message, result: { ...message.result, tools: [
          ...message.result.tools.filter(tool => !callNames.has(tool.name)),
          ...(actor && extensions ? extensions.published() : []), ...(mounted ? await mounted.list() : []),
        ] } }, options);
      }
      return super.send(message, options);
    }
  }({ sessionIdGenerator: undefined });
}
