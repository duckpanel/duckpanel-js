import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { buffer } from 'node:stream/consumers';
import { gunzipSync } from 'node:zlib';
import { expect, it } from 'vitest';

// Electron resolves its executable and installs it on demand after npm ci.
const executable: string = createRequire(import.meta.url)('electron');

it('sends main and renderer events as one user and quits unaided', async () => {
  const fixture = realpathSync('test/e2e/main.cjs');
  const events: { event: string; distinct_id: string; props: Record<string, unknown> }[] = [];
  let log = '';
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') {
      if (req.url === '/page.html') {
        return res.writeHead(200, { 'Content-Type': 'text/html' }).end(readFileSync('test/e2e/page.html'));
      }
      if (/^\/[\w-]+\.js$/.test(req.url!)) {
        return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(readFileSync('dist' + req.url));
      }
      return res.writeHead(204).end();
    }
    const body = await buffer(req);
    if (req.method === 'PUT') {
      log = gunzipSync(body).toString();
      return res.writeHead(204).end();
    }
    const batch = JSON.parse((body[0] === 0x1f ? gunzipSync(body) : body).toString());
    for (const event of batch.events) events.push({ ...event, sdk: batch.sdk.name });
    const id = batch.events.find((event: { event: string }) => event.event === '$error')?.props.$attachments?.[0]?.id;
    res.end(JSON.stringify({ attachments: id ? [{ id, token: 'test' }] : [] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing port');
  const profile = realpathSync(mkdtempSync('.electron-'));
  const child = spawn(executable, [`--user-data-dir=${profile}`, fixture], {
    detached: true, stdio: 'inherit',
    env: { ...process.env, ENDPOINT: `http://127.0.0.1:${address.port}`, ELECTRON_RUN_AS_NODE: undefined },
  });
  try {
    expect(await once(child, 'exit', { signal: AbortSignal.timeout(20_000) })).toEqual([0, null]);
    for (const event of ['from_main', 'from_renderer']) {
      expect(events.filter(e => e.event === event)).toEqual([
        expect.objectContaining({ distinct_id: 'u1', sdk: 'electron' }),
      ]);
    }
    for (const { props } of events) expect(props).not.toHaveProperty('$release');
    expect(log).toContain('from page');
    const props = (name: string) => events.filter(e => e.event === name).map(e => e.props);
    expect(props('$screen_load')).toContainEqual(expect.objectContaining({ $screen_name: 'Home' }));
    expect(props('$frustration')).toMatchObject([
      { $kind: 'rage_click', $target: 'button#pay', $count: 3 },
      { $kind: 'dead_click', $target: 'div[role=button]#help' },
    ]);
    const hangs = props('$hang').filter(p => typeof p.$duration_ms === 'number' && p.$duration_ms >= 500);
    expect(hangs).toContainEqual(expect.objectContaining({ $screen_name: 'Home', $duration_ms: expect.any(Number) }));
    expect(props('$web_vitals')).toMatchObject([{ $page: '/page.html', $fcp_ms: expect.any(Number) }]);
    const starts = props('$app_start');
    expect(starts).toMatchObject([{ $start_kind: 'cold' }]);
    expect(starts[0]!.$duration_ms).toBeGreaterThan(0);
    expect(starts[0]!.$duration_ms).toBeLessThan(60_000);
    const host = `127.0.0.1:${address.port}`;
    expect(props('$network_stats').map(p => p.$endpoint)).toEqual(expect.arrayContaining([
      `${host}/api/orders/*`, `${host}/main/*`,
    ]));
    expect(events.filter(e => e.event === '$error')).toMatchObject([
      { props: { $error_message: 'renderer failure' } },
      { props: {
        $error_type: 'killed', $mechanism: 'exit', $fatal: true,
        $error_message: 'renderer process gone: killed',
      } },
      { props: {
        $error_type: 'Hang', $mechanism: 'hang', $fatal: false,
        $frames: expect.arrayContaining([expect.objectContaining({
          function: 'blockMain', file: expect.stringMatching(/main\.cjs$/), in_app: true,
        })]),
      } },
    ]);
  } finally {
    server.close();
    server.closeAllConnections();
    if (child.pid) {
      // detached gives the fixture its own process group, including orphaned helpers.
      const remaining = () => spawnSync('pgrep', ['-g', String(child.pid), '.']).status;
      try {
        await expect.poll(remaining, { timeout: 1000 }).toBe(1);
      } catch (error) {
        process.kill(-child.pid, 'SIGKILL');
        await expect.poll(remaining).toBe(1);
        throw error;
      } finally {
        rmSync(profile, { recursive: true, force: true });
      }
    }
  }
}, 30_000);
