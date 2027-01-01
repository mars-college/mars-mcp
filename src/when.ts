/**
 * Time windows written the way people (and small models) write them.
 *
 * Tools keep their exact vocabulary (today, last_7d …) but also accept the
 * obvious variants ("last 24h", "7d", "this week", "2026-12-01..2026-12-18").
 * Anything else is a RangeError whose message lists what works, with an example.
 */

export const PERIODS = ['today', 'yesterday', 'last_24h', 'last_7d', 'this_week', 'season'] as const;
export type Period = typeof PERIODS[number];

export const PERIOD_HELP = 'today, yesterday, last_24h, last_7d, this_week or season; a span such as "12h", "3d", "2w", '
  + '"last 30 days"; or an ISO date or range such as "2026-12-18" or "2026-12-01..2026-12-18"';

export function zoneParts(ms: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find(part => part.type === type)!.value);
  return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour'), minute: get('minute'), second: get('second') };
}
export function zoneOffset(ms: number, timeZone: string): number {
  const p = zoneParts(ms, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}
/** UTC milliseconds of a wall-clock time in `timeZone` (the wall time is given as if it were UTC). */
export function wallToUtc(wall: number, timeZone: string): number {
  const first = wall - zoneOffset(wall, timeZone);
  return wall - zoneOffset(first, timeZone);
}
/** UTC milliseconds of local midnight in `timeZone`, `days` days from the day containing `ms`. */
export function zonedMidnight(ms: number, timeZone: string, days = 0): number {
  const p = zoneParts(ms, timeZone);
  return wallToUtc(Date.UTC(p.year, p.month - 1, p.day + days), timeZone);
}
export function validTimezone(zone: string): boolean {
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); return true; }
  catch { return false; }
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const LOCAL = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/;
const ZONED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i;

/**
 * One point in time: an ISO timestamp with an offset, a local date-time (read in `zone`), or a date
 * (its local midnight; with `endOfDay`, the next midnight). Returns undefined when it is none of these.
 */
export function readTime(text: string, zone: string, endOfDay = false): number | undefined {
  const value = text.trim();
  if (ZONED.test(value)) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : undefined;
  }
  const local = LOCAL.exec(value);
  if (local) {
    const [, y, mo, d, h, mi, s] = local.map(Number) as number[];
    const wall = Date.UTC(y!, mo! - 1, d!, h!, mi!, s || 0);
    const check = new Date(wall);
    if (check.getUTCMonth() !== mo! - 1 || check.getUTCDate() !== d!) return undefined;
    return wallToUtc(wall, zone);
  }
  const date = DATE.exec(value);
  if (date) {
    const [, y, mo, d] = date.map(Number) as number[];
    const wall = Date.UTC(y!, mo! - 1, d! + (endOfDay ? 1 : 0));
    const check = new Date(Date.UTC(y!, mo! - 1, d!));
    if (check.getUTCMonth() !== mo! - 1 || check.getUTCDate() !== d!) return undefined;
    return wallToUtc(wall, zone);
  }
  return undefined;
}

/** An ISO 8601 timestamp with the zone's UTC offset, e.g. 2026-12-20T08:00:00-08:00. */
export function isoWithOffset(ms: number, zone: string): string {
  const p = zoneParts(ms, zone);
  const offset = Math.round(zoneOffset(ms, zone) / 60_000);
  const sign = offset < 0 ? '-' : '+';
  const abs = Math.abs(offset);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${p.year}-${two(p.month)}-${two(p.day)}T${two(p.hour)}:${two(p.minute)}:${two(p.second)}`
    + `${sign}${two(Math.floor(abs / 60))}:${two(abs % 60)}`;
}

const ALIASES: Record<string, Period> = {
  today: 'today', tonight: 'today', this_morning: 'today', this_evening: 'today', so_far_today: 'today',
  yesterday: 'yesterday',
  last_24h: 'last_24h', '24h': 'last_24h', past_24h: 'last_24h', last_24_hours: 'last_24h', past_24_hours: 'last_24h',
  '24_hours': 'last_24h', last_day: 'last_24h', past_day: 'last_24h', '1d': 'last_24h', last_1d: 'last_24h', day: 'last_24h',
  last_7d: 'last_7d', '7d': 'last_7d', past_7d: 'last_7d', last_7_days: 'last_7d', past_7_days: 'last_7d', '7_days': 'last_7d',
  last_week: 'last_7d', past_week: 'last_7d', '1w': 'last_7d', last_1w: 'last_7d',
  this_week: 'this_week', week: 'this_week', current_week: 'this_week',
  season: 'season', this_season: 'season', all: 'season', all_time: 'season', everything: 'season', ever: 'season',
};
const UNITS: Record<string, number> = {
  h: 3600_000, hr: 3600_000, hrs: 3600_000, hour: 3600_000, hours: 3600_000,
  d: 86_400_000, day: 86_400_000, days: 86_400_000,
  w: 7 * 86_400_000, wk: 7 * 86_400_000, wks: 7 * 86_400_000, week: 7 * 86_400_000, weeks: 7 * 86_400_000,
  mo: 30 * 86_400_000, month: 30 * 86_400_000, months: 30 * 86_400_000,
};

export type PeriodWindow = { period: Period } | { since: string; until?: string; label: string };

/** Reads a period the way a caller wrote it. Throws a RangeError naming what works, with `example`. */
export function readPeriod(raw: string, now: number, zone: string, example: string): PeriodWindow {
  const text = raw.trim();
  const key = text.toLowerCase().replace(/[\s-]+/g, '_').replace(/^(?:the|in_the|over_the|during_the|for_the)_/, '');
  if ((PERIODS as readonly string[]).includes(key)) return { period: key as Period };
  if (Object.hasOwn(ALIASES, key)) return { period: ALIASES[key]! };
  const span = /^(?:last_|past_)?(\d{1,4})_?([a-z]+)$/.exec(key) ?? /^(?:last|past)_(hour|day|week|month)()$/.exec(key);
  if (span) {
    const [count, unit] = span[2] === '' ? [1, span[1]!] : [Number(span[1]), span[2]!];
    if (Object.hasOwn(UNITS, unit) && count > 0) {
      return { since: new Date(now - count * UNITS[unit]!).toISOString(), label: `last ${count} ${unit}` };
    }
  }
  if (key === 'this_month') {
    const p = zoneParts(now, zone);
    return { since: new Date(zonedMidnight(now, zone, -(p.day - 1))).toISOString(), label: 'this month' };
  }
  const parts = text.split(/\s*(?:\.\.|\/|–|—|\bto\b|\buntil\b)\s*/i).filter(Boolean);
  if (parts.length === 1 || parts.length === 2) {
    const start = readTime(parts[0]!, zone);
    const end = parts.length === 2 ? readTime(parts[1]!, zone, true)
      : DATE.test(parts[0]!.trim()) ? readTime(parts[0]!, zone, true) : undefined;
    if (start !== undefined && (parts.length === 1 || end !== undefined)) {
      return { since: new Date(start).toISOString(), ...(end !== undefined ? { until: new Date(end).toISOString() } : {}), label: text };
    }
  }
  throw new RangeError(`Unknown period "${text.slice(0, 60)}". Use ${PERIOD_HELP}. Example: ${example}`);
}
