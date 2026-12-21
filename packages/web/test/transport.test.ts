import { afterEach, expect, test, vi } from 'vitest';

import { send } from '../src/transport';

const ENDPOINT = 'http://ingest.test';
const KEY = 'pk_test';

/** jsdom's Blob has no `text()`, so read it the way a browser page would. */
function blobText(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
}

/** The `fetch` call, with the two-byte gzip magic checked separately. */
function stubFetch(status: number) {
  const mock = vi.fn().mockResolvedValue({ status });
  vi.stubGlobal('fetch', mock);
  return mock;
}

/**
 * Text gzip cannot shrink. The keepalive cap applies to the body after gzip, so a
 * repeated string would compress away and never reach it: this is random, base64'd.
 */
function incompressible(bytes: number): string {
  const parts: string[] = [];
  for (let offset = 0; offset < bytes; offset += 8 * 1024) {
    const raw = new Uint8Array(Math.min(8 * 1024, bytes - offset));
    crypto.getRandomValues(raw);
    parts.push(String.fromCharCode(...raw));
  }
  return btoa(parts.join(''));
}

/**
 * Exactly `bytes` characters, each one byte of UTF-8 and incompressible, so the body
 * measures `bytes` however it is sent. Built from random bytes in base64, then cut to
 * length: the exact size is the point, so it cannot be left to base64's padding.
 */
function exactBody(bytes: number): string {
  const parts: string[] = [];
  for (let offset = 0; offset < bytes; offset += 8 * 1024) {
    const raw = new Uint8Array(Math.min(8 * 1024, bytes - offset));
    crypto.getRandomValues(raw);
    parts.push(String.fromCharCode(...raw));
  }
  return btoa(parts.join('')).slice(0, bytes);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

test('gzips when CompressionStream exists', async () => {
  const fetchMock = stubFetch(200);

  await expect(send(ENDPOINT, KEY, '{"hello":"world"}', { beacon: false })).resolves.toBe('ok');

  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0]!;
  expect(url).toBe(`${ENDPOINT}/v1/batch?key=${KEY}`);
  expect(init.method).toBe('POST');
  // `keepalive` so the request survives the tab closing; `text/plain` so the
  // browser sends no CORS preflight.
  expect(init.keepalive).toBe(true);
  expect(init.headers['Content-Type']).toBe('text/plain');

  const body = new Uint8Array(init.body as Uint8Array);
  expect([body[0], body[1]]).toEqual([0x1f, 0x8b]);
});

test('falls back to uncompressed when CompressionStream is missing', async () => {
  vi.stubGlobal('CompressionStream', undefined);
  const fetchMock = stubFetch(200);

  await expect(send(ENDPOINT, KEY, '{"hello":"world"}', { beacon: false })).resolves.toBe('ok');

  expect(fetchMock.mock.calls[0]![1].body).toBe('{"hello":"world"}');
});

test('keeps keepalive off for a multi-byte body when there is no gzip', async () => {
  vi.stubGlobal('CompressionStream', undefined);
  const fetchMock = stubFetch(200);
  // 40k characters but 80 KiB of UTF-8, and the cap is on bytes. With gzip missing
  // the body goes as-is, so this is also the measure of the final body: a body sized
  // by `string.length` would stay under the cap, keep `keepalive`, and the browser
  // would reject the whole request. No gzip here means the byte measure is all that
  // can keep it honest.
  const body = 'é'.repeat(40 * 1024);
  expect(body.length).toBeLessThan(60 * 1024);
  expect(new TextEncoder().encode(body).length).toBeGreaterThan(60 * 1024);

  await expect(send(ENDPOINT, KEY, body, { beacon: false })).resolves.toBe('ok');

  const [, init] = fetchMock.mock.calls[0]!;
  // Uncompressed, as in the fallback above, but sized in bytes rather than characters.
  expect(init.body).toBe(body);
  expect(init.keepalive).toBeUndefined();
});

test('keeps keepalive on a body exactly at the cap', async () => {
  vi.stubGlobal('CompressionStream', undefined);
  const fetchMock = stubFetch(200);
  // The cap is inclusive, and this is the boundary that matters: the browser's quota is
  // ~64 KiB, so a body of exactly the cap still fits and has to stay a keepalive request.
  const body = exactBody(60 * 1024);
  expect(new TextEncoder().encode(body).length).toBe(60 * 1024);

  await expect(send(ENDPOINT, KEY, body, { beacon: false })).resolves.toBe('ok');

  const [, init] = fetchMock.mock.calls[0]!;
  expect(init.body).toBe(body);
  expect(init.keepalive).toBe(true);
});

test('drops keepalive one byte over the cap', async () => {
  vi.stubGlobal('CompressionStream', undefined);
  const fetchMock = stubFetch(200);
  // `60 * 1024 + 1` is the first size the browser would reject: raising the cap has to
  // fail this test, or the SDK can slip back over the real ~64 KiB quota and every such
  // batch is retried for ever with the outbox blocked behind it.
  const body = exactBody(60 * 1024 + 1);
  expect(new TextEncoder().encode(body).length).toBe(60 * 1024 + 1);

  await expect(send(ENDPOINT, KEY, body, { beacon: false })).resolves.toBe('ok');

  expect(fetchMock.mock.calls[0]![1].keepalive).toBeUndefined();
});

test('beacons uncompressed through navigator.sendBeacon', async () => {
  const beacon = vi.fn().mockReturnValue(true);
  vi.stubGlobal('navigator', { ...navigator, sendBeacon: beacon });

  await expect(send(ENDPOINT, KEY, '{"hello":"world"}', { beacon: true })).resolves.toBe('ok');

  const [url, blob] = beacon.mock.calls[0]!;
  expect(url).toBe(`${ENDPOINT}/v1/batch?key=${KEY}`);
  expect(blob).toBeInstanceOf(Blob);
  expect(blob.type).toBe('text/plain');
  expect(await blobText(blob)).toBe('{"hello":"world"}');
});

test('falls back to a capped fetch when sendBeacon is missing', async () => {
  vi.stubGlobal('navigator', { ...navigator, sendBeacon: undefined });
  const fetchMock = stubFetch(200);
  const body = exactBody(60 * 1024);

  await expect(send(ENDPOINT, KEY, body, { beacon: true })).resolves.toBe('ok');

  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0]!;
  expect(url).toBe(`${ENDPOINT}/v1/batch?key=${KEY}`);
  expect(init.method).toBe('POST');
  // A body at the cap is still sent as a keepalive request on this path too.
  expect(init.keepalive).toBe(true);
  expect(await blobText(init.body as Blob)).toBe(body);
});

test('leaves keepalive off for a body over the quota', async () => {
  const fetchMock = stubFetch(200);

  await expect(send(ENDPOINT, KEY, incompressible(120 * 1024), { beacon: false })).resolves.toBe(
    'ok',
  );

  const [, init] = fetchMock.mock.calls[0]!;
  // A browser rejects a keepalive body over ~64 KiB, and that rejection would retry
  // the batch forever, so an oversized batch goes as a plain fetch instead.
  expect(new Uint8Array(init.body as Uint8Array).byteLength).toBeGreaterThan(60 * 1024);
  expect(init.keepalive).toBeUndefined();
});

test('keeps keepalive under the quota, measured after gzip', async () => {
  const fetchMock = stubFetch(200);
  const body = incompressible(50 * 1024);
  // 68 KiB of random base64 gzips to about 50 KiB: over the cap as text, under it as
  // bytes, and the cap is on the final body.
  expect(body.length).toBeGreaterThan(60 * 1024);

  await expect(send(ENDPOINT, KEY, body, { beacon: false })).resolves.toBe('ok');

  expect(fetchMock.mock.calls[0]![1].keepalive).toBe(true);
});

test('maps 503 to retry', async () => {
  stubFetch(503);
  await expect(send(ENDPOINT, KEY, '{}', { beacon: false })).resolves.toBe('retry');
});

test('maps 429 to retry', async () => {
  stubFetch(429);
  await expect(send(ENDPOINT, KEY, '{}', { beacon: false })).resolves.toBe('retry');
});

test('maps 401 to drop', async () => {
  stubFetch(401);
  await expect(send(ENDPOINT, KEY, '{}', { beacon: false })).resolves.toBe('drop');
});

test('maps a thrown fetch to retry', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('offline')));
  await expect(send(ENDPOINT, KEY, '{}', { beacon: false })).resolves.toBe('retry');
});

test('normalises a trailing slash on an endpoint passed straight to send', async () => {
  const fetchMock = stubFetch(200);

  // `send` is exported from the package, so a caller can reach it without a Client and
  // without the constructor's normalisation. `https://x//v1/batch` is a 404, which maps
  // to 'drop': the batch would be thrown away, which is why this has to hold here too.
  await expect(send('https://x/', KEY, '{}', { beacon: false })).resolves.toBe('ok');

  expect(fetchMock.mock.calls[0]![0]).toBe(`https://x/v1/batch?key=${KEY}`);
});

test('normalises a trailing slash on the beacon path too', async () => {
  const beacon = vi.fn().mockReturnValue(true);
  vi.stubGlobal('navigator', { ...navigator, sendBeacon: beacon });

  await expect(send('https://x/', KEY, '{}', { beacon: true })).resolves.toBe('ok');

  expect(beacon.mock.calls[0]![0]).toBe(`https://x/v1/batch?key=${KEY}`);
});
