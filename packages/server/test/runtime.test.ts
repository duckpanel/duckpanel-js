import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { gunzipSync } from 'node:zlib';
import { expect, test } from 'vitest';

for (const runtime of ['node', 'bun', 'deno', 'workerd']) {
  const modes = runtime === 'workerd' ? ['worker'] : ['normal', 'SIGTERM', 'SIGINT', 'app'];
  if (runtime === 'node' || runtime === 'bun') modes.push('crash', 'caught', 'reject', 'cleanup');
  test.each(modes)(runtime + ' %s', async mode => {
    const events: any[] = [];
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      events.push(...JSON.parse((body[0] === 31 ? gunzipSync(body) : body).toString()).events);
      res.end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw Error();
    const flags = runtime === 'deno' ? ['run', '-A'] : runtime === 'workerd' ? ['--conditions=workerd'] : [];
    const child = spawn(runtime === 'workerd' ? 'node' : runtime,
      [...flags, 'test/runtime.mjs', 'http://127.0.0.1:' + address.port, mode],
      { timeout: 4000, killSignal: 'SIGKILL' });
    let stderr = '';
    child.stderr.on('data', data => stderr += data);
    child.stdout.once('data', () => child.kill(mode === 'SIGINT' ? 'SIGINT' : 'SIGTERM'));
    try {
      const status = await once(child, 'close');
      if (mode === 'app') return expect(status, stderr).toEqual([42, null]);
      expect(status, stderr).toEqual(mode.startsWith('SIG') ? [null, mode] : [['crash', 'reject'].includes(mode) ? 1 : 0, null]);
      expect(events[0], stderr).toMatchObject({ event: 'done', props: { $runtime: runtime } });
      if (['crash', 'reject'].includes(mode)) {
        expect(stderr).toContain('test crash');
        expect(events[1]).toMatchObject({ event: '$error', distinct_id: '$server' });
        expect(events[1].props).toMatchObject({ $handled: false, $fatal: true });
      }
      if (mode === 'caught') {
        expect(events[1]).toMatchObject({ event: '$error', distinct_id: '$server' });
        expect(events[1].props).toMatchObject({ $handled: false, $fatal: false });
      }
    } finally {
      server.close();
    }
  });
}
