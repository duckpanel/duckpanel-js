import { expect, test, vi } from 'vitest';
import { endpointName } from '../../internal/route';

import { Client } from '../src/client';
import { memoryStorage } from '../src/storage';

const endpoints = [
  ['https://api.example.com/users/8841/orders', 'api.example.com/users/*/orders'],
  ['https://API.Example.com/v1/users', 'api.example.com/v1/users'],
  ['https://api.example.com:443/a', 'api.example.com/a'],
  ['http://localhost:8080/items/42?x=1#f', 'localhost:8080/items/*'],
  ['http://localhost:80/items', 'localhost/items'],
  ['https://u:p@api.example.com/x', 'api.example.com/x'],
  ['https://api.example.com/orders/3f2a9c1e-8b7d-4c6a-9e5f-1a2b3c4d5e6f', 'api.example.com/orders/*'],
  ['https://api.example.com/commits/9fceb02d0ae598e95dc970b74767f19372d61af8', 'api.example.com/commits/*'],
  ['https://api.example.com/files/deadbeefcafe', 'api.example.com/files/deadbeefcafe'],
  ['https://api.example.com/tokens/abcDEF123456ghiJKL', 'api.example.com/tokens/*'],
  ['https://api.example.com/v2/report-2024', 'api.example.com/v2/report-2024'],
  ['https://api.example.com', 'api.example.com/'],
  ['https://api.example.com/search?q=1', 'api.example.com/search'],
] as const;

test.each(endpoints)('names %s', (url, name) => {
  expect(endpointName(url)).toBe(name);
});

test.each(['data:x', 'blob:https://h/id', 'not a url', 'ftp://h/x'])('ignores %s', url => {
  expect(endpointName(url)).toBeUndefined();
});

test('recorded endpoints omit credentials, queries and fragments', () => {
  const client = new Client({ key: 'pk_test', storage: memoryStorage(), clock: () => 0 });
  const calls = vi.spyOn(client, 'recordCall').mockImplementation(() => {});
  try {
    for (const url of [...endpoints.map(([url]) => url), 'https://u:p@h/x?token=1#f']) {
      client.recordRequest(url, 'get', 1);
    }
    expect(calls).toHaveBeenCalledTimes(endpoints.length + 1);
    for (const [name] of calls.mock.calls) expect(name).not.toMatch(/[?#@]/);
  } finally {
    client.destroy();
  }
});
