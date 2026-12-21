import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { buffer } from 'node:stream/consumers';
import { gunzipSync } from 'node:zlib';
import { expect, it } from 'vitest';

// Electron resolves its executable and installs it on demand after npm ci.
const executable: string = createRequire(import.meta.url)('electron');

it('sends main and renderer events as one user and quits unaided', async () => {
  const fixture = realpathSync('test/e2e/main.cjs');
  const events: { event: string; distinct_id: string }[] = [];
  const server = createServer(async (req, res) => {
    const body = await buffer(req);
    const batch = JSON.parse((body[0] === 0x1f ? gunzipSync(body) : body).toString());
    for (const event of batch.events) events.push({ ...event, sdk: batch.sdk.name });
    res.writeHead(204).end();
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
    expect(events.filter(e => e.event === '$error')).toMatchObject([
      { props: { $error_message: 'renderer failure' } },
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
