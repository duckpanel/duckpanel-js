import { expect, test } from 'vitest';

import { Trail, byteLength } from '../../src/errors/trail';
import { hasLoneSurrogate, jsonHasLoneSurrogate } from './surrogates';

test('trail_keeps_the_last_100', () => {
  const trail = new Trail();
  for (let i = 0; i < 150; i++) trail.add({ t: i, kind: 'event', message: `m${i}` });

  const crumbs = trail.snapshot();
  expect(crumbs).toHaveLength(100);
  expect(crumbs[0]!.message).toBe('m50');
  expect(crumbs[99]!.message).toBe('m149');

  // A snapshot is a copy: handing it to a report must not let the caller edit the trail.
  crumbs.pop();
  expect(trail.snapshot()).toHaveLength(100);

  // A crumb's JSON is held to 2 KiB: the data goes, then the message is cut.
  trail.add({ t: 200, kind: 'custom', message: 'big', data: { blob: 'x'.repeat(4096) } });
  const [big] = trail.snapshot().slice(-1);
  expect(byteLength(JSON.stringify(big))).toBeLessThanOrEqual(2048);
  expect(big!.data).toBeUndefined();

  trail.add({ t: 201, kind: 'log', message: 'y'.repeat(4096), data: { keep: 1 } });
  const [long] = trail.snapshot().slice(-1);
  expect(byteLength(JSON.stringify(long))).toBeLessThanOrEqual(2048);
  expect(long!.message.startsWith('yyy')).toBe(true);
  expect(long!.message.length).toBeLessThan(4096);
});

test('a_cut_message_never_splits_a_surrogate_pair', () => {
  // The 90 % cut can land on the high half of a pair: a code-unit slice then emits a lone
  // surrogate, JSON.stringify writes `\ud83d`, and the server refuses the whole batch. The
  // cut point depends on the message's length, so every length in a range is checked.
  const trail = new Trail();
  for (let n = 1300; n < 1350; n++) {
    trail.add({ t: n, kind: 'log', message: `x${'👋'.repeat(n)}` });
    const [crumb] = trail.snapshot().slice(-1);
    expect(byteLength(JSON.stringify(crumb))).toBeLessThanOrEqual(2048);
    expect(hasLoneSurrogate(crumb!.message)).toBe(false);
    expect(jsonHasLoneSurrogate(JSON.stringify(crumb))).toBe(false);
    // Still the start of the message, and still a useful amount of it.
    expect(crumb!.message.startsWith('x👋')).toBe(true);
    expect(byteLength(crumb!.message)).toBeGreaterThan(1000);
  }
});

test('a_lone_surrogate_already_in_a_crumb_is_repaired_on_the_way_in', () => {
  // The cut above stopped the SDK creating one; this is one arriving in the app's own
  // string, and a crumb is scrubbed as it goes in, so the emitted JSON never carries it.
  const lone = '\ud83d';
  const trail = new Trail();
  trail.add({ t: 1, kind: 'log', message: `crumb ${lone}`, data: { note: `data ${lone}` } });

  const [crumb] = trail.snapshot();
  expect(jsonHasLoneSurrogate(JSON.stringify(crumb))).toBe(false);
  expect(crumb!.message).toBe('crumb \ufffd');
  expect((crumb!.data as { note: string }).note).toBe('data \ufffd');
});

test('trail_clear_forgets_every_crumb_and_still_takes_new_ones', () => {
  // A logout empties the trail: what the previous user did must not reach the next report.
  const trail = new Trail();
  trail.add({ t: 1, kind: 'screen', message: '/vault' });
  trail.clear();

  expect(trail.snapshot()).toEqual([]);

  // And it is still a trail afterwards, not a dead one.
  trail.add({ t: 2, kind: 'log', message: 'after' });
  expect(trail.snapshot()).toEqual([{ t: 2, kind: 'log', message: 'after' }]);
});
