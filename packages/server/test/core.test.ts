import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { gunzipSync } from 'node:zlib';
import { ServerClient } from '../src/index';

const options = { endpoint: 'http://localhost/api/' };
const post = vi.fn<typeof fetch>();
function batch(index = 0) {
  const body = post.mock.calls[index]![1]!.body;
  return JSON.parse(typeof body === 'string' ? body : gunzipSync(Buffer.from(body as ArrayBuffer)).toString());
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', post.mockReset().mockResolvedValue(new Response()));
  vi.stubGlobal('CompressionStream', undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('captureError uses the explicit ID, then the context ID, then $server', async () => {
  const client = new ServerClient('k', options);
  const handle = client.context('bound');
  client.captureError(new Error('anonymous'));
  client.captureError(new Error('direct'), { distinctId: 'direct' });
  handle.captureError(new Error('scoped'));
  handle.captureError(new Error('override'), { distinctId: 'other' });
  for (const target of [client, handle]) {
    target.captureError('bad', { distinctId: '' });
    target.captureError('bad', { distinctId: 4 as never });
  }
  await client.flush();
  expect(console.warn).toHaveBeenCalledTimes(4);
  const events = batch().events;
  expect(events.map((e: any) => e.distinct_id)).toEqual(['$server', 'direct', 'bound', 'other']);
  expect(events[0].props).toMatchObject({ $mechanism: 'exception', $handled: true, $trail: [], $environment: 'production' });
  for (const e of events) expect(e.props.$frames[0].file).toContain('core.test.ts');
  expect(events[0].props.$frames[0].line).not.toBe(events[1].props.$frames[0].line);
});

test('track refuses reserved event names', async () => {
  const client = new ServerClient('k', options);
  client.track('a', '$error');
  expect(console.warn).toHaveBeenCalledWith('duckpanel: use captureError for $error');
  for (const name of ['$timing', '$app_start', '$screen_load', '$web_vitals', '$hang', '$frame_stats', '$network_stats']) {
    client.track('a', name);
    expect(console.warn).toHaveBeenLastCalledWith(expect.stringContaining(name));
  }
  client.track('a', 'valid');
  await client.flush();
  expect(console.warn).toHaveBeenCalledTimes(8);
  expect(batch().events).toMatchObject([{ event: 'valid' }]);
});

test('scopes, overrides, merged limits, TTL and user updates', async () => {
  const c = new ServerClient('a b', { ...options, defaultProps: { key: 0 }, ttl: { days: 3 } });
  const a = c.context('a', { key: 1 });
  c.track('', 'bad');
  c.track('a', '$error');
  c.track('a', 'wide', Object.fromEntries(Array.from({ length: 253 }, (_, i) => [i, i])));
  a.track('x', { key: 2 }, { distinctId: 'b', time: 42, ttl: { days: 1 } });
  a.increment('count');
  c.setOnce('c', { p: 1 });
  c.setUserProperties('d', { p: 2 });
  await c.flush();
  expect(post.mock.calls[0]![0]).toBe('http://localhost/api/v1/batch?key=a%20b');
  expect(batch().events).toMatchObject([
    { distinct_id: 'b', time: 42, ttl_days: 1, props: { key: 2, $runtime: 'unknown', $platform: 'server' } },
    { distinct_id: 'a', ttl_days: 3, props: { key: 1, $add: { count: 1 } } },
    { distinct_id: 'c', props: { key: 0, $set_once: { p: 1 } } },
    { distinct_id: 'd', props: { $set: { p: 2 } } },
  ]);
});

test('hook precedes sliding limit and suppressed repeats carry forward', async () => {
  let n = 0;
  const c = new ServerClient('k', { ...options, beforeSend: r => ++n === 1 ? null : { ...r, $error_message: 'same' } });
  for (let i = 0; i < 8; i++) c.captureError(String(i));
  vi.setSystemTime(Date.now() + 60001);
  c.captureError('again');
  await c.flush();
  expect(batch().events).toHaveLength(6);
  expect(batch().events[5].props.$repeats).toBe(2);
});

test('gzip retries reuse the exact bytes', async () => {
  vi.unstubAllGlobals();
  vi.stubGlobal('fetch', post.mockResolvedValueOnce(new Response(null, { status: 429 })));
  const c = new ServerClient('k', options);
  c.track('a', 'x');
  await c.flush();
  expect(post.mock.calls[0]![1]!.body).toBeInstanceOf(ArrayBuffer);
  expect(batch().events[0].event).toBe('x');
  await vi.advanceTimersByTimeAsync(799);
  expect(post).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(402);
  await c.flush();
  expect(post.mock.calls[1]![1]!.body).toEqual(post.mock.calls[0]![1]!.body);
});

test('interval flush reports oldest eviction once', async () => {
  const c = new ServerClient('k', { ...options, flushAt: 200, maxQueuedEvents: 100 });
  for (let i = 0; i <= 100; i++) c.track('a', String(i));
  await vi.advanceTimersByTimeAsync(10000);
  expect(batch().events[0].event).toBe('1');
  expect(batch().sdk.dropped).toBe(1);
  c.track('a', 'next');
  await c.flush();
  expect(batch(1).sdk.dropped).toBeUndefined();
});

test('one in flight, request timeout and bounded shutdown', async () => {
  post.mockImplementation((_, init) => new Promise((_, reject) => init!.signal!.addEventListener('abort', () => reject())));
  const c = new ServerClient('k', { ...options, flushAt: 1, requestTimeoutMs: 100, shutdownTimeoutMs: 50 });
  c.track('a', 'one');
  c.track('a', 'two');
  await vi.advanceTimersByTimeAsync(99);
  expect(post).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(post).toHaveBeenCalledTimes(2);
  const result = c.shutdown();
  await vi.advanceTimersByTimeAsync(50);
  expect(await result).toEqual({ undelivered: 2 });
  expect(vi.getTimerCount()).toBe(0);
  c.track('b', 'ignored');
  expect(console.warn).toHaveBeenCalledTimes(2);
});

test.each(['node', 'deno', 'bun', 'workerd'])('package condition selects %s', runtime => {
  const script = `
    import { ServerClient } from '@duckpanel/server';
    globalThis.CompressionStream = undefined;
    globalThis.fetch = async (_, init) => {
      console.log(JSON.stringify(JSON.parse(init.body).events[0].props));
      return new Response();
    };
    const c = new ServerClient('k', { endpoint: 'http://localhost/api' });
    c.track('a', 'x');
    await c.shutdown();
  `;
  const props = JSON.parse(execFileSync(process.execPath, [
    '--conditions=' + runtime, '--input-type=module', '-e', script,
  ], { encoding: 'utf8' }));
  expect(props.$runtime).toBe(runtime);
  if (runtime === 'node') expect(props.$runtime_version).toBe(process.versions.node);
});

test('reports remain bounded after edits and omit oversized defaults', async () => {
  const c = new ServerClient('k', {
    ...options,
    defaultProps: { huge: 'x'.repeat(65536) },
    beforeSend: r => ({ ...r, $frames: [{ file: '界'.repeat(500) }], $trail: [1] }),
  });
  c.captureError(new Error('界'.repeat(3000)));
  await c.flush();
  const { props } = batch().events[0];
  expect(props.huge).toBeUndefined();
  expect(props.$trail).toEqual([]);
  expect(Buffer.byteLength(props.$frames[0].file)).toBeLessThanOrEqual(1024);
  expect(Buffer.byteLength(props.$error_message)).toBeLessThanOrEqual(8192);
});

test('evict a built batch before queued events, then drain on shutdown', async () => {
  const c = new ServerClient('k', { ...options, flushAt: 50, maxQueuedEvents: 100 });
  for (let i = 0; i < 101; i++) c.track('a', String(i));
  expect(await c.shutdown()).toEqual({ undelivered: 0 });
  expect(batch().events[0].event).toBe('50');
  expect(batch(1).sdk.dropped).toBe(50);
  expect(vi.getTimerCount()).toBe(0);
});

test('invalid JSON shapes never poison the next event', async () => {
  const c = new ServerClient('k', options);
  c.track('a', 'bad', { toJSON: () => [] });
  c.track('a', 'bad', { big: 1n });
  c.track('a', 'ok');
  await c.flush();
  expect(batch().events).toMatchObject([{ event: 'ok' }]);
});

test('early calls and duplicate initialization warn and keep the first configuration', async () => {
  const c = new ServerClient();
  c.track('a', 'early');
  c.init('first', options);
  c.init('second', options);
  c.track('a', 'ready');
  await c.flush();
  expect(console.warn).toHaveBeenCalledTimes(2);
  expect(post.mock.calls[0]![0]).toBe('http://localhost/api/v1/batch?key=first');
  expect(batch().events).toMatchObject([{ event: 'ready' }]);
});

test('a refused server endpoint leaves init available and discards early events', async () => {
  const client = new ServerClient('k', { endpoint: 'https://localhost/?key=x' });
  expect(console.warn).toHaveBeenCalledWith('duckpanel: invalid endpoint; expected an http(s) base URL without query or fragment');
  client.track('id', 'ignored');
  await client.flush();
  expect(post).not.toHaveBeenCalled();
  client.init('k', options);
  client.track('id', 'accepted');
  await client.flush();
  expect(post).toHaveBeenCalledTimes(1);
  expect(batch().events).toMatchObject([{ event: 'accepted' }]);
  await client.shutdown();
});
