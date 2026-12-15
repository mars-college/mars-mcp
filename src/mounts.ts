import { createPrivateKey, createPublicKey, randomUUID, sign, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { hash, now, type AuthStore } from './auth-store.js';
import { isServicePrincipal, type AuthConfig } from './auth-types.js';
import { communityRoles, fetchGuildMember } from './discord-membership.js';
import { parseExtensionUrl, remoteExtension } from './extension-remote.js';
import type { PeopleNames } from './people-names.js';

const configSchema = z.strictObject({
  privateKey: z.string(),
  bridge: z.strictObject({ service: z.string().min(1), publicKey: z.string() }).optional(),
  upstreams: z.array(z.strictObject({ prefix: z.enum(['cable', 'cuelight']), url: z.string(),
    bearer: z.string().regex(/^[\w-]{43,128}$/), caFile: z.string().optional() })).min(1).max(2),
});
const discordId = z.string().regex(/^\d{17,20}$/);
const attestation = z.strictObject({ type: z.literal('mcp-requester-v1'), sub: discordId, op: z.string(),
  hash: z.string(), iat: z.int(), exp: z.int(), jti: z.uuid() });
interface MountedTools {
  matches(name: string): boolean;
  list(): Promise<Tool[]>;
  call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<CallToolResult>;
}
export interface Mounts { forPrincipal(auth: AuthInfo): MountedTools | undefined }

// A community submission can never supply this configuration, receive a real
// Discord subject or select an address for a first-party request.
export function createMounts(env: NodeJS.ProcessEnv, config: AuthConfig, store: AuthStore, people: PeopleNames,
  changed: () => void, discord: typeof fetch = fetch): Mounts | undefined {
  if (env.MARS_MCP_MOUNTS === undefined) return;
  try {
    const settings = configSchema.parse(JSON.parse(env.MARS_MCP_MOUNTS));
    const key = createPrivateKey({ key: Buffer.from(settings.privateKey, 'base64url'), format: 'der', type: 'pkcs8' });
    const bridge = settings.bridge;
    const verifier = bridge && createPublicKey({ key: Buffer.from(bridge.publicKey, 'base64url'), format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ed25519' || verifier && verifier.asymmetricKeyType !== 'ed25519') throw new Error();
    if (!config.discordBotToken || new Set(settings.upstreams.map(u => u.prefix)).size !== settings.upstreams.length) throw new Error();
    const sources = settings.upstreams.map(source => {
      const url = parseExtensionUrl(source.url, true);
      if (new URL(url).search) throw new Error();
      const prefix = source.prefix + '__';
      const mount = { bearer: source.bearer, ca: source.caFile ? readFileSync(source.caFile) : undefined };
      const options = { trustedLoopback: true, timeoutMs: 5000, maxBytes: 2 * 1024 * 1024, mount };
      let cached: Tool[] = [];
      let until = 0;
      let pending: Promise<Tool[]> | undefined;
      async function list(): Promise<Tool[]> {
        if (Date.now() < until) return cached;
        pending ??= remoteExtension(url, options, remote => remote.list()).then(tools => {
          const next = tools.map(tool => ({ ...tool, name: prefix + tool.name }));
          if (until && JSON.stringify(cached) !== JSON.stringify(next)) changed();
          cached = next;
          until = Date.now() + 30_000;
          return cached;
        }, () => {
          until = Date.now() + 5000;
          if (cached.length) changed();
          return cached = [];
        }).finally(() => { pending = undefined; });
        return pending;
      }
      return { prefix, url, options, list };
    });
    function requester(proof: unknown, name: string, args: Record<string, unknown>): string {
      if (!verifier || typeof proof !== 'string' || proof.length > 2048) throw new Error();
      const parts = proof.split('.');
      if (parts.length !== 2 || !verify(null, Buffer.from(parts[0]!), verifier, Buffer.from(parts[1]!, 'base64url'))) throw new Error();
      const data = attestation.parse(JSON.parse(Buffer.from(parts[0]!, 'base64url').toString()));
      const time = now();
      if (data.op !== name || data.hash !== hash(JSON.stringify(args)) || data.iat > time + 5 || data.exp <= time ||
          data.exp <= data.iat || data.exp - data.iat > 60) throw new Error();
      store.transaction(() => {
        if (store.get('mount-proof', data.jti)) throw new Error();
        store.put('mount-proof', data.jti, true, data.exp);
      });
      return data.sub;
    }
    return { forPrincipal(auth) {
      const { subject, ownerId, roles } = auth.extra ?? {};
      const service = isServicePrincipal(auth);
      if (!Array.isArray(roles) || !(roles.includes('mars-2027') || roles.includes('organizer'))) return;
      if (service && (!bridge || subject !== `service:${bridge.service}` || auth.clientId !== subject)) return;
      const user = discordId.safeParse(ownerId ?? subject);
      if (!service && !user.success) return;
      const find = (name: string) => sources.find(source => name.startsWith(source.prefix));
      const allowed = (tool: Tool) => tool._meta?.['mcp/role'] !== 'organizer' || !service && roles.includes('organizer');
      return {
        matches: name => !!find(name) && /^[a-z]+__[a-z][a-z0-9_]{0,44}$/.test(name),
        async list() { return (await Promise.all(sources.map(source => source.list()))).flat().filter(allowed); },
        async call(name, input, signal) {
          const fail = (text: string): CallToolResult => ({ isError: true, content: [{ type: 'text', text }] });
          const source = find(name)!;
          const { requesterProof, ...args } = input;
          let sub: string;
          try {
            sub = service ? requester(requesterProof, name, args) : user.data!;
          } catch { return fail('A verified Discord requester is required.'); }
          try {
            const member = await fetchGuildMember(discord, config, sub);
            if (!member || member.user?.id !== sub) return fail('Membership required.');
            const current = communityRoles(config.roleMap, member.roles);
            const organizer = current.includes('organizer') && (service || roles.includes('organizer'));
            if (!organizer && !current.includes('mars-2027')) return fail('Membership required.');
            if (!(await source.list()).some(tool => tool.name === name && allowed(tool))) return fail('Tool unavailable.');
            const preferred = people.permits(auth) ? await people.lookup(member.user.username) : null;
            const op = name.slice(source.prefix.length);
            const time = now();
            const claims = { type: 'mcp-delegation-v1', iss: config.issuer, aud: source.url, sub,
              name: (preferred || member.nick || member.user.global_name || member.user.username).slice(0, 128),
              via: service ? subject : ownerId ? 'member-agent' : 'oauth', role: organizer ? 'organizer' : 'member',
              iat: time, exp: time + 45, jti: randomUUID(), op, hash: hash(JSON.stringify(args)) };
            const encoded = Buffer.from(JSON.stringify(claims)).toString('base64url');
            const delegation = encoded + '.' + sign(null, Buffer.from(encoded), key).toString('base64url');
            return await remoteExtension(source.url, { ...source.options, signal, timeoutMs: 30_000,
              mount: { ...source.options.mount, delegation } }, remote => remote.call(op, args));
          } catch { return fail('Could not verify membership or reach the mounted tool.'); }
        },
      };
    } };
  } catch { throw new Error('Invalid MARS_MCP_MOUNTS configuration'); }
}
