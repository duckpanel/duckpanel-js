import { createServer } from 'node:http';
import { expect, test, vi } from 'vitest';
import { runReleasesNew } from '../src/releases';

test('reports the fallback without printing credentials or author email', async ctx => {
  const output: string[] = [];
  for (const key of ['log', 'error', 'warn'] as const)
    vi.spyOn(console, key).mockImplementation((...args) => { output.push(args.join(' ')); });
  const server = createServer((req, res) => {
    req.resume();
    if (req.method === 'GET') return res.end('{"commits":[]}');
    res.writeHead(req.headers['content-encoding'] ? 413 : 201).end();
  });
  ctx.onTestFinished(() => { vi.restoreAllMocks(); server.close(); server.closeAllConnections(); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error();
  const token = 'example-secret';
  expect(await runReleasesNew(['test'], { DUCKPANEL_UPLOAD_TOKEN: token,
    DUCKPANEL_URL: 'http://127.0.0.1:' + address.port })).toBe(0);
  expect(output.join('')).not.toContain(token);
  expect(output.join('')).not.toContain('@');
  expect(output).toEqual(['duckpanel releases new: commit list not sent (HTTP 413)',
    'duckpanel releases new: registered test']);
}, 30000);
