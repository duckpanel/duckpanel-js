import { afterEach, beforeEach, expect, it, vi } from 'vitest';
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
