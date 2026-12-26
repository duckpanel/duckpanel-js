import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { clock, runSymbolsUpload } from '../src/symbols/upload';
import { command, standalone } from './binary';
import { elf, fakeSymbols, fatMach } from './fake-symbols';

const token = 'dp_up_private_test';
const hash = createHash('sha256').update('BSJB').digest('hex');
let elapsed: number;
let dir: string;
let app: string;
let fake: Awaited<ReturnType<typeof fakeSymbols>>;
let options: NonNullable<Parameters<typeof fakeSymbols>[0]>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'symbols-'));
  app = join(dir, 'App');
  writeFileSync(app, 'BSJB');
  elapsed = 0;
  options = { token };
  fake = await fakeSymbols(options);
});
afterEach(() => {
  fake.close();
  rmSync(dir, { recursive: true, force: true });
});

async function run(args: string[], secret = token, rss = false) {
  const [file, argv] = command(args);
  if (rss && !standalone) argv.unshift('--require', './test/max-rss.cjs');
  let peak = 0;
  const result = await new Promise<{ code: unknown; stdout: string; stderr: string }>(resolve => {
    const child = execFile(file, argv, {
      env: { DUCKPANEL_URL: fake.url, DUCKPANEL_UPLOAD_TOKEN: secret },
      encoding: 'utf8', timeout: 175000,
    }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
    if (rss && standalone && child.pid) {
      const timer = setInterval(() => {
        const sample = spawnSync('ps', ['-o', 'rss=', '-p', String(child.pid)], { encoding: 'utf8' });
        if (sample.status === 0) peak = Math.max(peak, Number(sample.stdout));
      }, 200);
      child.once('close', () => clearInterval(timer));
    }
  });
  expect(result.stdout + result.stderr).not.toContain(token);
  return { ...result, ...(rss && { peak }) };
}
const upload = (...args: string[]) => run(['symbols', 'upload', ...args]);
const second = () => writeFileSync(join(dir, 'Other'), 'BSJB2');

test('uploads each new file once, gzip, with name and fingerprint', async () => {
  second();
  expect(await upload(dir, app)).toMatchObject({ code: 0, stdout: expect.stringContaining('uploaded ' + app + ' (4 bytes)') });
  expect(fake.requests.map(r => r.method)).toEqual(['GET', 'PUT', 'GET', 'PUT']);
  expect(fake.requests[1]).toMatchObject({
    url: '/v1/symbols?name=App&fingerprint=' + hash, headers: { 'content-encoding': 'gzip' }, bytes: 4,
  });
});

test('a file the server has is not sent', async () => {
  fake.uploads.set(hash, { state: 'done' });
  expect(await upload(app)).toMatchObject({ code: 0, stdout: 'already there ' + app + ' (done)\n' });
  expect(fake.requests).toHaveLength(1);
});

test.each(['failed', 'too_large'])('already held as %s warns unless strict makes it fail', async state => {
  fake.uploads.set(hash, { state, reason: 'conversion stopped' });
  const warning = 'warning: the server holds ' + app + ' as ' + state.replace('_', ' ') + ': conversion stopped. Not sent again.\n';
  expect(await upload(app)).toMatchObject({ code: 0, stderr: warning });
  expect(await upload(app, '--strict')).toMatchObject({ code: 1, stderr: expect.stringContaining(warning) });
  expect(fake.requests.map(r => r.method)).toEqual(['GET', 'GET']);
});

test.each([
  { resend: true, reason: 'deleted' },
  { reason: 'the original was deleted; upload it again to retry' },
])('re-sends a deleted too_large file under --wait ($reason)', async held => {
  fake.uploads.set(hash, { state: 'too_large', ...held });
  options.acceptResend = true;
  options.states = { App: { state: 'done' } };
  const result = await upload(app, '--wait', '--timeout', '2');
  expect(fake.requests.map(r => r.method)).toEqual(['GET', 'PUT', 'GET']);
  expect(result.stdout).toContain('re-sending ' + app + ': the server deleted its copy');
  expect(result.stdout).toContain('done ' + app);
  expect(result.code).toBe(0);
});

test('never re-sends a failed file even when requested', async () => {
  fake.uploads.set(hash, { state: 'failed', resend: true, reason: 'upload again' });
  expect(await upload(app)).toMatchObject({ code: 0, stderr: expect.stringContaining('Not sent again') });
  expect(fake.requests.map(r => r.method)).toEqual(['GET']);
});

test('no token skips even a missing path', async () => {
  expect(await run(['symbols', 'upload', app + 'missing'], '')).toEqual({
    code: 0, stdout: 'duckpanel symbols upload: DUCKPANEL_UPLOAD_TOKEN is not set, so no symbol files were uploaded\n', stderr: '',
  });
  expect(fake.requests).toHaveLength(0);
});

test('no symbol files', async () => {
  writeFileSync(app, '');
  expect(await upload(dir)).toEqual({ code: 0, stdout: 'no symbol files under ' + dir + ', nothing uploaded\n', stderr: '' });
});

test.each(['missing', '--unknown', '--url', ''])('usage error %s', async arg => {
  expect((await upload(...(arg ? [arg] : []))).code).toBe(2);
});

test('--url beats DUCKPANEL_URL', async () => {
  const other = await fakeSymbols({ token });
  try {
    expect((await upload(app, '--url', other.url)).code).toBe(0);
    expect(other.requests).toHaveLength(2);
    expect(fake.requests).toHaveLength(0);
  } finally { other.close(); }
});

test('symbolsUrl: flag, then env, then default', async () => {
  const { symbolsUrl } = await import('../src/symbols/upload');
  const env = { DUCKPANEL_URL: fake.url + '/' };
  expect(symbolsUrl('flag/', env)).toBe('flag');
  expect(symbolsUrl(undefined, env)).toBe(fake.url);
  expect(symbolsUrl(undefined, {})).toBe('https://ingest.duckpanel.io');
});

test('wrong token stops the run and the token is never printed', async () => {
  second();
  options.token = 'different';
  const result = await upload(dir);
  expect(result.code).toBe(1);
  expect(result.stderr.trim().split('\n')).toHaveLength(1);
  expect(result.stderr).toContain('upload token required');
  expect(fake.requests).toHaveLength(1);
});

test.each([
  ['noWorker', 'symbol conversion is not set up on this server'],
  ['limit', 'storage limit reached'],
] as const)('%s stops the run even for a 503 before the body is read', async (key, reason) => {
  second();
  options[key] = true;
  truncateSync(app, 50_000_000);
  expect(await upload(dir)).toMatchObject({ code: 1, stderr: expect.stringContaining(reason) });
  expect(fake.requests).toHaveLength(2);
});

async function timedUpload(...args: string[]) {
  vi.spyOn(clock, 'now').mockImplementation(() => elapsed);
  vi.spyOn(clock, 'sleep').mockImplementation(async ms => {
    if (!ms) throw new Error('zero delay would loop forever');
    elapsed += ms;
  });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const code = await runSymbolsUpload([dir, ...args], { DUCKPANEL_URL: fake.url, DUCKPANEL_UPLOAD_TOKEN: token });
    const stdout = log.mock.calls.flat().join('\n');
    const stderr = error.mock.calls.flat().join('\n');
    expect(stdout + stderr).not.toContain(token);
    return { code, elapsed, stdout, stderr };
  } finally {
    vi.restoreAllMocks();
  }
}

test('busy server retries the same upload until it succeeds', async () => {
  second();
  options.spoolFull = 3;
  const result = await timedUpload();
  expect(result).toMatchObject({ code: 0, elapsed: 90000, stderr: '' });
  expect(result.stdout.split('\n').filter(line => line.includes('waiting for it to catch up'))).toEqual([
    'the server is busy (symbol spool is full), waiting for it to catch up (at most 10 more minutes)',
  ]);
  expect(fake.uploads.size).toBe(2);
});

test('busy server stops the run after ten minutes', async () => {
  second();
  options.spoolFull = Infinity;
  expect(await timedUpload()).toMatchObject({
    code: 1, elapsed: 600000,
    stderr: 'duckpanel symbols upload: 503 the server is busy (symbol spool is full); try again in about 10 minutes',
  });
  expect(new Set(fake.requests.filter(r => r.method === 'PUT').map(r => r.url)).size).toBe(1);
});

test('busy server handling never waits for a missing worker', async () => {
  options.noWorker = true;
  expect(await timedUpload()).toMatchObject({ code: 1, elapsed: 0, stdout: '' });
});

test('busy server waits share one budget across uploads and polling', async () => {
  options.spoolFull = 3;
  options.busyPoll = true;
  const result = await timedUpload('--wait');
  expect(result).toMatchObject({ code: 1, elapsed: 600000 });
  expect(result.stdout.match(/at most \d+ more minutes/g)).toEqual(['at most 10 more minutes', 'at most 9 more minutes']);
  expect(result.stderr).toContain('503 the server is busy');
});

test('busy server with Retry-After zero waits one second per retry', async () => {
  options.spoolFull = Infinity;
  options.busyRetryAfter = 0;
  expect(await timedUpload()).toMatchObject({ code: 1, elapsed: 600000, stderr: expect.stringContaining('503 the server is busy') });
  expect(fake.requests.filter(r => r.method === 'PUT')).toHaveLength(601);
});

test('busy server response arriving at the polling deadline prints no busy line', async () => {
  options.busyPoll = true;
  options.onBusyPoll = () => { elapsed += 60000; };
  const result = await timedUpload('--wait', '--timeout', '60');
  expect(result.stdout).not.toContain('the server is busy');
  expect(result).toMatchObject({ code: 1, stderr: expect.stringContaining('still waiting ' + app) });
});

test('busy server polling respects --timeout', async () => {
  options.busyPoll = true;
  expect(await timedUpload('--wait', '--timeout', '60')).toMatchObject({
    code: 1, elapsed: 60000, stderr: expect.stringContaining('still waiting ' + app),
  });
});

test('429 is waited out', async () => {
  second();
  options.tooMany = 3;
  expect(await upload(dir)).toMatchObject({ code: 0, stderr: 'rate limited by the server, waiting 0 s\n'.repeat(3) });
  expect(fake.uploads.size).toBe(2);
});

test('429 reopens a PUT', async () => {
  options.throttlePut = true;
  expect((await upload(dir)).code).toBe(0);
  expect(fake.requests.map(r => r.bytes)).toEqual([0, 0, 4]);
});

test('429 stops after five repeats', async () => {
  options.tooMany = 7;
  expect(await upload(dir)).toMatchObject({ code: 1, stderr: expect.stringContaining('too many symbol uploads') });
  expect(fake.requests).toHaveLength(6);
});

test('a network error names the reason without printing the token', async () => {
  fake.close();
  const result = await upload(dir);
  expect(result.code).toBe(1);
  if (standalone) {
    expect(result.stderr.startsWith(`failed ${app}: `)).toBe(true);
    expect(result.stderr.slice(`failed ${app}: `.length)).toMatch(
      /^.+\nduckpanel symbols upload: 1 of 1 files failed\n$/,
    );
  } else expect(result.stderr).toContain('ECONNREFUSED');
});

function sparseElf(size: number) {
  const data = Buffer.alloc(152);
  data.set([127, 69, 76, 70, 1, 1]);
  data.writeUInt32LE(64, 32);
  data.writeUInt16LE(40, 46);
  data.writeUInt16LE(2, 48);
  data.writeUInt16LE(1, 50);
  data.writeUInt32LE(144, 120);
  data.writeUInt32LE(8, 124);
  data.write('.symtab', 144);
  writeFileSync(app, data);
  truncateSync(app, size);
  return statSync(app).blocks * 512 < size;
}

test('over 2 GiB fails after check and other files still upload', async ctx => {
  if (!sparseElf(2 ** 31 + 1)) ctx.skip();
  second();
  expect(await upload(dir)).toMatchObject({ code: 1, stderr: expect.stringContaining("over 2 GiB, the server's limit") });
  expect(fake.requests.map(r => r.method)).toEqual(['GET', 'GET', 'PUT']);
}, 120000);

test('a 1.1 GB file streams', async ctx => {
  const size = 1_100_000_000;
  try {
    try {
      if (!sparseElf(size)) return ctx.skip();
    } catch (error) {
      if (['ENOSPC', 'EFBIG', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) return ctx.skip();
      throw error;
    }
    const result = await run(['symbols', 'upload', app], token, true);
    expect(result.code).toBe(0);
    expect(fake.requests[1]?.bytes).toBe(size);
    const rss = standalone ? result.peak! : Number(/maxRSS (\d+)/.exec(result.stderr)?.[1]);
    expect(rss).toBeGreaterThan(0);
    console.log('maxRSS', rss, 'KiB');
    // Keep RSS far below the file size while allowing for lazy GC (190 MB measured, too close to 200 MB on busy machines).
    expect(rss * 1024).toBeLessThan(400_000_000);
  } finally { rmSync(app, { force: true }); }
}, 180000);

test('symbols help and top-level help', async () => {
  for (const args of [['symbols', '--help'], ['symbols', 'upload', '--help']])
    expect(await run(args)).toMatchObject({ code: 0, stdout: expect.stringContaining('Usage: duckpanel symbols upload') });
  const { stdout } = await run(['--help']);
  expect(stdout).toContain('symbols upload');
  expect(stdout).toContain('sourcemaps upload');
});

test('--wait reports done with the debug ids', async () => {
  options.states = { App: { state: 'done', debug_ids: ['one', 'two'].map(debug_id => ({ debug_id, state: 'done' })) } };
  expect(await upload(app, '--wait')).toMatchObject({ code: 0, stdout: expect.stringContaining(`done ${app} (one, two)\n`) });
});

test('--wait reports failed and too large with the reason, exit 1', async () => {
  second();
  options.states = { App: { state: 'failed', reason: 'invalid' }, Other: { state: 'too_large', reason: 'size' } };
  const result = await upload(dir, '--wait');
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(`failed ${app}: invalid\ntoo large ${join(dir, 'Other')}: size\n`);
});

test('--wait --timeout 0 reports still waiting and exits 1', async () => {
  expect(await upload(app, '--wait', '--timeout', '0')).toMatchObject({
    code: 1, stderr: expect.stringContaining('still waiting ' + app),
  });
});

test.each(['waiting', 'converting'])('--wait also covers files already there in %s', async state => {
  fake.uploads.set(hash, { state });
  const result = await upload(app, '--wait', '--timeout', '1');
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('still waiting ' + app);
  expect(fake.requests.map(r => r.method)).toEqual(['GET', 'GET']);
});

test.each([['--timeout', '1'], ['--wait', '--timeout', '-1'], ['--wait', '--timeout', 'x']])(
  'invalid timeout %s %s %s', async (...args) => {
    expect((await upload(app, ...args)).code).toBe(2);
  },
);

test('429 during --wait does not outlast --timeout', async () => {
  options.throttlePoll = true;
  const start = Date.now();
  const result = await upload(app, '--wait', '--timeout', '1');
  expect(Date.now() - start).toBeLessThan(5000);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('rate limited by the server');
  expect(result.stderr).toContain('still waiting ' + app);
});

test('--wait polls again after five seconds until done', async () => {
  options.states = { App: [
    { state: 'waiting' },
    { state: 'done', debug_ids: [{ debug_id: 'one', state: 'done' }] },
  ] };
  const start = Date.now();
  const result = await upload(app, '--wait', '--timeout', '12');
  expect(result.code).toBe(0);
  expect(result.stdout).toContain(`done ${app} (one)\n`);
  expect(fake.requests.map(r => r.method)).toEqual(['GET', 'PUT', 'GET', 'GET']);
  expect(Date.now() - start).toBeGreaterThanOrEqual(5000);
}, 15000);

test('an R8 mapping uploads as is', async () => {
  const path = join(dir, 'mapping.txt');
  const data = '# pg_map_id: 0abc299\na.B -> c:\n';
  writeFileSync(path, data);
  const fingerprint = createHash('sha256').update(data).digest('hex');
  expect(await upload(path)).toMatchObject({ code: 0, stdout: `uploaded ${path} (${data.length} bytes)\n` });
  expect(fake.requests[1]).toMatchObject({
    method: 'PUT', url: '/v1/symbols?name=mapping.txt&fingerprint=' + fingerprint, bytes: data.length,
  });
  expect(fake.uploads.has(fingerprint)).toBe(true);
});

test('symbols upload help lists R8 mappings', async () => {
  expect((await upload('--help')).stdout).toContain('R8 / ProGuard mapping');
});

const flag = '--dart-obfuscation-map';
const mapData = ' \n[]';
const sha = createHash('sha256').update(mapData).digest('hex');
const id = 'ab'.repeat(16);
function dart() {
  const map = join(dir, 'map.json');
  writeFileSync(map, mapData);
  writeFileSync(join(dir, 'a.symbols'), elf('.symtab', true, true, id));
  return map;
}

test('uploads the Dart map after symbols in distinct build order', async () => {
  const map = dart();
  const other = '01'.repeat(16);
  writeFileSync(join(dir, 'b.symbols'), elf('.symtab', true, true, other));
  writeFileSync(join(dir, 'c.symbols'), elf('.debug_info', true, true, id));
  const result = await upload(dir, flag, map);
  expect(result.code).toBe(0);
  const puts = fake.requests.filter(r => r.method === 'PUT').map(r => r.url);
  expect(puts.slice(3)).toEqual([other, id].map(i => '/v1/symbols?name=map.json&fingerprint=' + sha + '&debug_id=' + i));
  for (const i of [id, other]) expect(result.stdout).toContain('uploaded ' + map + ' for build ' + i);
});

test('checks an existing Dart map by build', async () => {
  const map = dart();
  fake.uploads.set(sha + '-' + id, { state: 'done' });
  expect((await upload(dir, flag, map)).stdout).toContain('already there ' + map + ' for build ' + id);
  expect(fake.requests.filter(r => r.url?.includes(sha)).map(r => r.url)).toEqual([
    '/v1/symbols/check?fingerprint=' + sha + '&debug_id=' + id,
  ]);
});

test('resends and polls the Dart map by build', async () => {
  const map = dart();
  fake.uploads.set(sha + '-' + id, { state: 'too_large', resend: true });
  options.acceptResend = true;
  options.states = { 'map.json': { state: 'done' }, App: { state: 'done' }, 'a.symbols': { state: 'done' } };
  const result = await upload(dir, flag, map, '--wait', '--timeout', '2');
  expect(result.code).toBe(0);
  expect(result.stdout).toContain('done ' + map + ' for build ' + id);
  expect(fake.requests.filter(r => r.url?.includes(sha + '&debug_id=' + id)).map(r => r.method)).toEqual(['GET', 'PUT', 'GET']);
});

test('refuses Dart map errors before sending anything', async () => {
  const map = dart();
  for (const args of [[], ['--wait'], [dir], [map + '.missing'], [app], [map]]) {
    const result = await upload(app, flag, ...args);
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/^duckpanel symbols upload: /);
    if (args[0] === app) expect(result.stderr).toContain('is not a Dart obfuscation map (a JSON array)');
    if (args[0] === map) expect(result.stderr).toContain('needs the Dart .symbols files');
  }
  expect(fake.requests).toHaveLength(0);
});

test('without a token skips reading the Dart map', async () => {
  expect(await run(['symbols', 'upload', app, flag, app + '.missing'], '')).toEqual({
    code: 0, stdout: 'duckpanel symbols upload: DUCKPANEL_UPLOAD_TOKEN is not set, so no symbol files were uploaded\n', stderr: '',
  });
});

test('both help screens list the Dart map option', async () => {
  expect((await run(['--help'])).stdout).toContain(flag);
  expect((await upload('--help')).stdout).toContain(flag);
});

test('the token is never printed on the Dart map path', async () => {
  dart();
  const map = join(dir, token + '.json');
  const label = join(dir, '[redacted].json');
  writeFileSync(map, mapData);
  options.states = { [token + '.json']: { state: 'done' }, App: { state: 'done' }, 'a.symbols': { state: 'done' } };
  const result = await upload(dir, flag, map, '--wait', '--timeout', '2');
  expect(result.code).toBe(0);
  expect(result.stdout).toContain('uploaded ' + label + ' for build ' + id);
  expect(result.stdout).toContain('done ' + label + ' for build ' + id);

  writeFileSync(map, '{}');
  const refused = await upload(dir, flag, map);
  expect(refused.code).toBe(2);
  expect(refused.stderr).toContain(label + ' is not a Dart obfuscation map');
});

test('summarizes build files and copies once before uploading', async () => {
  writeFileSync(join(dir, 'demo.o'), elf('.symtab', true, true, '', 1));
  mkdirSync(join(dir, 'CMakeFiles'));
  writeFileSync(join(dir, 'CMakeFiles/probe.bin'), elf('.symtab'));
  writeFileSync(join(dir, 'weak.so'), elf('.symtab', true, true, id));
  const data = elf('.debug_info', true, true, id);
  const lib = join(dir, 'lib.so');
  writeFileSync(lib, data);
  const result = await upload(dir);
  expect(result.stdout).toBe('skipped 3 files not worth sending (2 object or CMake build files, 1 extra copy of a library)\n' +
    'uploaded ' + app + ' (4 bytes)\nuploaded ' + lib + ' (' + data.length + ' bytes)\n');
  expect(fake.requests.filter(r => r.method === 'PUT').map(r => r.url)).toEqual([
    '/v1/symbols?name=App&fingerprint=' + hash,
    '/v1/symbols?name=lib.so&fingerprint=' + createHash('sha256').update(data).digest('hex'),
  ]);
});

test('summarizes objects even when nothing remains', async () => {
  writeFileSync(app, elf('.symtab', true, true, '', 1));
  expect((await upload(dir)).stdout).toBe('skipped 1 file not worth sending (1 object or CMake build file)\n' +
    'no symbol files under ' + dir + ', nothing uploaded\n');
});

const lineFlag = '--il2cpp-line-map';
const lineName = 'LineNumberMappings.json';
const lineData = ' \n{}';
const lineSha = createHash('sha256').update(lineData).digest('hex');
const library = 'libil2cpp.so';
function lineMap() {
  const path = join(dir, lineName);
  writeFileSync(path, lineData);
  return path;
}

test('IL2CPP uploads and waits per ABI, then skips existing maps', async () => {
  const map = lineMap();
  const ids = ['01'.repeat(20), id] as const;
  for (const [abi, build] of [['arm64-v8a', id], ['armeabi-v7a', ids[0]]] as const) {
    mkdirSync(join(dir, abi));
    writeFileSync(join(dir, abi, library), elf('.symtab', true, true, build));
  }
  options.states = { App: { state: 'done' }, [library]: { state: 'done' }, [lineName]: { state: 'done' } };
  const result = await upload(dir, lineFlag, map, '--wait', '--timeout', '2');
  expect(result.code).toBe(0);
  const puts = fake.requests.filter(r => r.method === 'PUT');
  expect(puts.slice(3).map(r => r.url)).toEqual(ids.map(i =>
    '/v1/symbols?name=' + lineName + '&fingerprint=' + lineSha + '&debug_id=' + i));
  fake.requests.length = 0;
  const again = await upload(dir, lineFlag, map);
  expect(again.code).toBe(0);
  expect(fake.requests.some(r => r.method === 'PUT')).toBe(false);
  for (const [index, build] of ids.entries()) {
    const label = map + ' for ' + library + ' ' + build;
    expect(puts[index + 3]).toMatchObject({ bytes: lineData.length, headers: { 'content-encoding': 'gzip' } });
    expect(result.stdout).toContain('uploaded ' + label + ' (4 bytes)');
    expect(result.stdout).toContain('done ' + label);
    expect(again.stdout).toContain('already there ' + label + ' (done)');
    expect(fake.requests.map(r => r.url)).toContain('/v1/symbols/check?fingerprint=' + lineSha + '&debug_id=' + build);
  }
});

const assembly = 'GameAssembly.dylib';
const first = '11111111-2222-3333-4444-555555555555';
const last = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

test('IL2CPP sends each dSYM slice after the Dart map', async () => {
  const dwarf = join(dir, assembly + '.dSYM/Contents/Resources/DWARF');
  mkdirSync(dwarf, { recursive: true });
  writeFileSync(join(dwarf, assembly), fatMach(last, first));
  const result = await upload(dir, lineFlag, lineMap(), flag, dart());
  expect(result.code).toBe(0);
  expect(fake.requests.filter(r => r.method === 'PUT' && r.url?.includes('debug_id')).map(r => r.url)).toEqual([
    '/v1/symbols?name=map.json&fingerprint=' + sha + '&debug_id=' + id,
    ...[first, last].map(i => '/v1/symbols?name=' + lineName + '&fingerprint=' + lineSha + '&debug_id=' + i),
  ]);
});

test('IL2CPP refuses invalid arguments and absent libraries before upload', async () => {
  for (const args of [[], ['--wait'], [dir], [app + '.missing'], [app]]) {
    const result = await upload(app, lineFlag, ...args);
    expect(result.code).toBe(2);
    if (args[0] === app) expect(result.stderr).toContain(app + ' is not an IL2CPP line map (a JSON object)');
  }
  expect(await upload(app, lineFlag, lineMap())).toMatchObject({
    code: 2, stdout: '',
    stderr: 'duckpanel symbols upload: --il2cpp-line-map needs libil2cpp.so, GameAssembly.dylib or UnityFramework (or their dSYMs) under the given paths, to read their debug id; none found, nothing uploaded. Run it after the build (for an exported Android project, after Gradle has built libil2cpp.so)\n',
  });
  expect(fake.requests).toHaveLength(0);
});

test('IL2CPP skips reading the map without a token', async () => {
  expect((await run(['symbols', 'upload', app, lineFlag, app + '.missing'], '')).code).toBe(0);
  expect(fake.requests).toHaveLength(0);
});

test('IL2CPP retries a busy map PUT and stops on 401 without printing the token', async () => {
  writeFileSync(join(dir, assembly), fatMach(first, last));
  fake.uploads.set(hash, { state: 'done' });
  options.spoolFull = 1;
  const map = join(dir, token + '.json');
  writeFileSync(map, lineData);
  expect(await timedUpload(lineFlag, map)).toMatchObject({ code: 0, elapsed: 30000 });
  expect(fake.requests.filter(r => r.method === 'PUT').map(r => r.url?.split('debug_id=')[1])).toEqual([first, first, last]);
  options.token = 'different';
  fake.requests.length = 0;
  expect((await upload(join(dir, assembly), lineFlag, map)).code).toBe(1);
  expect(fake.requests).toHaveLength(1);
  expect(fake.requests[0]?.url).toContain('debug_id=' + first);
});
