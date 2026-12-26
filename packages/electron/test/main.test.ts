import { hasSubscribers } from 'node:diagnostics_channel';
import { createServer, get, request } from 'node:http';
import { spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { runInThisContext } from 'node:vm';
import { Worker } from 'node:worker_threads';
import { onTestFinished, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { send } from '../../web/src/transport';
import { vitalsChannel } from '../src/bridge';
import { exposeDuckpanel } from '../src/preload';
import { init, routeName } from '../src/main';

vi.mock('electron', () => ({
  get app() { return app; },
  get ipcMain() { return ipcMain; },
  contextBridge: { exposeInMainWorld: (key: string, value: typeof api) => { expect(key).toBe('duckpanel'); api = value; } },
  ipcRenderer: { send: (channel: string, payload: unknown) => ipcMain.emit(channel, {}, structuredClone(payload)),
    invoke: async (channel: string, payload: unknown) => handlers.get(channel)!({}, structuredClone(payload)) },
  screen: { getPrimaryDisplay: () => ({ size: { width: 800, height: 600 } }) },
}));
vi.mock('../../web/src/transport', () => ({ send: vi.fn(async () => 'ok') }));

let dir: string;
let ready: boolean;
const preventDefault = vi.fn();
const app = Object.assign(new EventEmitter(), {
  getVersion: () => '1.2.3',
  getPath: () => dir,
  getLocale: () => 'en_GB',
  isReady: () => ready,
  quit: vi.fn((): void => { app.emit('before-quit', { preventDefault }); }),
});
const options = { key: 'pk_test', endpoint: 'http://localhost/ingest' };
const batches = () => vi.mocked(send).mock.calls.map(call => JSON.parse(call[2]));
let client: ReturnType<typeof init>;
beforeEach(() => {
  dir = mkdtempSync('.client-');
  ready = false;
  vi.clearAllMocks();
});
afterEach(() => {
  client?.destroy();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

it.each([['darwin', 'macos'], ['win32', 'windows'], ['linux', 'linux']] as const)(
  'identifies the first batch as electron on %s', async (platform, os) => {
    const original = process.platform;
    Object.defineProperty(process, 'platform', { value: platform });
    try {
      client = init(options);
      client.track('started');
      ready = true;
      client.track('ready');
      await client.flush();
      const [batch] = batches();
      expect(batch.sdk.name).toBe('electron');
      expect(batch.events[0].props).toMatchObject({ $platform: os, $os: os, $app_version: '1.2.3' });
      expect(batch.events[0].props.$locale).toBe('en-GB');
      expect(batch.events[0].props).not.toHaveProperty('$screen');
      expect(batch.events[1].props).toMatchObject({ $screen: '800x600', $locale: 'en-GB' });
    } finally {
      Object.defineProperty(process, 'platform', { value: original });
    }
  },
);

it.each([false, true])('flushes once and resumes quit (hung = %s)', async hung => {
  vi.useFakeTimers();
  client = init(options);
  const flush = vi.spyOn(client, 'flush');
  if (hung) flush.mockReturnValue(new Promise(() => {}));
  app.emit('before-quit', { preventDefault });
  await vi.advanceTimersByTimeAsync(hung ? 2999 : 0);
  if (hung) {
    expect(app.quit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
  }
  expect(app.quit).toHaveBeenCalledTimes(1);
  expect(preventDefault).toHaveBeenCalledTimes(1);
  expect(flush).toHaveBeenCalledTimes(1);
});

it.each(['kill', 'crash'])('recovers once after %s', async mode => {
  const child = spawnSync(process.execPath, ['-e', `
    const id = require.resolve('electron');
    require.cache[id] = { exports: { ipcMain: { handle() {}, on() {} }, app: {
      getPath: () => ${JSON.stringify(dir)}, getVersion: () => '1', isReady: () => false, once() {}, on() {}
    } } };
    const client = require('./dist/main.cjs').init(${JSON.stringify(options)});
    function crashSite() { throw new Error('unexpected failure'); }
    if ('${mode}' === 'crash') crashSite();
    client.track('saved');
    process.kill(process.pid, 'SIGKILL');
  `], { timeout: 5000, encoding: 'utf8' });
  if (mode === 'kill') expect(child.signal, child.stderr).toBe('SIGKILL');
  else {
    expect(child.status).toBe(1);
    expect(child.stderr).toContain('Error: unexpected failure');
  }
  client = init(options);
  await client.flush();
  client.destroy();
  client = init(options);
  await client.flush();
  const events = batches().flatMap(batch => batch.events);
  expect(events).toHaveLength(1);
  if (mode === 'kill') expect(events[0].event).toBe('saved');
  else {
    expect(events[0].event).toBe('$error');
    expect(events[0].props).toMatchObject({ $fatal: true, $handled: false });
    expect(events[0].props.$frames[0].function).toContain('crashSite');
  }
});

it('keeps the manual call site and explicit version', async () => {
  client = init({ ...options, appVersion: '2' });
  function manualSite() { client.captureError(new Error('caught')); }
  manualSite();
  await client.flush();
  const props = batches()[0].events[0].props;
  expect(props.$app_version).toBe('2');
  expect(props.$frames[0].function).toContain('manualSite');
});

const handlers = new Map<string, Function>();
const ipcMain = Object.assign(new EventEmitter(), {
  handle(channel: string, handler: Function) {
    expect(handlers.has(channel)).toBe(false);
    handlers.set(channel, handler);
  },
  removeHandler: (channel: string) => handlers.delete(channel),
});
let api: Record<string, (...args: unknown[]) => unknown>;

function bridge() {
  client = init(options);
  const target = new EventTarget();
  vi.stubGlobal('window', target);
  exposeDuckpanel();
  return target;
}

it.each([undefined, false])('handles renderer clicks and activity with frustration=%s', async frustration => {
  vi.useFakeTimers();
  client = init({ ...options, frustration });
  const invoke = handlers.get('duckpanel:call')!;
  const click = { x: 20, y: 10, width: 200, height: 100, target: 'button#pay', dead: true };
  invoke({}, { method: 'click', args: [{ ...click, target: 'button#cancel' }] });
  invoke({}, { method: 'activity', args: [] });
  await vi.advanceTimersByTimeAsync(1100);
  invoke({}, { method: 'click', args: [click] });
  await vi.advanceTimersByTimeAsync(1100);
  await client.flush();
  const events = batches().flatMap(batch => batch.events).filter(e => e.event === '$frustration');
  expect(events).toMatchObject(frustration === false ? [] : [
    { props: { $kind: 'dead_click', $target: 'button#pay' } },
  ]);
});

it('ignores malformed renderer clicks', async () => {
  vi.useFakeTimers();
  client = init(options);
  const invoke = handlers.get('duckpanel:call')!;
  const click = { x: 20, y: 10, width: 200, height: 100, target: 'button#pay', dead: true };
  for (const bad of [
    null, 'click', { ...click, x: NaN }, { ...click, width: Infinity }, { ...click, target: '' },
    { ...click, target: 7 }, { ...click, target: 'x'.repeat(121) }, { ...click, dead: 'yes' },
  ]) {
    invoke({}, { method: 'click', args: [bad] });
    await vi.advanceTimersByTimeAsync(6000);
  }
  await client.flush();
  expect(batches().flatMap(batch => batch.events).filter(e => e.event === '$frustration')).toEqual([]);
});

it('forwards the public methods and returns main process answers', async () => {
  bridge();
  const props = { color: 'blue' };
  const calls = {
    recordRequest: [options.endpoint, 'GET', 10, 200],
    screen: ['Cart'], time: ['load'], timeEnd: ['load'],
    track: ['open', props], identify: ['42'], group: ['team', '42', props], register: [props], setUserProperties: [props],
    setUserPropertiesOnce: [props], incrementUserProperty: ['opens', 2], reset: [],
    optIn: [], optOut: [], captureError: [new TypeError('oops'), props],
  };
  expect(Object.keys(api).sort()).toEqual([...Object.keys(calls), 'flush', 'hasOptedOut', 'measuring', 'routeName'].sort());
  await expect(api.measuring!()).resolves.not.toHaveProperty('frames');
  await expect(api.measuring!()).resolves.toMatchObject({ network: true });
  for (const [key, args] of Object.entries(calls)) {
    const spy = vi.spyOn(client, key as keyof typeof calls).mockImplementation(() => {});
    await api[key]!(...args);
    if (key === 'captureError') {
      expect(spy).toHaveBeenCalledWith(expect.any(Error), props);
      expect(spy.mock.calls[0]![0]).toMatchObject({ name: 'TypeError', message: 'oops', stack: (args[0] as Error).stack });
    } else {
      expect(spy).toHaveBeenCalledWith(...args);
    }
  }
  vi.spyOn(client, 'hasOptedOut').mockReturnValue(true);
  await expect(api.hasOptedOut!()).resolves.toBe(true);
  const flush = vi.spyOn(client, 'flush').mockResolvedValue();
  await expect(api.flush!()).resolves.toBeUndefined();
  expect(flush).toHaveBeenCalledOnce();
});

it('ignores private methods and warns once', () => {
  bridge();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const spy = vi.spyOn(client, 'sendError');
  for (let i = 0; i < 2; i++) handlers.get('duckpanel:call')!({}, { method: 'sendError', args: [{}] });
  expect(spy).not.toHaveBeenCalled();
  expect(warn).toHaveBeenCalledOnce();
});

it('drops uncloneable calls and warns once', async () => {
  bridge();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const spy = vi.spyOn(client, 'track');
  for (let i = 0; i < 2; i++) await api.track!('bad', { fn() {} });
  expect(spy).not.toHaveBeenCalled();
  expect(warn).toHaveBeenCalledOnce();
  expect(warn).toHaveBeenCalledWith('duckpanel: a value could not be sent to the main process');
});

it.each(['error', 'unhandledrejection'])('reports renderer %s with its original frames', async type => {
  const target = bridge();
  const error = new TypeError('broken');
  error.stack = 'TypeError: broken\n    at render (/view.js:12:3)\n    at open (/app.js:4:5)';
  target.dispatchEvent(Object.assign(new Event(type), { [type === 'error' ? 'error' : 'reason']: error }));
  await api.flush!();
  const events = batches().flatMap(batch => batch.events);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ event: '$error', props: {
    $error_type: 'TypeError', $error_message: 'broken', $handled: false, $fatal: false,
    $frames: [{ function: 'render', line: 12, column: 2 }, { function: 'open', line: 4 }],
  } });
});

it('records renderer timings and screen names on errors', async () => {
  bridge();
  api.screen!('Cart');
  api.time!('load');
  api.timeEnd!('load');
  api.captureError!(new Error('failed'));
  await api.flush!();
  const events = batches().flatMap(batch => batch.events);
  expect(events).toContainEqual(expect.objectContaining({
    event: '$timing', props: expect.objectContaining({ $name: 'load' }),
  }));
  expect(events).toContainEqual(expect.objectContaining({
    event: '$error', props: expect.objectContaining({ $screen_name: 'Cart', $handled: true }),
  }));
});

it('normalizes routes synchronously in the renderer and main process', () => {
  bridge();
  const path = '/orders/77?x=1';
  expect(api.routeName!(path)).toBe('/orders/*');
  expect(routeName(path)).toBe('/orders/*');
});

it('keeps display props on events and out of event crumbs', async () => {
  client = init(options);
  ready = true;
  client.track('x', { index: 2 });
  client.captureError(new Error('oops'));
  await client.flush();
  const [event, error] = batches().flatMap(batch => batch.events);
  expect(event.event).toBe('x');
  expect(event.props).toMatchObject({ $locale: 'en-GB', $screen: '800x600' });
  expect(error.props).toMatchObject({ $locale: 'en-GB', $screen: '800x600' });
  const crumb = error.props.$trail.find((entry: { kind: string }) => entry.kind === 'event');
  expect(crumb.data).toEqual({ index: 2 });
});

it.each([true, false])('observes only the first buffered paint when appStart is %s', async appStart => {
  const observe = vi.fn();
  const disconnect = vi.fn();
  let paint!: () => void;
  vi.stubGlobal('PerformanceObserver', class {
    constructor(callback: Function) {
      paint = () => callback({ getEntries: () => [{ startTime: 12 }, { startTime: 25 }] });
    }
    observe = observe;
    disconnect = disconnect;
  });
  client = init({ ...options, performance: { appStart } });
  vi.stubGlobal('window', new EventTarget());
  const original = handlers.get('duckpanel:call')!;
  const handler = vi.fn((...args: unknown[]) => original(...args));
  handlers.set('duckpanel:call', handler);
  exposeDuckpanel();
  await new Promise(resolve => setImmediate(resolve));
  if (!appStart) {
    expect(observe).not.toHaveBeenCalled();
    return;
  }
  expect(observe).toHaveBeenCalledWith({ type: 'paint', buffered: true });
  handler.mockClear();
  paint();
  paint();
  expect(disconnect).toHaveBeenCalledOnce();
  expect(handler).toHaveBeenCalledOnce();
  expect(handler).toHaveBeenCalledWith({}, { method: 'appStarted', args: [performance.timeOrigin + 12] });
});

it.each([[1000, true], [null, true], [1000, false]] as const)(
  'records one launch with creation time %s and appStart %s', async (created, appStart) => {
    vi.resetModules();
    const { init } = await import('../src/main');
    vi.stubGlobal('process', Object.assign(Object.create(process), { getCreationTime: () => created }));
    vi.stubGlobal('__DUCKPANEL_RELEASE__', 'built');
    client = init({ ...options, environment: 'staging', performance: { appStart } });
    for (const wall of [1812, 2000]) handlers.get('duckpanel:call')!({}, { method: 'appStarted', args: [wall] });
    await client.flush();
    if (created && appStart) {
      expect(batches()[0].events).toEqual([expect.objectContaining({
        event: '$app_start', props: expect.objectContaining({ $duration_ms: 812, $environment: 'staging', $release: 'built', $start_kind: 'cold' }),
      })]);
    } else expect(send).not.toHaveBeenCalled();
  },
);

it('ends the network summary before flushing on quit', async () => {
  vi.useFakeTimers();
  client = init(options);
  client.recordCall('/orders', 'GET', 42, false);
  app.emit('before-quit', { preventDefault });
  await vi.advanceTimersByTimeAsync(0);
  expect(batches()[0].events[0].event).toBe('$network_stats');
});

it.each(['missing main handler', 'throwing observer'])('still exposes duckpanel with a %s', async failure => {
  vi.stubGlobal('window', new EventTarget());
  const observe = vi.fn(() => { throw new Error('paint unsupported'); });
  vi.stubGlobal('PerformanceObserver', class { observe = observe; });
  if (failure === 'throwing observer') client = init(options);
  else expect(handlers.has('duckpanel:call')).toBe(false);

  api = {};
  expect(exposeDuckpanel).not.toThrow();
  await new Promise(resolve => setImmediate(resolve));
  expect(api.track).toBeTypeOf('function');
  expect(observe).toHaveBeenCalledTimes(failure === 'throwing observer' ? 1 : 0);
});

it('records only one cold start across destroy and reinitialization', async () => {
  vi.resetModules();
  const { init } = await import('../src/main');
  vi.stubGlobal('process', Object.assign(Object.create(process), { getCreationTime: () => 1000 }));
  client = init(options);
  handlers.get('duckpanel:call')!({}, { method: 'appStarted', args: [1812] });
  await client.flush();
  expect(batches()[0].events[0].event).toBe('$app_start');
  client.destroy();

  client = init(options);
  handlers.get('duckpanel:call')!({}, { method: 'appStarted', args: [2000] });
  await client.flush();
  expect(send).toHaveBeenCalledOnce();
});

async function renderer(enabled = true, measuring?: Promise<object>) {
  vi.useFakeTimers();
  const emit: Record<string, (entry: object) => void> = {};
  const disconnect = vi.fn();
  const constructed = vi.fn();
  vi.stubGlobal('PerformanceObserver', class {
    static supportedEntryTypes = ['longtask', 'paint', 'largest-contentful-paint', 'layout-shift'];
    constructor(private callback: PerformanceObserverCallback) { constructed(); }
    observe({ type }: PerformanceObserverInit) {
      emit[type!] = entry => Reflect.apply(this.callback, this, [{ getEntries: () => [entry] }]);
    }
    disconnect = disconnect;
  });
  const frame = vi.fn();
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
  vi.stubGlobal('location', { pathname: '/item/42' });
  client = init({ ...options, frustration: enabled, performance: {
    appStart: false, hangs: enabled, webVitals: enabled, screenLoad: enabled,
  } });
  vi.stubGlobal('requestAnimationFrame', frame);
  const listen = vi.spyOn(window, 'addEventListener');
  if (measuring) {
    const handler = handlers.get('duckpanel:call')!;
    handlers.set('duckpanel:call', (event: unknown, payload: { method: string }) =>
      payload.method === 'measuring' ? measuring : handler(event, payload));
  }
  exposeDuckpanel();
  await Promise.resolve();
  return { emit, frame, disconnect, constructed, listen };
}

it('records renderer long tasks and the first screen frame', async () => {
  const { emit, frame } = await renderer();
  emit.longtask!({ duration: 800 });
  const forward = vi.spyOn(client, 'screen');
  api.screen!('Home');
  expect(frame).toHaveBeenCalledBefore(forward);
  frame.mock.calls[0]![0]();
  await vi.advanceTimersByTimeAsync(1);
  await client.flush();
  expect(batches()[0].events).toMatchObject([
    { event: '$hang', props: { $duration_ms: 800 } },
    { event: '$screen_load', props: { $screen_name: 'Home' } },
  ]);
});

it('keeps measuring through a cached pagehide and sends vitals only once', async () => {
  const { emit, disconnect } = await renderer();
  emit.paint!({ name: 'first-contentful-paint', startTime: 12 });
  window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }));
  await client.flush();
  expect(send).toHaveBeenCalledTimes(1);
  expect(disconnect).not.toHaveBeenCalled();
  window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: false }));
  await client.flush();
  expect(disconnect).toHaveBeenCalledTimes(4);
  expect(send).toHaveBeenCalledTimes(1);
});

it('sends latest vitals once for the first route and disconnects on pagehide', async () => {
  const { emit, disconnect } = await renderer();
  emit.paint!({ name: 'first-contentful-paint', startTime: 12.6 });
  location.pathname = '/next';
  emit['largest-contentful-paint']!({ startTime: 20 });
  emit['largest-contentful-paint']!({ startTime: 32.3 });
  emit['layout-shift']!({ startTime: 40, value: 0.1236 });
  Object.assign(document, { visibilityState: 'hidden' });
  document.dispatchEvent(new Event('visibilitychange'));
  await client.flush();
  const events = batches()[0].events;
  expect(events).toMatchObject([{ event: '$web_vitals', props: {
    $page: '/item/*', $fcp_ms: 13, $lcp_ms: 32, $cls_milli: 124,
  } }]);
  expect(events[0].props).not.toHaveProperty('$inp_ms');
  expect(events[0].props).not.toHaveProperty('$ttfb_ms');
  document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new Event('pagehide'));
  await client.flush();
  expect(send).toHaveBeenCalledTimes(1);
  expect(disconnect).toHaveBeenCalledTimes(4);
  client.destroy();
  expect(ipcMain.eventNames()).toEqual([]);
});

it.each([
  ['file:///Users/x/app/index.html', '/index.html'],
  ['file:///Users/x/app/', '/'],
  ['file:///C:/Users/x/app/index.html', '/index.html'],
  ['file:///Users/x/app/my%20page.html', '/my%20page.html'],
  ['file:///Users/x/app/index.html#/users/42', '/index.html'],
])('sends only the file name for vitals from %s', async (url, expected) => {
  const { emit } = await renderer();
  vi.stubGlobal('location', new URL(url));
  emit.paint!({ name: 'first-contentful-paint', startTime: 20 });
  window.dispatchEvent(new Event('pagehide'));
  await client.flush();
  expect(batches()[0].events[0].props.$page).toBe(expected);
});

it('sends on pagehide, truncating the page and dropping only invalid values', async () => {
  const { emit } = await renderer();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  location.pathname = '/'.repeat(201);
  emit.paint!({ name: 'first-contentful-paint', startTime: -1 });
  emit['largest-contentful-paint']!({ startTime: 20 });
  window.dispatchEvent(new Event('pagehide'));
  await client.flush();
  expect(warn).toHaveBeenCalledWith('duckpanel: invalid web vital', 'fcp');
  const props = batches()[0].events[0].props;
  expect(props).toMatchObject({ $page: '/'.repeat(200), $lcp_ms: 20 });
  expect(props).not.toHaveProperty('$fcp_ms');
});

it('installs no disabled renderer measurements', async () => {
  const { frame, constructed, listen } = await renderer(false);
  expect(listen.mock.calls.map(([type]) => type)).not.toContain('pagehide');
  api.screen!('Home');
  expect(frame).not.toHaveBeenCalled();
  expect(constructed).not.toHaveBeenCalled();
});

it('keeps forwarding screens when measurement throws', async () => {
  const { frame, emit } = await renderer();
  frame.mockImplementation(() => { throw Error(); });
  api.screen!('Home');
  expect(client.currentScreen()).toBe('Home');
  vi.spyOn(client, 'recordHang').mockImplementation(() => { throw Error(); });
  emit.longtask!({ duration: 800 });
});

it('sends FCP on pagehide after an early hide without values', async () => {
  const { emit } = await renderer();
  Object.assign(document, { visibilityState: 'hidden' });
  document.dispatchEvent(new Event('visibilitychange'));
  emit.paint!({ name: 'first-contentful-paint', startTime: 15 });
  window.dispatchEvent(new Event('pagehide'));
  await client.flush();
  expect(batches()).toMatchObject([{ events: [{ event: '$web_vitals', props: { $fcp_ms: 15 } }] }]);
});

it('does not time invalid screens against the previous screen', async () => {
  const { frame } = await renderer();
  client.screen('Previous');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  api.screen!('');
  api.screen!(42);
  expect(frame).not.toHaveBeenCalled();
  await client.flush();
  expect(send).not.toHaveBeenCalled();
});

it('times a screen requested before measuring replies', async () => {
  let reply!: () => void;
  const pending = renderer(true, new Promise(resolve => {
    reply = () => resolve({ screenLoad: true });
  }));
  api.screen!('Home');
  const { frame } = await pending;
  expect(frame).not.toHaveBeenCalled();
  reply();
  await vi.advanceTimersByTimeAsync(0);
  expect(frame.mock.calls.length).toBe(1);
  frame.mock.calls[0]![0]();
  await vi.advanceTimersByTimeAsync(1);
  await client.flush();
  expect(batches()[0].events).toMatchObject([{ event: '$screen_load', props: { $screen_name: 'Home' } }]);
});

function sendVitals(values: Record<string, number>) {
  ipcMain.emit(vitalsChannel, {}, { page: '/', values });
}

it('contains failures in the main vitals listener', () => {
  client = init(options);
  vi.spyOn(client as typeof client & { recordPageVitals(): void }, 'recordPageVitals')
    .mockImplementation(() => { throw Error('recording failed'); });
  expect(() => sendVitals({ fcp: 1 })).not.toThrow();
});

it.each(['disabled', 'opted out'])('skips vitals before validation when %s', async state => {
  client = init({ ...options, performance: { webVitals: state !== 'disabled' } });
  if (state === 'opted out') client.optOut();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  sendVitals({ fcp: 10, lcp: NaN });
  await client.flush();
  expect(warn).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it('warns and drops non-finite vitals, skipping empty events even at sample rate zero', async () => {
  client = init({ ...options, performanceSampleRate: 0 });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  sendVitals({ fcp: NaN });
  sendVitals({ lcp: Infinity, inp: 20 });
  await client.flush();
  expect(warn).toHaveBeenCalledWith('duckpanel: invalid web vital', 'fcp');
  expect(warn).toHaveBeenCalledWith('duckpanel: invalid web vital', 'lcp');
  const events = batches()[0].events;
  expect(events).toMatchObject([{ event: '$web_vitals', props: { $inp_ms: 20 } }]);
  expect(events[0].props).not.toHaveProperty('$lcp_ms');
});

const frames = [{ function: 'busy', file: 'app.js', line: 1, column: 0, in_app: true }];
function hangs() {
  return client as typeof client & { saveHang(value: typeof frames): void; hangEnded(ms: number): void };
}
const events = () => batches().flatMap(batch => batch.events);

it.each([[NaN, 500, 2000], [100, 100, 250], [500, 800, 800]])(
  'warns and corrects hangErrorMs %s with threshold %s', (hangErrorMs, hangThresholdMs, effective) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const beforeSend = vi.fn(() => null);
    client = init({ ...options, hangErrorMs, hangThresholdMs, beforeSend });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('hangErrorMs'));
    for (const ms of [effective - 1, effective]) {
      hangs().saveHang(frames);
      hangs().hangEnded(ms);
      expect(beforeSend).toHaveBeenCalledTimes(Number(ms === effective));
    }
    expect(events()).toEqual([]);
  });

it('consumes each saved stack once and limits Hang reports even at zero sampling', async () => {
  client = init({ ...options, performanceSampleRate: 0 });
  hangs().saveHang(frames);
  hangs().hangEnded(1999);
  expect(existsSync(dir + '/duckpanel/hang.json')).toBe(false);
  hangs().hangEnded(2500);
  expect(events()).toEqual([]);
  for (let i = 1; i <= 6; i++) {
    hangs().saveHang(frames);
    hangs().hangEnded(2500);
    await client.flush();
    expect(events()).toHaveLength(Math.min(i, 5));
  }
  expect(events()[0]).toMatchObject({ event: '$error', props: {
    $error_type: 'Hang', $mechanism: 'hang', $handled: false, $fatal: false,
    $frames: frames, $error_message: 'Main thread did not respond',
  } });
});

it('reports only the main crash when a hang ends in an uncaught exception', async () => {
  client = init(options);
  hangs().saveHang(frames);
  process.listeners('uncaughtExceptionMonitor').at(-1)!(new Error('main'), 'uncaughtException');
  client.destroy();
  client = init(options);
  await client.flush();
  expect(events()).toMatchObject([{ props: { $fatal: true, $error_message: 'main' } }]);
});

it('reports a saved hang as fatal only on the next launch', async () => {
  client = init(options);
  hangs().saveHang(frames);
  for (let i = 0; i < 2; i++) {
    client.destroy();
    client = init(options);
    await client.flush();
  }
  expect(events()).toMatchObject([{ props: { $fatal: true, $error_type: 'Hang', $frames: frames } }]);
});

it('sends a saved hang with the previous run identity and trail', async () => {
  client = init({ ...options, environment: 'development', release: 'r1', appVersion: '1.0.0' });
  client.group('company', 'a');
  client.screen('Settings');
  client.track('before');
  await client.flush();
  const session = events()[0]!.props.$session_id;
  const at = Date.now() - 5000;
  vi.spyOn(Date, 'now').mockReturnValueOnce(at);
  hangs().saveHang(frames);
  expect(JSON.parse(readFileSync(dir + '/duckpanel/hang.json', 'utf8')).at).toBe(at);
  client.group('company', 'b');
  client.destroy();
  client = init({ ...options, environment: 'production', release: 'r2', appVersion: '2.0.0' });
  client.track('after');
  await client.flush();
  const hang = events().find(e => e.props.$error_type === 'Hang')!;
  expect(hang.time).toBe(at);
  expect(hang.props).toMatchObject({
    $environment: 'development',
    $fatal: true, $frames: frames, $groups: { company: 'a' }, $release: 'r1', $app_version: '1.0.0', $session_id: session, $screen_name: 'Settings',
  });
  expect(hang.props.$trail.map((crumb: { message: string }) => crumb.message).sort()).toEqual(['Settings', 'before']);
  expect(events().find(e => e.event === 'after')!.props.$session_id).not.toBe(session);
});

it('leaves out what an older saved hang did not keep', async () => {
  client = init(options);
  client.group('company', 'b');
  client.destroy();
  writeFileSync(dir + '/duckpanel/hang.json', JSON.stringify(frames));
  client = init({ ...options, release: 'r2' });
  client.screen('Home');
  client.track('after');
  await client.flush();
  const hang = events().find(e => e.props.$error_type === 'Hang')!;
  expect(hang.props).toMatchObject({ $fatal: true, $frames: frames, $trail: [] });
  for (const key of ['$groups', '$environment', '$release', '$app_version', '$session_id', '$screen_name']) expect(hang.props).not.toHaveProperty(key);
});

it('keeps the current values for a hang that ends in the same run', async () => {
  client = init({ ...options, release: 'r2' });
  writeFileSync(dir + '/duckpanel/hang.json', JSON.stringify({ frames, release: 'r1', trail: [] }));
  hangs().hangEnded(2500);
  await client.flush();
  expect(events()[0]!.props).toMatchObject({ $fatal: false, $release: 'r2', $app_version: '1.2.3' });
});

it('caps a saved trail and drops what is not a crumb', async () => {
  mkdirSync(dir + '/duckpanel');
  const crumbs = Array.from({ length: 101 }, (_, t) => ({ t, kind: 'event', message: `c${t}` }));
  writeFileSync(dir + '/duckpanel/hang.json', JSON.stringify({ frames, release: '', trail: [
    ...crumbs, { t: 200, kind: 'log', message: 'x'.repeat(5000) }, { t: 'late', message: 1 }, { t: 300, kind: 'bogus', message: 'b' }, null,
  ] }));
  client = init(options);
  await client.flush();
  const { $trail: trail, ...props } = events()[0]!.props;
  expect(props).not.toHaveProperty('$release');
  expect(trail).toHaveLength(100);
  expect(trail[0].message).toBe('c2');
  expect(new TextEncoder().encode(JSON.stringify(trail.at(-1))).length).toBeLessThanOrEqual(2048);
});

it('hands the run context to the watchdog for a hang the next launch reports', async () => {
  client = init({ ...options, environment: 'development', release: 'r1', hangErrorMs: 1000, hangThresholdMs: 250 });
  client.screen('Busy');
  client.track('before');
  await new Promise(resolve => setTimeout(resolve, 300));
  const busy = runInThisContext('(function busyMainThread(end) { while (Date.now() < end) {} })', { filename: 'app.js' });
  busy(Date.now() + 1500);
  const saved = JSON.parse(readFileSync(dir + '/duckpanel/hang.json', 'utf8'));
  expect(saved.at).toBeGreaterThanOrEqual(Date.now() - 1500);
  // Before the heartbeat sees the gap: the saved hang stays for the next launch.
  client.destroy();
  client = init({ ...options, release: 'r2' });
  await client.flush();
  const hang = events().find(e => e.props.$error_type === 'Hang')!;
  expect(hang.time).toBe(saved.at);
  expect(hang.props).toMatchObject({ $environment: 'development', $fatal: true, $release: 'r1', $screen_name: 'Busy' });
  expect(hang.props.$trail.map((crumb: { message: string }) => crumb.message).sort()).toEqual(['Busy', 'before']);
});

it('installs no watchdog or heartbeat when hangs are disabled', () => {
  const interval = vi.spyOn(globalThis, 'setInterval');
  const unref = vi.spyOn(Worker.prototype, 'unref');
  client = init({ ...options, performance: { hangs: false } });
  hangs().saveHang(frames);
  expect(existsSync(dir + '/duckpanel/hang.json')).toBe(false);
  hangs().hangEnded(2500);
  expect(events()).toEqual([]);
  expect(interval.mock.calls.some(([, ms]) => ms === 100)).toBe(false);
  expect(unref).not.toHaveBeenCalled();
});

it('captures a busy main thread and stops monitoring on destroy', async () => {
  const terminate = vi.spyOn(Worker.prototype, 'terminate');
  const interval = vi.spyOn(globalThis, 'setInterval');
  const clear = vi.spyOn(globalThis, 'clearInterval');
  client = init({ ...options, hangErrorMs: 1000, hangThresholdMs: 250 });
  await new Promise(resolve => setTimeout(resolve, 500));
  // Keep the busy function on a known first line, independent of test transforms.
  const busy = runInThisContext('(function busyMainThread(end) { while (Date.now() < end) {} })',
    { filename: 'app.js' });
  busy(Date.now() + 1500);
  await vi.waitFor(() => {
    expect(events().find(e => e.event === '$hang')?.props.$duration_ms).toBeGreaterThanOrEqual(1000);
    expect(events().find(e => e.props.$error_type === 'Hang')?.props.$frames).toContainEqual(
      expect.objectContaining({
        function: 'busyMainThread', file: expect.stringMatching(/app\.js$/), in_app: true,
        line: 1, column: expect.any(Number),
      }));
  });
  client.destroy();
  expect(terminate).toHaveBeenCalledOnce();
  expect(clear).toHaveBeenCalledWith(interval.mock.results[interval.mock.calls.findIndex(([, ms]) => ms === 100)]!.value);
});

it('clears a watchdog stack when the gap reaches threshold but lateness does not', () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  client = init({ ...options, hangThresholdMs: 250, hangErrorMs: 250 });
  hangs().saveHang(frames);
  clock.mockReturnValue(320);
  vi.advanceTimersByTime(100);
  expect(existsSync(dir + '/duckpanel/hang.json')).toBe(false);
  expect(events()).toEqual([]);
});

it('summarizes main network calls and isolates recording failures', async () => {
  const server = createServer((req, res) => res.writeHead(req.url === '/busy' ? 503 : 200).end());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const host = '127.0.0.1:' + (server.address() as { port: number }).port;
  const base = 'http://' + host;
  client = init({ ...options, endpoint: base + '/sdk' });
  try {
    await fetch(base + '/items/42', { method: 'POST' });
    await fetch(base + '/sdk/v1/batch');
    const [response] = await once(get(base + '/busy'), 'response');
    response.resume();
    expect(response.statusCode).toBe(503);
    const spy = vi.spyOn(client, 'recordRequest').mockImplementation(() => { throw Error(); });
    expect((await fetch(base + '/ok')).status).toBe(200);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  } finally {
    server.close();
    await once(server, 'close');
  }
  await expect(fetch(base + '/offline')).rejects.toThrow();
  app.emit('before-quit', { preventDefault });
  await vi.waitFor(() => expect(batches()).toHaveLength(1));
  expect(batches()[0].events).toMatchObject([
    { event: '$network_stats', props: { $endpoint: host + '/items/*', $method: 'POST', $failed: 0 } },
    { event: '$network_stats', props: { $endpoint: host + '/busy', $method: 'GET', $failed: 1 } },
    { event: '$network_stats', props: { $endpoint: host + '/offline', $method: 'GET', $failed: 1 } },
  ]);
});

it('subscribes to network diagnostics only while measuring', () => {
  const channels = [
    'undici:request:create', 'undici:request:headers', 'undici:request:error',
    'http.client.request.created', 'http.client.request.start', 'http.client.response.finish', 'http.client.request.error',
  ];
  const subscribed = () => channels.filter(name => hasSubscribers(name));
  for (const config of [{ performance: { network: false } }, { performanceSampleRate: 0 }, {}]) {
    client = init({ ...options, ...config });
    expect(subscribed()).toEqual(Object.keys(config).length ? [] : channels);
    client.destroy();
    expect(subscribed()).toEqual([]);
  }
});

it('forwards renderer network calls and preserves fetch results', async () => {
  const { measureNetwork } = await import('../src/renderer');
  const recordRequest = vi.fn();
  const measuring = vi.fn().mockResolvedValueOnce({ network: false }).mockResolvedValue({ network: true });
  vi.stubGlobal('window', Object.assign(new EventTarget(), { duckpanel: { measuring, recordRequest } }));
  vi.stubGlobal('location', new URL(options.endpoint));
  const response = new Response();
  const error = Error();
  const original = vi.fn().mockResolvedValueOnce(response).mockRejectedValueOnce(error);
  vi.stubGlobal('fetch', original);
  (await measureNetwork())();
  expect(fetch).toBe(original);
  vi.resetModules();
  const renderer = await import('../src/renderer');
  const [stop] = await Promise.all([renderer.measureNetwork(), renderer.measureNetwork()]);
  const init = { method: 'POST' };
  expect(await fetch('/items', init)).toBe(response);
  expect(original).toHaveBeenCalledWith('/items', init);
  expect(recordRequest).toHaveBeenCalledTimes(1);
  expect(recordRequest).toHaveBeenCalledWith(location.origin + '/items', 'POST', expect.any(Number), 200);
  recordRequest.mockImplementation(() => { throw Error(); });
  await expect(fetch('/offline')).rejects.toBe(error);
  stop();
  expect(fetch).toBe(original);
});

async function networkServer() {
  const server = createServer((req, res) => {
    if (req.url === '/stream') res.write('chunk');
    else res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => {
    server.close();
    server.closeAllConnections();
  });
  client = init(options);
  return {
    base: 'http://127.0.0.1:' + (server.address() as { port: number }).port,
    record: vi.spyOn(client, 'recordRequest'),
  };
}

it('counts a network response only once when aborted mid-body', async () => {
  const { base, record } = await networkServer();
  const req = get(base + '/stream');
  await once(req, 'response');
  req.destroy(Error('abort'));
  await once(req, 'error');
  expect(record).toHaveBeenCalledTimes(1);
  expect(record).toHaveBeenCalledWith(base + '/stream', 'GET', expect.any(Number), 200);
});

it('times network calls from creation even when POST end is delayed', async () => {
  const { base, record } = await networkServer();
  const req = request(base, { method: 'POST' });
  await new Promise(resolve => setTimeout(resolve, 310));
  req.end();
  const [response] = await once(req, 'response');
  response.resume();
  expect(record.mock.calls[0]![2]).toBeGreaterThanOrEqual(300);
});

it('times network failures before end and keeps the target port', async () => {
  const { base, record } = await networkServer();
  const [response] = await once(get(base), 'response');
  response.resume();
  const req = request(base);
  await new Promise(resolve => setTimeout(resolve, 20));
  req.destroy(Error('timeout'));
  await once(req, 'error');
  expect.soft(record.mock.calls[1]![2]).toBeGreaterThan(0);
  app.emit('before-quit', { preventDefault });
  await vi.waitFor(() => expect(batches()).toHaveLength(1));
  expect(batches()[0].events).toMatchObject([
    { event: '$network_stats', props: { $endpoint: new URL(base).host + '/', $failed: 1 } },
  ]);
});

it('uses the absolute network target through a forward proxy', async () => {
  const { base, record } = await networkServer();
  const path = 'https://example.org/items';
  const [response] = await once(get(base, { path }), 'response');
  response.resume();
  expect(record).toHaveBeenCalledWith(path, 'GET', expect.any(Number), 200);
});

const rendererGone = (reason = 'crashed') => app.emit('render-process-gone', {}, {}, { reason });
const childGone = (reason = 'oom') => app.emit('child-process-gone', {}, { type: 'GPU', reason });

it('reports abnormal process exits without stacks with all measuring off', async () => {
  client = init({ ...options, performanceSampleRate: 0,
    performance: { appStart: false, hangs: false, webVitals: false, screenLoad: false, network: false } });
  rendererGone('clean-exit');
  childGone('clean-exit');
  rendererGone();
  await client.flush();
  childGone();
  await client.flush();
  expect(events()).toMatchObject([
    { event: '$error', props: { $error_type: 'crashed', $mechanism: 'exit', $handled: false,
      $fatal: true, $frames: [], $error_message: 'renderer process gone: crashed' } },
    { event: '$error', props: { $error_type: 'OutOfMemory', $mechanism: 'oom', $handled: false,
      $fatal: true, $frames: [], $error_message: 'GPU process gone: oom' } },
  ]);
});

it('ignores abnormal process exits with error capture off', async () => {
  client = init({ ...options, captureErrors: false });
  rendererGone();
  childGone();
  await client.flush();
  expect(events()).toEqual([]);
  expect(app.listenerCount('render-process-gone')).toBe(0);
  expect(app.listenerCount('child-process-gone')).toBe(0);
});

it('limits identical process exits to five per minute', async () => {
  client = init(options);
  for (let i = 0; i < 6; i++) {
    rendererGone();
    await client.flush();
  }
  expect(events()).toHaveLength(5);
});

it('respects beforeSend and opt-out for process exits', async () => {
  const beforeSend = vi.fn().mockReturnValueOnce(null).mockImplementation(() => { throw Error('hook'); });
  client = init({ ...options, beforeSend });
  rendererGone();
  expect(() => childGone()).not.toThrow();
  client.optOut();
  rendererGone();
  await client.flush();
  expect(beforeSend).toHaveBeenCalledTimes(2);
  expect(events()).toEqual([]);
});

it.each([true, false])('suppresses process exits only after a saved main crash (saved = %s)', async saved => {
  client = init({ ...options, beforeSend: report => !saved && report.$error_message === 'main' ? null : report });
  process.listeners('uncaughtExceptionMonitor').at(-1)!(new Error('main'), 'uncaughtException');
  await client.flush();
  rendererGone();
  await client.flush();
  expect(events()).toMatchObject([{ props: { $error_message: saved ? 'main' : 'renderer process gone: crashed' } }]);
});

it('removes both process exit listeners on destroy', () => {
  client = init(options);
  expect(app.listenerCount('render-process-gone')).toBe(1);
  expect(app.listenerCount('child-process-gone')).toBe(1);
  client.destroy();
  expect(app.listenerCount('render-process-gone')).toBe(0);
  expect(app.listenerCount('child-process-gone')).toBe(0);
});

it('keeps the uploaded map filename for a Windows main process frame', async () => {
  client = init(options);
  const error = new Error('caught');
  error.stack = 'at C:\\Users\\x\\AppData\\Local\\Programs\\app\\resources\\app.asar\\dist\\main.js:1:2';
  client.captureError(error);
  await client.flush();
  expect(batches()[0].events[0].props.$frames[0].file).toBe('/main.js');
});

it('forwards a log to the queued error', async () => {
  client = init(options);
  client.sendError({}, [{ id: 'log', kind: 'log', type: 'text/plain', body: new Uint8Array(12),
    capturedAt: Date.now(), attempts: 0, dueAt: 0 }]);
  await client.flush();
  client.destroy();
  expect(batches()[0].events[0].props).toMatchObject({ $attachments: [{ id: 'log', kind: 'log', bytes: 12 }] });
});

it.each([
  ['chosen', 'built', 'chosen'],
  [undefined, 'built', 'built'],
  [undefined, undefined, undefined],
] as const)('resolves release %s with stamp %s in production', async (release, stamp, expected) => {
  vi.stubGlobal('__DUCKPANEL_RELEASE__', stamp);
  client = init({ ...options, release, environment: 'production' });
  client.track('open');
  await client.flush();
  const props = events()[0]!.props;
  expect(props.$release).toBe(expected);
  expect(props).not.toHaveProperty('$environment');
});
