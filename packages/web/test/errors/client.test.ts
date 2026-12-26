import { afterEach, expect, test, vi } from 'vitest';

import { type Client, init } from '../../src/index';
import { memoryStorage } from '../../src/storage';
import { MAX_REPORT_BYTES, buildReport } from '../../src/errors/report';

const ENDPOINT = 'http://ingest.test';
const KEY = 'pk_test';

let client: Client | undefined;

function makeClient(): Client {
  client = init({ key: KEY, endpoint: ENDPOINT, storage: memoryStorage() }) as Client;
  return client;
}

/** The request bodies, gunzipped and parsed, the way the server reads them. */
async function bodies(fetchMock: { mock: { calls: unknown[][] } }): Promise<any[]> {
  const out: any[] = [];
  for (const [, init] of fetchMock.mock.calls as [string, RequestInit][]) {
    const raw = init.body;
    if (typeof raw === 'string') {
      out.push(JSON.parse(raw));
      continue;
    }
    const bytes = new Uint8Array(raw as Uint8Array);
    if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
      out.push(JSON.parse(new TextDecoder().decode(bytes)));
      continue;
    }
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
    const gunzip = stream.pipeThrough(new DecompressionStream('gzip') as never);
    out.push(JSON.parse(await new Response(gunzip).text()));
  }
  return out;
}

afterEach(() => {
  client?.destroy();
  client = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('track refuses reserved event names', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const fetchMock = vi.fn().mockResolvedValue({ status: 200 });
  vi.stubGlobal('fetch', fetchMock);
  const track = makeClient();

  track.track('$error', { $error_type: 'TypeError', $error_message: 'boom' });
  expect(warn).toHaveBeenCalledWith("duckpanel: $error is the SDK's own report name, ignored");
  for (const name of ['$timing', '$app_start', '$screen_load', '$web_vitals', '$hang', '$frame_stats', '$network_stats', '$group_set', '$frustration']) {
    track.track(name);
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining(name));
  }
  track.track('level_started', { level: 1 });
  await track.flush();

  expect(warn).toHaveBeenCalledTimes(10);
  const [body] = await bodies(fetchMock);
  // Only the real event went: the reserved name never reaches the queue.
  expect(body.events).toHaveLength(1);
  expect(body.events[0].event).toBe('level_started');
  // And it is not a trail crumb either.
  expect(track.trailSnapshot().map((crumb) => crumb.message)).toEqual(['level_started']);
  expect(track.trailSnapshot()[0]).toMatchObject({ kind: 'event', data: { level: 1 } });
});

test('sendError_enqueues_an_error_event', async () => {
  const fetchMock = vi.fn().mockResolvedValue({ status: 200 });
  vi.stubGlobal('fetch', fetchMock);
  const error = makeClient();

  error.track('level_started');
  error.sendError({
    $error_type: 'TypeError',
    $error_message: 'boom',
    $frames: [],
    $trail: [],
    $handled: true,
    $fatal: false,
    $repeats: 0,
  });
  await error.flush();

  const [body] = await bodies(fetchMock);
  expect(body.events).toHaveLength(2);
  const sent = body.events[1];
  expect(sent.event).toBe('$error');
  expect(sent.distinct_id).toBe(error.distinctId());
  expect(sent.props.$error_type).toBe('TypeError');
  expect(typeof sent.props.$session_id).toBe('string');
  expect(typeof sent.props.$platform).toBe('string');
  // A report is not a crumb of its own trail.
  expect(error.trailSnapshot()).toHaveLength(1);
});

test('reset_starts_a_fresh_trail', async () => {
  // The queue and the outbox belong to the id that is going away; crumbs do not. A crumb
  // from before the logout must not ride on the next report under the new `distinct_id`.
  const fetchMock = vi.fn().mockResolvedValue({ status: 200 });
  vi.stubGlobal('fetch', fetchMock);
  const app = makeClient();
  app.track('level_started', { level: 1 });
  // The capture's own crumbs go with it: a screen from before the logout is the old user's.
  history.pushState({}, '', '/vault');
  app.reset();
  expect(app.trailSnapshot()).toEqual([]);

  app.captureError(new Error('boom'));
  await app.flush();

  const [body] = await bodies(fetchMock);
  const report = body.events.find((event: any) => event.event === '$error');
  expect(report.props.$trail).toEqual([]);
});

test('a full report and big super props still fit the wire', async () => {
  // The report trims itself to its own budget, but the client merges the app's super props
  // around it: the merged props are what the server holds to 64 KiB, and a refusal there
  // costs the whole batch, the analytics events beside the report included.
  const fetchMock = vi.fn().mockResolvedValue({ status: 200 });
  vi.stubGlobal('fetch', fetchMock);
  const app = makeClient();
  app.register({ big_a: 'a'.repeat(7000), big_b: 'b'.repeat(7000) });

  const crumbs = Array.from({ length: 100 }, (_, i) => ({ t: i, kind: 'custom' as const, message: 'x'.repeat(1900) }));
  app.track('level_started');
  app.sendError(buildReport(new Error('boom'), { handled: false, fatal: true, trail: crumbs, environment: 'production' }));
  await app.flush();

  const events = (await bodies(fetchMock)).flatMap((body) => body.events);
  const report = events.find((event) => event.event === '$error');
  expect(report).toBeDefined();
  expect(new TextEncoder().encode(JSON.stringify(report.props)).length).toBeLessThanOrEqual(MAX_REPORT_BYTES);
  // The app's own props still ride on it; the trail gave up the room, newest crumbs kept.
  expect(report.props.big_a).toHaveLength(7000);
  expect(report.props.$trail.length).toBeGreaterThan(0);
  expect(report.props.$trail.at(-1).t).toBe(99);
  expect(events.some((event) => event.event === 'level_started')).toBe(true);
});

test('a report edited without a trail or frames is still sent', async () => {
  // `beforeSend` may hand back any shape: the budget must not assume the arrays are there.
  const fetchMock = vi.fn().mockResolvedValue({ status: 200 });
  vi.stubGlobal('fetch', fetchMock);
  const app = makeClient();

  app.sendError({ $error_type: 'TypeError', $error_message: 'boom', $handled: true, $fatal: false });
  await app.flush();

  const events = (await bodies(fetchMock)).flatMap((body) => body.events);
  expect(events.map((event) => event.event)).toEqual(['$error']);
});

test('super props bigger than the wire leave the report without them', async () => {
  // Nine values just under the 8 KiB value cap: over 64 KiB before the report adds a byte.
  const fetchMock = vi.fn().mockResolvedValue({ status: 200 });
  vi.stubGlobal('fetch', fetchMock);
  const app = makeClient();
  app.register(Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`big_${i}`, 'z'.repeat(8000)])));

  app.track('level_started');
  app.sendError(buildReport(new Error('boom'), { handled: false, fatal: true, trail: [], environment: 'production' }));
  await app.flush();

  const events = (await bodies(fetchMock)).flatMap((body) => body.events);
  const report = events.find((event) => event.event === '$error');
  expect(report.props.$error_message).toBe('boom');
  expect(report.props).not.toHaveProperty('big_0');
  expect(new TextEncoder().encode(JSON.stringify(report.props)).length).toBeLessThanOrEqual(MAX_REPORT_BYTES);
  // Analytics events keep them: only the report is held to the error cap.
  expect(events.find((event) => event.event === 'level_started').props.big_0).toHaveLength(8000);
});

test.each([
  ['chosen', 'built', 'staging', 'chosen'],
  [undefined, 'built', 'production', 'built'],
  [undefined, undefined, 'production', undefined],
] as const)('resolves release %s once across events and reports', async (release, stamp, environment, expected) => {
  vi.stubGlobal('__DUCKPANEL_RELEASE__', stamp);
  const fetchMock = vi.fn().mockResolvedValue({ status: 200 });
  vi.stubGlobal('fetch', fetchMock);
  const storage = memoryStorage();
  client = init({ key: KEY, endpoint: ENDPOINT, storage, release, environment }) as Client;
  vi.stubGlobal('__DUCKPANEL_RELEASE__', 'later');
  client.track('open');
  client.time('load');
  client.timeEnd('load');
  client.captureError(new Error('oops'));
  await client.flush();
  const events = (await bodies(fetchMock)).flatMap(body => body.events);
  expect(events.map((e: any) => e.event)).toEqual(['open', '$timing', '$error']);
  for (const { event, props } of events) {
    expect(props.$release).toBe(expected);
    if (event === '$error' || environment !== 'production') expect(props.$environment).toBe(environment);
    else expect(props).not.toHaveProperty('$environment');
  }
});

test('caps release and environment once at UTF-8 boundaries', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const prefix = 'x'.repeat(1023);
  const value = prefix + '😀';
  client = init({ key: KEY, endpoint: ENDPOINT, storage: memoryStorage(), release: value, environment: value }) as Client;
  expect(client.releaseFields).toEqual({ $release: prefix, $environment: prefix });
  expect(warn).toHaveBeenCalledTimes(2);
});

test.each(['', 42])('warns and uses the page default for environment %j', environment => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  client = init({ key: KEY, endpoint: ENDPOINT, storage: memoryStorage(), environment: environment as string }) as Client;
  expect(client.releaseFields.$environment).toBe('development');
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('environment'));
});
