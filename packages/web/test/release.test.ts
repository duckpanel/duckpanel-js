// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import {
  branchVariables, commitVariables, gitValues, registerRelease, releaseAddress, releaseBase,
  releaseBody, releasePath, releaseSources, repositoryUrl, validRelease, webRelease,
} from '../src/upload/release';

const cases = JSON.parse(
  readFileSync(join(process.env.DUCKPANEL_CONTRACT!, 'fixtures/release-cases.json'), 'utf8'),
  (_, value) => typeof value?.repeat === 'string' ? value.repeat.repeat(value.times) : value,
);

test('release paths, lengths and web names', () => {
  for (const { release, path } of cases.paths) expect(releasePath(release)).toBe(path);
  for (const { length, character = 'a', registered } of cases.names)
    expect(validRelease(character.repeat(length))).toBe(registered);
  for (const { version, commit, release } of cases.web_names)
    expect(webRelease(version, commit)).toBe(release);
});

test('repository addresses and metadata precedence', () => {
  expect(commitVariables).toEqual(cases.commit_variables);
  expect(branchVariables).toEqual(cases.branch_variables);
  for (const { remote, repository } of cases.repositories)
    expect(repositoryUrl(remote)).toBe(repository);
  for (const row of cases.sources)
    expect(releaseSources(row.options, row.git, row.env)).toStrictEqual(row.expect);
});

test('only eligible fields reach the body', () => {
  for (const { values, body } of cases.bodies) expect(releaseBody(values)).toStrictEqual(body);
  const branch = '🚀'.repeat(500);
  expect(releaseBody({ branch })).toEqual({ branch });
});

test('address validation and selection', () => {
  for (const { address, base } of cases.addresses) expect(releaseBase(address)).toBe(base);
  const env = { DUCKPANEL_URL: 'https://example.com/env/' };
  expect(releaseAddress('https://example.com/app/', env)).toBe('https://example.com/app');
  expect(releaseAddress('', env)).toBe('https://example.com/env');
  expect(releaseAddress('', {})).toBe('https://ingest.duckpanel.io');
});

test('git values outside and inside a checkout', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'release-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  try {
    expect(gitValues(cwd)).toEqual({});
    git('init', '-b', 'main');
    expect.soft(gitValues(cwd)).toEqual({});
    const app = join(cwd, 'packages', 'app');
    mkdirSync(app, { recursive: true });
    writeFileSync(join(app, 'index.js'), '');
    git('add', 'packages/app/index.js');
    git('-c', 'user.name=test', '-c', 'user.email=', 'commit', '-m', 'init');
    const repository = 'git@github.com:acme/app.git';
    git('remote', 'add', 'origin', repository);
    const values = { commit: git('rev-parse', 'HEAD'), branch: 'main', repository };
    expect(gitValues(cwd)).toEqual(values);
    expect(gitValues(app)).toEqual(values);

    const untracked = join(cwd, 'other');
    mkdirSync(untracked);
    const sources = gitValues(untracked);
    expect.soft(sources).toEqual({});
    const commit = 'a'.repeat(40);
    expect(releaseSources({}, sources, { GITHUB_SHA: commit })).toEqual({ commit });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30_000); // a dozen git processes, slow on a busy machine

const token = 'dp_up_test_token';
const request = cases.request;

test.each([201, 200, 401, 429, 500, 302, 'timeout'] as const)('one registration attempt for %s', async status => {
  const requests: unknown[] = [];
  const server = createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    requests.push({ method: req.method, path: req.url, headers: req.headers, body: JSON.parse(data || '{}') });
    if (status === 'timeout') return;
    if (status === 302) res.setHeader('Location', '/target');
    res.writeHead(status).end(JSON.stringify({ error: token }));
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject).listen(0, '127.0.0.1', resolve);
    });
    const socket = server.address();
    if (!socket || typeof socket === 'string') throw new Error('missing port');
    const prefix = status === 200 ? '/base' : '';
    const address = 'http://127.0.0.1:' + socket.port + prefix + '/';
    const args = { address, token, values: request.body, release: '1.2.0+9fceb02' };
    const result = await registerRelease({ ...args, timeoutMs: status === 'timeout' ? 150 : undefined });
    expect(result.registered).toBe(status === 201 || status === 200);
    if (!result.registered) {
      expect(result.reason).not.toContain(token);
      if (status !== 302 && status !== 'timeout') expect(result.reason).toContain(String(status));
      if (status === 'timeout') expect(result.reason).toMatch(/time/i);
    }
    for (const release of ['', 'a'.repeat(201)])
      expect(await registerRelease({ ...args, release })).toMatchObject({ registered: false, reason: expect.any(String) });
    expect(requests).toMatchObject([{
      ...request, path: prefix + request.path,
      headers: { ...request.headers, authorization: request.headers.authorization.replace('<upload token>', token) },
    }]);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
