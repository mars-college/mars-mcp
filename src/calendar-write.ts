import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { isServicePrincipal } from './auth-types.js';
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
const eventId = z.string().trim().min(1).max(1024).regex(/^[A-Za-z0-9_-]+$/, 'Use the event ID returned by the calendar tool');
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

export function registerCalendarWrites(server: McpServer, principal: AuthInfo, write: CalendarWriter) {
  const roles = principal.extra?.roles;
  if (!Array.isArray(roles) || !roles.some(role => role === 'mars-2027' || role === 'organizer')) return;
  server.registerTool('calendar_create_event', {
    description: 'Create a calendar event. Include a location, a description, and start and end times with UTC offsets.',
    inputSchema: { ...requester, event },
  }, input => write('createEvent', input, principal));
  server.registerTool('calendar_update_event', {
    description: 'Change the supplied details of an event created via Chiba by this requester.',
    inputSchema: { ...requester, event_id: eventId, event: patch },
  }, input => write('updateEvent', input, principal));
  server.registerTool('calendar_cancel_event', {
    description: 'Cancel an event created via Chiba by this requester.',
    inputSchema: { ...requester, event_id: eventId },
  }, input => write('cancelEvent', input, principal));
}
