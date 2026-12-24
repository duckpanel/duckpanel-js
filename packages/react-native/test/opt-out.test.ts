import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Ttl } from '../../web/src/ttl';
import { addCrumb, init } from '../src/index';
import Storage, { kvStore } from './mocks/expo-sqlite-kv-store';
import { installModules, restoreModules } from './mocks/modules';

const KEY = 'test_key';
const ENDPOINT = 'https://dp.test';

interface Call {
  url: string;
  body: string;
}

const realFetch = globalThis.fetch;

/**
 * Stands in for the network. The batch body is a plain string because `CompressionStream`
 * is stubbed away in `beforeEach`: gzip is the transport's business, not this SDK's.
 */
function installFetch(answer: (url: string) => { ok: boolean; status: number }): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: unknown, options?: { body?: unknown }): Promise<unknown> => {
    calls.push({ url: String(input), body: typeof options?.body === 'string' ? options.body : '' });
    return answer(String(input));
  }) as typeof fetch;
  return calls;
}

/** Every event in every batch that was POSTed, parsed. */
function sentEvents(calls: Call[]): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  for (const call of calls) {
    if (!call.url.includes('/v1/batch')) continue;
    try {
      events.push(...(JSON.parse(call.body).events as Record<string, unknown>[]));
    } catch {
      // not a batch body: not our business here
    }
  }
  return events;
}

/** The `$error` reports' props, which is where everything the SDK sets lives. */
function reports(calls: Call[]): Record<string, unknown>[] {
  return sentEvents(calls)
    .filter((event) => event.event === '$error')
    .map((event) => event.props as Record<string, unknown>);
}

const options = { key: KEY, endpoint: ENDPOINT };
let calls: Call[];

beforeEach(() => {
  kvStore.clear();
  kvStore.failWrites(false);
  vi.stubGlobal('CompressionStream', undefined);
  installModules({ 'promise/setimmediate/rejection-tracking': { enable: vi.fn() } });
  calls = installFetch(() => ({ ok: true, status: 200 }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  restoreModules();
  globalThis.fetch = realFetch;
});

it('an_opted_out_phone_sends_nothing', async () => {
  const client = init(options);
  client.optOut();
  client.track('a');
  client.captureError(new Error('x'));
  await client.flush();
  expect(calls).toEqual([]);
  expect(client.hasOptedOut()).toBe(true);
  client.destroy();
});

it('opt_out_clears_the_capture_crumbs', async () => {
  const client = init(options);
  addCrumb({ t: Date.now(), kind: 'screen', message: '/secret' });
  client.optOut();
  client.optIn();
  client.captureError(new Error('x'));
  await client.flush();
  expect(reports(calls)[0]!.$trail).toEqual([]);
  client.destroy();
});

it('opt_in_brings_back_the_device_props', async () => {
  const client = init({ ...options, optOutByDefault: true });
  expect(client.hasOptedOut()).toBe(true);
  client.optIn();
  client.track('a');
  await client.flush();
  expect(sentEvents(calls)[0]).toMatchObject({ event: 'a', props: { $device_model: 'Pixel 7' } });
  client.destroy();
});

it('a_stored_opt_out_sends_nothing_at_start', async () => {
  Storage.setItemSync(`dp_${KEY}_opt`, '"out"');
  Storage.setItemSync(`dp_${KEY}_outbox`, JSON.stringify([
    { batch_id: 'b1', body: '{}', attempts: 0, next_at: 0, count: 1 },
  ]));
  const client = init(options);
  await client.flush();
  expect(calls).toEqual([]);
  expect(kvStore.get(`dp_${KEY}_outbox`)).toBe('[]');
  client.destroy();
});

it('an_opted_out_capture_never_calls_before_send', () => {
  const beforeSend = vi.fn((r) => r);
  const client = init({ ...options, beforeSend });
  client.optOut();
  client.captureError(new Error('x'));
  expect(beforeSend).not.toHaveBeenCalled();
  client.destroy();
});

it('the_choice_is_saved_in_the_phone_storage', () => {
  const first = init(options);
  first.optOut();
  first.destroy();
  expect(kvStore.get(`dp_${KEY}_opt`)).toBe('"out"');
  const client = init(options);
  expect(client.hasOptedOut()).toBe(true);
  client.destroy();
});

// ── The lifetime of an event (plan 18 §4.4) ────────────────────────────────────────────────

const TTL_WARNING =
  'duckpanel: ttl must be { months, weeks, days } in whole numbers, adding up to 1 to 3650 days; ignored';

it('no_ttl_option_sends_no_ttl_days', async () => {
  const client = init(options);
  client.track('screen_view');
  await client.flush();
  const [event] = sentEvents(calls);
  expect(Object.keys(event!)).not.toContain('ttl_days');
  client.destroy();
});

it('init_ttl_goes_on_every_event_including_errors', async () => {
  const client = init({ ...options, ttl: { days: 30 } });
  client.track('screen_view');
  client.setUserProperties({ plan: 'pro' });
  client.identify('user-1');
  client.captureError(new Error('boom'));
  await client.flush();
  const events = sentEvents(calls);
  expect(events.map((event) => event.event)).toEqual(['screen_view', '$set', '$identify', '$error']);
  for (const event of events) {
    expect(event.ttl_days).toBe(30);
    expect(event.props).not.toHaveProperty('ttl_days');
  }
  client.destroy();
});

it('a_track_ttl_goes_on_that_event_only', async () => {
  const client = init(options);
  client.track('one', {}, { ttl: { days: 7 } });
  client.track('two');
  await client.flush();
  const events = sentEvents(calls);
  expect(events[0]).toMatchObject({ event: 'one', ttl_days: 7 });
  expect(Object.keys(events[1]!)).not.toContain('ttl_days');
  client.destroy();
});

it('both_ttl_options_send_the_smaller_both_ways_round', async () => {
  const client = init({ ...options, ttl: { days: 30 } });
  client.track('per_call_shorter', {}, { ttl: { days: 7 } });
  await client.flush();
  client.destroy();
  const shorterInit = init({ ...options, key: 'second_key', ttl: { days: 7 } });
  shorterInit.track('init_shorter', {}, { ttl: { days: 30 } });
  await shorterInit.flush();
  const events = sentEvents(calls);
  expect(events.find((event) => event.event === 'per_call_shorter')).toMatchObject({ ttl_days: 7 });
  expect(events.find((event) => event.event === 'init_shorter')).toMatchObject({ ttl_days: 7 });
  shorterInit.destroy();
});

it('invalid_ttl_warn_once_and_are_ignored_while_the_event_is_sent', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const invalid: unknown[] = [
    { days: 0 },
    { days: -1 },
    { days: 1.5 },
    { days: 3651 },
    { weeks: 522 },
    { months: 121 },
    { months: 0, weeks: 0, days: 0 },
    {},
    { years: 1 },
    { days: '7' },
    { days: Number.NaN },
    7,
    null,
    [],
  ];
  for (const bad of invalid) {
    warn.mockClear();
    calls = installFetch(() => ({ ok: true, status: 200 }));
    const client = init(options);
    client.track('kept', {}, { ttl: bad as Ttl });
    await client.flush();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(TTL_WARNING);
    const [event] = sentEvents(calls);
    expect(event!.event).toBe('kept');
    expect(Object.keys(event!)).not.toContain('ttl_days');
    client.destroy();
  }
  warn.mockRestore();
});

it('an_invalid_init_ttl_warns_once_and_leaves_every_event_without_one', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const client = init({ ...options, ttl: { days: 0 } });
  client.track('one');
  client.track('two');
  await client.flush();
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith(TTL_WARNING);
  for (const event of sentEvents(calls)) expect(Object.keys(event)).not.toContain('ttl_days');
  client.destroy();
  warn.mockRestore();
});

it('identify_and_other_dollar_events_use_the_init_value_only', async () => {
  const client = init({ ...options, ttl: { days: 30 } });
  client.track('$identify', {}, { ttl: { days: 1 } });
  client.track('$set', {}, { ttl: { days: 1 } });
  await client.flush();
  for (const event of sentEvents(calls)) expect(event.ttl_days).toBe(30);
  client.destroy();
});

it('a_queued_event_keeps_its_ttl_days_across_a_reload', async () => {
  const first = init(options);
  first.track('queued', {}, { ttl: { days: 7 } });
  first.destroy();

  const reloaded = init(options);
  await reloaded.flush();
  const event = sentEvents(calls).find((candidate) => candidate.event === 'queued');
  expect(event).toMatchObject({ event: 'queued', ttl_days: 7 });
  reloaded.destroy();
});

it('keeps the first client on a second init', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const first = init(options);
  expect(init({ ...options, key: 'other' })).toBe(first);
  expect(warn).toHaveBeenCalledWith('duckpanel: init was already called; the first settings stand');
  first.destroy();
});

it('forwards a log to the queued error', async () => {
  const client = init(options);
  client.sendError({}, [{ id: 'log', kind: 'log', type: 'text/plain', body: new Uint8Array(12),
    capturedAt: Date.now(), attempts: 0, dueAt: 0 }]);
  await client.flush();
  client.destroy();
  expect(reports(calls)[0]).toMatchObject({ $attachments: [{ id: 'log', kind: 'log', bytes: 12 }] });
});
