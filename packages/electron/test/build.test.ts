import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { afterPack, postPackage, registerRelease } from '../src/build';

const { request } = JSON.parse(readFileSync(join(process.env.DUCKPANEL_CONTRACT!, 'fixtures/release-cases.json'), 'utf8'));
const token = 'example-upload-secret';
const ci = {
  GITHUB_SHA: 'a'.repeat(40), GITHUB_HEAD_REF: 'feature',
  GITHUB_SERVER_URL: 'https://example.com', GITHUB_REPOSITORY: 'acme/app',
};
const requests: { method?: string; path?: string; headers: object; body: unknown }[] = [];
const logs: string[] = [];
const warnings: string[] = [];
let projectDir: string;
let env: NodeJS.ProcessEnv;
let status: number;
let commitStatus: number;
let server: ReturnType<typeof createServer>;

beforeEach(async () => {
  projectDir = mkdtempSync(join(tmpdir(), 'electron-release-'));
  expect(() => git('rev-parse', '--show-toplevel')).toThrow();
  requests.length = logs.length = warnings.length = 0;
  vi.spyOn(console, 'log').mockImplementation((...args) => { logs.push(args.join(' ')); });
  vi.spyOn(console, 'warn').mockImplementation((...args) => { warnings.push(args.join(' ')); });
  status = 201;
  commitStatus = 201;
  server = createServer(async (req, res) => {
    const gzip = req.headers['content-encoding'] === 'gzip';
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    const body = (gzip ? gunzipSync(bytes) : bytes).toString();
    requests.push({ method: req.method, path: req.url, headers: req.headers, body: JSON.parse(body || '{}') });
    if (req.method === 'GET') return res.writeHead(200).end('{"commits":[]}');
    if (gzip) return res.writeHead(commitStatus).end();
    if (status === 302) res.setHeader('Location', '/other');
    if (status) res.writeHead(status).end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing server address');
  env = { DUCKPANEL_URL: 'http://127.0.0.1:' + address.port, DUCKPANEL_UPLOAD_TOKEN: token };
});

afterEach(() => {
  vi.restoreAllMocks();
  server.close();
  server.closeAllConnections();
  rmSync(projectDir, { recursive: true, force: true });
  for (const line of [...logs, ...warnings]) {
    expect(line).not.toContain(token);
    expect(line).not.toMatch(/[\r\n]/);
  }
});

function git(...args: string[]) {
  return execFileSync('git', args, { cwd: projectDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

function repository() {
  git('init', '-b', 'main');
  mkdirSync(join(projectDir, 'app'));
  writeFileSync(join(projectDir, 'app/package.json'), '{}');
  git('add', 'app');
  git('-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', 'initial');
  git('remote', 'add', 'origin', 'git@github.com:acme/app.git');
  return git('rev-parse', 'HEAD');
}

it.each([
  ['argument', 'environment', 'version', 'argument'],
  ['', 'environment', 'version', 'environment'],
  ['', '', 'version', 'version'],
  ['', '', '', 'manifest'],
])('selects the first nonempty name (%s, %s, %s)', async (release, override, version, expected) => {
  writeFileSync(join(projectDir, 'package.json'), '{"version":"manifest"}');
  await registerRelease({ projectDir, release, version }, { ...env, DUCKPANEL_RELEASE: override });
  expect(requests.map(r => [r.path, r.body])).toEqual([['/v1/releases/' + expected, {}]]);
  expect(logs).toEqual(['duckpanel: registered release ' + expected]);
  expect(warnings).toEqual([]);
});

it('sends the contract request from a tracked subfolder once', async () => {
  const commit = repository();
  const options = { projectDir: join(projectDir, 'app'), release: '1.2.0+9fceb02' };
  await registerRelease(options, { ...env, ...ci });
  await registerRelease(options, env);
  expect(requests.shift()?.path).toBe('/v1/release-commits?branch=main');
  expect(requests).toEqual([{
    method: request.method, path: request.path,
    headers: expect.objectContaining({
      ...request.headers, authorization: request.headers.authorization.replace('<upload token>', token),
    }),
    body: expect.objectContaining({ commit, branch: request.body.branch, repository: request.body.repository }),
  }]);
  expect(logs).toEqual(['duckpanel: registered release ' + options.release]);
  expect(warnings).toEqual([]);
});

it('warns once without author email when the commit PUT gets 413', async () => {
  const commit = repository();
  commitStatus = 413;
  await registerRelease({ projectDir, release: 'retry' }, env);
  expect(requests.map(r => r.method)).toEqual(['GET', 'PUT', 'PUT']);
  expect(requests[1]?.headers).toMatchObject({ 'content-encoding': 'gzip' });
  expect(requests[2]?.body).toEqual({ commit, branch: 'main', repository: 'https://github.com/acme/app' });
  expect([...logs, ...warnings].join('')).not.toContain('test@example.com');
  expect(warnings).toEqual(['duckpanel: commit list not sent (HTTP 413)']);
  expect(logs).toEqual(['duckpanel: registered release retry']);
});

it.each(['outside', 'untracked'])('uses CI values when %s', async release => {
  if (release === 'untracked') repository();
  const folder = join(projectDir, 'other');
  mkdirSync(folder);
  await registerRelease({ projectDir: folder, release }, { ...env, ...ci });
  expect(requests.map(r => r.body)).toEqual([{
    commit: ci.GITHUB_SHA, branch: ci.GITHUB_HEAD_REF, repository: 'https://example.com/acme/app',
  }]);
});

it('skips without a token', async () => {
  delete env.DUCKPANEL_UPLOAD_TOKEN;
  await registerRelease({ projectDir, release: 'skip' }, env);
  expect(logs).toEqual(['duckpanel: DUCKPANEL_UPLOAD_TOKEN is not set, so no release was registered']);
  expect([requests, warnings]).toEqual([[], []]);
});

it.each([undefined, '{', '{"version":42}'])('skips without a version in %s', async manifest => {
  if (manifest) writeFileSync(join(projectDir, 'package.json'), manifest);
  await registerRelease({ projectDir }, env);
  expect(logs).toEqual(['duckpanel: no app version found, so no release was registered']);
  expect([requests, warnings]).toEqual([[], []]);
});

it.each([500, 302, 0])('warns once without retrying for status %i', async code => {
  status = code;
  const options = { projectDir, release: 'failure-' + code, timeoutMs: 200 };
  const start = Date.now();
  await registerRelease(options, env);
  await registerRelease(options, env);
  if (!code) expect(Date.now() - start).toBeLessThan(2000);
  expect(requests.map(r => r.path)).toEqual(['/v1/releases/' + options.release]);
  expect(logs).toEqual([]);
  expect(warnings).toEqual([expect.stringContaining('duckpanel: release ' + options.release + ' not registered: ')]);
  if (code === 500) expect(warnings[0]).toContain('HTTP 500');
});

it.each(['long', 'query'])('rejects invalid input (%s) without sending', async kind => {
  if (kind === 'query') env.DUCKPANEL_URL += '?invalid';
  await registerRelease({ projectDir, release: kind === 'long' ? 'x'.repeat(201) : kind }, env);
  expect([requests, logs]).toEqual([[], []]);
  expect(warnings).toHaveLength(1);
});

it.each([200, 500])('sanitizes echoed names for status %i', async code => {
  status = code;
  await registerRelease({ projectDir, release: code + token + '\r\napp' }, env);
  expect([...logs, ...warnings]).toEqual([expect.stringContaining(code + ' app')]);
});

it('contains unexpected errors', async () => {
  await registerRelease({ projectDir, get release(): string { throw new Error(token); } }, env);
  expect(warnings).toHaveLength(1);
  expect([requests, logs]).toEqual([[], []]);
});

describe('afterPack', () => {
  beforeEach(() => {
    vi.stubEnv('DUCKPANEL_URL', env.DUCKPANEL_URL);
    vi.stubEnv('DUCKPANEL_UPLOAD_TOKEN', token);
    vi.stubEnv('DUCKPANEL_RELEASE', undefined);
    vi.stubEnv('DUCKPANEL_UPLOAD_COMMITS', 'false');
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('registers the packaged version once across architectures with the project git values', async () => {
    const commit = repository();
    writeFileSync(join(projectDir, 'package.json'), '{"version":"1.4.0"}');
    const context = {
      appOutDir: 'out/mac', outDir: 'out', targets: [], electronPlatformName: 'darwin',
      packager: { projectDir, appInfo: { version: '9.9.9', buildVersion: '42' } },
    };
    for (const arch of [1, 3]) {
      await expect(afterPack({ ...context, arch })).resolves.toBeUndefined();
    }
    expect(requests.map(r => [r.path, r.body])).toEqual([
      ['/v1/releases/9.9.9', { commit, branch: 'main', repository: 'https://github.com/acme/app' }],
    ]);
  });

  it('resolves without a value after a server error', async () => {
    status = 500;
    writeFileSync(join(projectDir, 'package.json'), '{"version":"hook-error"}');
    await expect(afterPack({ packager: { projectDir, appInfo: { version: '' } } })).resolves.toBeUndefined();
    expect(requests.map(r => r.path)).toEqual(['/v1/releases/hook-error']);
    expect(warnings).toEqual([expect.stringContaining('HTTP 500')]);
  });

  it('tolerates missing and unreadable context', async () => {
    const unreadable = { get packager() { throw new Error(token); } };
    for (const context of [undefined, {}, unreadable, { packager: { get appInfo() { throw new Error(token); } } }]) {
      await expect(afterPack(context)).resolves.toBeUndefined();
    }
  });
});

it('keeps registration out of runtime bundles and their chunks', () => {
  const read = (file: string) => readFileSync(join('dist', file), 'utf8');
  const runtime = new Set<string>();
  for (const ext of ['js', 'cjs']) {
    expect(read('build.' + ext)).toContain('/v1/releases/');
    for (const name of ['main', 'renderer', 'preload', 'watchdog']) runtime.add(name + '.' + ext);
  }
  for (const file of runtime) {
    const source = read(file);
    expect(source, file).not.toMatch(/\/v1\/releases\/|DUCKPANEL_UPLOAD_TOKEN/);
    for (const match of source.matchAll(/['"]\.\/(chunk-[^'"]+\.js)['"]/g)) runtime.add(match[1]!);
  }
});

describe('postPackage', () => {
  beforeEach(() => {
    vi.stubEnv('DUCKPANEL_URL', env.DUCKPANEL_URL);
    vi.stubEnv('DUCKPANEL_UPLOAD_TOKEN', token);
    vi.stubEnv('DUCKPANEL_RELEASE', undefined);
    vi.stubEnv('DUCKPANEL_UPLOAD_COMMITS', 'false');
    vi.spyOn(process, 'cwd').mockReturnValue(projectDir);
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('registers the working folder version and git values after packaging', async () => {
    const commit = repository();
    writeFileSync(join(projectDir, 'package.json'), '{"version":"2.1.0"}');
    const hook: (config: unknown, result: unknown) => Promise<void> = postPackage;
    await expect(hook({ packagerConfig: {} }, {
      arch: 'arm64', outputPaths: [join(projectDir, 'out/forge/PackagingFixture-darwin-arm64')], platform: 'darwin',
    })).resolves.toBeUndefined();
    expect(requests.map(r => [r.path, r.body])).toEqual([
      ['/v1/releases/2.1.0', { commit, branch: 'main', repository: 'https://github.com/acme/app' }],
    ]);
  });

  it('prefers appVersion over the working folder version', async () => {
    writeFileSync(join(projectDir, 'package.json'), '{"version":"2.2.0"}');
    await expect(postPackage({ packagerConfig: { appVersion: '2.3.0' } })).resolves.toBeUndefined();
    expect(requests.map(r => r.path)).toEqual(['/v1/releases/2.3.0']);
  });

  it('tolerates missing and unreadable config', async () => {
    const unreadable = { get packagerConfig() { throw new Error(token); } };
    for (const config of [undefined, {}, unreadable]) {
      await expect(postPackage(config)).resolves.toBeUndefined();
    }
  });

  it('resolves without a value after a server error', async () => {
    status = 500;
    writeFileSync(join(projectDir, 'package.json'), '{"version":"forge-error"}');
    await expect(postPackage({ packagerConfig: { appVersion: '' } })).resolves.toBeUndefined();
    expect(requests.map(r => r.path)).toEqual(['/v1/releases/forge-error']);
    expect(warnings).toEqual([expect.stringContaining('HTTP 500')]);
  });
});
