import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { isReadOnly, isServicePrincipal } from './auth-types.js';
import { isoWithOffset, readTime } from './when.js';
import { DiscordId } from './discord-rest.js';

const eventFields = z.object({
  title: z.string({ error: issue => issue.input === undefined ? 'title is required' : undefined }).trim().min(1, 'title is required').max(250),
  start: z.string().datetime({ offset: true, message: 'start must be an ISO 8601 timestamp with an offset' })
    .regex(/(?:Z|[+-]\d\d:\d\d)$/, 'Use a UTC offset such as -08:00'),
  end: z.string().datetime({ offset: true, message: 'end must be an ISO 8601 timestamp with an offset' })
    .regex(/(?:Z|[+-]\d\d:\d\d)$/, 'Use a UTC offset such as -08:00'),
  location: z.string({ error: issue => issue.input === undefined ? 'location is required' : undefined }).trim().min(1, 'location is required').max(1000),
  description: z.string({ error: issue => issue.input === undefined ? 'description is required' : undefined }).trim().min(1, 'description is required').max(8000),
});
const checkDates = ({ start, end }: { start?: string; end?: string }, ctx: z.RefinementCtx) => {
  if (start && end && !(Date.parse(start) < Date.parse(end))) {
    ctx.addIssue({ code: 'custom', path: ['end'], message: 'end must be after start' });
  }
};
const event = eventFields.superRefine(checkDates);
const patch = eventFields.partial().superRefine((fields, ctx) => {
  if (!Object.keys(fields).length) ctx.addIssue({ code: 'custom', message: 'Include at least one event field to change' });
  checkDates(fields, ctx);
});
const requester = { requester_discord_id: DiscordId.refine(id => id.length >= 17, 'Use the requester’s Discord user ID'),
  requester_name: z.string().trim().min(1).max(100) };
const eventIdSchema = z.string().trim().min(1).max(1024).regex(/^[A-Za-z0-9_-]+$/, 'Use the event ID returned by the calendar tool');
const result = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), eventId: z.string().min(1), htmlLink: z.string().url() }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);
const upstreamErrors: Record<string, string> = {
  not_owner: 'Only the requester can edit or cancel an event created via Chiba',
  unauthorized: 'Calendar write credentials were rejected',
  invalid_requester: 'A valid requester Discord ID and name are required',
  invalid_event: 'Check the event title, start and end, location, and description',
  invalid_event_id: 'Use the event ID returned by the calendar tool',
  calendar_busy: 'Calendar is busy. Try again shortly.',
  calendar_error: 'Could not confirm the calendar write. Check the calendar before trying again.',
};

function failure(text: string) {
  return { isError: true as const, content: [{ type: 'text' as const, text }] };
}

type CalendarWriteInput = z.infer<z.ZodObject<typeof requester>> & { event_id?: string; event?: z.infer<typeof patch> };
type CalendarWriter = (action: 'createEvent' | 'updateEvent' | 'cancelEvent', input: CalendarWriteInput, principal: AuthInfo) =>
  Promise<{ isError?: true; content: Array<{ type: 'text'; text: string }>; structuredContent?: { ok: true; eventId: string; htmlLink: string } }>;

function endpointFrom(env: NodeJS.ProcessEnv): URL | undefined {
  const value = env.MARS_CALENDAR_WRITE_URL?.trim();
  if (!value || !env.MARS_CALENDAR_WRITE_KEY?.trim()) return;
  const url = new URL(value);
  if (url.origin !== 'https://script.google.com' || url.username || url.password || url.hash ||
      url.search || !url.pathname.endsWith('/exec')) {
    throw new Error('MARS_CALENDAR_WRITE_URL must be a Google Apps Script HTTPS /exec URL');
  }
  return url;
}

export function createCalendarWriter(env: NodeJS.ProcessEnv, invalidate: () => void, fetchWrite = fetch): CalendarWriter {
  const endpoint = endpointFrom(env);
  const key = env.MARS_CALENDAR_WRITE_KEY?.trim();
  return async (action, input, principal) => {
    if (!endpoint) return failure('Calendar writes are not configured');
    const subject = principal.extra?.ownerId ?? principal.extra?.subject;
    if (!isServicePrincipal(principal) && subject !== input.requester_discord_id) {
      return failure('requester_discord_id must match the signed-in Discord account');
    }
    try {
      const signal = AbortSignal.timeout(20_000);
      const accept = { Accept: 'application/json' };
      let response = await fetchWrite(endpoint, {
        method: 'POST', redirect: 'manual', signal,
        headers: { ...accept, 'Content-Type': 'application/json' },
        body: JSON.stringify({ key, action, requester: { discordId: input.requester_discord_id, name: input.requester_name },
          eventId: input.event_id, event: input.event }),
      });
      if (response.status === 302 || response.status === 303) {
        const location = response.headers.get('Location');
        await response.body?.cancel();
        if (!location) throw new Error();
        const redirect = new URL(location, endpoint);
        if (redirect.origin !== 'https://script.googleusercontent.com' || redirect.username || redirect.password) throw new Error();
        response = await fetchWrite(redirect, { method: 'GET', redirect: 'error', headers: accept, signal });
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error();
      }
      const data = result.parse(await response.json());
      if (!data.ok) return failure(Object.hasOwn(upstreamErrors, data.error) ? upstreamErrors[data.error]! : 'Calendar rejected the write');
      invalidate();
      return { content: [{ type: 'text' as const, text: JSON.stringify(data) }], structuredContent: data };
    } catch {
      // A response can be lost after POST succeeds; don't advise an automatic retry.
      return failure('Could not confirm the calendar write. Check the calendar before trying again.');
    }
  };
}

/** How calendar tools learn who asked: a host-signed requester proof, and a member's display name. */
export interface CalendarRequesters {
  /** The Discord ID in a valid host-signed proof for exactly this call; throws when the proof is invalid. */
  verify?(principal: AuthInfo, op: string, args: Record<string, unknown>, proof: string): string;
  /** The arguments exactly as the client sent them (the proof signs these). */
  rawArguments?(op: string, proof: string): Record<string, unknown> | undefined;
  /** A display name for a Discord ID, when the caller did not give one. */
  nameOf?(discordId: string): Promise<string | null>;
}

const CAMP_ZONE = 'America/Los_Angeles';
const createExample = '{"title":"Pottery night","start":"2026-12-20T19:00:00-08:00","end":"2026-12-20T21:00:00-08:00",'
  + '"location":"Kitchen","description":"Bring clay","requester_discord_id":"123456789012345678","requester_name":"Ana"}';
const updateExample = '{"event_id":"abc123","start":"2026-12-20T20:00:00-08:00","requester_discord_id":"123456789012345678","requester_name":"Ana"}';
const cancelExample = '{"event_id":"abc123","requester_discord_id":"123456789012345678","requester_name":"Ana"}';
const loose = z.string().max(8000).optional();
const fieldShape = {
  title: z.string().max(250).optional(), start: z.string().max(60).optional().describe('ISO 8601 with UTC offset, e.g. 2026-12-20T19:00:00-08:00 (Pacific if no offset).'),
  end: z.string().max(60).optional().describe('ISO 8601 with UTC offset; after start.'), location: z.string().max(1000).optional(), description: loose,
};
const requesterShape = {
  requester_discord_id: z.string().max(25).optional().describe('Discord user ID of the person who asked (a members\'s own ID is filled in when omitted).'),
  requester_name: z.string().max(100).optional().describe('Name of the person who asked.'),
  requesterId: z.string().max(25).optional().describe('Same as requester_discord_id.'),
  requesterName: z.string().max(100).optional().describe('Same as requester_name.'),
};
const idShape = { event_id: z.string().max(1024).optional().describe('The event ID returned by calendar_create_event.'),
  eventId: z.string().max(1024).optional().describe('Same as event_id.') };

type Loose = Partial<Record<keyof typeof fieldShape | keyof typeof requesterShape | keyof typeof idShape, string>> & {
  event?: Partial<Record<keyof typeof fieldShape, string>>; requesterProof?: string };

/** A time without an offset is read as camp (Pacific) time; anything else is left for the schema to judge. */
function withOffset(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const text = value.trim();
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(text)) {
    const ms = readTime(text, CAMP_ZONE);
    if (ms !== undefined) return isoWithOffset(ms, CAMP_ZONE);
  }
  return text;
}

function problems(error: z.ZodError, example: string): string {
  const lines = error.issues.map(issue => {
    const field = issue.path.join('.') || 'event';
    return issue.code === 'invalid_type' && issue.input === undefined ? `${field} is required (missing)` : issue.message.startsWith(field) ? issue.message : `${field}: ${issue.message}`;
  });
  return `${[...new Set(lines)].join('; ')}. Example: ${example}`;
}

export function registerCalendarWrites(server: McpServer, principal: AuthInfo, write: CalendarWriter, requesters: CalendarRequesters = {}) {
  const roles = principal.extra?.roles;
  if (!Array.isArray(roles) || !roles.some(role => role === 'mars-2027' || role === 'organizer')) return;
  if (isReadOnly(principal)) return;
  const service = isServicePrincipal(principal);
  const own = principal.extra?.ownerId ?? principal.extra?.subject;
  const proofShape: { requesterProof?: z.ZodOptional<z.ZodString> } = service && requesters.verify ? { requesterProof: z.string().max(2048).optional()
    .describe('Supplied by the host. Omit this field.') } : {};

  async function who(op: string, input: Loose, example: string) {
    let id = (input.requester_discord_id ?? input.requesterId)?.trim() || undefined;
    let name = (input.requester_name ?? input.requesterName)?.trim() || undefined;
    if (input.requesterProof !== undefined) {
      const raw = requesters.rawArguments?.(op, input.requesterProof);
      if (!service || !requesters.verify || !raw) throw new RangeError('A verified Discord requester is required.');
      const { requesterProof: _proof, ...args } = raw;
      let verified: string;
      try { verified = requesters.verify(principal, op, args, input.requesterProof); }
      catch { throw new RangeError('A verified Discord requester is required.'); }
      // The host-verified sender wins over whatever the model wrote.
      if (id !== verified) name = undefined;
      id = verified;
    } else if (!service && typeof own === 'string' && !id) id = own;
    if (!id) throw new RangeError(`requester_discord_id is missing: give the Discord user ID of the person who asked. Example: ${example}`);
    const checked = requester.requester_discord_id.safeParse(id);
    if (!checked.success) throw new RangeError(`requester_discord_id: use the requester’s Discord user ID (17–20 digits). Example: ${example}`);
    name ??= (await requesters.nameOf?.(id).catch(() => null)) ?? undefined;
    if (!name) throw new RangeError(`requester_name is missing: give the name of the person who asked. Example: ${example}`);
    return { requester_discord_id: id, requester_name: name.slice(0, 100) };
  }
  function fields(input: Loose) {
    const merged: Record<string, string | undefined> = {};
    for (const key of Object.keys(fieldShape) as Array<keyof typeof fieldShape>) {
      const value = input.event?.[key] ?? input[key];
      if (value !== undefined) merged[key] = key === 'start' || key === 'end' ? withOffset(value) : value;
    }
    return merged;
  }
  function eventId(input: Loose, example: string) {
    const value = (input.event_id ?? input.eventId)?.trim();
    if (!value) throw new RangeError(`event_id is missing: use the event ID returned by calendar_create_event. Example: ${example}`);
    const checked = eventIdSchema.safeParse(value);
    if (!checked.success) throw new RangeError(`event_id: use the event ID returned by calendar_create_event. Example: ${example}`);
    return checked.data;
  }
  const run = (op: 'calendar_create_event' | 'calendar_update_event' | 'calendar_cancel_event', example: string,
    build: (input: Loose) => Promise<Parameters<CalendarWriter>[1]>, action: Parameters<CalendarWriter>[0]) => async (input: Loose) => {
    let args: Parameters<CalendarWriter>[1];
    try { args = await build(input); }
    catch (error) { return failure(error instanceof RangeError ? error.message : 'Check the calendar request and try again.'); }
    return write(action, args, principal);
  };
  const eventSchema = z.object({ ...fieldShape }).partial().optional().describe('The event fields, nested (or give them at the top level).');
  server.registerTool('calendar_create_event', {
    description: 'Create a calendar event. Give title, start and end (ISO 8601 with UTC offset; Pacific if no offset), location and '
      + 'description, at the top level or inside event, plus who asked (requester_discord_id, requester_name). '
      + `Example: ${createExample}`,
    inputSchema: { ...fieldShape, event: eventSchema, ...requesterShape, ...proofShape },
  }, run('calendar_create_event', createExample, async input => {
    const parsed = event.safeParse(fields(input));
    if (!parsed.success) throw new RangeError(problems(parsed.error, createExample));
    return { ...await who('calendar_create_event', input, createExample), event: parsed.data };
  }, 'createEvent'));
  server.registerTool('calendar_update_event', {
    description: 'Change the given details of an event created via Chiba by this requester. Give event_id and only the fields to change. '
      + `Example: ${updateExample}`,
    inputSchema: { ...idShape, ...fieldShape, event: eventSchema, ...requesterShape, ...proofShape },
  }, run('calendar_update_event', updateExample, async input => {
    const id = eventId(input, updateExample);
    const parsed = patch.safeParse(fields(input));
    if (!parsed.success) throw new RangeError(problems(parsed.error, updateExample));
    return { ...await who('calendar_update_event', input, updateExample), event_id: id, event: parsed.data };
  }, 'updateEvent'));
  server.registerTool('calendar_cancel_event', {
    description: `Cancel an event created via Chiba by this requester. Example: ${cancelExample}`,
    inputSchema: { ...idShape, ...requesterShape, ...proofShape },
  }, run('calendar_cancel_event', cancelExample, async input => {
    const id = eventId(input, cancelExample);
    return { ...await who('calendar_cancel_event', input, cancelExample), event_id: id };
  }, 'cancelEvent'));
}
