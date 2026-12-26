import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { Client, type Ttl, init } from '../src/index';
import { memoryStorage } from '../src/storage';

const ENDPOINT = 'http://ingest.test';
const KEY = 'pk_test';
const MINUTE_MS = 60 * 1000;

let clients: Client[] = [];

function makeClient(opts: Record<string, unknown> = {}): Client {
  clients.at(-1)?.destroy();
  const client = init({ key: KEY, endpoint: ENDPOINT, ...opts }) as Client;
  clients.push(client);
  return client;
}

/** A `fetch` that answers `statuses` in order, then 200. */
function stubFetch(...statuses: number[]) {
  const mock = vi.fn();
  for (const status of statuses) mock.mockResolvedValueOnce({ status });
  mock.mockResolvedValue({ status: 200 });
  vi.stubGlobal('fetch', mock);
  return mock;
}

type FetchMock = ReturnType<typeof stubFetch>;

/** The request bodies as sent, bytes and all. */
function rawBodies(fetchMock: FetchMock): Uint8Array[] {
  return fetchMock.mock.calls.map(([, init]) => new Uint8Array(init.body as Uint8Array));
}

/** The request bodies, gunzipped and parsed. */
async function bodies(fetchMock: FetchMock): Promise<any[]> {
  const out: any[] = [];
  for (const [, init] of fetchMock.mock.calls) out.push(await decode(init.body));
  return out;
}

async function decode(body: unknown): Promise<any> {  if (typeof body === 'string') return JSON.parse(body);
  const bytes = new Uint8Array(body as Uint8Array);
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
    return JSON.parse(new TextDecoder().decode(bytes));
  }
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  const gunzip = stream.pipeThrough(new DecompressionStream('gzip') as never);
  return JSON.parse(await new Response(gunzip).text());
}

/** jsdom's Blob has no `text()`, so read it the way a browser page would. */
function blobText(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
}

/**
 * Text gzip cannot shrink. The keepalive cap applies to the body after gzip, so a
 * repeated string would compress away and never reach it: this is random, base64'd.
 */
function oversizedProps() {
  // Keep each base64 value under 8192 bytes while exceeding the batch keepalive cap.
  return Object.fromEntries(Array.from({ length: 24 }, (_, i) => {
    const raw = crypto.getRandomValues(new Uint8Array(5 * 1024));
    return [i, btoa(String.fromCharCode(...raw))];
  }));
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
});

afterEach(async () => {
  // `flush()` awaits the send chain, so nothing is still in flight when the next
  // test stubs its own `fetch`.
  for (const client of clients) {
    await client.flush();
    client.destroy();
  }
  clients = [];
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('batches_at_flushAt', async () => {
  const fetchMock = stubFetch();
  const client = makeClient();

  for (let i = 0; i < 50; i++) client.track('level_started', { level: i });
  await client.flush();

  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [body] = await bodies(fetchMock);
  expect(body.events).toHaveLength(50);
  expect(body.sdk).toEqual({ name: 'web', version: expect.any(String) });
  expect(body.batch_id).toMatch(/^[0-9a-f-]{36}$/);
  expect(body.events[0].event).toBe('level_started');
  expect(body.events[0].distinct_id).toBe(client.distinctId());
  expect(body.events[49].props.level).toBe(49);
});

test('flushes_on_interval', async () => {
  const fetchMock = stubFetch();
  const client = makeClient();

  client.track('level_started');
  expect(fetchMock).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(10_000);
  // Gzipping runs off the event loop, so settle the interval's send before asserting.
  await client.flush();

  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [body] = await bodies(fetchMock);
  expect(body.events).toHaveLength(1);
});

test('retry_reuses_batch_id_and_body', async () => {
  // Pin the jitter to 0% so the waits are the formula's own: 1s, then 2s.
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  const fetchMock = stubFetch(503, 503);
  const client = makeClient();

  client.track('level_started');
  await client.flush();
  expect(fetchMock).toHaveBeenCalledTimes(1);

  // With the jitter pinned, the first retry is the formula's own 1s, and the second 2s.
  await vi.advanceTimersByTimeAsync(999);
  await client.flush();
  expect(fetchMock).toHaveBeenCalledTimes(1);

  await vi.advanceTimersByTimeAsync(1);
  await client.flush();
  expect(fetchMock).toHaveBeenCalledTimes(2);

  // The second retry doubles.
  await vi.advanceTimersByTimeAsync(1_999);
  await client.flush();
  expect(fetchMock).toHaveBeenCalledTimes(2);

  await vi.advanceTimersByTimeAsync(1);
  await client.flush();
  expect(fetchMock).toHaveBeenCalledTimes(3);

  const [first, second, third] = rawBodies(fetchMock);
  expect(second).toEqual(first);
  expect(third).toEqual(first);
  const [bodyA, bodyB] = await bodies(fetchMock);
  expect(bodyB.batch_id).toBe(bodyA.batch_id);
});

test('drops_on_400_and_counts_nothing', async () => {
  const fetchMock = stubFetch(400);
  const client = makeClient();

  client.track('level_started');
  await client.flush();
  expect(fetchMock).toHaveBeenCalledTimes(1);

  // A dropped batch is gone: no retry, even once every interval has passed.
  await vi.advanceTimersByTimeAsync(60_000);
  await client.flush();
  expect(fetchMock).toHaveBeenCalledTimes(1);

  const persisted = JSON.parse(localStorage.getItem(`dp_${KEY}_outbox`) ?? '[]');
  expect(persisted).toEqual([]);

  // A dropped batch is not a dropped event: the batch after it reports nothing.
  client.track('level_started');
  await client.flush();
  const [, next] = await bodies(fetchMock);
  expect(next.events).toHaveLength(1);
  expect(next.sdk).toEqual({ name: 'web', version: expect.any(String) });
  expect(next.sdk.dropped).toBeUndefined();
});

test('outbox_survives_reinit', async () => {
  const fetchMock = stubFetch(503);
  const first = makeClient();
  first.track('level_started');
  await first.flush();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [beforeReinit] = rawBodies(fetchMock);

  const second = makeClient();
  await second.flush();

  expect(fetchMock).toHaveBeenCalledTimes(2);
  const [firstBody, secondBody] = await bodies(fetchMock);
  expect(secondBody.batch_id).toBe(firstBody.batch_id);
  expect(rawBodies(fetchMock)[1]).toEqual(beforeReinit);
  expect(secondBody.events).toHaveLength(1);
});

test('caps_queue_and_reports_dropped', async () => {
  const fetchMock = stubFetch();
  const client = makeClient({ flushAt: 150, maxQueuedEvents: 100 });

  for (let i = 0; i < 105; i++) client.track('level_started', { level: i });
  await client.flush();

  const [body] = await bodies(fetchMock);
  expect(body.events).toHaveLength(100);
  // The oldest five went, and the next batch says so.
  expect(body.events.map((event: any) => event.props.level)).toEqual(Array.from({ length: 100 }, (_, i) => i + 5));
  expect(body.sdk.dropped).toBe(5);

  // A 200 clears the counter: the batch after it reports nothing.
  client.track('level_started');
  await client.flush();
  const [, next] = await bodies(fetchMock);
  expect(next.sdk.dropped).toBeUndefined();
});

test('evicts_the_oldest_outbox_batch_before_the_newer_queued_events', async () => {
  // Offline: nothing is acknowledged, so the built batches stay in the outbox, which
  // then holds older events than the queue does.
  const fetchMock = vi.fn().mockResolvedValue({ status: 503 });
  vi.stubGlobal('fetch', fetchMock);
  const client = makeClient({ flushAt: 50, maxQueuedEvents: 102 });

  for (let i = 0; i < 100; i++) client.track('level_started', { level: i });
  await client.flush();
  const built = JSON.parse(localStorage.getItem(`dp_${KEY}_outbox`) ?? '[]');
  expect(built.map((entry: any) => entry.count)).toEqual([50, 50]);
  const [oldestId, newerId] = built.map((entry: any) => entry.batch_id);

  // Three newer events, still unbatched: past the cap the oldest batch goes first.
  client.track('level_started', { level: 100 });
  client.track('level_started', { level: 101 });
  client.track('level_started', { level: 102 });

  const outbox = JSON.parse(localStorage.getItem(`dp_${KEY}_outbox`) ?? '[]');
  expect(outbox.map((entry: any) => entry.batch_id)).toEqual([newerId]);
  expect(outbox.map((entry: any) => entry.batch_id)).not.toContain(oldestId);
  // Fifty dropped events, not the one the queue-first order would have taken.
  expect(localStorage.getItem(`dp_${KEY}_dropped`)).toBe('50');

  // The newest tracked event survived, and the next batch carries it and the count.
  await client.flush();
  const sent = await bodies(fetchMock);
  const next = sent[sent.length - 1];
  expect(next.events.map((event: any) => event.props.level)).toEqual([100, 101, 102]);
  expect(next.sdk.dropped).toBe(50);
});

test('evicts_the_oldest_queued_events_once_the_outbox_is_gone', async () => {
  const fetchMock = vi.fn().mockResolvedValue({ status: 503 });
  vi.stubGlobal('fetch', fetchMock);

  const first = makeClient({ flushAt: 150 });
  first.track('a');
  first.track('b');
  await first.flush();
  for (let i = 0; i < 100; i++) first.track('c');

  // A reload under a cap of 100: the outbox batch (two events) goes first, then the
  // oldest queued event, and the newest one stays.
  const second = makeClient({ flushAt: 150, maxQueuedEvents: 100 });
  second.track('d');

  expect(JSON.parse(localStorage.getItem(`dp_${KEY}_outbox`) ?? '[]')).toEqual([]);
  expect(JSON.parse(localStorage.getItem(`dp_${KEY}_queue`) ?? '[]').map((e: any) => e.event)).toEqual([...Array(99).fill('c'), 'd']);
  expect(localStorage.getItem(`dp_${KEY}_dropped`)).toBe('3');

  await second.flush();
  const sent = await bodies(fetchMock);
  const next = sent[sent.length - 1];
  expect(next.events.map((event: any) => event.event)).toEqual([...Array(99).fill('c'), 'd']);
  expect(next.sdk.dropped).toBe(3);
});

test('reserved properties warn and are removed from stored, registered and tracked properties', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const fetchMock = stubFetch();
  localStorage.setItem(`dp_${KEY}_super`, JSON.stringify({ $groups: 'old', tier: 3 }));
  const client = makeClient();
  expect(warn).toHaveBeenCalledTimes(1);
  client.register({ $session_start: 'x', plan: 'pro' });
  expect(warn).toHaveBeenCalledTimes(2);
  expect(JSON.parse(localStorage.getItem(`dp_${KEY}_super`)!)).toEqual({ tier: 3, plan: 'pro' });

  client.track('opened', { $utm_source: 'x'.repeat(9000), page: 2, $session_start: false });
  client.track('second', { $session_start: true });
  expect(warn).toHaveBeenCalledTimes(4);
  await client.flush();
  const [body] = await bodies(fetchMock);
  const props = body.events[0].props;
  expect(body.events[1].props).not.toHaveProperty('$session_start');
  expect(props).toMatchObject({ $session_start: true, tier: 3, plan: 'pro', page: 2 });
  expect(props).not.toHaveProperty('$groups');
  expect(props).not.toHaveProperty('$utm_source');
});

test('super_props_merged_explicit_wins', async () => {
  const fetchMock = stubFetch();
  const client = makeClient({ appVersion: '1.2.3' });
  client.register({ plan: 'pro', tier: 3 });

  client.track('level_started', { plan: 'free' });
  await client.flush();

  const [body] = await bodies(fetchMock);
  const props = body.events[0].props;
  expect(props.plan).toBe('free');
  expect(props.tier).toBe(3);
  expect(props.$platform).toBe('web');
  expect(props.$app_version).toBe('1.2.3');
  expect(typeof props.$os).toBe('string');
  expect(typeof props.$screen).toBe('string');
  expect(typeof props.$locale).toBe('string');
  expect(typeof props.$session_id).toBe('string');

  // Super properties survive a reload.
  const reloaded = makeClient();
  reloaded.track('level_started');
  await reloaded.flush();
  const [, after] = await bodies(fetchMock);
  expect(after.events[0].props.plan).toBe('pro');
});

test('session_rotates_after_30_min', async () => {
  const fetchMock = stubFetch();
  const client = makeClient();

  client.track('level_started');
  await client.flush();

  await vi.advanceTimersByTimeAsync(29 * MINUTE_MS);
  client.track('level_started');
  await client.flush();

  await vi.advanceTimersByTimeAsync(31 * MINUTE_MS);
  client.track('level_started');
  await client.flush();

  const sessions = (await bodies(fetchMock)).map((body) => body.events[0].props.$session_id);
  expect((await bodies(fetchMock)).map(body => body.events[0].props.$session_start)).toEqual([true, undefined, true]);
  expect(sessions).toHaveLength(3);
  expect(sessions[1]).toBe(sessions[0]);
  expect(sessions[2]).not.toBe(sessions[1]);
});

test('hidden_uses_sendBeacon', async () => {
  const beacon = vi.fn().mockReturnValue(true);
  vi.stubGlobal('navigator', { ...navigator, sendBeacon: beacon });
  const fetchMock = stubFetch();
  const client = makeClient();

  client.track('level_started');
  Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));

  expect(beacon).toHaveBeenCalledTimes(1);
  const [url, blob] = beacon.mock.calls[0]!;
  expect(url).toBe(`${ENDPOINT}/v1/batch?key=${KEY}`);
  expect(blob.type).toBe('text/plain');

  // `pagehide` beacons the same outbox batch again; the server dedupes by batch_id.
  window.dispatchEvent(new Event('pagehide'));
  expect(beacon).toHaveBeenCalledTimes(2);

  // jsdom's FileReader only runs on real timers.
  vi.useRealTimers();
  const beacons = JSON.parse(await blobText(blob));
  expect(beacons.events).toHaveLength(1);
  expect(beacons.events[0].event).toBe('level_started');
  const again = JSON.parse(await blobText(beacon.mock.calls[1]![1]));
  expect(again.batch_id).toBe(beacons.batch_id);

  // The outbox keeps the batch until a fetch is acknowledged.
  expect(fetchMock).not.toHaveBeenCalled();
  await client.flush();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [fetched] = await bodies(fetchMock);
  expect(fetched.batch_id).toBe(beacons.batch_id);
});

// A trailing slash is the easy mistake to make in a config file, and the URL it
// builds (`https://x//v1/batch`) 404s: the 404 maps to 'drop', so every event in
// the batch is lost. The endpoint is normalised once, so every send path agrees.
test('a_trailing_slash_on_the_endpoint_does_not_double_the_batch_path', async () => {
  const fetchMock = stubFetch();
  const client = makeClient({ endpoint: 'https://x/' });

  client.track('level_started');
  await client.flush();

  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0]![0]).toBe(`https://x/v1/batch?key=${KEY}`);
});

test('every_trailing_slash_is_stripped', async () => {
  const fetchMock = stubFetch();
  const client = makeClient({ endpoint: 'https://x//' });

  client.track('level_started');
  await client.flush();

  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0]![0]).toBe(`https://x/v1/batch?key=${KEY}`);
});

test('beacons_a_trailing_slash_endpoint_to_the_batch_path', async () => {
  const beacon = vi.fn().mockReturnValue(true);
  vi.stubGlobal('navigator', { ...navigator, sendBeacon: beacon });
  stubFetch();
  const client = makeClient({ endpoint: 'https://x/' });

  client.track('level_started');
  Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));

  expect(beacon).toHaveBeenCalledTimes(1);
  expect(beacon.mock.calls[0]![0]).toBe(`https://x/v1/batch?key=${KEY}`);
});

test('a_trailing_slash_endpoint_falls_back_to_a_fetch_at_the_batch_path', async () => {
  // No `sendBeacon` in this browser: the hidden-page flush goes through `fetch`.
  vi.stubGlobal('navigator', { ...navigator, sendBeacon: undefined });
  const fetchMock = stubFetch();
  const client = makeClient({ endpoint: 'https://x//' });

  client.track('level_started');
  window.dispatchEvent(new Event('pagehide'));
  await vi.advanceTimersByTimeAsync(0);

  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0]![0]).toBe(`https://x/v1/batch?key=${KEY}`);
});

test('refuses a relative endpoint even after opt-in', async () => {
  const fetchMock = stubFetch();
  const client = makeClient({ endpoint: '/' });
  client.optIn();
  client.track('level_started');
  await client.flush();
  expect(fetchMock).not.toHaveBeenCalled();
});

test('oversized_batch_goes_as_a_plain_fetch_and_is_acked', async () => {
  // 503 first: an oversized batch that is dropped on the way out looks identical to
  // one that is acked, since both leave an empty outbox. A refusal has to keep it.
  const fetchMock = stubFetch(503);
  const client = makeClient();

  client.track('big', oversizedProps());
  await client.flush();

  expect(fetchMock).toHaveBeenCalledTimes(1);
  // Over the browser's keepalive quota, so the request must not carry it.
  expect(fetchMock.mock.calls[0]![1].keepalive).toBeUndefined();
  const refused = JSON.parse(localStorage.getItem(`dp_${KEY}_outbox`) ?? '[]');
  expect(refused).toHaveLength(1);
  expect(refused[0].attempts).toBe(1);

  // The retry is still a plain fetch, and its 200 is what empties the outbox.
  // Jitter pinned and `flush()` settles the send: gzip runs off the event loop.
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  await vi.advanceTimersByTimeAsync(2000);
  await client.flush();
  expect(fetchMock).toHaveBeenCalledTimes(2);
  const retry = fetchMock.mock.calls[1]!;
  expect(retry[1].keepalive).toBeUndefined();
  expect(JSON.parse(localStorage.getItem(`dp_${KEY}_outbox`) ?? '[]')).toEqual([]);

  // And it was acked rather than counted as lost: a dropped batch would report.
  expect((await decode(retry[1].body)).sdk.dropped).toBeUndefined();
  expect(localStorage.getItem(`dp_${KEY}_dropped`)).toBeNull();
});

test('oversized_batch_on_hide_is_not_beaconed', async () => {
  const beacon = vi.fn().mockReturnValue(true);
  vi.stubGlobal('navigator', { ...navigator, sendBeacon: beacon });
  const fetchMock = stubFetch();
  const client = makeClient();

  client.track('big', oversizedProps());
  Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));

  // Beacon has the same cap, so an oversized batch is skipped and left for the next
  // normal send instead of being silently lost.
  expect(beacon).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
  const persisted = JSON.parse(localStorage.getItem(`dp_${KEY}_outbox`) ?? '[]');
  expect(persisted).toHaveLength(1);
  expect(persisted[0].count).toBe(1);
});

test('distinct_id_stable_across_reinit', async () => {
  const first = makeClient();
  const id = first.distinctId();
  expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  expect(localStorage.getItem(`dp_${KEY}_distinct_id`)).toBe(JSON.stringify(id));

  const second = makeClient();
  expect(second.distinctId()).toBe(id);
});

test('falls_back_to_memory_when_localStorage_throws', async () => {
  const fetchMock = stubFetch();
  vi.stubGlobal('localStorage', {
    getItem: () => {
      throw new Error('denied');
    },
    setItem: () => {
      throw new Error('denied');
    },
    removeItem: () => {
      throw new Error('denied');
    },
  });

  const client = makeClient();
  client.track('level_started');
  await client.flush();

  const [body] = await bodies(fetchMock);
  expect(body.events).toHaveLength(1);
  expect(client.distinctId()).toMatch(/^[0-9a-f-]{36}$/);
});

test('unserializable_props_never_throw', async () => {
  const fetchMock = stubFetch();
  const client = makeClient();

  const circular: Record<string, unknown> = {};
  circular.self = circular;
  expect(() => client.track('bad_prop', { circular })).not.toThrow();
  expect(() => client.track('bad_prop', { big: 1n })).not.toThrow();
  // A prop JSON cannot encode must not reach the caller as an exception.
  await expect(client.flush()).resolves.toBeUndefined();

  // The two lost events are counted, and the client goes on shipping events.
  client.track('level_started');
  await client.flush();
  const [body] = await bodies(fetchMock);
  expect(body.events).toHaveLength(1);
  expect(body.events[0].event).toBe('level_started');
  expect(body.sdk.dropped).toBe(2);
});

test('destroy_stops_an_inflight_retry', async () => {
  let inFlight!: () => void;
  let failRequest!: () => void;
  const reached = new Promise<void>((resolve) => {
    inFlight = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    failRequest = resolve;
  });
  const fetchMock = vi.fn().mockImplementation(async () => {
    inFlight();
    await gate;
    throw new Error('offline');
  });
  vi.stubGlobal('fetch', fetchMock);

  const client = makeClient();
  client.track('level_started');
  const flushing = client.flush();
  await reached;
  expect(fetchMock).toHaveBeenCalledTimes(1);

  // The tab goes away while the request is still in flight: its failure must not
  // arm a retry, or a fresh timer outlives the client.
  client.destroy();
  failRequest();
  await flushing;

  await vi.advanceTimersByTimeAsync(10_000);
  // Let anything a timer started reach the network before counting.
  await vi.advanceTimersByTimeAsync(0);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test('second init keeps the first client and interval', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  stubFetch();
  const first = makeClient({ flushIntervalMs: 1_000 });
  const flush = vi.spyOn(first, 'flush');
  first.track('level_started');
  expect(init({ key: KEY, endpoint: ENDPOINT, flushIntervalMs: 60_000 })).toBe(first);
  expect(warn).toHaveBeenCalledWith('duckpanel: init was already called; the first settings stand');
  await vi.advanceTimersByTimeAsync(1_000);
  expect(flush).toHaveBeenCalledTimes(1);
  await flush.mock.results[0]!.value;
  first.track('another');
  const beacon = vi.fn().mockReturnValue(true);
  vi.stubGlobal('navigator', { ...navigator, sendBeacon: beacon });
  window.dispatchEvent(new Event('pagehide'));
  expect(beacon).toHaveBeenCalledTimes(1);
});

test.each([[0, 1, 1000, 100], [600001, 500, 600000, 100000]])(
  'clamps delivery settings at %i', (value, batch, interval, cap) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const timer = vi.spyOn(globalThis, 'setInterval');
    const client = makeClient({ flushAt: value, flushIntervalMs: value, maxQueuedEvents: value });
    expect(client).toMatchObject({ flushAt: batch, maxQueuedEvents: cap });
    expect(timer).toHaveBeenCalledWith(expect.any(Function), interval);
    expect(warn).toHaveBeenCalledWith(`duckpanel: flush_at ${value} is out of range 1–500; using ${batch}`);
    expect(warn).toHaveBeenCalledWith(`duckpanel: flush_interval ${value} is out of range 1000–600000; using ${interval}`);
    expect(warn).toHaveBeenCalledWith(`duckpanel: max_queued_events ${value} is out of range 100–100000; using ${cap}`);
  },
);

test('trim_persists_the_trimmed_outbox', async () => {
  const fetchMock = vi.fn().mockResolvedValue({ status: 503 });
  vi.stubGlobal('fetch', fetchMock);

  const first = makeClient({ flushAt: 101 });
  for (let i = 0; i < 101; i++) first.track('a');
  await first.flush();
  expect(JSON.parse(localStorage.getItem(`dp_${KEY}_outbox`) ?? '[]')[0].count).toBe(101);

  // A reload with a smaller cap cannot hold that batch: it leaves the outbox, and
  // that eviction has to reach storage or the next reload resurrects it.
  const second = makeClient({ maxQueuedEvents: 100 });
  second.track('c');
  expect(JSON.parse(localStorage.getItem(`dp_${KEY}_outbox`) ?? '[]')).toEqual([]);
});

// ---- identity and user properties, mirroring sdk-godot/addons/duckpanel/client.gd ----

test('identify_sends_identify_with_anon_id', async () => {
  const fetchMock = stubFetch();
  const client = makeClient();
  const anon = client.distinctId();

  client.identify('alice');
  await client.flush();

  const [body] = await bodies(fetchMock);
  expect(body.events).toHaveLength(1);
  const [event] = body.events;
  expect(event.event).toBe('$identify');
  expect(event.distinct_id).toBe('alice');
  expect(event.props.$anon_distinct_id).toBe(anon);
});

test('later_events_carry_user_id', async () => {
  const fetchMock = stubFetch();
  const client = makeClient();

  client.identify('alice');
  client.track('battle_started');
  await client.flush();

  const [body] = await bodies(fetchMock);
  expect(body.events.map((event: any) => event.event)).toEqual(['$identify', 'battle_started']);
  expect(body.events[1].distinct_id).toBe('alice');
  expect(client.distinctId()).toBe('alice');
});

test('identify_survives_reload', async () => {
  const fetchMock = stubFetch();
  const first = makeClient();
  const anon = first.distinctId();
  first.identify('alice');
  await first.flush();

  // The user id is what the reload starts with, and the anonymous id is still there
  // under its own key: a later identify links the same install, not the user name.
  expect(JSON.parse(localStorage.getItem(`dp_${KEY}_distinct_id`)!)).toBe('alice');
  expect(JSON.parse(localStorage.getItem(`dp_${KEY}_anon_id`)!)).toBe(anon);

  const reloaded = makeClient();
  expect(reloaded.distinctId()).toBe('alice');

  reloaded.identify('bob');
  await reloaded.flush();
  const sent = await bodies(fetchMock);
  const last = sent[sent.length - 1]!;
  expect(last.events[last.events.length - 1].event).toBe('$identify');
  expect(last.events[last.events.length - 1].distinct_id).toBe('bob');
  expect(last.events[last.events.length - 1].props.$anon_distinct_id).toBe(anon);
});

test('same_id_twice_sends_nothing', async () => {
  const fetchMock = stubFetch();
  const client = makeClient();
  const anon = client.distinctId();

  // Identifying as the current anonymous id is no change at all.
  client.identify(anon);
  await client.flush();
  expect(fetchMock).not.toHaveBeenCalled();

  client.identify('alice');
  await client.flush();
  expect(fetchMock).toHaveBeenCalledTimes(1);

  client.identify('alice');
  await client.flush();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [body] = await bodies(fetchMock);
  expect(body.events).toHaveLength(1);
});

test('empty_id_ignored', async () => {
  const fetchMock = stubFetch();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const client = makeClient();
  const before = client.distinctId();

  client.identify('');
  await client.flush();

  expect(fetchMock).not.toHaveBeenCalled();
  expect(client.distinctId()).toBe(before);
  expect(warn).toHaveBeenCalled();
});

test('set_set_once_add_wire', async () => {
  const fetchMock = stubFetch();
  const client = makeClient();
  const anon = client.distinctId();

  client.setUserProperties({ level: 7 });
  client.setUserPropertiesOnce({ install_source: 'steam' });
  client.incrementUserProperty('level', 2);
  client.incrementUserProperty('battles_won');
  await client.flush();

  const [body] = await bodies(fetchMock);
  const wire = body.events.map((event: any) => [
    event.event,
    event.props.$set ?? event.props.$set_once ?? event.props.$add,
  ]);
  expect(wire).toEqual([
    ['$set', { level: 7 }],
    ['$set_once', { install_source: 'steam' }],
    ['$add', { level: 2 }],
    ['$add', { battles_won: 1 }],
  ]);
  // User properties say nothing about who the person is.
  expect(body.events.map((event: any) => event.distinct_id)).toEqual([anon, anon, anon, anon]);
});

test('reset_new_anon_id_clears_super_props', async () => {
  const fetchMock = stubFetch();
  const client = makeClient();
  const anon = client.distinctId();
  client.register({ plan: 'pro' });

  client.identify('alice');
  await client.flush();
  const [beforeReset] = await bodies(fetchMock);
  expect(beforeReset.events[0].props.plan).toBe('pro');

  client.reset();

  // A new install: a new distinct id, persisted, and no super properties left.
  expect(client.distinctId()).not.toBe('alice');
  expect(client.distinctId()).not.toBe(anon);
  expect(JSON.parse(localStorage.getItem(`dp_${KEY}_distinct_id`)!)).toBe(client.distinctId());
  expect(JSON.parse(localStorage.getItem(`dp_${KEY}_anon_id`)!)).toBe(client.distinctId());
  expect(JSON.parse(localStorage.getItem(`dp_${KEY}_super`)!)).toEqual({});

  client.track('battle_started');
  await client.flush();
  const sent = await bodies(fetchMock);
  const last = sent[sent.length - 1]!;
  expect(last.events[0].distinct_id).toBe(client.distinctId());
  expect(last.events[0].props.plan).toBeUndefined();
  // And a new session, not the one the identified user was in.
  expect(last.events[0].props.$session_id).not.toBe(beforeReset.events[0].props.$session_id);
});

test('queued_events_survive_reset', async () => {
  const fetchMock = stubFetch();
  const client = makeClient();
  const anon = client.distinctId();

  client.track('battle_started');
  client.reset();
  await client.flush();

  // The event still goes, under the id it happened with: reset leaves the queue alone.
  const [body] = await bodies(fetchMock);
  expect(body.events.map((event: any) => event.event)).toEqual(['battle_started']);
  expect(body.events[0].distinct_id).toBe(anon);
});

// ---- runtimes that are not a browser ----

test('constructs_without_dom_events', async () => {
  // React Native's `window` is the global object, and it has no `addEventListener`: the
  // client must not assume the page lifecycle exists (Plan 9 task 9, the RN SDK).
  const add = Object.getOwnPropertyDescriptor(window, 'addEventListener');
  const remove = Object.getOwnPropertyDescriptor(window, 'removeEventListener');
  Object.defineProperty(window, 'addEventListener', { value: undefined, configurable: true });
  Object.defineProperty(window, 'removeEventListener', { value: undefined, configurable: true });
  try {
    const fetchMock = stubFetch();
    const client = makeClient();
    client.track('level_started');
    await client.flush();
    const [body] = await bodies(fetchMock);
    expect(body.events).toHaveLength(1);
    expect(() => client.destroy()).not.toThrow();
  } finally {
    // jsdom defines these as accessors on `window` itself, where the descriptor is the
    // restore; a runtime that keeps them on the prototype has none, and `delete` is the
    // restore. Either way the test leaves the window as it found it.
    for (const [name, own] of [
      ['addEventListener', add],
      ['removeEventListener', remove],
    ] as const) {
      if (own) Object.defineProperty(window, name, own);
      else delete (window as unknown as Record<string, unknown>)[name];
    }
  }
});

test('a_wrapper_can_replace_the_auto_props', async () => {
  // The React Native SDK is this client on a phone: the browser's `$platform` / `$os` are
  // wrong there, so a wrapper supplies its own — and the caller still beats both.
  const fetchMock = stubFetch();
  const client = makeClient({ autoProps: { $platform: 'android', $os: 'android' } });

  client.track('level_started', { $platform: 'explicit' });
  await client.flush();

  const [body] = await bodies(fetchMock);
  expect(body.events[0].props).toMatchObject({ $platform: 'explicit', $os: 'android' });
});

test('a_runtime_can_name_itself', async () => {
  const fetchMock = stubFetch();
  const client = makeClient({ sdkName: 'react-native' });

  client.track('level_started');
  await client.flush();

  const [body] = await bodies(fetchMock);
  expect(body.sdk).toEqual({ name: 'react-native', version: expect.any(String) });
});

function stubNetwork(...statuses: number[]) {
  const beacon = vi.fn().mockReturnValue(true);
  vi.stubGlobal('navigator', { ...navigator, sendBeacon: beacon });
  return { fetchMock: stubFetch(...statuses), beacon };
}

test('opted_out_client_makes_no_network_request', async () => {
  const { fetchMock, beacon } = stubNetwork();
  const beforeSend = vi.fn();
  const client = makeClient({ beforeSend });
  const id = client.distinctId();
  const props = localStorage.getItem('dp_pk_test_super');
  client.optOut();
  client.track('a');
  client.identify('u1');
  client.register({ k: 1 });
  client.setUserProperties({ x: 1 });
  client.setUserPropertiesOnce({ y: 1 });
  client.incrementUserProperty('c');
  client.captureError(new Error('boom'));
  await client.flush();
  vi.advanceTimersByTime(60_000);
  Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new Event('pagehide'));
  await client.flush();

  expect(fetchMock).not.toHaveBeenCalled();
  expect(beacon).not.toHaveBeenCalled();
  expect(beforeSend).not.toHaveBeenCalled();
  expect(client.hasOptedOut()).toBe(true);
  expect(client.distinctId()).toBe(id);
  expect(localStorage.getItem('dp_pk_test_super')).toBe(props);
});

test('opt_out_drops_the_queue_and_the_outbox', async () => {
  const { fetchMock } = stubNetwork(503);
  const client = makeClient();
  client.track('before1');
  await client.flush();
  fetchMock.mockClear();
  client.track('before2');
  client.optOut();
  expect(localStorage.getItem('dp_pk_test_queue')).toBe('[]');
  expect(localStorage.getItem('dp_pk_test_outbox')).toBe('[]');
  expect(localStorage.getItem('dp_pk_test_opt')).toBe('"out"');

  client.optIn();
  client.track('after');
  await client.flush();
  vi.advanceTimersByTime(60_000);
  await client.flush();
  expect(await bodies(fetchMock)).toEqual([
    expect.objectContaining({ events: [expect.objectContaining({ event: 'after' })] }),
  ]);
});

test('the_choice_survives_a_reload', async () => {
  const { fetchMock } = stubNetwork();
  makeClient().optOut();
  const client = makeClient();
  expect(client.hasOptedOut()).toBe(true);
  client.track('a');
  await client.flush();
  expect(fetchMock).not.toHaveBeenCalled();
  client.optIn();
  expect(makeClient().hasOptedOut()).toBe(false);
});

test('opt_in_keeps_the_distinct_id', async () => {
  const { fetchMock } = stubNetwork();
  const client = makeClient();
  const id = client.distinctId();
  client.optOut();
  client.optIn();
  expect(client.distinctId()).toBe(id);
  client.track('a');
  await client.flush();
  expect((await bodies(fetchMock))[0].events[0].distinct_id).toBe(id);
});

test('opt_out_by_default_starts_opted_out', async () => {
  const { fetchMock } = stubNetwork();
  const client = makeClient({ optOutByDefault: true });
  expect(client.hasOptedOut()).toBe(true);
  client.track('a');
  await client.flush();
  expect(fetchMock).not.toHaveBeenCalled();
  client.optIn();
  client.track('b');
  await client.flush();
  expect((await bodies(fetchMock))[0].events).toEqual([expect.objectContaining({ event: 'b' })]);
});

test('a_saved_opt_in_beats_opt_out_by_default', () => {
  stubNetwork();
  const client = makeClient();
  client.optOut();
  client.optIn();
  expect(makeClient({ optOutByDefault: true }).hasOptedOut()).toBe(false);
});

function seedStaleQueue() {
  const events = [{ event: 'old', time: 1, distinct_id: 'id', props: {} }];
  const body = JSON.stringify({ batch_id: 'stale', events });
  localStorage.setItem('dp_pk_test_queue', JSON.stringify(events));
  localStorage.setItem('dp_pk_test_outbox', JSON.stringify([
    { batch_id: 'stale', body, attempts: 0, next_at: 0, count: 1 },
  ]));
  localStorage.setItem('dp_pk_test_dropped', '3');
}

test('a_default_out_start_cleans_a_stale_queue_too', async () => {
  const { fetchMock } = stubNetwork();
  seedStaleQueue();
  const client = makeClient({ optOutByDefault: true });
  await client.flush();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(localStorage.getItem('dp_pk_test_queue')).toBe('[]');
  expect(localStorage.getItem('dp_pk_test_outbox')).toBe('[]');
  expect(localStorage.getItem('dp_pk_test_dropped')).toBe('0');
  expect(localStorage.getItem('dp_pk_test_opt')).toBeNull();
});

test('a_stored_opt_out_cleans_a_stale_queue_on_load', async () => {
  const { fetchMock } = stubNetwork();
  seedStaleQueue();
  localStorage.setItem('dp_pk_test_opt', '"out"');
  const client = makeClient();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(localStorage.getItem('dp_pk_test_queue')).toBe('[]');
  expect(localStorage.getItem('dp_pk_test_outbox')).toBe('[]');
  client.optIn();
  await client.flush();
  expect(fetchMock).not.toHaveBeenCalled();
});

async function checkPendingRetry(optBackIn: boolean) {
  stubNetwork(503, 503);
  const client = makeClient();
  client.track('a');
  await client.flush();
  client.track('b');
  await client.flush();

  let finish!: (response: { status: number }) => void;
  const pending = new Promise((resolve) => { finish = resolve; });
  const retry = stubFetch().mockReturnValueOnce(pending);
  vi.advanceTimersByTime(2000);
  await vi.waitFor(() => expect(retry).toHaveBeenCalledTimes(1));
  try {
    client.optOut();
    if (optBackIn) client.optIn();
  } finally {
    finish({ status: 503 });
  }
  await client.flush();
  expect(retry).toHaveBeenCalledTimes(1);
}

test('opt_out_stops_a_send_loop_after_the_batch_on_the_wire', () => checkPendingRetry(false));

test('opt_out_then_in_during_a_send_does_not_send_the_old_batches', () => checkPendingRetry(true));

test('opting_out_and_in_clears_the_trail', () => {
  stubNetwork();
  const client = makeClient();
  client.track('secret');
  client.optOut();
  expect(client.trailSnapshot()).toEqual([]);
  client.optIn();
  expect(client.trailSnapshot()).toEqual([]);
});

test('module_helpers_reach_the_client', async () => {
  const { optOut, optIn, hasOptedOut } = await import('../src/index');
  stubNetwork();
  const client = makeClient();
  optOut();
  expect(hasOptedOut()).toBe(true);
  expect(client.hasOptedOut()).toBe(true);
  optIn();
  expect(hasOptedOut()).toBe(false);
  expect(client.hasOptedOut()).toBe(false);
});

// ── The lifetime of an event (plan 18 §4.4) ────────────────────────────────────────────────

const TTL_WARNING =
  'duckpanel: ttl must be { months, weeks, days } in whole numbers, adding up to 1 to 3650 days; ignored';

/** Every event in the first batch, with its top-level keys as sent. */
async function firstEvents(fetchMock: FetchMock): Promise<any[]> {
  const [body] = await bodies(fetchMock);
  return body.events;
}

test('no_ttl_option_sends_no_ttl_days_key', async () => {
  const fetchMock = stubFetch();
  const client = makeClient();
  client.track('level_started');
  await client.flush();

  const [event] = await firstEvents(fetchMock);
  expect(Object.keys(event)).not.toContain('ttl_days');
});

test('init_ttl_goes_on_every_event_including_dollar_events_and_errors', async () => {
  const fetchMock = stubFetch();
  const client = makeClient({ ttl: { days: 30 } });
  client.track('level_started');
  client.setUserProperties({ plan: 'pro' });
  client.identify('user-1');
  client.sendError({
    $error_type: 'TypeError',
    $error_message: 'boom',
    $frames: [],
    $trail: [],
    $handled: true,
    $fatal: false,
    $repeats: 0,
  });
  await client.flush();

  const events = await firstEvents(fetchMock);
  expect(events.map((event) => event.event)).toEqual(['level_started', '$set', '$identify', '$error']);
  for (const event of events) {
    expect(event.ttl_days).toBe(30);
    expect(event.props).not.toHaveProperty('ttl_days');
  }
});

test('a_track_ttl_goes_on_that_event_only', async () => {
  const fetchMock = stubFetch();
  const client = makeClient();
  client.track('one', {}, { ttl: { days: 7 } });
  client.track('two');
  await client.flush();

  const events = await firstEvents(fetchMock);
  expect(events[0]).toMatchObject({ event: 'one', ttl_days: 7 });
  expect(Object.keys(events[1])).not.toContain('ttl_days');
});

test('both_ttl_options_send_the_smaller_both_ways_round', async () => {
  const fetchMock = stubFetch();
  const shorterInit = makeClient({ ttl: { days: 30 } });
  shorterInit.track('per_call_shorter', {}, { ttl: { days: 7 } });
  await shorterInit.flush();
  const longerInit = makeClient({ ttl: { days: 7 } });
  longerInit.track('init_shorter', {}, { ttl: { days: 30 } });
  await longerInit.flush();

  const [first] = await bodies(fetchMock);
  expect(first.events[0]).toMatchObject({ event: 'per_call_shorter', ttl_days: 7 });
  const [, second] = await bodies(fetchMock);
  expect(second.events[0]).toMatchObject({ event: 'init_shorter', ttl_days: 7 });
});

test('invalid_ttl_warn_once_and_are_ignored_while_the_event_is_sent', async () => {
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
    const fetchMock = stubFetch();
    const client = makeClient();
    client.track('kept', {}, { ttl: bad as Ttl });
    await client.flush();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(TTL_WARNING);
    const [event] = await firstEvents(fetchMock);
    expect(event.event).toBe('kept');
    expect(Object.keys(event)).not.toContain('ttl_days');
    client.destroy();
  }
});

test('an_invalid_init_ttl_warns_once_and_leaves_every_event_without_one', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const fetchMock = stubFetch();
  const client = makeClient({ ttl: { days: 0 } });
  client.track('one');
  client.track('two');
  await client.flush();

  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith(TTL_WARNING);
  for (const event of await firstEvents(fetchMock)) {
    expect(Object.keys(event)).not.toContain('ttl_days');
  }
});

test('an_invalid_per_call_option_is_absent_so_the_init_value_stands', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const fetchMock = stubFetch();
  const client = makeClient({ ttl: { days: 30 } });
  client.track('kept', {}, { ttl: { days: 1.5 } });
  await client.flush();

  expect(warn).toHaveBeenCalledWith(TTL_WARNING);
  const [event] = await firstEvents(fetchMock);
  expect(event.ttl_days).toBe(30);
});

test('identify_and_other_dollar_events_use_the_init_value_only', async () => {
  const fetchMock = stubFetch();
  const client = makeClient({ ttl: { days: 30 } });
  client.track('$identify', {}, { ttl: { days: 1 } });
  client.track('$set', {}, { ttl: { days: 1 } });
  await client.flush();

  for (const event of await firstEvents(fetchMock)) {
    expect(event.ttl_days).toBe(30);
  }

  const fetchMock2 = stubFetch();
  const withoutInit = makeClient();
  withoutInit.track('$identify', {}, { ttl: { days: 1 } });
  withoutInit.track('$set', {}, { ttl: { days: 1 } });
  await withoutInit.flush();
  for (const event of await firstEvents(fetchMock2)) {
    expect(Object.keys(event)).not.toContain('ttl_days');
  }
});

test('a_queued_event_keeps_its_ttl_days_across_a_reload', async () => {
  const first = makeClient();
  first.track('queued', {}, { ttl: { days: 7 } });
  first.destroy();

  const fetchMock = stubFetch();
  const reloaded = makeClient();
  await reloaded.flush();

  const [event] = await firstEvents(fetchMock);
  expect(event).toMatchObject({ event: 'queued', ttl_days: 7 });
});

test('module_track_passes_ttl_through', async () => {
  const { track } = await import('../src/index');
  const fetchMock = stubFetch();
  const client = makeClient({ ttl: { days: 30 } });
  track('via_module', {}, { ttl: { days: 3 } });
  await client.flush();

  const [event] = await firstEvents(fetchMock);
  expect(event).toMatchObject({ event: 'via_module', ttl_days: 3 });
});

test('a_mixed_ttl_is_sent_as_whole_days_from_the_event_time', async () => {
  vi.setSystemTime(Date.parse('2026-01-31T10:00:00Z'));
  const fetchMock = stubFetch();
  const client = makeClient({ ttl: { months: 3 } });
  client.track('mixed', {}, { ttl: { months: 1, weeks: 1, days: 2 } });
  client.track('init_only');
  await client.flush();

  const events = await firstEvents(fetchMock);
  // 31 January + 1 month = 28 February (28 days), + 9 days = 37; the init 3 months is 89.
  expect(events[0]).toMatchObject({ event: 'mixed', ttl_days: 37 });
  expect(events[1]).toMatchObject({ event: 'init_only', ttl_days: 89 });
});

test('the body has no key; the URL does', async () => {
  const fetchMock = stubFetch();
  const client = makeClient();
  client.track('ok');
  await client.flush();
  expect(fetchMock.mock.calls[0]![0]).toBe(`${ENDPOINT}/v1/batch?key=${KEY}`);
  expect((await bodies(fetchMock))[0]).not.toHaveProperty('key');
});

test('track warns and drops only the event with invalid merged properties', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const fetchMock = stubFetch();
  const client = makeClient();
  client.track('before');
  client.track('bad', Object.fromEntries(Array.from({ length: 255 }, (_, i) => [i, i])));
  client.track('after');
  await client.flush();
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^duckpanel: .+; event dropped$/));
  expect((await bodies(fetchMock))[0].events).toMatchObject([{ event: 'before' }, { event: 'after' }]);
});

test('a stalled request aborts after 30 seconds and retries the same batch', async () => {
  vi.stubGlobal('CompressionStream', undefined);
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  const fetchMock = stubFetch().mockImplementationOnce((_, init) =>
    new Promise((_, reject) => init.signal.addEventListener('abort', reject)),
  );
  const client = makeClient();
  client.track('start');
  void client.flush();
  await vi.advanceTimersByTimeAsync(29_999);
  const signal = fetchMock.mock.calls[0]![1].signal;
  expect(signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(signal.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(1000);
  const [first, retry] = await bodies(fetchMock);
  expect(first.batch_id).toBeTruthy();
  expect(retry.batch_id).toBe(first.batch_id);
});

test('only the first batch built after 50 drops reports them', async () => {
  const fetchMock = stubFetch();
  localStorage.setItem(`dp_${KEY}_dropped`, '50');
  const client = makeClient();
  client.track('start');
  void client.flush();
  client.track('next');
  await client.flush();
  const [first, second] = await bodies(fetchMock);
  expect(first.sdk.dropped).toBe(50);
  expect(second.sdk.dropped).toBeUndefined();
});

test('timings include only performance properties and the init lifetime', async () => {
  const fetch = stubFetch();
  let now = 0;
  const client = makeClient({
    clock: () => now, ttl: { days: 3 },
    autoProps: { $browser: 'b', $screen: 's', $locale: 'l', $os: 'os', $os_version: '1' },
  });
  client.register({ plan: 'pro', $platform: 'super' });
  client.time('checkout');
  now += 1234;
  client.timeEnd('checkout', { cart: 3 });
  expect(client.trailSnapshot()).toEqual([]);
  await client.flush();
  expect((await bodies(fetch))[0].events).toEqual([expect.objectContaining({
    event: '$timing', ttl_days: 3,
    props: {
      $platform: 'web', $session_id: expect.any(String), $session_start: true, $os: 'os', $os_version: '1',
      $environment: 'development', $name: 'checkout', $duration_ms: 1234, cart: 3,
    },
  })]);
});

test('timers restart even at capacity and reject extra or missing names', async () => {
  const fetch = stubFetch();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  let now = 0;
  const client = makeClient({ clock: () => now });
  for (let i = 0; i < 100; i++) client.time(String(i));
  client.time('extra');
  expect(warn).toHaveBeenCalledTimes(1);
  client.timeEnd('extra');
  expect(warn).toHaveBeenCalledTimes(2);
  now = 20;
  client.time('0');
  expect(warn).toHaveBeenCalledTimes(3);
  now += 1.6;
  client.timeEnd('0');
  await client.flush();
  expect((await bodies(fetch))[0].events).toMatchObject([{ props: { $name: '0', $duration_ms: 2 } }]);
});

test('invalid names, excessive durations and invalid timing props drop only that timing', async () => {
  const fetch = stubFetch();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  let now = 0;
  const client = makeClient({ clock: () => now });
  for (const name of ['', 42 as unknown as string, 'a'.repeat(256)]) {
    client.time(name);
    client.timeEnd(name);
  }
  expect(warn).toHaveBeenCalledTimes(6);
  client.time('slow');
  now += 86_400_001;
  client.timeEnd('slow');
  expect(warn).toHaveBeenCalledTimes(7);
  for (const key of ['$x', '$name', '$duration_ms', 'oversized']) {
    client.time('bad');
    client.timeEnd('bad', { [key]: key === 'oversized' ? 'a'.repeat(8193) : 1 });
  }
  expect(warn).toHaveBeenCalledTimes(11);
  client.time('ok');
  client.timeEnd('ok');
  await client.flush();
  expect((await bodies(fetch))[0].events).toMatchObject([{ props: { $name: 'ok' } }]);
});

test('opt-out clears timers and silently ignores timing calls', async () => {
  const fetch = stubFetch();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const client = makeClient({ clock: () => 0 });
  client.time('before');
  client.optOut();
  client.time('');
  client.time('during');
  client.timeEnd('missing');
  expect(warn).not.toHaveBeenCalled();
  client.optIn();
  client.timeEnd('before');
  client.timeEnd('during');
  await client.flush();
  expect(fetch).not.toHaveBeenCalled();
});

test('events keep the screen known when queued', async () => {
  const fetchMock = stubFetch();
  const app = new Client({ key: KEY, endpoint: ENDPOINT });
  clients.push(app);
  app.track('a');
  app.screen('Shop');
  app.track('b');
  app.screen('Cart');
  app.track('c');
  app.identify('user');
  await app.flush();

  const [{ events }] = await bodies(fetchMock);
  expect(events.map((e: any) => e.event)).toEqual(['a', 'b', 'c', '$identify']);
  expect(events[0].props).not.toHaveProperty('$screen_name');
  expect(events.slice(1).map((e: any) => e.props.$screen_name)).toEqual(['Shop', 'Cart', 'Cart']);
});

test('screen limits count code points and invalid names leave the trail alone', () => {
  const app = new Client({ key: KEY, endpoint: ENDPOINT });
  clients.push(app);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const name = '😀'.repeat(200);
  app.screen(name + 'x');
  app.screen('');
  app.screen(42 as never);
  expect(warn).toHaveBeenCalledTimes(3);
  expect(app.currentScreen()).toBe(name);
  expect(app.trailSnapshot()).toMatchObject([{ kind: 'screen', message: name }]);
  app.onScreen = vi.fn();
  app.optOut();
  expect(app.currentScreen()).toBe(name);
  app.screen('private');
  expect(app.currentScreen()).toBe('private');
  expect(app.trailSnapshot()).toEqual([]);
  app.optIn();
  expect(app.currentScreen()).toBe('private');
  expect(app.trailSnapshot()).toEqual([]);
  expect(app.onScreen).not.toHaveBeenCalled();
});

const kinds = ['appStart', 'screenLoad', 'webVitals', 'hangs', 'frames', 'network'] as const;

test('performance switches default on and only explicit false disables a kind', () => {
  const defaults = makeClient();
  expect(kinds.filter(kind => defaults['measures'](kind))).toEqual(kinds);
  const client = makeClient({ performance: { frames: false } });
  expect(kinds.filter(kind => client['measures'](kind))).toEqual(kinds.filter(k => k !== 'frames'));
});

test.each([
  [1.5, true], [-1, false], ['x', true], [NaN, true],
] as const)('invalid performance rate %s warns and uses the corrected rate', (rate, enabled) => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const client = makeClient({ performanceSampleRate: rate });
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^duckpanel: .*performanceSampleRate/));
  expect(client['measures']('frames')).toBe(enabled);
});

test('one stored draw is compared with each new performance rate', () => {
  const draw = vi.spyOn(Math, 'random').mockReturnValue(0.6);
  const out = makeClient({ performanceSampleRate: 0.5 });
  expect(out['measures']('network')).toBe(false);
  expect(localStorage.getItem(`dp_${KEY}_sample`)).toBe('0.6');
  const inside = makeClient({ performanceSampleRate: 0.7 });
  expect(inside['measures']('network')).toBe(true);
  expect(draw).toHaveBeenCalledTimes(1);
});

test('sampling applies only to screen load, frames and network', () => {
  const out = makeClient({ performanceSampleRate: 0 });
  expect(kinds.filter(kind => out['measures'](kind))).toEqual(['appStart', 'webVitals', 'hangs']);
  const inside = makeClient({ performanceSampleRate: 1 });
  expect(kinds.filter(kind => inside['measures'](kind))).toEqual(kinds);
});

test('summaries share a minute from the first measurement', async () => {
  const fetch = stubFetch();
  let now = 0;
  const client = makeClient({ clock: () => now });
  now = 90000;
  client.recordFrame(4.4);
  client.screen('home');
  client.recordFrame(5);
  client.recordCall('users', 'get', 10, false);
  client.recordCall('users', 'GET', 10.6, true);
  client.recordCall('users', 'post', 5, true);
  now += 59999;
  client.checkDue();
  await client.flush();
  expect(fetch).not.toHaveBeenCalled();
  now++;
  client.checkDue();
  await client.flush();
  const [{ events }] = await bodies(fetch);
  expect(events).toHaveLength(4);
  for (const { props } of events) {
    expect(props).not.toHaveProperty('$session_id');
    expect(props).not.toHaveProperty('$session_start');
  }
  const zeros = Array(14).fill(0);
  expect(events).toMatchObject([
    { event: '$frame_stats', props: { $scene: 'unknown', $buckets: [1,0,...zeros] } },
    { event: '$frame_stats', props: { $scene: 'home', $buckets: [0,1,...zeros] } },
    { event: '$network_stats', props: { $endpoint: 'users', $method: 'GET', $failed: 1, $buckets: [1,1,...zeros] } },
    { event: '$network_stats', props: { $method: 'POST', $failed: 1, $buckets: [1,0,...zeros] } },
  ]);
});

test('one timeout closes capped scene and call groups', async () => {
  const fetch = stubFetch();
  const client = makeClient({ flushAt: 100, flushIntervalMs: 120000 });
  const timers = vi.getTimerCount();
  for (let i = 0; i < 11; i++) {
    client.screen(String(i));
    client.recordFrame(1);
  }
  for (let i = 0; i < 51; i++) client.recordCall(String(i), 'get', 1, true);
  expect(vi.getTimerCount()).toBe(timers + 1);
  vi.advanceTimersByTime(60000);
  await client.flush();
  const [{ events }] = await bodies(fetch);
  expect(events).toHaveLength(62);
  expect(events[10].props.$scene).toBe('other');
  expect(events[61].props).toMatchObject({ $endpoint: 'other', $method: 'OTHER', $failed: 1 });
});

test.each(['visibilitychange', 'pagehide'])('%s includes summaries in the beacon', async event => {
  stubFetch();
  const beacon = vi.fn().mockReturnValue(true);
  vi.stubGlobal('navigator', { ...navigator, sendBeacon: beacon });
  const client = makeClient();
  client.recordFrame(4);
  Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
  (event === 'pagehide' ? window : document).dispatchEvent(new Event(event));
  vi.useRealTimers();
  expect(JSON.parse(await blobText(beacon.mock.calls[0]![1])).events[0].event).toBe('$frame_stats');
});

test('invalid measurements warn without opening a window or losing valid values', async () => {
  const fetch = stubFetch();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const client = makeClient();
  const timers = vi.getTimerCount();
  client.recordFrame(-1);
  client.recordCall('users', 'GET', Infinity, false);
  expect(vi.getTimerCount()).toBe(timers);
  client.recordFrame(1);
  client.recordFrame(NaN);
  expect(warn).toHaveBeenCalledTimes(3);
  vi.advanceTimersByTime(60000);
  await client.flush();
  expect((await bodies(fetch))[0].events[0].props.$buckets).toEqual([1,...Array(15).fill(0)]);
});

test.each([{ performance: { frames: false, network: false } }, { performanceSampleRate: 0 }, { optOutByDefault: true }])(
  'inactive summaries start no timer %o', async opts => {
    const fetch = stubFetch();
    const client = makeClient(opts);
    const timers = vi.getTimerCount();
    client.recordFrame(1);
    client.recordCall('users', 'GET', 1, false);
    expect(vi.getTimerCount()).toBe(timers);
    vi.advanceTimersByTime(60000);
    await client.flush();
    expect(fetch).not.toHaveBeenCalled();
  },
);

test('opt-out and destroy discard open summaries', async () => {
  const fetch = stubFetch();
  const client = makeClient();
  client.recordFrame(1);
  client.optOut();
  client.optIn();
  vi.advanceTimersByTime(60000);
  await client.flush();
  client.recordFrame(1);
  client.destroy();
  expect(vi.getTimerCount()).toBe(0);
  expect(fetch).not.toHaveBeenCalled();
});

test('an early summary timer re-arms only for the remaining time', async () => {
  const fetch = stubFetch();
  let now = 0;
  const client = makeClient({ storage: memoryStorage(), clock: () => now, flushIntervalMs: 120000 });
  vi.advanceTimersByTime(0);
  const timers = vi.getTimerCount();
  client.recordFrame(4);
  expect(vi.getTimerCount()).toBe(timers + 1);
  now = 59990;
  vi.advanceTimersByTime(60000);
  await client.flush();
  expect(fetch).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(timers + 1);
  now = 60000;
  vi.advanceTimersByTime(10);
  expect(vi.getTimerCount()).toBe(timers);
  await client.flush();
  expect(await bodies(fetch)).toMatchObject([{ events: [{ event: '$frame_stats' }] }]);
});

test('reset and opt-out keep the screen for error reports', async () => {
  const fetch = stubFetch();
  const client = makeClient({ captureErrors: true });
  client.screen('home');
  client.reset();
  expect(client.currentScreen()).toBe('home');
  client.captureError(new Error('after reset'));
  await client.flush();
  expect(await bodies(fetch)).toMatchObject([{ events: [{ props: { $screen_name: 'home' } }] }]);
  client.optOut();
  expect(client.currentScreen()).toBe('home');
  client.screen('settings');
  client.optIn();
  client.captureError(new Error('after opt-in'));
  await client.flush();
  expect(await bodies(fetch)).toMatchObject([
    { events: [{ props: { $screen_name: 'home' } }] },
    { events: [{ props: { $screen_name: 'settings' } }] },
  ]);
});

function requests(options = {}) {
  const fetch = stubFetch();
  let now = 0;
  const client = makeClient({ endpoint: 'https://host.example/', clock: () => now, ...options });
  return {
    client,
    async stats() {
      now += MINUTE_MS;
      client.checkDue();
      await client.flush();
      return (await bodies(fetch)).flatMap(batch => batch.events.map((event: any) => event.props));
    },
  };
}

test('requests exclude ingestion and count missing answers and server errors', async () => {
  const { client, stats } = requests();
  client.recordRequest('https://host.example', 'post', 1);
  client.recordRequest('https://host.example/v1/batch?key=k', 'post', 1);
  const statuses = [undefined, 503, 404, 0];
  for (const status of statuses) client.recordRequest('https://host.example.evil/s-' + status, 'get', 2, status);
  expect(await stats()).toMatchObject(statuses.map((status, i) => ({
    $endpoint: 'host.example.evil/s-' + status, $method: 'GET', $failed: i < 2 ? 1 : 0,
  })));
});

test('networkName can drop and rename requests', async () => {
  const networkName = vi.fn().mockReturnValueOnce(null).mockReturnValueOnce('renamed');
  const { client, stats } = requests({ networkName });
  client.recordRequest('https://h/a/1', 'get', 1);
  client.recordRequest('https://h/b', 'get', 1);
  expect(networkName).toHaveBeenNthCalledWith(1, 'https://h/a/1', 'GET', 'h/a/*');
  expect(await stats()).toMatchObject([{ $endpoint: 'renamed' }]);
});

test.each([() => 42, () => '', () => { throw Error(); }])('bad networkName warns once and falls back', async networkName => {
  const { client, stats } = requests({ networkName });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  client.recordRequest('https://u:p@h/x?token=1#f', 'get', 1);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(await stats()).toMatchObject([{ $endpoint: 'h/x' }]);
});

test.each([{ performance: { network: false } }, { performanceSampleRate: 0 }, { optOutByDefault: true }])(
  'inactive network skips naming %o', async options => {
    const networkName = vi.fn();
    const { client, stats } = requests({ ...options, networkName });
    client.recordRequest('https://h/x', 'get', 1);
    expect(networkName).not.toHaveBeenCalled();
    expect(await stats()).toEqual([]);
  },
);

test.each([0, 1])('cold start includes only performance properties at sample rate %i', async rate => {
  const fetch = stubFetch();
  const autoProps = { $platform: 'linux', $os: 'linux', $os_version: '6', $device_model: 'desktop', $app_version: '1' };
  const client = makeClient({ performanceSampleRate: rate, autoProps });
  client.register({ extra: true });
  client.recordAppStart(812, 'cold');
  client.track('next');
  await client.flush();
  expect((await bodies(fetch))[0].events).toEqual([expect.objectContaining({
    event: '$app_start',
    props: { ...autoProps, $environment: 'development', $session_id: expect.any(String), $session_start: true, $duration_ms: 812, $start_kind: 'cold' },
  }), expect.objectContaining({ event: 'next' })]);
  expect((await bodies(fetch))[0].events[1].props).not.toHaveProperty('$session_start');
});

test('drops late, invalid, opted-out and disabled starts', async () => {
  const fetch = stubFetch();
  const client = makeClient();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  client.recordAppStart(60001, 'cold');
  client.recordAppStart(-1, 'cold');
  expect(warn).toHaveBeenCalledOnce();
  expect(warn).toHaveBeenCalledWith('duckpanel: invalid performance duration');
  await client.flush();
  client.optOut();
  client.recordAppStart(812, 'cold');
  client.track('next');
  client.optIn();
  await client.flush();
  const disabled = makeClient({ performance: { appStart: false } });
  disabled.recordAppStart(812, 'cold');
  await disabled.flush();
  expect(fetch).not.toHaveBeenCalled();
});

test('only the first queued event after init, reset or restart marks the session', async () => {
  const fetch = stubFetch();
  const client = makeClient();
  client.track('a');
  client.track('b');
  client.reset();
  client.track('c');
  await client.flush();
  const restarted = makeClient();
  restarted.track('d');
  await restarted.flush();
  const events = (await bodies(fetch)).flatMap(body => body.events);
  expect(events.map(e => e.props.$session_start)).toEqual([true, undefined, true, true]);
});

test.each(['invalid name', '255 properties'])('session mark survives refusal for %s', async reason => {
  const fetch = stubFetch();
  const client = makeClient();
  if (reason === 'invalid name') client.track('');
  else client.track('full', Object.fromEntries(Array.from({ length: 255 }, (_, i) => [i, i])));
  client.track('accepted');
  await client.flush();
  expect((await bodies(fetch))[0].events).toMatchObject([{ event: 'accepted', props: { $session_start: true } }]);
});

test('a previous report leaves the session mark for the current error', async () => {
  const fetch = stubFetch();
  const client = makeClient();
  client.sendError({ $session_id: 'old' }, undefined, true);
  client.sendError({});
  client.track('next');
  await client.flush();
  const [{ events }] = await bodies(fetch);
  expect(events[0].props).not.toHaveProperty('$session_start');
  expect(events[1].props.$session_start).toBe(true);
  expect(events[2].props).not.toHaveProperty('$session_start');
});

test('opting out discards the marked event without rearming the mark', async () => {
  const fetch = stubFetch();
  const client = makeClient();
  client.track('discarded');
  client.optOut();
  client.optIn();
  client.track('kept');
  await client.flush();
  const [{ events }] = await bodies(fetch);
  expect(events).toMatchObject([{ event: 'kept' }]);
  expect(events[0].props).not.toHaveProperty('$session_start');
});

test('groups follow ordinary events and current errors across restarts until reset', async () => {
  const fetchMock = stubFetch();
  const storage = memoryStorage();
  const client = makeClient({ storage });
  client.track('before');
  client.group('company', 'one', { plan: 'pro' });
  client.group('team', 'two', {});
  client.track('both');
  client.group('team', null, { ignored: true });
  await client.flush();
  const company = { company: 'one' };
  const [before, set, both] = (await bodies(fetchMock))[0].events;
  expect(before.props).not.toHaveProperty('$groups');
  expect(set).toMatchObject({ event: '$group_set', props: {
    $group_type: 'company', $group_id: 'one', $set: { plan: 'pro' }, $groups: company,
  } });
  expect(both.props.$groups).toEqual({ ...company, team: 'two' });
  const next = makeClient({ storage });
  next.optOut();
  next.group('company', 'ignored');
  next.optIn();
  next.track('after');
  next.sendError({});
  next.sendError({}, undefined, true);
  next.reset();
  next.track('reset');
  await next.flush();
  expect((await bodies(fetchMock))[1].events.map((e: any) => e.props.$groups))
    .toEqual([company, company, undefined, undefined]);
});

test('invalid groups and refused updates leave all five accounts unchanged', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const fetchMock = stubFetch();
  const client = makeClient();
  const groups = { a: '😀'.repeat(255), b: '2', c: '3', d: '4', e: '5' };
  for (const [type, id] of Object.entries(groups)) client.group(type, id);
  warn.mockClear();
  client.group('A', 'id');
  client.group('sixth', 'id');
  client.group('a', '');
  client.group('a', '😀'.repeat(256));
  client.group('a', 'bad', [] as any);
  client.group('a', 'bad', { text: 'x'.repeat(8192) });
  expect(warn).toHaveBeenCalledTimes(6);
  client.track('unchanged');
  await client.flush();
  expect((await bodies(fetchMock))[0].events).toMatchObject([{ props: { $groups: groups } }]);
});

test('web session starts read only the external host and current campaign tags', async () => {
  const fetch = stubFetch();
  const client = makeClient();
  const referrer = vi.spyOn(document, 'referrer', 'get').mockReturnValue('https://SEARCH.example:443/q?secret');
  const original = location.href;
  try {
    history.replaceState(null, '', '/?utm_source=news&utm_campaign=spring&utm_term=&x=secret');
    client.track('first');
    client.track('second');
    referrer.mockReturnValue(`https://${location.hostname.toUpperCase()}:8080/from`);
    history.replaceState(null, '', `/?utm_medium=email&utm_content=a+b&utm_term=${'🍐'.repeat(101)}`);
    vi.setSystemTime(Date.now() + 31 * MINUTE_MS);
    client.track('later');
    await client.flush();
    const events = (await bodies(fetch))[0].events;
    expect(JSON.stringify(events)).not.toMatch(/secret|landing|\/q\?/);
    expect(events.map(({ props }: { props: Record<string, unknown> }) => Object.fromEntries(Object.entries(props).filter(
      ([key]) => /^\$(session_start|referrer_host|utm_)/.test(key),
    )))).toEqual([
      { $session_start: true, $referrer_host: 'search.example', $utm_source: 'news', $utm_campaign: 'spring' },
      {},
      { $session_start: true, $utm_medium: 'email', $utm_content: 'a b', $utm_term: '🍐'.repeat(100) },
    ]);
  } finally {
    history.replaceState(null, '', original);
  }
});
