import { expect, test, vi } from 'vitest';
import { DEFAULT_ENDPOINT, resolveEndpoint, init, memoryStorage, Client } from '../src/index';

const warning = 'duckpanel: invalid endpoint; expected an http(s) base URL without query or fragment';

test('resolves the contract endpoint cases without sending', () => {
  expect(DEFAULT_ENDPOINT).toBe('https://ingest.duckpanel.io');
  expect(resolveEndpoint()).toBe(DEFAULT_ENDPOINT);
  for (const value of [null, '', '   ']) expect(resolveEndpoint(value)).toBe(DEFAULT_ENDPOINT);
  for (const url of ['https://ingest.acme.dev', 'https://ingest.acme.dev///', 'http://localhost:8090/duckpanel/']) {
    expect(resolveEndpoint(url)).toBe(url.replace(/\/+$/, ''));
  }
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  for (const value of ['ftp://x.example', 'x.example', 'https://x.example/?a=1', 'https://x.example/#f', 42, 'https://x?', 'https://x#', 'http:///x']) {
    expect(resolveEndpoint(value)).toBeNull();
    expect(warn.mock.calls).toEqual([[warning]]);
    warn.mockClear();
  }
  warn.mockRestore();
});

test('refusal ignores events and allows a corrected init with a prefix', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
  const opts = { key: 'key', storage: memoryStorage(), captureErrors: false };
  const refused = init({ ...opts, endpoint: 'ftp://x' });
  expect(warn.mock.calls).toEqual([[warning]]);
  refused.track('ignored');
  await refused.flush();
  expect(fetch).not.toHaveBeenCalled();
  const client = init({ ...opts, endpoint: 'http://localhost/prefix/' });
  client.track('accepted');
  await client.flush();
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(['http://localhost/prefix/v1/batch?key=key']);
  (client as Client).destroy();
  vi.restoreAllMocks();
});
