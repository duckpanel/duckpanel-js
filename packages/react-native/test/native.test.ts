import { addCrumb } from '../src/capture';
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
    hangThresholdMs: 750, hangErrorMs: 2000, sampled: false, screenshots: false, frustration: true,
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

it('deletes the native crash records on opt-out, never on destroy', () => {
  const native = { start: vi.fn(), stop: vi.fn(), clearHang: vi.fn(), clearRecords: vi.fn() };
  install(() => native);
  const client = init(options);
  client.optOut();
  expect(native.clearRecords).toHaveBeenCalledOnce();
  client.optIn();
  client.destroy();
  expect(native.clearRecords).toHaveBeenCalledOnce();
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
  const client = init({ ...options, frustration: false });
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
  init({ ...options, frustration: false, performance: { hangs: false, frames: false, appStart: false } });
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
    addListener: vi.fn((_name: string, listener: typeof receive) => { if (_name === 'start') receive = listener; return { remove: vi.fn() }; }),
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
  const client = init({ key: 'test_key', frustration: false, performanceSampleRate: rate,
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

const hangFrames = [{ kind: 'native', addr: '0x1a2b', module: 0, in_app: true }];
const hangModules = [{ name: 'Fixture', base: '0x1000', debug_id: 'c0ffee00-0000-4000-8000-000000000001', arch: 'arm64' }];
const savedHang = JSON.stringify({ $frames: hangFrames, $modules: hangModules });

function hangNative(saved: string | null = null) {
  const remove = vi.fn();
  let receive: ((event: unknown) => void) | undefined;
  const calls: string[] = [];
  const native = {
    addListener: vi.fn((name: string, listener: (event: unknown) => void) => {
      if (name !== 'hang') return { remove: vi.fn() };
      receive = listener;
      return { remove };
    }),
    start: vi.fn(() => { calls.push('start'); }),
    stop: vi.fn(),
    savedHang: vi.fn(() => { calls.push('savedHang'); return saved; }),
    clearHang: vi.fn(() => { calls.push('clearHang'); }),
  };
  install(() => native);
  return { native, remove, calls, emit: (event: unknown) => receive?.(event) };
}

const hangOptions = { key: 'test_key', performance: { appStart: false, frames: false } };

/** The `$error` events stored in the queue or in an outbox batch's body. */
function errors(): { event: string; time: number; props: Record<string, unknown> }[] {
  return kvStore.dump().split('\n').flatMap(value => {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }).flatMap(e => typeof e?.body === 'string' ? JSON.parse(e.body).events : [e])
    .filter(e => e?.event === '$error');
}

it('records the native hang number and sends the recovered UI-thread hang as a non-fatal error', () => {
  const { native, emit } = hangNative();
  const hang = vi.spyOn(Client.prototype, 'recordHang');
  const client = init({ ...hangOptions, beforeSend: report => ({ ...report, seen: true }) });
  expect(native.addListener).toHaveBeenCalledWith('hang', expect.any(Function));
  client.screen('Feed');
  emit(null);
  emit({ ms: 'slow' });
  emit({ ms: 600 });
  emit({ ms: 2600, error: savedHang });
  emit({ ms: 2600, error: '{not json' });
  emit({ ms: 2600, error: JSON.stringify({ $frames: [] }) });
  expect(hang.mock.calls).toEqual([[600], [2600], [2600], [2600]]);
  hang.mockRestore();
  const sent = errors();
  expect(sent).toHaveLength(1);
  const props = sent[0]!.props;
  expect(props).toMatchObject({
    $error_type: 'Hang', $mechanism: 'hang', $handled: false, $fatal: false,
    $frames: hangFrames, $modules: hangModules, $screen_name: 'Feed', seen: true,
  });
  expect(props.$error_message).toBe('Main thread blocked for at least 2000 ms');
  expect(props).not.toHaveProperty('$debug_id');
  expect(native.clearHang).not.toHaveBeenCalled();
});

it('sends a hang saved by a killed run as fatal at the next start, then clears it', () => {
  const { native, calls } = hangNative(savedHang);
  init(hangOptions);
  expect(calls).toEqual(['savedHang', 'start', 'clearHang']);
  const sent = errors();
  expect(sent).toHaveLength(1);
  expect(sent[0]!.props).toMatchObject({
    $error_type: 'Hang', $mechanism: 'hang', $handled: false, $fatal: true, $frames: hangFrames, $modules: hangModules,
  });
  expect(native.start).toHaveBeenCalledWith(expect.objectContaining({ hangs: true, hangErrorMs: 2000 }));
});

it('with hangs off tells native, listens to nothing and drops a saved hang', () => {
  const { native, calls } = hangNative(savedHang);
  init({ ...hangOptions, performance: { ...hangOptions.performance, hangs: false } });
  expect(native.start).toHaveBeenCalledWith(expect.objectContaining({ hangs: false }));
  expect(native.addListener).not.toHaveBeenCalledWith('hang', expect.any(Function));
  expect(calls).toEqual(['savedHang', 'start', 'clearHang']);
  expect(errors()).toHaveLength(0);
});

it('detaches the hang listener on opt-out and destroy, and reattaches on opt-in', () => {
  const { native, remove, emit } = hangNative();
  const client = init(hangOptions);
  client.optOut();
  expect(remove).toHaveBeenCalledOnce();
  expect(native.stop).toHaveBeenCalledOnce();
  client.optIn();
  expect(native.addListener.mock.calls.filter(([name]) => name === 'hang')).toHaveLength(2);
  client.destroy();
  expect(remove).toHaveBeenCalledTimes(2);
  emit({ ms: 2600, error: savedHang });
  expect(errors()).toHaveLength(0);
});

it.each([
  ['defaults to 2000 ms', {}, 2000],
  ['defaults to the hang threshold above 2000 ms', { hangThresholdMs: 3000 }, 3000],
  ['passes hangErrorMs through', { hangErrorMs: 3500 }, 3500],
  ['raises hangErrorMs to the hang threshold', { hangThresholdMs: 1000, hangErrorMs: 600 }, 1000],
] as const)('hangErrorMs %s', (_, opts, expected) => {
  const native = { start: vi.fn(), stop: vi.fn() };
  install(() => native);
  init({ ...options, ...opts });
  expect(native.start).toHaveBeenCalledWith(expect.objectContaining({ hangErrorMs: expected }));
});

it('falls back to 2000 ms with one warning when hangErrorMs is not a number', () => {
  const native = { start: vi.fn(), stop: vi.fn() };
  install(() => native);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  init({ ...options, hangErrorMs: '3500' as unknown as number });
  expect(native.start).toHaveBeenCalledWith(expect.objectContaining({ hangErrorMs: 2000 }));
  expect(warn.mock.calls).toStrictEqual([['duckpanel: hangErrorMs must be a finite number, using 2000']]);
  warn.mockRestore();
});

it.each([
  ['saved', 123456789],
  ['future', Number.MAX_SAFE_INTEGER],
  ['missing', undefined],
  ['non-finite', -Infinity],
] as const)('uses the record time or falls back to now (%s)', (_, time) => {
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    install(() => ({ start: () => [{ id: 'a', time, fields: { $error_type: 'ANR' } }], clearRecord: vi.fn() }));
    init(options);
    expect(errors()[0]?.time).toBe(time === 123456789 ? time : now);
  } finally {
    vi.restoreAllMocks();
  }
});

it('queues launch records with only saved context before acknowledging them', () => {
  const previous = { $groups: { company: 'a' }, $environment: 'production', $release: 'old', $app_version: '1', $session_id: 'old-session', $screen_name: 'Cart',
    $trail: [{ kind: 'event', t: 1, message: 'checkout' }] };
  const fields = { $error_type: 'ANR', $mechanism: 'anr', $frames: [] };
  const clearRecord = vi.fn();
  install(() => ({
    start() {
      addCrumb({ kind: 'custom', t: Date.now(), message: 'new launch' });
      return [{ id: 'a', fields: { ...fields, ...previous } }, { id: 'b', fields: { ...fields, $error_type: 'Exit' } }];
    },
    clearRecord,
  }));
  const seen = vi.fn(report => report);
  init({ environment: 'development', ...options, release: 'new', appVersion: '2', beforeSend: seen });
  expect(seen).toHaveBeenCalledWith(expect.objectContaining(previous));
  expect(errors()[0]?.props).toMatchObject({ ...previous, $fatal: true, $handled: false });
  const missing = errors()[1]!.props;
  expect(missing.$trail).toEqual([]);
  for (const key of Object.keys(previous).slice(0, -1)) expect(missing).not.toHaveProperty(key);
  expect(clearRecord.mock.calls).toEqual([['a'], ['b']]);
});

it('retains rejected records and bounds throttled context to the newest crumbs', () => {
  vi.useFakeTimers();
  try {
    const setContext = vi.fn();
    const clearRecord = vi.fn();
    install(() => ({ start: () => [{ id: 'a', fields: { $error_type: 'ANR' } }], setContext, clearRecord }));
    const client = init({ environment: 'development', ...options, beforeSend: () => null, release: 'old', appVersion: '1' });
    client.group('company', '猫'.repeat(255));
    client.screen('Cart');
    for (let i = 0; i < 25; i++) client.track('step' + i, { text: '猫'.repeat(500) });
    vi.advanceTimersByTime(1000);
    expect(setContext.mock.calls.length).toBeLessThan(5);
    const json = setContext.mock.calls.at(-1)![0];
    expect(Buffer.byteLength(json)).toBeLessThanOrEqual(12288);
    const context = JSON.parse(json);
    expect(context).toMatchObject({ $environment: 'development', $release: 'old', $app_version: '1', $session_id: expect.any(String), $screen_name: 'Cart' });
    expect(context.$groups).toEqual({ company: '猫'.repeat(255) });
    expect(context.$trail.at(-1).message).toBe('step24');
    expect(clearRecord).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it('omits the environment for a saved hang from an older build', () => {
  hangNative(savedHang);
  const storage = expoStorage();
  storage.set('duckpanel.hang.' + hangOptions.key, JSON.stringify({ $release: 'previous' }));
  init({ ...hangOptions, storage, updateId: 'new', environment: 'staging' });
  const [hang] = errors();
  expect(hang!.props.$release).toBe('previous');
  expect(hang!.props).not.toHaveProperty('$environment');
  expect(hang!.props).not.toHaveProperty('$update_id');
});

it('recovers a killed watchdog with the prior session, version, screen and trail', () => {
  hangNative();
  const first = init({ environment: 'production', ...hangOptions, release: 'previous', updateId: 'old', appVersion: '1' });
  first.screen('Account');
  first.group('company', 'a');
  first.destroy();
  const { native } = hangNative(savedHang);
  native.savedHang.mockImplementation(() => {
    addCrumb({ kind: 'custom', t: Date.now(), message: 'new launch' });
    return JSON.stringify({ ...JSON.parse(savedHang), time: 123456789 });
  });
  const next = init({ environment: 'development', ...hangOptions, release: 'current', appVersion: '2' });
  next.captureError(new Error('current'));
  const [old, currentError] = errors();
  expect(old!.time).toBe(123456789);
  expect(old!.props).toMatchObject({
    $groups: { company: 'a' }, $environment: 'production', $release: 'previous', $update_id: 'old', $app_version: '1', $session_id: expect.any(String), $screen_name: 'Account',
    $trail: [expect.objectContaining({ message: 'Account' })],
  });
  expect(currentError!.props.$environment).toBe('development');
  expect(old!.props.$session_id).not.toEqual(currentError!.props.$session_id);
});

it('keeps the native record when synchronous queue storage fails', () => {
  const clearRecord = vi.fn();
  install(() => ({ start: () => [{ id: 'a', fields: { $error_type: 'ANR' } }], clearRecord }));
  init({ ...options, storage: { ...expoStorage(), set() { throw new Error('full'); } } });
  expect(clearRecord).not.toHaveBeenCalled();
});

it('drops an oversized screen before spending the remaining crash context budget on crumbs', () => {
  const screen = vi.spyOn(Client.prototype, 'currentScreen').mockReturnValue('猫'.repeat(5000));
  try {
    const setContext = vi.fn();
    install(() => ({ start: vi.fn(), setContext }));
    const client = init({ environment: 'production', ...options, release: 'stable', appVersion: '3' });
    client.track('checkout');
    const json = setContext.mock.calls.at(-1)![0];
    expect(Buffer.byteLength(json)).toBeLessThanOrEqual(12288);
    expect(JSON.parse(json)).toEqual({
      $environment: 'production', $release: 'stable', $app_version: '3', $session_id: expect.any(String),
      $trail: [expect.objectContaining({ message: 'checkout' })],
    });
  } finally { screen.mockRestore(); }
});

it('builds and sends nothing once native says an uncaught crash started', async () => {
  const urls: string[] = [];
  vi.stubGlobal('CompressionStream', undefined);
  vi.stubGlobal('fetch', async (url: string) => {
    urls.push(String(url));
    return { ok: true, status: 200 };
  });
  let crashed = false;
  install(() => ({ start: vi.fn(), stop: vi.fn(), crashed: () => crashed }));
  const client = init({ ...options, endpoint: 'https://dp.test' });
  client.track('before_crash');
  await client.flush();
  const before = urls.length;
  expect(before).toBeGreaterThan(0);
  crashed = true;
  client.track('after_crash');
  await client.flush();
  // A request the SDK makes by any other path (a retry, the next outbox entry, an upload) is refused too.
  await expect(globalThis.fetch('https://dp.test/v1/batch')).rejects.toThrow();
  await globalThis.fetch('https://app.test/api');
  vi.unstubAllGlobals();
  expect(urls.slice(before)).toStrictEqual(['https://app.test/api']);
  // The event stays queued on disk for the next launch; no batch was built from it.
  expect(kvStore.get('dp_test_key_outbox')).toBe('[]');
  expect(kvStore.get('dp_test_key_queue')).toContain('after_crash');
});

it.each(['anr', 'oom', 'exit', 'signal', 'exception'])('prefers a %s record to a saved hang', mechanism => {
  const clearHang = vi.fn();
  install(() => ({
    savedHang: () => savedHang, clearHang, clearRecord: vi.fn(),
    start: () => [{ id: '42', fields: { $mechanism: mechanism, $error_type: 'Crash' } }],
  }));
  init(hangOptions);
  expect(errors().map(e => e.props.$mechanism)).toEqual([mechanism]);
  expect(clearHang).toHaveBeenCalledOnce();
});

it('marks a JS fatal natively once its report is saved, and sends nothing after it started', async () => {
  const urls: string[] = [];
  vi.stubGlobal('CompressionStream', undefined);
  vi.stubGlobal('fetch', async (url: string) => {
    urls.push(String(url));
    return { ok: true, status: 200 };
  });
  let handler: (error: unknown, isFatal?: boolean) => void = () => {};
  const order: string[] = [];
  const platform = vi.fn(() => { order.push('platform'); });
  handler = platform;
  vi.stubGlobal('ErrorUtils', { getGlobalHandler: () => handler, setGlobalHandler: (next: typeof handler) => { handler = next; } });
  const markFatal = vi.fn(() => {
    order.push('mark');
    expect(kvStore.get('dp_test_key_queue')).toContain('js fatal');
  });
  install(() => ({ start: vi.fn(), stop: vi.fn(), crashed: () => false, markFatal }));
  const client = init({ ...options, endpoint: 'https://dp.test', flushIntervalMs: 60_000 });
  await client.flush();
  const before = urls.length;
  handler(new Error('js handled'), false);
  expect(markFatal).not.toHaveBeenCalled();
  handler(new Error('js fatal'), true);
  expect(order).toStrictEqual(['platform', 'mark', 'platform']);
  client.track('after_crash');
  await client.flush();
  vi.unstubAllGlobals();
  // The handled report may have gone before the crash; nothing after it did. The fatal report waits for the next launch.
  expect(errors().map(e => e.props.$error_message)).toContain('js fatal');
  expect(kvStore.get('dp_test_key_queue')).toContain('after_crash');
  expect(urls.length - before).toBeLessThanOrEqual(1);
});

it('sets the crash flag for a JS fatal whose report is dropped, without marking the run', async () => {
  let handler: (error: unknown, isFatal?: boolean) => void = () => {};
  vi.stubGlobal('ErrorUtils', { getGlobalHandler: () => handler, setGlobalHandler: (next: typeof handler) => { handler = next; } });
  const fetch = vi.fn(async () => ({ ok: true, status: 200 }));
  vi.stubGlobal('fetch', fetch);
  const markFatal = vi.fn();
  install(() => ({ start: vi.fn(), stop: vi.fn(), markFatal }));
  const client = init({ ...options, endpoint: 'https://dp.test', beforeSend: () => null });
  handler(new Error('js fatal'), true);
  client.track('after_crash');
  await client.flush();
  vi.unstubAllGlobals();
  expect(markFatal).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('reports native taps as rage only while opted in, even without performance sampling', () => {
  vi.useFakeTimers();
  try {
    const tap = { x: 20, y: 30, width: 100, height: 100, target: 'Button#pay' };
    let receive: ((event: typeof tap) => void) | undefined;
    install(() => ({
      start: vi.fn(), stop: vi.fn(),
      addListener(name: string, listener: typeof receive) {
        if (name === 'tap') receive = listener;
        return { remove() { if (name === 'tap') receive = undefined; } };
      },
    }));
    const client = init({ ...options, performanceSampleRate: 0, optOutByDefault: true });
    expect(receive).toBeUndefined();
    client.optIn();
    expect(receive).toBeTypeOf('function');
    receive!(tap);
    vi.advanceTimersByTime(1100);
    expect(kvStore.dump()).not.toContain('$frustration');
    for (let i = 0; i < 3; i++) receive!(tap);
    client.optOut();
    expect(receive).toBeUndefined();
    client.optIn();
    vi.advanceTimersByTime(1100);
    expect(kvStore.dump()).not.toContain('$frustration');
    for (let i = 0; i < 5; i++) receive!(tap);
    vi.advanceTimersByTime(1100);
    expect(kvStore.dump().match(/\$frustration/g)).toHaveLength(1);
    expect(kvStore.dump()).toContain('"$kind":"rage_click"');
    expect(kvStore.dump()).toContain('"$target":"Button#pay"');
    expect(kvStore.dump()).toContain('"$count":5');
    client.destroy();
    expect(receive).toBeUndefined();
  } finally { vi.useRealTimers(); }
});

it('disables both native tap observation and the listener', () => {
  const native = { start: vi.fn(), stop: vi.fn(), addListener: vi.fn() };
  install(() => native);
  init({ ...options, frustration: false });
  expect(native.start).toHaveBeenCalledWith(expect.objectContaining({ frustration: false }));
  expect(native.addListener).not.toHaveBeenCalledWith('tap', expect.any(Function));
});
