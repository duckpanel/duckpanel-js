import { afterEach, expect, test, vi } from 'vitest';
import { TTL_WARNING, eventTtlDays, ttlDays, validTtl } from '../src/ttl';

const at = (iso: string) => Date.parse(iso);

afterEach(() => vi.restoreAllMocks());

test('weeks_are_seven_days_and_days_are_days', () => {
  expect(ttlDays({ days: 3 }, at('2026-03-10T12:00:00Z'))).toBe(3);
  expect(ttlDays({ weeks: 2 }, at('2026-03-10T12:00:00Z'))).toBe(14);
  expect(ttlDays({ weeks: 1, days: 3 }, at('2026-03-10T12:00:00Z'))).toBe(10);
});

test('months_follow_the_calendar_from_the_event_time', () => {
  expect(ttlDays({ months: 1 }, at('2026-01-15T08:00:00Z'))).toBe(31); // to 15 February
  expect(ttlDays({ months: 1 }, at('2026-02-15T08:00:00Z'))).toBe(28); // to 15 March
  expect(ttlDays({ months: 3 }, at('2026-01-01T00:00:00Z'))).toBe(90); // to 1 April
  expect(ttlDays({ months: 12 }, at('2027-06-01T00:00:00Z'))).toBe(366); // across 29 February 2028
});

test('the_end_of_a_month_lands_on_the_last_day_of_a_shorter_one', () => {
  expect(ttlDays({ months: 1 }, at('2026-01-31T23:59:59Z'))).toBe(28); // to 28 February
  expect(ttlDays({ months: 1 }, at('2028-01-31T10:00:00Z'))).toBe(29); // to 29 February, leap year
  expect(ttlDays({ months: 1, days: 3 }, at('2026-01-31T10:00:00Z'))).toBe(31); // to 3 March
});

test('every_part_mixes', () => {
  // 10 March + 2 months = 10 May (61 days), + 1 week + 2 days = 70.
  expect(ttlDays({ months: 2, weeks: 1, days: 2 }, at('2026-03-10T00:00:00Z'))).toBe(70);
});

test('valid_lifetimes_come_back_unchanged_and_silently', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const now = at('2026-03-10T00:00:00Z');
  for (const ttl of [{ days: 1 }, { days: 3650 }, { weeks: 521 }, { months: 119 }, { months: 0, days: 1 }]) {
    expect(validTtl(ttl, now)).toEqual(ttl);
  }
  expect(validTtl(undefined, now)).toBeUndefined();
  expect(warn).not.toHaveBeenCalled();
});

test('invalid_lifetimes_warn_once_each_and_are_absent', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const now = at('2026-03-10T00:00:00Z');
  const invalid: unknown[] = [
    {},
    { days: 0 },
    { months: 0, weeks: 0, days: 0 },
    { days: 3651 },
    { weeks: 522 },
    { months: 121 },
    { days: -1 },
    { days: 1.5 },
    { days: '7' },
    { days: Number.NaN },
    { days: Number.POSITIVE_INFINITY },
    { months: 1e12 },
    { years: 1 },
    { days: 1, hours: 2 },
    7,
    '7d',
    null,
    [],
  ];
  for (const bad of invalid) {
    warn.mockClear();
    expect(validTtl(bad, now)).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(TTL_WARNING);
  }
});

test('an_event_lifetime_is_held_to_ten_years', () => {
  // 120 months from March 2026 is 3653 days (three leap days): an event's lifetime never goes
  // past 3650, which is what holds a lifetime that passed at init near the edge.
  expect(ttlDays({ months: 120 }, at('2026-03-10T00:00:00Z'))).toBe(3653);
  expect(eventTtlDays({ months: 120 }, at('2026-03-10T00:00:00Z'))).toBe(3650);
});
