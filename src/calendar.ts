import ical, { type VEvent } from 'node-ical';
import { z } from 'zod';

const TIME_ZONE = 'America/Los_Angeles';
const DAY = 86_400_000;
const FEED_TTL = 60_000;
const MAX_FEED_BYTES = 8 * 1024 * 1024;
const MAX_EVENTS = 500;
const dayPattern = /^\d{4}-\d{2}-\d{2}$/;
const timestamp = z.string().datetime({ offset: true });
const offset = new Intl.DateTimeFormat('en-US', { timeZone: TIME_ZONE, timeZoneName: 'longOffset' });

function day(date: Date, utc = false): string {
  const year = utc ? date.getUTCFullYear() : date.getFullYear();
  const month = (utc ? date.getUTCMonth() : date.getMonth()) + 1;
  const number = utc ? date.getUTCDate() : date.getDate();
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(number).padStart(2, '0')}`;
}

function pacificOffset(ms: number): string {
  return offset.formatToParts(ms).find(part => part.type === 'timeZoneName')!.value.slice(3);
}

function pacificMidnight(date: string): number {
  // Noon UTC is after any Pacific DST transition on this date; use another
  // pass at actual local midnight to get the offset on the correct side of it.
  const utc = Date.parse(`${date}T00:00:00Z`);
  const guess = Date.parse(`${date}T00:00:00${pacificOffset(utc + DAY / 2)}`);
  return Date.parse(`${date}T00:00:00${pacificOffset(guess)}`);
}

function pacificTimestamp(ms: number): string {
  const zone = pacificOffset(ms);
  const minuteOffset = Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4, 6));
  const wallClock = new Date(ms + minuteOffset * (zone[0] === '-' ? -60_000 : 60_000));
  return `${wallClock.toISOString().slice(0, -1)}${zone}`;
}

export interface CalendarRange { from: number; to: number }

export function calendarRange(from: string, to: string): CalendarRange | undefined {
  function boundary(value: string): number {
    if (dayPattern.test(value) && Number.isFinite(Date.parse(value)) && day(new Date(value), true) === value) {
      return pacificMidnight(value);
    }
    return timestamp.safeParse(value).success ? Date.parse(value) : NaN;
  }
  const start = boundary(from), end = boundary(to);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > 367 * DAY) return;
  return { from: start, to: end };
}

export function calendarToday(now = Date.now()): CalendarRange {
  const date = pacificTimestamp(now).slice(0, 10);
  const tomorrow = day(new Date(Date.parse(date) + DAY), true);
  return { from: pacificMidnight(date), to: pacificMidnight(tomorrow) };
}

async function readFeed(response: Response): Promise<string> {
  if (!response.ok || !response.body) throw new Error('Calendar feed unavailable');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let body = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return body + decoder.decode();
    size += value.byteLength;
    if (size > MAX_FEED_BYTES) {
      await reader.cancel();
      throw new Error('Calendar feed too large');
    }
    body += decoder.decode(value, { stream: true });
  }
}

function text(value: VEvent['description']): string | undefined {
  const result = typeof value === 'string' ? value : value?.val;
  return result || undefined;
}

export interface CalendarEvent {
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  location?: string;
  description?: string;
}

export interface Calendar {
  (range: CalendarRange): Promise<{ timezone: string; truncated: boolean; events: CalendarEvent[] }>;
  invalidate(): void;
}

export function createCalendar(url: string | undefined, fetchFeed = fetch, clock = Date.now): Calendar {
  let endpoint: URL;
  try {
    endpoint = new URL(url ?? '');
    if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.hash) throw new Error();
  } catch {
    throw new Error('Calendar feed environment variable must hold an HTTPS URL without credentials or a fragment');
  }

  let cached: { events: VEvent[]; until: number } | undefined;
  let loading: Promise<VEvent[]> | undefined;
  let generation = 0;
  async function load(): Promise<VEvent[]> {
    if (cached && clock() < cached.until) return cached.events;
    if (loading) return loading;
    const started = generation;
    const pending = loading = (async () => {
      const response = await fetchFeed(endpoint, {
        headers: { Accept: 'text/calendar' }, redirect: 'error', signal: AbortSignal.timeout(10_000),
      });
      const body = (await readFeed(response)).replace(/\r?\n[ \t]/g, '');
      // Floating time means local wall time. Normalize it to the server's
      // calendar timezone, regardless of the process or host timezone.
      const normalized = body.replace(/(^BEGIN:VEVENT\r?\n)([\s\S]*?)(?=^END:VEVENT\r?$)/gim,
        (_match, begin: string, fields: string) => begin + fields.replace(
          /^(DTSTART|DTEND|EXDATE|RECURRENCE-ID)((?:;[^:\r\n]*)?):(\d{8}T\d{6}(?:,\d{8}T\d{6})*)\r?$/gim,
          (line, prop: string, params: string, dates: string) => /;TZID=/i.test(params) ? line : `${prop}${params};TZID=${TIME_ZONE}:${dates}`));
      const parsed = await ical.async.parseICS(normalized);
      if (parsed.vcalendar?.type !== 'VCALENDAR') throw new Error('Invalid calendar feed');
      const events = Object.values(parsed).filter((event): event is VEvent => event?.type === 'VEVENT');
      if (started === generation) cached = { events, until: clock() + FEED_TTL };
      return events;
    })().finally(() => { if (loading === pending) loading = undefined; });
    return pending;
  }

  const calendar: Calendar = async range => {
    const events: Array<CalendarEvent & { ms: number }> = [];
    for (const event of await load()) {
      if (!(event.start instanceof Date) || event.status === 'CANCELLED') continue;
      const allDay = event.datetype === 'date' || event.start.dateOnly === true;
      const padding = allDay ? DAY * 2 : 0;
      const instances = ical.expandRecurringEvent(event, {
        from: new Date(range.from - padding), to: new Date(range.to + padding), expandOngoing: true,
      });
      for (const instance of instances) {
        if (instance.event.status === 'CANCELLED') continue;
        const start = instance.isFullDay ? day(instance.start) : pacificTimestamp(+instance.start);
        const end = instance.isFullDay ? day(instance.end) : pacificTimestamp(+instance.end);
        const startMs = instance.isFullDay ? pacificMidnight(start) : +instance.start;
        const endMs = instance.isFullDay ? pacificMidnight(end) : +instance.end;
        if (startMs >= range.to || endMs < range.from || (endMs === range.from && startMs !== endMs)) continue;
        events.push({ ms: startMs, title: text(instance.summary) ?? '', start, end, allDay: instance.isFullDay,
          location: text(instance.event.location ?? event.location),
          description: text(instance.event.description ?? event.description) });
      }
    }
    events.sort((a, b) => a.ms - b.ms || a.title.localeCompare(b.title));
    return { timezone: TIME_ZONE, truncated: events.length > MAX_EVENTS,
      events: events.slice(0, MAX_EVENTS).map(({ ms: _ms, ...event }) => event) };
  };
  calendar.invalidate = () => {
    generation++;
    cached = undefined;
    loading = undefined;
  };
  return calendar;
}
