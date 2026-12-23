import { afterEach, expect, test, vi } from 'vitest';
import { captureFor } from '../src/errors/capture';
import { type Client, init, memoryStorage } from '../src/index';

let client: Client;
let now: number;
function start(options = {}) {
  now = 0;
  vi.useFakeTimers();
  const frame = vi.fn<(callback: FrameRequestCallback) => number>(() => 1);
  vi.stubGlobal('requestAnimationFrame', frame);
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  client = init({ key: 'pk_test', storage: memoryStorage(), flushAt: 100, clock: () => now, ...options }) as Client;
  return frame;
}

afterEach(() => {
  client.destroy();
  history.replaceState({}, '', '/');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test('screen loads require a screen, include the session and omit super properties', () => {
  start();
  client.recordScreenLoad(10);
  client.register({ plan: 'paid' });
  client.screen('Home');
  client.recordScreenLoad(239.8);
  expect(client['queue']).toMatchObject([{ event: '$screen_load', props: {
    $screen_name: 'Home', $duration_ms: 240, $session_id: expect.any(String),
  } }]);
  expect(client['queue'][0]!.props).not.toHaveProperty('plan');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  client.recordScreenLoad(60001);
  expect(warn).not.toHaveBeenCalled();
  client.recordScreenLoad(-1);
  client.recordScreenLoad(NaN);
  expect(warn).toHaveBeenCalledTimes(2);
  expect(client['queue']).toHaveLength(1);
});

test('60 loads per sliding minute', () => {
  start();
  client.screen('Home');
  client.recordScreenLoad(60000);
  now = 1;
  for (let i = 0; i < 60; i++) client.recordScreenLoad(10);
  expect(client['queue']).toHaveLength(60);
  now = 60000;
  client.recordScreenLoad(10);
  client.recordScreenLoad(10);
  expect(client['queue']).toHaveLength(61);
});

test.each([{ performance: { screenLoad: false } }, { performanceSampleRate: 0 }, {}])(
  'disabled, sampled out or opted out %j', options => {
    const frame = start(options);
    if (!Object.keys(options).length) client.optOut();
    client.screen('A');
    client.recordScreenLoad(10);
    expect(frame).not.toHaveBeenCalled();
    expect(client['queue']).toEqual([]);
  },
);

test('measures until the task after paint using the current name', () => {
  const frame = start({ performance: { network: false } });
  now = 10;
  client.screen('A');
  expect(frame).toHaveBeenCalledTimes(1);
  frame.mock.calls[0]![0](12);
  expect(client['queue']).toEqual([]);
  client.screen('B');
  now = 40;
  vi.advanceTimersByTime(0);
  expect(client['queue']).toMatchObject([{ props: { $screen_name: 'B', $duration_ms: 30 } }]);
});

test('hidden pages skip measurement', () => {
  const frame = start();
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  client.screen('A');
  expect(frame).not.toHaveBeenCalled();
});

test('destroy disconnects pending frames', () => {
  const frame = start();
  const record = vi.spyOn(client, 'recordScreenLoad');
  client.screen('A');
  client.destroy();
  frame.mock.calls[0]![0](0);
  vi.advanceTimersByTime(0);
  expect(record).not.toHaveBeenCalled();
});

test('history deduplicates normalized routes and tolerates recording errors', () => {
  const frame = start();
  history.pushState({}, '', '/orders/1');
  history.replaceState({}, '');
  history.pushState({}, '', '/orders/2');
  expect(frame).toHaveBeenCalledTimes(1);
  expect(captureFor(client)?.trail.snapshot()).toMatchObject([{ message: '/orders/*' }]);
  vi.spyOn(client, 'recordScreenLoad').mockImplementation(() => { throw Error(); });
  frame.mock.calls[0]![0](0);
  vi.advanceTimersByTime(0);
  frame.mockImplementation(() => { throw Error(); });
  history.pushState({}, '', '/other');
});
