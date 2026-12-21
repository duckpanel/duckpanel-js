/**
 * How long an event is kept: any mix of calendar months, weeks and days, each a whole number from
 * 0 up, at least one of them given. The SDK turns it into whole days from the event's own time and
 * sends that as `ttl_days`, so the server only ever sees days.
 */
export interface Ttl {
  months?: number;
  weeks?: number;
  days?: number;
}

/** The bounds of an event's lifetime, in whole days, once its parts are added up (plan 18 §4.1). */
export const MIN_TTL_DAYS = 1;
export const MAX_TTL_DAYS = 3650;
export const TTL_WARNING =
  'duckpanel: ttl must be { months, weeks, days } in whole numbers, adding up to 1 to 3650 days; ignored';

const PARTS = ['months', 'weeks', 'days'] as const;
const DAY_MS = 86_400_000;

/**
 * `value` as a lifetime, or `undefined` when absent. Anything else — not an object, an unknown
 * key, no part at all, a part that is not a whole number from 0, or a total outside 1 to 3650 days
 * counted from `now` — warns once and counts as absent: an analytics SDK never throws.
 */
export function validTtl(value: unknown, now: number): Ttl | undefined {
  if (value === undefined) return undefined;
  if (isTtl(value)) {
    const days = ttlDays(value, now);
    if (days >= MIN_TTL_DAYS && days <= MAX_TTL_DAYS) return value;
  }
  console.warn(TTL_WARNING);
  return undefined;
}

/**
 * The whole days from `time` to the end of `ttl`: the months first, by the UTC calendar (31 January
 * plus one month is the last day of February), then the weeks and days. Not capped: callers do that.
 */
export function ttlDays(ttl: Ttl, time: number): number {
  const start = new Date(time);
  const year = start.getUTCFullYear();
  const month = start.getUTCMonth() + (ttl.months ?? 0);
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const end = Date.UTC(
    year,
    month,
    Math.min(start.getUTCDate(), lastDay),
    start.getUTCHours(),
    start.getUTCMinutes(),
    start.getUTCSeconds(),
    start.getUTCMilliseconds(),
  );
  const monthDays = Math.round((end - time) / DAY_MS);
  return monthDays + 7 * (ttl.weeks ?? 0) + (ttl.days ?? 0);
}

/**
 * The days an event at `time` carries under `ttl`, held to the cap: a lifetime checked against
 * `now` at `init` can come out a day or two over 3650 for an event months later, and a capped
 * lifetime is closer to what was asked than none.
 */
export function eventTtlDays(ttl: Ttl, time: number): number {
  return Math.min(MAX_TTL_DAYS, Math.max(MIN_TTL_DAYS, ttlDays(ttl, time)));
}

function isTtl(value: unknown): value is Ttl {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length === 0) return false;
  return keys.every((key) => {
    if (!(PARTS as readonly string[]).includes(key)) return false;
    const part = (value as Record<string, unknown>)[key];
    return typeof part === 'number' && Number.isInteger(part) && part >= 0;
  });
}
