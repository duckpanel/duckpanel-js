import { expect, test } from 'vitest';

import { CLIENT_PROPS_RESERVE_BYTES, MAX_REPORT_FIELD_BYTES, buildReport } from '../../src/errors/report';
import type { Frame } from '../../src/errors/stack';
import { byteLength, type Crumb } from '../../src/errors/trail';
import { jsonHasLoneSurrogate } from './surrogates';

const LIMIT = 64 * 1024;

function anError(): Error {
  const err = new Error('boom');
  err.stack = [
    'Error: boom',
    '    at loadVault (https://app.test/assets/index-abc.js:1:48213)',
    '    at save (https://app.test/assets/index-abc.js:2:7)',
    '    at render (https://app.test/assets/index-abc.js:3:9)',
  ].join('\n');
  return err;
}

test('report_stays_under_64k_with_a_huge_trail', () => {
  // 100 crumbs at the 2 KiB cap each: well over the whole-report budget.
  const trail: Crumb[] = [];
  for (let i = 0; i < 100; i++) {
    trail.push({ t: i, kind: 'log', message: `crumb ${i}`, data: { payload: 'x'.repeat(1900) } });
  }

  const report = buildReport(anError(), {
    handled: true,
    fatal: false,
    trail,
    environment: 'production',
    debugId: '9f1d3c2b-0000-4000-8000-000000000000',
    release: '1.0.0+1',
    updateId: 'upd-1',
    repeats: 7,
  });

  expect(byteLength(JSON.stringify(report))).toBeLessThanOrEqual(LIMIT);
  // The trail went first, and it went oldest-first: the newest crumbs are what a report needs.
  const kept = report.$trail as Crumb[];
  expect(kept.length).toBeLessThan(100);
  expect(kept.length).toBeGreaterThan(0);
  expect(kept[kept.length - 1]!.message).toBe('crumb 99');
  expect(byteLength(JSON.stringify(kept[kept.length - 1]))).toBeLessThanOrEqual(2048);
  // The frames are untouched: the trail is the cheaper thing to lose.
  expect(report.$frames).toHaveLength(3);

  expect(report).toMatchObject({
    $error_type: 'Error',
    $error_message: 'boom',
    $handled: true,
    $fatal: false,
    $repeats: 7,
    $debug_id: '9f1d3c2b-0000-4000-8000-000000000000',
    $release: '1.0.0+1',
    $update_id: 'upd-1',
    $environment: 'production',
  });
});

test('a_circular_context_costs_only_the_context', () => {
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  const report = buildReport(anError(), {
    handled: true,
    fatal: false,
    trail: [{ t: 1, kind: 'event', message: 'level_started', data: { level: 1 } }],
    context: circular,
    environment: 'production',
  });

  // A prop JSON cannot encode must never throw into the app, and must not cost the
  // report's usable parts either: only the context it hides in goes.
  expect(() => JSON.stringify(report)).not.toThrow();
  expect(report.$context).toBeUndefined();
  expect(report.$frames).toHaveLength(3);
  expect(report.$trail).toHaveLength(1);
});

test('message_is_capped_and_a_thrown_value_is_a_non_error', () => {
  const long = new Error('z'.repeat(20_000));
  const report = buildReport(long, {
    handled: false,
    fatal: true,
    trail: [],
    environment: 'development',
    context: { sessionToken: 'abc' },
  });
  expect(byteLength(String(report.$error_message))).toBeLessThanOrEqual(8192);
  expect(report.$trail).toEqual([]);
  expect(report.$context).toEqual({ sessionToken: 'abc' });
  expect(report.$fatal).toBe(true);
  expect(report.$repeats).toBe(0);

  const thrown = buildReport('boom', {
    handled: true,
    fatal: false,
    trail: [],
    environment: 'production',
  });
  expect(thrown.$error_type).toBe('NonError');
  expect(thrown.$error_message).toBe('boom');
  expect(thrown.$frames).toEqual([]);
  // A prop nothing was given for is left off, not sent as `undefined`.
  expect(thrown.$debug_id).toBeUndefined();
  expect(thrown.$context).toBeUndefined();
});

test('the_report_leaves_room_for_what_the_client_merges_around_it', () => {
  // The 64 KiB budget is the wire's, and the wire counts the super props, the auto props
  // and `$session_id` too: a report trimmed to exactly 64 KiB is refused, and the batch
  // it travelled in — every event, not just the report — is dropped uncounted.
  const trail: Crumb[] = [];
  for (let i = 0; i < 100; i++) {
    trail.push({ t: i, kind: 'log', message: `crumb ${i}`, data: { payload: 'x'.repeat(1900) } });
  }
  const report = buildReport(anError(), { handled: true, fatal: false, trail, environment: 'production' });

  expect(byteLength(JSON.stringify(report))).toBeLessThanOrEqual(LIMIT - CLIENT_PROPS_RESERVE_BYTES);
});

test('the_frames_go_when_the_trail_already_has_nothing_to_give', () => {
  // 100 frames at the 1 KiB field cap and an empty trail: the trail cannot give the budget
  // back, so the deepest frames are what keeps the report sendable at all.
  const stack = Array.from(
    { length: 100 },
    (_, i) => `    at fn${i} (https://app.test/assets/${'f'.repeat(1500)}-${i}.js:1:2)`,
  ).join('\n');
  const err = new Error('boom');
  err.stack = stack;

  const report = buildReport(err, { handled: true, fatal: false, trail: [], environment: 'production' });

  expect(report.$trail).toEqual([]);
  expect(byteLength(JSON.stringify(report))).toBeLessThanOrEqual(LIMIT - CLIENT_PROPS_RESERVE_BYTES);
  const frames = report.$frames as Frame[];
  // The top frames are what an issue is fingerprinted on, so they are the ones that stay.
  expect(frames[0]!.function).toBe('fn0');
  expect(frames.length).toBeLessThan(100);
  expect(frames.map((frame) => frame.function)).not.toContain('fn99');
});

test('a_value_with_no_string_form_still_makes_a_report', () => {
  // `String()` throws for both of these: "the SDK never throws into the app" cannot be
  // left to the caller's try/catch.
  const throwing = {
    toString(): string {
      throw new Error('nope');
    },
  };

  for (const err of [Object.create(null) as unknown, throwing]) {
    const report = buildReport(err, { handled: true, fatal: false, trail: [], environment: 'production' });
    expect(report.$error_type).toBe('NonError');
    expect(report.$error_message).toBe('<unprintable>');
    expect(() => JSON.stringify(report)).not.toThrow();
  }
});

test('the_reports_own_strings_are_capped_as_the_wire_counts_them', () => {
  // `$error_type`, `$release`, `$debug_id` and `$update_id` are ordinary values to the
  // server's `validate_error`, so `check_value` refuses any of them over 8 KiB — and one
  // refused value drops the batch. An error whose `name` is 20,000 characters is a report
  // otherwise well under budget, so the cap, not the budget, is what makes it sendable.
  const err = new Error('boom');
  err.name = 'E'.repeat(20_000);
  const report = buildReport(err, {
    handled: true,
    fatal: false,
    trail: [],
    environment: 'production',
    debugId: 'd'.repeat(20_000),
    release: 'r'.repeat(20_000),
    updateId: 'u'.repeat(20_000),
  });

  for (const key of ['$error_type', '$release', '$debug_id', '$update_id']) {
    expect(byteLength(String(report[key]))).toBe(MAX_REPORT_FIELD_BYTES);
  }
  expect(report.$error_type).toBe('E'.repeat(1024));
  expect(byteLength(JSON.stringify(report))).toBeLessThanOrEqual(LIMIT - CLIENT_PROPS_RESERVE_BYTES);
});

test('a_lone_surrogate_already_in_an_app_string_never_reaches_the_wire', () => {
  // `serde_json` refuses an unpaired surrogate escape, and one refusal drops the batch. The
  // cut stopped the SDK creating one; this is one arriving in the app's own string, in every
  // place the report writes one out.
  const lone = '\ud83d';
  const report = buildReport(new Error(`x${lone}y`), {
    handled: true,
    fatal: false,
    trail: [{ t: 1, kind: 'log', message: `crumb ${lone}`, data: { note: `data ${lone}` } }],
    context: { session: `context ${lone}` },
    environment: 'production',
    release: `release ${lone}`,
  });

  expect(jsonHasLoneSurrogate(JSON.stringify(report))).toBe(false);
  expect(report.$error_message).toBe('x\ufffdy');
  const [crumb] = report.$trail as Crumb[];
  expect(crumb!.message).toBe('crumb \ufffd');
  expect((crumb!.data as { note: string }).note).toBe('data \ufffd');
  expect((report.$context as { session: string }).session).toBe('context \ufffd');
  expect(report.$release).toBe('release \ufffd');
});

const opts = { handled: true, fatal: false, trail: [], environment: 'production' as const };

function messageWithCause(cause: unknown) {
  return buildReport(new Error('outer', { cause }), opts).$error_message;
}

test('the_issue_snippet_with_a_plain_object_cause', () => {
  const e = new Error('journal: open-store failed');
  (e as any).cause = { name: 'SQLiteError', message: 'file is not a database', code: 'ERR_X' };
  const msg = buildReport(e, opts).$error_message as string;
  expect(msg).toBe('journal: open-store failed (cause: SQLiteError: file is not a database)');
});

test('an_object_cause_prints_only_name_and_message', () => {
  expect(messageWithCause({ message: 'denied', token: 'sekrit' })).toBe('outer (cause: denied)');
  expect(messageWithCause({ name: '', message: 'x' })).toBe('outer (cause: x)');
});

test('a_primitive_cause_is_printed_and_a_shapeless_object_is_not', () => {
  expect(messageWithCause(42)).toBe('outer (cause: 42)');
  expect(messageWithCause(true)).toBe('outer (cause: true)');
  expect(messageWithCause(10n)).toBe('outer (cause: 10)');
  expect(messageWithCause({ code: 1 })).toBe('outer');
  expect(messageWithCause(null)).toBe('outer');
  expect(messageWithCause(Symbol('s'))).toBe('outer');
});

test('an_error_cause_with_odd_fields_prints_cleanly', () => {
  const cause = new Error('inner');
  Object.defineProperty(cause, 'message', { value: { a: 1 } });
  expect(messageWithCause(cause)).toBe('outer');
  const unnamed = new Error('inner');
  unnamed.name = '';
  expect(messageWithCause(unnamed)).toBe('outer (cause: inner)');
});

test('a_cause_that_throws_costs_only_the_clause', () => {
  const e = new Error('outer');
  Object.defineProperty(e, 'cause', { get() { throw new Error('no'); } });
  for (const err of [
    e,
    new Error('outer', { cause: { get message() { throw new Error('no'); } } }),
    new Error('outer', { cause: { message: 'inner', get name() { throw new Error('no'); } } }),
    new Error('outer', { cause: new Proxy({}, { getPrototypeOf() { throw new Error('no'); }, get() { throw new Error('no'); } }) }),
  ]) {
    err.stack = anError().stack;
    const report = buildReport(err, opts);
    expect(report.$error_message).toBe('outer');
    expect(report.$frames).toEqual(buildReport(anError(), opts).$frames);
  }
});
