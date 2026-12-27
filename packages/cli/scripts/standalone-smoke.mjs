#!/usr/bin/env node
/**
 * Runs one self-contained duckpanel file against a stand-in server on 127.0.0.1 and checks what
 * it sends: `node standalone-smoke.mjs <file>`. The file is started with an environment that has
 * no PATH to Node or git, and always with the stand-in's loopback address, so nothing leaves the
 * machine. It needs only Node's own modules, so it also runs in a bare container.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';

const file = process.argv[2];
if (!file) {
  console.error('usage: node standalone-smoke.mjs <duckpanel file>');
  process.exit(2);
}
const bin = resolve(file);
const TOKEN = 'dp_up_smoke_token';
const DEBUG_ID = '3f2a7c58-9b1d-4e64-8a01-6d3c5b7e9f21';
const SYMBOLS = 'BSJB';

const releases = new Set();
const seen = [];
const server = createServer((request, response) => {
  const chunks = [];
  request.on('data', (chunk) => chunks.push(chunk));
  request.on('end', () => {
    const { pathname } = new URL(request.url, 'http://127.0.0.1');
    const body = Buffer.concat(chunks);
    let status = 404;
    let answer = { error: 'unknown' };
    if (request.headers.authorization !== `Bearer ${TOKEN}`) {
      status = 401;
    } else if (request.method === 'PUT' && pathname.startsWith('/v1/releases/')) {
      status = releases.has(pathname) ? 200 : 201;
      releases.add(pathname);
      answer = {};
    } else if (request.method === 'PUT' && pathname.startsWith('/v1/sourcemaps/')) {
      status = 200;
      answer = { debug_id: pathname.split('/').pop(), new: true, bytes: gunzipSync(body).length };
    } else if (request.method === 'PUT' && pathname === '/v1/symbols') {
      status = 202;
      answer = { id: 1, state: 'waiting', debug_ids: [], reason: null };
    }
    seen.push({ line: `${request.method} ${request.url} -> ${status}`, method: request.method, pathname, body });
    console.log(`  server: ${request.method} ${request.url} -> ${status}`);
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(answer));
  });
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const url = `http://127.0.0.1:${server.address().port}`;

const work = mkdtempSync(join(tmpdir(), 'duckpanel-smoke-'));
const empty = join(work, 'empty-path');
const run = (...args) =>
  new Promise((done) => {
    execFile(
      bin,
      args,
      { cwd: work, encoding: 'utf8', timeout: 120_000, env: { PATH: empty, DUCKPANEL_URL: url, DUCKPANEL_UPLOAD_TOKEN: TOKEN } },
      (error, stdout, stderr) => {
        const status = typeof error?.code === 'number' ? error.code : error ? 1 : 0;
        if (error && typeof error.code !== 'number') stderr += String(error);
        done({ status, stdout, stderr });
      },
    );
  });

let failed = 0;
function check(what, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok || !detail ? '' : `\n     ${detail}`}`);
  if (!ok) failed++;
}
const show = (r) => JSON.stringify(r);

try {
  let r = await run('--version');
  check('--version says it is the standalone build', r.status === 0 && /^\d+\.\d+\.\d+ \(standalone\)\n$/.test(r.stdout), show(r));

  r = await run('releases', 'new', '1.4.0', '--commit', 'a'.repeat(40), '--branch', 'main');
  check('releases new registers a release (201)', r.status === 0 && r.stdout.includes('registered 1.4.0') && seen.at(-1)?.line.endsWith('/v1/releases/1.4.0 -> 201'), show(r));
  check('the release carries the commit and branch', seen.at(-1)?.body.toString() === JSON.stringify({ commit: 'a'.repeat(40), branch: 'main' }), seen.at(-1)?.body.toString());

  r = await run('releases', 'new', '1.4.0');
  check('registering it again succeeds (200)', r.status === 0 && seen.at(-1)?.line.endsWith('-> 200'), show(r));

  const maps = join(work, 'dist');
  const map = JSON.stringify({ version: 3, file: 'app.js', sources: ['src/app.ts'], sourcesContent: ['export const answer = 42;\n'], names: [], mappings: 'AAAA', debugId: DEBUG_ID });

  mkdirSync(maps);
  writeFileSync(join(maps, 'app.js.map'), map);
  r = await run('sourcemaps', 'upload', maps);
  const sent = seen.at(-1);
  check('sourcemaps upload sends the map, gzipped (200)', r.status === 0 && sent?.pathname === `/v1/sourcemaps/${DEBUG_ID}` && gunzipSync(sent.body).toString() === map, show(r));

  const symbols = join(work, 'App.pdb');
  writeFileSync(symbols, SYMBOLS);
  r = await run('symbols', 'upload', symbols);
  const put = seen.at(-1);
  const fingerprint = createHash('sha256').update(SYMBOLS).digest('hex');
  check(
    'symbols upload checks, then sends the file, gzipped (202)',
    r.status === 0 && seen.at(-2)?.method === 'GET' && put?.method === 'PUT' && put.pathname === '/v1/symbols' && gunzipSync(put.body).toString() === SYMBOLS && put.line.includes(fingerprint),
    show(r),
  );
} finally {
  server.close();
  server.closeAllConnections();
  rmSync(work, { recursive: true, force: true });
}

console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
process.exit(failed ? 1 : 0);
