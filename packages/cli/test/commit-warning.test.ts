import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';
import { history } from '../../web/test/history';

test('reports the fallback without printing credentials or author email', async ctx => {
  const { cwd, base } = history();
  const plain: unknown[] = [];
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') return res.end('{"commits":[]}');
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.headers['content-encoding']) return res.writeHead(413).end();
    expect(req.method).toBe('PUT');
    plain.push(JSON.parse(body));
    res.writeHead(201).end();
  });
  ctx.onTestFinished(() => { server.close(); server.closeAllConnections(); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error();
  const token = 'example-secret';
  // execFile rejects on a nonzero exit code.
  const { stdout, stderr } = await promisify(execFile)(process.execPath,
    [resolve('dist/duckpanel.js'), 'releases', 'new', 'test'], {
      cwd, env: { PATH: process.env.PATH, DUCKPANEL_UPLOAD_TOKEN: token,
        DUCKPANEL_URL: 'http://127.0.0.1:' + address.port },
    });
  expect(plain).toEqual([{ commit: base, branch: 'main' }]);
  expect(stdout + stderr).not.toContain(token);
  expect(stdout + stderr).not.toContain('test@example.invalid');
  expect(stderr).toBe('duckpanel releases new: commit list not sent (HTTP 413)\n');
  expect(stdout).toBe('duckpanel releases new: registered test\n');
}, 30000);
