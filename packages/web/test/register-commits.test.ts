// @vitest-environment node
import { randomBytes } from 'node:crypto';
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { gunzipSync } from 'node:zlib';
import { expect, onTestFinished, test, vi } from 'vitest';
import { registerRelease } from '../src/upload/release';
import { history } from './history';

function fixture(file: string) {
  return readFileSync('test/fixtures/release-commits/' + file, 'utf8');
}

async function exercise(scenario: string, answer = '02-new') {
  const { cwd, base, commit, git } = history();
  if (scenario === 'detached') git('switch', '--detach');
  if (scenario === 'expired') git('remote', 'add', 'origin', 'https://example.invalid/app.git');
  let folder = cwd;
  let head = base;
  if (scenario === 'known') head = commit('next');
  if (scenario === 'large') {
    for (let i = 0; i < 13; i++) {
      const dir = randomBytes(100).toString('hex');
      mkdirSync(cwd + '/' + dir);
      for (let j = 0; j < 200; j++) {
        const file = dir + '/' + randomBytes(100).toString('hex');
        writeFileSync(cwd + '/' + file, '');
      }
    }
    git('add', '.');
    head = commit('large');
  }
  if (scenario === 'missing') {
    vi.stubEnv('PATH', '');
    onTestFinished(() => { vi.unstubAllEnvs(); });
  }
  if (scenario === 'outside') vi.stubEnv('GIT_CEILING_DIRECTORIES', cwd);
  if (scenario === 'outside' || scenario === 'untracked') {
    folder += '/other';
    mkdirSync(folder);
    onTestFinished(() => { vi.unstubAllEnvs(); });
  }
  const calls: string[] = [];
  const lines: string[] = [];
  const bodies: any[] = [];
  const server = createServer(async (req, res) => {
    expect(req.headers.authorization).toBe('Bearer secret');
    const get = req.method === 'GET';
    const gzip = req.headers['content-encoding'] === 'gzip';
    calls.push(get ? 'GET' : gzip ? 'gzip' : 'plain');
    if (get) {
      expect(req.url).toBe(scenario === 'detached' ? '/v1/release-commits' : '/v1/release-commits?branch=main');
      if (scenario === 'git') git('update-ref', '-d', 'HEAD');
    } else {
      expect(req.method).toBe('PUT');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks);
      bodies.push(JSON.parse((gzip ? gunzipSync(raw) : raw).toString()));
      if (!gzip) return res.writeHead(201).end();
    }
    const file = get && scenario !== 'get' ? '01-none' : answer || '02-new';
    if (file === 'timeout') return;
    if (/^\d+$/.test(file)) return res.writeHead(Number(file)).end();
    if (file === 'invalid') return res.end('{"commits":[1]}');
    if (get && scenario === 'long') return res.end(JSON.stringify({ commits: [...Array(20).fill('invalid'), head] }));
    if (get && (scenario === 'known' || scenario === 'empty')) return res.end(JSON.stringify({ commits: [base] }));
    const [status, ...body] = fixture(file + '.answer.json').split('\n');
    res.writeHead(Number(status!.split(' ')[1])).end(body.join('\n'));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  if (!address || typeof address === 'string') throw Error();
  const values = { commit: scenario === 'different' ? 'a'.repeat(40) : head,
    ...scenario === 'expired' && { repository: 'https://example.invalid/app' },
    ...scenario !== 'detached' && { branch: 'main' } };
  const result = await registerRelease({
    address: 'http://127.0.0.1:' + address.port, token: 'secret', release: 'test', values: scenario === 'expired' ? {} : values,
    cwd: folder, env: scenario === 'off' ? { DUCKPANEL_UPLOAD_COMMITS: 'FaLsE' } : {},
    warn: line => lines.push(line), commitTimeoutMs: scenario === 'expired' ? 0 : answer === 'timeout' ? 1500 : 20000,
  });
  expect(result).toEqual({ registered: true });
  return { calls, lines, bodies, values };
}

async function expectPlainRegistration(scenario: string, answer?: string) {
  const { calls, lines, bodies, values } = await exercise(scenario, answer);
  expect(calls.filter(call => call === 'plain')).toHaveLength(1);
  expect(calls.at(-1)).toBe('plain');
  expect(bodies.at(-1)).toEqual(values);
  expect(bodies.at(-1)).not.toHaveProperty('commits');
  expect(bodies.at(-1)).not.toHaveProperty('commits_partial');
  expect(lines.join('')).not.toContain('test@example.invalid');
  expect(lines.join('')).not.toContain('secret');
  return { calls, lines };
}

test.each(['02-new', '04-partial', '05-known', '07-broken', '08-kept', '09-resolved', '14-pending'])(
  'accepts %s once', async answer => {
    const { calls, lines, bodies } = await exercise(answer === '02-new' ? 'known' : 'success', answer);
    expect(calls).toEqual(['GET', 'gzip']);
    expect(lines).toEqual([]);
    const recorded = JSON.parse(fixture((answer === '02-new' ? answer : '04-partial') + '.request.http').split('\n\n')[1]!);
    expect(Object.keys(bodies[0]).sort()).toEqual(Object.keys({ commits_partial: false, ...recorded }).sort());
    expect(bodies[0].commits_partial).toBe(recorded.commits_partial ?? false);
    expect(bodies[0].commits).toEqual([{ id: bodies[0].commit, message: expect.any(String),
      author: { name: expect.any(String), email: expect.any(String) }, time: expect.any(String), files: ['file'] }]);
  }, 30000);

test.each(['missing', 'outside', 'untracked', 'off', 'different'])('skips %s', async scenario => {
  expect(await expectPlainRegistration(scenario)).toMatchObject({ calls: ['plain'], lines: [] });
}, 30000);

test.each([
  ['git', '', 'git'], ['large', '', 'too large'], ['get', 'invalid', 'no answer'],
  ['get', '10-unauthorized', 'HTTP 401'], ['get', '11-rate', 'HTTP 429'], ['get', '500', 'HTTP 500'],
  ['get', 'timeout', 'no answer'], ['put', '13-old-server', 'HTTP 400'], ['put', '12-oversize', 'HTTP 413'],
  ['put', '429', 'HTTP 429'], ['put', '500', 'HTTP 500'], ['put', 'timeout', 'no answer'], ['put', '15-encoding', 'HTTP 415'],
])('falls back for %s %s', async (scenario, answer, reason) => {
  const { calls, lines } = await expectPlainRegistration(scenario!, answer);
  expect(calls).toEqual(scenario === 'put' ? ['GET', 'gzip', 'plain'] : ['GET', 'plain']);
  expect(lines).toEqual(['commit list not sent (' + reason + ')']);
}, 30000);

test('omits the query on a detached HEAD', async () => {
  expect((await exercise('detached')).calls).toEqual(['GET', 'gzip']);
}, 30000);

test('registers silently without a list when HEAD is already known', async () => {
  expect(await expectPlainRegistration('empty')).toMatchObject({ calls: ['GET', 'plain'], lines: [] });
}, 30000);

test('uses only the first 20 ids in a longer answer', async () => {
  const { calls, lines, bodies } = await exercise('long');
  expect(calls).toEqual(['GET', 'gzip']);
  expect(lines).toEqual([]);
  expect(bodies[0].commits_partial).toBe(true);
  expect(bodies[0].commits).toHaveLength(1);
}, 30000);

test('keeps Git metadata when the commit-list budget is zero', async () => {
  expect(await expectPlainRegistration('expired')).toMatchObject({ calls: ['plain'], lines: ['commit list not sent (git)'] });
}, 30000);
