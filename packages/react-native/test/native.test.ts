import { Client } from '../../web/src/client';
import { AppState } from './mocks/react-native';
import { afterEach, expect, it, vi } from 'vitest';
import { expoStorage } from '../src/storage';
import { current } from '../src/current';
import { init } from '../src/index';
import { kvStore } from './mocks/expo-sqlite-kv-store';
import { installModules, restoreModules } from './mocks/modules';

const options = { key: 'test_key', performance: { hangs: false, frames: false } };

function install(requireOptionalNativeModule: (name: string) => unknown) {
  installModules({ 'expo-modules-core': { requireOptionalNativeModule } });
}

afterEach(() => {
  current.client?.destroy();
  restoreModules();
  kvStore.clear();
});

it('starts DuckpanelNative once per opted-in period and stops on destroy', () => {
  const native = { start: vi.fn(), stop: vi.fn() };
  const lookup = vi.fn(() => native);
  install(lookup);
  const client = init({
    ...options,
    beforeSend: () => null,
    storage: expoStorage(),
    performanceSampleRate: 0,
    hangThresholdMs: 750,
  });
  const payload = {
    captureErrors: true, appStart: true, frames: false, hangs: false,
    hangThresholdMs: 750, hangErrorMs: 2000, sampled: false,
  };
  expect(lookup).toHaveBeenCalledWith('DuckpanelNative');
  expect(native.start.mock.calls).toStrictEqual([[payload]]);
  client.optOut();
  expect(native.stop).toHaveBeenCalledOnce();
  client.optIn();
  expect(native.start).toHaveBeenCalledTimes(2);
  expect(native.start).toHaveBeenLastCalledWith(payload);
  client.destroy();
  expect(native.stop).toHaveBeenCalledTimes(2);
});

it('waits for consent and ignores a destroyed client', () => {
  const native = { start: vi.fn(), stop: vi.fn() };
  install(() => native);
  const client = init({ ...options, optOutByDefault: true });
  expect(native.start).not.toHaveBeenCalled();
  client.optIn();
  client.optIn();
  client.destroy();
  client.optIn();
  expect(native.start).toHaveBeenCalledOnce();
});

function fail(): never { throw new Error('native failure'); }

it.each([
  ['absent', (): null => null],
  ['lookup throws', fail],
  ['hooks throw', () => ({ start: fail, stop: fail })],
] as const)('keeps JS working when native is unavailable (%s)', (_, lookup) => {
  install(lookup);
  const client = init(options);
  client.optOut();
  client.optIn();
  client.track('still working');
  expect(kvStore.dump()).toContain('still working');
  client.destroy();
});

it('queues one app start per native event and detaches between consent periods', () => {
  const remove = vi.fn();
  const addListener = vi.fn((_name: string, _receive: (event: { ms: number; kind: string }) => void) => ({ remove }));
  install(() => ({ start: vi.fn(), stop: vi.fn(), addListener }));
  const client = init(options);
  expect(addListener).toHaveBeenCalledWith('start', expect.any(Function));
  addListener.mock.calls[0]![1]({ ms: 321, kind: 'cold' });
  expect(kvStore.dump().match(/\$app_start/g)).toHaveLength(1);
  expect(kvStore.dump()).toContain('"$duration_ms":321');
  expect(kvStore.dump()).toContain('"$start_kind":"cold"');
  client.optOut();
  expect(remove).toHaveBeenCalledOnce();
  client.optIn();
  expect(addListener).toHaveBeenCalledTimes(2);
  addListener.mock.calls[1]![1]({ ms: 24, kind: 'warm' });
  expect(kvStore.dump()).toContain('"$start_kind":"warm"');
  client.destroy();
  expect(remove).toHaveBeenCalledTimes(2);
});

it('disables native start measurement and subscription together', () => {
  const native = { start: vi.fn(), stop: vi.fn(), addListener: vi.fn() };
  install(() => native);
  init({ ...options, performance: { hangs: false, frames: false, appStart: false } });
  expect(native.start).toHaveBeenCalledWith(expect.objectContaining({ appStart: false }));
  expect(native.addListener).not.toHaveBeenCalled();
  expect(kvStore.dump()).not.toContain('$app_start');
});

it('sends the cold start native buffered since launch once, when start() delivers it', async () => {
  const sent: { event: string; props: Record<string, unknown> }[] = [];
  vi.stubGlobal('CompressionStream', undefined);
  vi.stubGlobal('fetch', async (_: unknown, request: { body: string }) => {
    sent.push(...JSON.parse(request.body).events);
    return { ok: true, status: 200 };
  });
  let receive: ((event: { ms: number; kind: string }) => void) | undefined;
  const native = {
    addListener: vi.fn((_name: string, listener: typeof receive) => { receive = listener; return { remove: vi.fn() }; }),
    // Native measured the cold start at launch and emits it as soon as JS starts measuring.
    start: vi.fn(() => receive?.({ ms: 812, kind: 'cold' })),
    stop: vi.fn(),
  };
  install(() => native);
  const client = init({ ...options, endpoint: 'https://dp.test' });
  await client.flush();
  vi.unstubAllGlobals();
  const starts = sent.filter(e => e.event === '$app_start');
  expect(starts.map(e => [e.props.$start_kind, e.props.$duration_ms])).toStrictEqual([['cold', 812]]);
});

it.each([0, 1])('subscribes to frame batches only when sampled (rate %i)', rate => {
  const remove = vi.fn();
  const addListener = vi.fn((_name: string, _receive: (event: unknown) => void) => ({ remove }));
  const native = { start: vi.fn(), stop: vi.fn(), addListener };
  install(() => native);
  const client = init({ key: 'test_key', performanceSampleRate: rate,
    performance: { appStart: false, hangs: false, frames: true } });
  expect(native.start).toHaveBeenCalledWith(expect.objectContaining({ frames: !!rate }));
  if (!rate) {
    expect(addListener).not.toHaveBeenCalled();
    return;
  }
  expect(addListener).toHaveBeenCalledWith('frames', expect.any(Function));
  const receive = addListener.mock.calls[0]![1];
  const record = vi.spyOn(Client.prototype, 'recordFrame');
  client.screen('Cart');
  receive(null);
  receive({ durations: '16' });
  receive({ durations: [16.1, '20', -1, NaN, 720] });
  expect(record.mock.calls).toEqual([[16.1], [720]]);
  record.mockRestore();
  const flush = vi.spyOn(Client.prototype, 'flush').mockResolvedValue(undefined);
  AppState.emit('background');
  flush.mockRestore();
  AppState.emit('active');
  expect(kvStore.dump().match(/\$frame_stats/g)).toHaveLength(1);
  expect(kvStore.dump()).toContain('"$scene":"Cart"');
  client.optOut();
  expect(remove).toHaveBeenCalledOnce();
  client.optIn();
  expect(addListener).toHaveBeenCalledTimes(2);
  client.destroy();
  expect(remove).toHaveBeenCalledTimes(2);
});
