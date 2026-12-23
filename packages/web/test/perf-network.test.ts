import { afterEach, expect, test, vi } from 'vitest';
import { captureFor } from '../src/errors/capture';
import { type Client, init, memoryStorage } from '../src/index';

const proto = XMLHttpRequest.prototype;
const { open, send } = proto;
let client: Client;
let now = 0;

function start(options = {}) {
  const stub = vi.fn().mockResolvedValue(new Response(null, { status: 201 }));
  vi.stubGlobal('fetch', stub);
  client = init({ key: 'pk_test', storage: memoryStorage(), clock: () => now, ...options }) as Client;
  return stub;
}

afterEach(() => {
  client.destroy();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Object.assign(proto, { open, send });
});

function summary(path: string, method: string, failed: number) {
  now += 60000;
  client.checkDue();
  expect(client['queue']).toMatchObject([{ event: '$network_stats', props: {
    $endpoint: location.host + path, $method: method, $failed: failed,
  } }]);
}

test('fetch preserves arguments and response and ignores its own flush', async () => {
  const stub = start();
  const response = new Response('private', { status: 201 });
  stub.mockResolvedValueOnce(response);
  const input = '/api/orders/42?token=s#f';
  const get = vi.fn(() => { throw Error(); });
  const options = { method: 'post', headers: new Proxy({}, { get }) };
  expect(await fetch(input, options)).toBe(response);
  expect(stub.mock.calls[0]![1]).toBe(options);
  expect(get).not.toHaveBeenCalled();
  expect(response.bodyUsed).toBe(false);
  summary('/api/orders/*', 'POST', 0);
  await client.flush();
  expect(stub).toHaveBeenCalledTimes(2);
  now += 60000;
  client.checkDue();
  expect(client['queue']).toEqual([]);
});

test('Request method and rejection identity survive fetch', async () => {
  const stub = start();
  const error = Error();
  stub.mockRejectedValueOnce(error);
  const request = new Request(location.href, { method: 'PUT' });
  await expect(fetch(request)).rejects.toBe(error);
  expect(stub.mock.calls[0]![0]).toBe(request);
  summary('/', 'PUT', 1);
});

test.each([200, 0])('XHR loadend status %i', status => {
  const originalOpen = vi.spyOn(proto, 'open');
  const originalSend = vi.spyOn(proto, 'send').mockImplementation(() => {});
  start();
  const xhr = new XMLHttpRequest();
  const body = vi.spyOn(xhr, 'responseText', 'get');
  const headers = vi.spyOn(xhr, 'getAllResponseHeaders');
  const args = ['GET', '/items/7?x=1', true, 'private-user', 'private-password'] as const;
  expect(xhr.open(...args)).toBe(originalOpen.mock.results[0]?.value);
  expect(originalOpen).toHaveBeenCalledWith(...args);
  expect(xhr.send('data')).toBe(originalSend.mock.results[0]?.value);
  expect(originalSend).toHaveBeenCalledWith('data');
  Object.defineProperty(xhr, 'status', { value: status });
  xhr.dispatchEvent(new Event('loadend'));
  summary('/items/*', 'GET', status ? 0 : 1);
  expect(JSON.stringify(client['queue'])).not.toContain('private-');
  expect(body).not.toHaveBeenCalled();
  expect(headers).not.toHaveBeenCalled();
});

test('recording failures cannot break either request', async () => {
  vi.spyOn(proto, 'send').mockImplementation(() => {});
  const stub = start();
  const record = vi.spyOn(client, 'recordRequest').mockImplementation(() => { throw Error(); });
  const response = new Response();
  stub.mockResolvedValueOnce(response);
  expect(await fetch('/')).toBe(response);
  const xhr = new XMLHttpRequest();
  xhr.open('GET', '/');
  xhr.send();
  xhr.dispatchEvent(new Event('loadend'));
  expect(record).toHaveBeenCalledTimes(2);
});

test.each([false, true])('destroy respects later wrappers (%s)', later => {
  const stub = start();
  expect(proto.open).not.toBe(open);
  expect(proto.send).not.toBe(send);
  if (later) {
    globalThis.fetch = vi.fn();
    proto.open = vi.fn();
    proto.send = vi.fn();
  }
  const expected = later ? [fetch, proto.open, proto.send] : [stub, open, send];
  client.destroy();
  expect([fetch, proto.open, proto.send]).toEqual(expected);
});

test.each([{ performance: { network: false } }, { performanceSampleRate: 0 }])('off %o', async options => {
  const stub = start(options);
  const record = vi.spyOn(client, 'recordRequest');
  expect(proto.open).toBe(open);
  stub.mockResolvedValueOnce(new Response(null, { status: 500 }));
  await fetch('/broken');
  expect(record).not.toHaveBeenCalled();
  expect(captureFor(client)?.trail.snapshot()).toMatchObject([{ kind: 'network' }]);
});
