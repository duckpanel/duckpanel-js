import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as perf from '../../web/src/perf';
import { Client } from '../../web/src/client';
import { init, type InitOptions } from '../src';
import { AppState, listeners } from './mocks/react-native';
import { kvStore } from './mocks/expo-sqlite-kv-store';

let client: ReturnType<typeof init>;
let now = 0;
const frames = new Map<number, () => void>();
const events: unknown[] = [];

beforeEach(() => {
  kvStore.clear();
  AppState.currentState = 'active';
  now = 0;
  let id = 0;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.stubGlobal('requestAnimationFrame', vi.fn((fn) => { frames.set(++id, fn); return id; }));
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  vi.stubGlobal('CompressionStream', undefined);
  vi.stubGlobal('fetch', async (_: unknown, options: { body: string }) => {
    events.push(...JSON.parse(options.body).events);
    return { ok: true, status: 200 };
  });
});

function start(options: Partial<InitOptions> = {}) {
  const register = vi.spyOn(Client.prototype, 'register');
  client = init({ key: 'pk_test', endpoint: 'https://dp.test', ...options });
  return register.mock.contexts[0] as Client;
}

afterEach(() => {
  client.destroy();
  frames.clear();
  events.length = 0;
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function frame() {
  const callbacks = [...frames.values()];
  frames.clear();
  callbacks.forEach(fn => fn());
}

it('times Cart through the task after the next frame', async () => {
  start();
  client.screen('Cart');
  frame();
  now = 32;
  vi.advanceTimersByTime(0);
  await client.flush();
  expect(events).toMatchObject([{ event: '$screen_load', props: { $screen_name: 'Cart', $duration_ms: 32 } }]);
});

it('replaces a screen even after its frame was requested', async () => {
  start();
  client.screen('Cart');
  now = 12;
  client.screen('Pay');
  now = 30;
  frame();
  vi.advanceTimersByTime(0);
  await client.flush();
  expect(events).toMatchObject([{ event: '$screen_load', props: { $screen_name: 'Pay', $duration_ms: 18 } }]);
});

it('drops pending and background screens and times only the return', async () => {
  start();
  AppState.emit('inactive');
  AppState.emit('active');
  expect(frames.size).toBe(0);
  client.screen('Cart');
  AppState.emit('background');
  client.screen('Hidden');
  expect(frames.size).toBe(0);
  now = 90000;
  AppState.emit('active');
  now += 20;
  frame();
  vi.advanceTimersByTime(0);
  await client.flush();
  expect(events).toMatchObject([{ event: '$app_start', props: { $start_kind: 'warm', $duration_ms: 20 } }]);
});

it('ends and flushes summaries on background', async () => {
  const core = start();
  core.recordCall('/cart', 'GET', 12, false);
  core.recordFrame(16);
  const flush = vi.spyOn(core, 'flush');
  AppState.emit('background');
  expect(flush).toHaveBeenCalledOnce();
  await flush.mock.results[0]!.value;
  expect(events).toMatchObject([{ event: '$frame_stats' }, { event: '$network_stats' }]);
});

it.each([{ performance: { screenLoad: false, appStart: false } },
  { performanceSampleRate: 0, performance: { appStart: false } }])('skips disabled measurements %j', options => {
  const core = start(options);
  expect(core.onScreen).toBeUndefined();
  client.screen('Cart');
  const flush = vi.spyOn(core, 'flush');
  AppState.emit('background');
  AppState.emit('active');
  expect(flush).toHaveBeenCalledOnce();
  expect(requestAnimationFrame).not.toHaveBeenCalled();
});

it('isolates recording failures', () => {
  const core = start();
  const fail = () => { throw Error('record'); };
  vi.spyOn(core, 'recordScreenLoad').mockImplementation(fail);
  vi.spyOn(core, 'recordAppStart').mockImplementation(fail);
  AppState.emit('background');
  AppState.emit('active');
  client.screen('Cart');
  frame();
  vi.advanceTimersByTime(0);
  expect(core.recordScreenLoad).toHaveBeenCalledOnce();
  expect(core.recordAppStart).toHaveBeenCalledOnce();
});

it('records nothing when opted out', async () => {
  start();
  client.optOut();
  client.screen('Cart');
  AppState.emit('background');
  AppState.emit('active');
  frame();
  vi.advanceTimersByTime(0);
  await client.flush();
  expect(events).toEqual([]);
});

it.each([true, false])('removes hooks on destroy (frame fired %s)', fired => {
  const core = start();
  client.screen('Cart');
  expect(frames.size).toBe(1);
  if (fired) frame();
  client.destroy();
  expect(listeners.size).toBe(0);
  expect(core.onScreen).toBeUndefined();
  expect(frames.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

function tick(late: number) {
  now += 100 + late;
  vi.advanceTimersByTime(100);
}

it('reports JS lateness on the current screen', async () => {
  start();
  client.screen('Cart');
  tick(800);
  await client.flush();
  expect(events).toMatchObject([{ event: '$hang', props: { $duration_ms: 800, $screen_name: 'Cart' } }]);
});

it.each([[499, undefined], [800, 1000]] as const)('ignores %i ms below threshold %s', async (late, hangThresholdMs) => {
  start({ hangThresholdMs });
  tick(late);
  await client.flush();
  expect(events).toEqual([]);
});

it('stops in background and rebases on the first tick back', () => {
  const record = vi.spyOn(start(), 'recordHang');
  const running = vi.getTimerCount();
  AppState.emit('background');
  expect(vi.getTimerCount()).toBe(running - 1);
  now += 90000;
  AppState.emit('active');
  tick(90000);
  expect(record).not.toHaveBeenCalled();
  tick(800);
  expect(record).toHaveBeenCalledWith(800);
});

it('checks the development debugger session at each late tick', async () => {
  vi.stubGlobal('__DEV__', true);
  const observer = { hasActiveSession: false };
  vi.stubGlobal('__DEBUGGER_SESSION_OBSERVER__', observer);
  start();
  observer.hasActiveSession = true;
  tick(800);
  await client.flush();
  expect(events).toEqual([]);
  observer.hasActiveSession = false;
  tick(800);
  await client.flush();
  expect(events).toMatchObject([{ event: '$hang', props: { $duration_ms: 800 } }]);
});

it('installs no heartbeat when hangs are disabled', () => {
  const intervals = vi.spyOn(globalThis, 'setInterval');
  start({ performance: { hangs: false } });
  expect(intervals).not.toHaveBeenCalledWith(expect.any(Function), 100);
});

it('isolates hang recording failures and clears timers on destroy', () => {
  const record = vi.spyOn(start(), 'recordHang').mockImplementation(() => { throw Error('record'); });
  expect(() => tick(800)).not.toThrow();
  expect(record).toHaveBeenCalledOnce();
  client.destroy();
  expect(vi.getTimerCount()).toBe(0);
});

class FakeXHR extends EventTarget {
  status = 200;
  open(_method: string, _url: string) {}
  send() { this.dispatchEvent(new Event('loadend')); }
}

function request(url: string) {
  const xhr = new FakeXHR();
  xhr.open('GET', url);
  xhr.send();
}

const api = 'https://api.test/items/1';
const once = [1, ...Array(15).fill(0)];

function network(overXHR: boolean) {
  vi.stubGlobal('XMLHttpRequest', FakeXHR);
  const transport = fetch;
  const response = new Response(null, { status: 503 });
  const error = Error('offline');
  const underlying = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.body) return transport(input, init);
    const url = input instanceof Request ? input.url : String(input);
    if (overXHR) request(url);
    if (url.endsWith('/fail')) throw error;
    return response;
  });
  vi.stubGlobal('fetch', underlying);
  return { response, error, underlying };
}

async function summaries() {
  AppState.emit('background');
  await client.flush();
  return events;
}

it.each([true, false])('counts fetch and direct XHR once each (fetch over XHR: %s)', async overXHR => {
  const { response, error, underlying } = network(overXHR);
  const { open, send } = FakeXHR.prototype;
  start();
  const input = new Request(api, { method: 'PUT' });
  expect(await fetch(input)).toBe(response);
  expect(underlying).toHaveBeenCalledWith(input, undefined);
  await expect(fetch(new URL('https://api.test/fail'), { method: 'post' })).rejects.toBe(error);
  request('https://api.test/direct');
  await fetch('https://dp.test/v1/batch');
  await fetch('/relative');
  request('/relative');
  expect(await summaries()).toMatchObject([
    { event: '$network_stats', props: { $endpoint: 'api.test/items/*', $method: 'PUT', $failed: 1, $buckets: once } },
    { event: '$network_stats', props: { $method: 'POST', $failed: 1, $buckets: once } },
    { event: '$network_stats', props: { $endpoint: 'api.test/direct', $failed: 0, $buckets: once } },
  ]);
  client.destroy();
  expect(fetch).toBe(underlying);
  expect(FakeXHR.prototype.open).toBe(open);
  expect(FakeXHR.prototype.send).toBe(send);
});

it.each([true, false])('counts once with fetch installed first (fetch over XHR: %s)', async overXHR => {
  network(overXHR);
  const install = perf.measureXHR;
  let finish!: () => void;
  vi.spyOn(perf, 'measureXHR').mockImplementation((core, skip) => {
    let stop: () => void;
    finish = () => { stop = install(core, skip); };
    return () => stop();
  });
  start();
  const pending = fetch(api);
  finish();
  await pending;
  const next = fetch(api);
  request(api);
  await next;
  expect(await summaries()).toMatchObject([{ props: { $buckets: [3, ...once.slice(1)] } }]);
});

it.each([{ performance: { network: false } }, { performanceSampleRate: 0 }])('skips network timing %j', async options => {
  network(true);
  const { open, send } = FakeXHR.prototype;
  const record = vi.spyOn(start(options), 'recordRequest');
  expect(FakeXHR.prototype.open).toBe(open);
  expect(FakeXHR.prototype.send).toBe(send);
  await fetch(api);
  expect(record).not.toHaveBeenCalled();
  expect(await summaries()).toEqual([]);
});

it('isolates recording errors from fetch results', async () => {
  const { response, error } = network(false);
  const record = vi.spyOn(start(), 'recordRequest').mockImplementation(() => { throw Error('record'); });
  expect(await fetch(api)).toBe(response);
  await expect(fetch(api + '/fail')).rejects.toBe(error);
  expect(record).toHaveBeenCalledTimes(2);
});

it('counts calls finishing in the background in a new summary window', async () => {
  network(false);
  start();
  await fetch(api);
  const pending = fetch(api);
  AppState.emit('background');
  await pending;
  const next = fetch(api);
  request(api);
  await next;
  AppState.emit('active');
  expect(await summaries()).toMatchObject([
    { event: '$network_stats', props: { $buckets: once, $failed: 1 } },
    { event: '$network_stats', props: { $buckets: [3, ...once.slice(1)], $failed: 2 } },
  ]);
});
