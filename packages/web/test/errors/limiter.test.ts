import { expect, test } from 'vitest';

import { Limiter } from '../../src/errors/limiter';

test('storm_is_rate_limited_with_repeats', () => {
  // An error on every render, 60 a second for a minute, on one device.
  let now = 0;
  const limiter = new Limiter(5, () => now);
  const key = 'TypeError|boom|loadVault';

  let sends = 0;
  let suppressed = 0;
  for (let i = 0; i < 3_600; i++) {
    now = Math.floor((i * 60_000) / 3_600);
    if (limiter.admit(key).send) sends++;
    else suppressed++;
  }

  expect(sends).toBe(5);
  expect(suppressed).toBe(3_595);

  // The 3,595 held back ride on the next report sent, once the minute is up.
  now = 60_000;
  expect(limiter.admit(key)).toEqual({ send: true, repeats: 3_595 });

  // A different error is its own key: the storm never suppressed it.
  expect(limiter.admit('AnotherError|other|save')).toEqual({ send: true, repeats: 0 });
});

test('the_window_slides_so_a_bucket_edge_never_doubles_the_allowance', () => {
  // Five admits at 50 s. A fixed 60 s bucket would roll over at 60 s and allow five more
  // inside the same rolling minute, which breaks "at most 5 reports per minute".
  let now = 50_000;
  const limiter = new Limiter(5, () => now);
  const key = 'TypeError|boom|loadVault';

  for (let i = 0; i < 5; i++) expect(limiter.admit(key).send).toBe(true);
  now = 65_000;
  for (let i = 0; i < 5; i++) expect(limiter.admit(key).send).toBe(false);

  // A minute after the first admit the window is clear again, and the 5 held back ride on
  // the next report that goes.
  now = 110_001;
  expect(limiter.admit(key)).toEqual({ send: true, repeats: 5 });
});

test('a_window_pinned_to_its_first_admit_is_caught', () => {
  // A limiter whose window restarts a fixed minute after its first admit allows 9 reports
  // inside one rolling minute: one at 0, four just before the pinned edge, five just after.
  // The window must slide on every admit, and no 60 s span may hold more than 5.
  let now = 0;
  const limiter = new Limiter(5, () => now);
  const key = 'TypeError|boom|loadVault';

  const admitted: number[] = [];
  for (const at of [0, 59_990, 59_991, 59_992, 59_993, 60_000, 60_001, 60_002, 60_003, 60_004]) {
    now = at;
    if (limiter.admit(key).send) admitted.push(at);
  }

  // 9 admitted here would be the bug; the pinned limiter's span [59_990, 60_004] holds 9.
  for (const start of admitted) {
    const inSpan = admitted.filter((at) => at >= start && at - start < 60_000);
    expect(inSpan.length).toBeLessThanOrEqual(5);
  }
  expect(admitted.filter((at) => at >= 59_990 && at <= 60_004)).toHaveLength(5);
});

test('a_storm_of_distinct_keys_does_not_grow_for_the_process_life', () => {
  let now = 0;
  const limiter = new Limiter(5, () => now);
  const keys = (limiter as unknown as { keys: Map<string, unknown> }).keys;

  for (let i = 0; i < 1000; i++) limiter.admit(`key-${i}`);
  expect(keys.size).toBe(1000);

  // Past the cap, one admit evicts every key whose last admit has aged out of the window.
  now = 120_000;
  limiter.admit('key-later');
  expect(keys.size).toBe(1);
});

test('a_full_table_inside_one_window_evicts_the_least_recently_seen_key', () => {
  // C-ERR-4 tracks up to 1,000 keys. When all of them are still inside their window, a new
  // error type must still be reported, and the table must not grow past the cap.
  let now = 0;
  const limiter = new Limiter(5, () => now);
  const keys = (limiter as unknown as { keys: Map<string, unknown> }).keys;

  for (let i = 0; i < 1000; i++) {
    now = i;
    limiter.admit(`key-${i}`);
  }
  // key-0 is seen again, so key-1 becomes the least recently seen.
  now = 1_000;
  limiter.admit('key-0');

  now = 1_001;
  expect(limiter.admit('brand-new')).toEqual({ send: true, repeats: 0 });
  expect(keys.size).toBe(1000);
  expect(keys.has('key-0')).toBe(true);
  expect(keys.has('key-1')).toBe(false);
  expect(keys.has('brand-new')).toBe(true);
});
