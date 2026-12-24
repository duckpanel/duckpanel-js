import { afterEach, expect, test, vi } from 'vitest';
import { type Client, init, memoryStorage } from '../src/index';

let client: Client;
const beacon = vi.fn(() => true);
function start(options = {}) {
  vi.stubGlobal('navigator', { ...navigator, sendBeacon: beacon });
  client = init({ key: 'pk_test', storage: memoryStorage(), ...options }) as Client;
}
function hide() {
  window.dispatchEvent(new Event('pagehide'));
  return client['outbox'].flatMap(batch => JSON.parse(batch.body).events);
}
afterEach(() => {
  client.destroy();
  history.replaceState({}, '', '/');
  beacon.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test('first hidden beacon includes one unsampled report for the first route', () => {
  start({ performanceSampleRate: 0 });
  history.pushState({}, '', '/p/42?x=1');
  client.recordVitals({ lcp: 1200.4 });
  history.pushState({}, '', '/next');
  client.recordVitals({ cls: 0.1234, fcp: 800 });
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  document.dispatchEvent(new Event('visibilitychange'));
  expect(beacon).toHaveBeenCalledOnce();
  const batch = client['outbox'][0]!;
  const events = JSON.parse(batch.body).events;
  expect(events).toMatchObject([{ event: '$web_vitals', props: {
    $page: '/p/*', $lcp_ms: 1200, $cls_milli: 123, $fcp_ms: 800,
  } }]);
  expect(events[0].props).not.toHaveProperty('$inp_ms');
  expect(events[0].props).not.toHaveProperty('$ttfb_ms');
  client.recordVitals({ inp: 20 });
  expect(hide()).toEqual(events);
});

test('pagehide keeps valid values and warns per invalid value', () => {
  start();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  client.recordVitals({ lcp: -1, cls: Infinity, fcp: NaN, inp: 0 });
  expect(warn).toHaveBeenCalledTimes(3);
  const [{ props }] = hide();
  expect(props.$inp_ms).toBe(0);
  for (const key of ['$lcp_ms', '$cls_milli', '$fcp_ms']) expect(props).not.toHaveProperty(key);
});

test('empty or opted out sends nothing', () => {
  start();
  expect(hide()).toEqual([]);
  client.recordVitals({ inp: 10 });
  client.optOut();
  client.recordVitals({ inp: 20 });
  expect(hide()).toEqual([]);
  client.optIn();
  expect(hide()).toEqual([]);
});

function fakeObservers(throwOn?: string) {
  const emit: Record<string, (...entries: object[]) => void> = {};
  const disconnect = vi.fn();
  const observe = vi.fn();
  class Observer {
    static supportedEntryTypes = ['paint', 'largest-contentful-paint', 'layout-shift', 'event', 'first-input', 'navigation'];
    constructor(private callback: PerformanceObserverCallback) {}
    observe(options: PerformanceObserverInit) {
      observe(options);
      if (options.type === throwOn) throw Error();
      emit[options.type!] = (...entries) => Reflect.apply(this.callback, this, [{ getEntries: () => entries }]);
    }
    disconnect = disconnect;
  }
  vi.stubGlobal('PerformanceObserver', Observer);
  return { emit, observe, disconnect, Observer };
}

test('buffered browser entries supply the five vitals and disconnect on destroy', () => {
  const { emit, observe, disconnect } = fakeObservers();
  start();
  expect(observe).toHaveBeenCalledWith({ type: 'event', buffered: true, durationThreshold: 16 });
  for (const [options] of observe.mock.calls) expect(options.buffered).toBe(true);
  emit.paint!({ name: 'first-contentful-paint', startTime: 80 }, { name: 'first-paint', startTime: 20 });
  emit['largest-contentful-paint']!({ startTime: 90 }, { startTime: 120 });
  emit['layout-shift']!({ startTime: 0, value: .1 }, { startTime: 500, value: .1 });
  emit['layout-shift']!({ startTime: 3000, value: .3 }, { startTime: 3100, value: .8, hadRecentInput: true });
  emit.event!({ interactionId: 1, duration: 40 }, { interactionId: 0, duration: 100 });
  emit['first-input']!({ duration: 60 });
  emit.event!({ interactionId: 2, duration: 20 });
  emit.navigation!({ responseStart: 12 });
  expect(hide()[0].props).toMatchObject({ $lcp_ms: 120, $fcp_ms: 80, $cls_milli: 300, $inp_ms: 60, $ttfb_ms: 12 });
  client.destroy();
  expect(disconnect).toHaveBeenCalledTimes(6);
});

test('CLS caps a continuous window at five seconds and INP keeps the longest event', () => {
  const { emit } = fakeObservers();
  start();
  for (let time = 0; time <= 5000; time += 500) {
    emit['layout-shift']!({ startTime: time, value: 0.01 });
  }
  emit['first-input']!({ duration: 30 });
  emit.event!({ interactionId: 1, duration: 90 }, { interactionId: 2, duration: 40 });
  expect(hide()[0].props).toMatchObject({ $cls_milli: 100, $inp_ms: 90 });
});

test('unsupported, throwing and failing recording are isolated', () => {
  const { Observer, observe, emit } = fakeObservers('paint');
  Observer.supportedEntryTypes = ['paint', 'navigation'];
  start();
  expect(observe).toHaveBeenCalledTimes(2);
  vi.spyOn(client, 'recordVitals').mockImplementation(() => { throw Error(); });
  expect(() => emit.navigation!({ responseStart: 1 })).not.toThrow();
});

test('disabled skips construction and manual recording', () => {
  const construct = vi.fn();
  vi.stubGlobal('PerformanceObserver', Object.assign(construct, { supportedEntryTypes: ['paint'] }));
  start({ performance: { webVitals: false } });
  client.recordVitals({ fcp: 10 });
  expect(construct).not.toHaveBeenCalled();
  expect(hide()).toEqual([]);
});

test.each([[204, 1], [503, 2]] as const)('background then flush retries vitals only if needed (keepalive status %i)', async (status, attempts) => {
  const post = vi.fn(async () => new Response(null, { status: 204 }));
  post.mockResolvedValueOnce(new Response(null, { status }));
  vi.stubGlobal('fetch', post);
  start();
  vi.stubGlobal('navigator', { ...navigator, sendBeacon: undefined });
  history.pushState({}, '', '/p/42?x=1');
  client.recordVitals({ lcp: 1200.4, fcp: 800, cls: 0.1234 });
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  document.dispatchEvent(new Event('visibilitychange'));
  expect(JSON.parse(client['outbox'][0]!.body).events).toMatchObject([{ event: '$web_vitals' }]);
  await client.flush();
  expect(post).toHaveBeenCalledTimes(attempts);
  expect(client['outbox']).toEqual([]);
});

test.each([[100, 250], ['x', 500], [undefined, 500], [900, 900]] as const)(
  'hang threshold %s takes effect at %i ms', (hangThresholdMs, threshold) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    start({ hangThresholdMs });
    expect(warn).toHaveBeenCalledTimes(hangThresholdMs === 100 || hangThresholdMs === 'x' ? 1 : 0);
    client.recordHang(threshold - 1);
    client.recordHang(threshold);
    expect(client['queue']).toMatchObject([{ event: '$hang', props: { $duration_ms: threshold } }]);
    expect(client['queue'][0]!.props).not.toHaveProperty('$screen_name');
  },
);

test('hangs ignore sampling and allow one per ten seconds', () => {
  let now = 0;
  start({ performanceSampleRate: 0, clock: () => now });
  client.recordHang(499);
  client.screen('Feed');
  client.recordHang(600);
  client.recordHang(700);
  now += 10000;
  client.recordHang(799.8);
  expect(client['queue']).toMatchObject([
    { event: '$hang', props: { $duration_ms: 600, $screen_name: 'Feed', $session_id: expect.any(String) } },
    { event: '$hang', props: { $duration_ms: 800 } },
  ]);
});

test.each([{ performance: { hangs: false } }, { optOutByDefault: true }])('inactive hangs %o', options => {
  start(options);
  client.recordHang(600);
  expect(client['queue']).toEqual([]);
});

test('long tasks work independently of vitals and disconnect on destroy', () => {
  const { Observer, emit, disconnect } = fakeObservers();
  Observer.supportedEntryTypes.push('longtask');
  start({ performance: { webVitals: false } });
  emit.longtask!({ duration: 800 });
  expect(client['queue']).toMatchObject([{ event: '$hang', props: { $duration_ms: 800 } }]);
  vi.spyOn(client, 'recordHang').mockImplementation(() => { throw Error(); });
  expect(() => emit.longtask!({ duration: 900 })).not.toThrow();
  client.destroy();
  expect(disconnect).toHaveBeenCalledOnce();
});

test.each([true, false])('no long task observer when disabled or unsupported (supported=%s)', supported => {
  const { Observer, emit } = fakeObservers();
  if (supported) Observer.supportedEntryTypes.push('longtask');
  start({ performance: { hangs: !supported } });
  expect(emit.longtask).toBeUndefined();
});

test('a long page path is cut to 200 characters', () => {
  start();
  history.pushState({}, '', '/' + 'a'.repeat(249));
  client.recordVitals({ inp: 10 });
  const [{ props }] = hide();
  expect(props.$page).toBe('/' + 'a'.repeat(199));
});
