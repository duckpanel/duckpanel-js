/**
 * The CLI is one small dispatcher, so these tests are the only place its contract is written down:
 * which stream each answer goes to, and which exit code it carries. They spawn the *built*
 * `dist/duckpanel.js` (the `pretest` script builds first) with a clean environment, so what they
 * pin is what `npx duckpanel` runs after `npm pack`, not a source file nobody ships. With
 * `DUCKPANEL_BIN` set they spawn that file instead: the same contract for a self-contained build.
 */
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createSecureServer } from 'node:https';
import { gunzipSync } from 'node:zlib';
import { afterEach, expect, test } from 'vitest';
import { releaseAddress } from '../../web/src/upload/release';
import { command, standalone } from './binary';

/** The built CLI, run as a child process with only the environment the test sets. */
function run(args: string[], env: Record<string, string> = {}, cwd?: string) {
  return new Promise<{ status: number; stdout: string; stderr: string }>((resolve) => {
    execFile(
      ...command(args),
      {
        cwd,
        encoding: 'utf8',
        // Only what the test sets: an exported DUCKPANEL_* in the shell must not reach the command.
        env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env } as NodeJS.ProcessEnv,
        timeout: 30_000,
      },
      (error: { code?: unknown } | null, stdout: string, stderr: string) => {
        const code = error?.code;
        resolve({ status: typeof code === 'number' ? code : error ? 1 : 0, stdout, stderr });
      },
    );
  });
}

interface Captured {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: Buffer;
}

interface Stub {
  url: string;
  requests: Captured[];
  close: () => Promise<void>;
}

/**
 * A stand-in for the server, as `packages/web/test/upload.test.ts` has one: it records every request
 * and answers `{debug_id, new: true, bytes}` — or whatever status the test tells it to. The command
 * talks to it over a real socket on an ephemeral port, so what it sends is what the server sees.
 */
async function stub(
  answer: (request: Captured) => { status: number; body: unknown; headers?: Record<string, string> } | null = (request) => ({
    status: 200,
    body: {
      debug_id: request.url.split('?')[0]?.split('/').pop(),
      new: true,
      bytes: gunzipSync(request.body).length,
    },
  }),
  tls?: { key: Buffer; cert: Buffer },
): Promise<Stub> {
  const requests: Captured[] = [];
  const server = tls ? createSecureServer(tls) : createServer();
  server.on('request', (request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const captured: Captured = {
        method: request.method ?? '',
        url: request.url ?? '',
        headers: request.headers,
        body: Buffer.concat(chunks),
      };
      requests.push(captured);
      const reply = answer(captured);
      if (!reply) return;
      const { status, body, headers } = reply;
      response.writeHead(status, { 'content-type': 'application/json', ...headers });
      response.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the stub has no port');
  return {
    url: `${tls ? 'https' : 'http'}://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}

/** One temp folder per test, with a path inside it per `scratch(...)` call. */
let root: string | null = null;
function scratch(...parts: string[]): string {
  root ??= mkdtempSync(join(tmpdir(), 'duckpanel-cli-'));
  const path = join(root, ...parts);
  mkdirSync(path, { recursive: true });
  return path;
}
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = null;
});

/** A flat version 3 map, small enough that a test can say exactly what it sends. */
const mapText = (file: string): string =>
  JSON.stringify({
    version: 3,
    file,
    sources: ['src/app.ts'],
    sourcesContent: ['export const answer = 42;\n'],
    names: [],
    mappings: 'AAAA',
  });

const DEBUG_ID = '3f2a7c58-9b1d-4e64-8a01-6d3c5b7e9f21';
const TOKEN = 'dp_up_test_token';

/**
 * The maps folder a Vite build leaves behind: one debug id for the build, and one map per chunk,
 * each named after the chunk a browser frame will name. Synthetic, like every fixture.
 */
function buildMaps(): string {
  const maps = scratch('dist-maps');
  writeFileSync(join(maps, 'index-A.js.map'), mapText('index-A.js'));
  writeFileSync(join(maps, 'lazy-B.js.map'), mapText('lazy-B.js'));
  writeFileSync(
    join(maps, 'web-build.json'),
    JSON.stringify({
      debugId: DEBUG_ID,
      files: [
        { file: 'index-A.js', map: 'index-A.js.map' },
        { file: 'lazy-B.js', map: 'lazy-B.js.map' },
      ],
    }),
  );
  return maps;
}

const version = standalone ? '0.2.0 (standalone)\n' : '0.2.0\n';

test('--version prints the package version', async () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const r = await run(['--version']);
  expect(r.stdout).toBe(version);
  expect(pkg.version).toBe('0.2.0');
  expect(r.status).toBe(0);
});

test('-v is --version', async () => {
  expect((await run(['-v'])).stdout).toBe(version);
});

test('--help lists sourcemaps upload and exits 0', async () => {
  const r = await run(['--help']);
  expect(r.status).toBe(0);
  expect(r.stdout).toContain('duckpanel 0.2.0, the duckpanel command line');
  expect(r.stdout).toContain('sourcemaps upload');
});

test('help is --help: the same text on stdout and exit 0', async () => {
  const r = await run(['help']);
  const long = await run(['--help']);
  expect(r.status).toBe(0);
  expect(r.stdout).toBe(long.stdout);
  expect(r.stderr).toBe('');
});

test('bare duckpanel prints help on stderr and exits 2', async () => {
  const r = await run([]);
  expect(r.status).toBe(2);
  expect(r.stderr).toContain('Usage: duckpanel <command>');
  expect(r.stdout).toBe('');
});

test('an unknown command names the valid ones and exits 2', async () => {
  const r = await run(['unknown']);
  expect(r.status).toBe(2);
  expect(r.stderr).toBe('duckpanel: unknown command "unknown". Commands: sourcemaps, symbols, releases. Run duckpanel --help\n');
});

test('an unknown subcommand names upload and exits 2', async () => {
  const r = await run(['sourcemaps', 'list']);
  expect(r.status).toBe(2);
  expect(r.stderr).toBe('duckpanel sourcemaps: unknown subcommand "list". Subcommands: upload\n');
});

test('sourcemaps alone prints its help on stderr and exits 2', async () => {
  const r = await run(['sourcemaps']);
  expect(r.status).toBe(2);
  expect(r.stderr).toContain('Usage: duckpanel sourcemaps upload');
});

test('sourcemaps upload --help prints the help, not an unknown-option stop', async () => {
  for (const flag of ['--help', '-h']) {
    const r = await run(['sourcemaps', 'upload', 'dist', flag]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('--build <mapsDir>');
    expect(r.stdout).toContain('--release R');
    expect(r.stdout).toContain('DUCKPANEL_RELEASE');
    expect(r.stdout).toContain('https://ingest.duckpanel.io');
    expect(r.stderr).toBe('');
  }
});

test('the built file runs on its own: a shebang, and no import of packages/web or any package', () => {
  const text = readFileSync(new URL('../dist/duckpanel.js', import.meta.url), 'utf8');
  expect(text.startsWith('#!/usr/bin/env node\n')).toBe(true);
  // Only `node:` built-ins may be imported: anything else would be a package the tarball does not
  // carry, so `npx duckpanel` would fail on a machine that installed nothing but `duckpanel`.
  const specifiers = [...text.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1] ?? '');
  for (const specifier of specifiers) {
    expect(specifier.startsWith('node:')).toBe(true);
  }
  expect(text).not.toMatch(/from\s+["'][^"']*web\/src/);
});

test('the package has no runtime dependencies and is MIT', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  expect(pkg.name).toBe('duckpanel');
  expect(pkg.dependencies).toBeUndefined();
  expect(pkg.license).toBe('MIT');
  expect(pkg.repository).toEqual({ type: 'git', url: 'git+https://github.com/duckpanel/duckpanel-js.git', directory: 'packages/cli' });
  expect(pkg.bin).toEqual({ duckpanel: 'dist/duckpanel.js' });
  expect(pkg.files).toEqual(['dist', 'README.md', 'LICENSE', 'CHANGELOG.md']);
});

test('sourcemaps upload --build sends each chunk under its file name', async () => {
  // The command the Vite plugin's folder is for: one debug id for the build, one PUT per chunk,
  // each carrying that chunk's file name as `?file=`, so a frame maps through its own map.
  const maps = buildMaps();
  const server = await stub();
  try {
    const r = await run(['sourcemaps', 'upload', '--build', maps, '--url', server.url], {
      DUCKPANEL_UPLOAD_TOKEN: TOKEN,
    });

    expect(r.status).toBe(0);
    expect(server.requests).toHaveLength(2);
    expect(server.requests.map((request) => request.url).sort()).toEqual([
      `/v1/sourcemaps/${DEBUG_ID}?file=index-A.js`,
      `/v1/sourcemaps/${DEBUG_ID}?file=lazy-B.js`,
    ]);
    for (const request of server.requests) {
      expect(request.method).toBe('PUT');
      expect(request.headers.authorization).toBe(`Bearer ${TOKEN}`);
      expect(request.headers['content-encoding']).toBe('gzip');
    }
    // One line per map, naming the build's id and the chunk: the CLI's own words, not the SDK
    // bin's.
    expect(r.stdout).toContain(`uploaded ${DEBUG_ID} index-A.js`);
    expect(r.stdout).toContain(`uploaded ${DEBUG_ID} lazy-B.js`);
    expect(r.stderr).toBe('');
  } finally {
    await server.close();
  }
});

test('sourcemaps upload exits 1 and names the CLI when a map is refused', async () => {
  // A refused map is one failed map, not the end of the run: both are tried, both complain, and
  // the summary line names the command that ran — `duckpanel sourcemaps upload`, not the SDK bin.
  const maps = buildMaps();
  const server = await stub(() => ({ status: 400, body: { error: 'bad map' } }));
  try {
    const r = await run(['sourcemaps', 'upload', '--build', maps, '--url', server.url], {
      DUCKPANEL_UPLOAD_TOKEN: TOKEN,
    });

    expect(r.status).toBe(1);
    expect(server.requests).toHaveLength(2);
    expect(r.stderr).toContain('duckpanel sourcemaps upload: 2 of 2 maps did not upload');
  } finally {
    await server.close();
  }
});

test('sourcemaps upload without a token stops with the CLI name and exits 2', async () => {
  // Run by hand, a missing token is the person's mistake, so it is one line and exit 2 before
  // anything is read or sent.
  const maps = buildMaps();
  const server = await stub();
  try {
    const r = await run(['sourcemaps', 'upload', '--build', maps, '--url', server.url]);

    expect(r.status).toBe(2);
    expect(r.stderr.startsWith('duckpanel sourcemaps upload: ')).toBe(true);
    expect(r.stderr).toContain('DUCKPANEL_UPLOAD_TOKEN');
    expect(r.stdout).toBe('');
    expect(server.requests).toHaveLength(0);
  } finally {
    await server.close();
  }
});

test('sourcemaps upload --eas skips a development-client profile', async () => {
  // Inside a build a development client has no map worth uploading, and its
  // `eas-build-on-success` script must exit 0: one line, nothing sent, even with no token.
  const r = await run(['sourcemaps', 'upload', '--eas'], { EAS_BUILD_PROFILE: 'development-client' });

  expect(r.status).toBe(0);
  expect(r.stderr).toBe('');
  expect(r.stdout).toContain('development-client');
});

test('IL2CPP help describes the map, skipped files and busy wait', async () => {
  expect((await run(['--help'])).stdout).toContain('--il2cpp-line-map');
  const help = (await run(['symbols', 'upload', '--help'])).stdout;
  expect(help).toContain('--il2cpp-line-map <file>');
  expect(help).toMatch(/object files.*CMake build folders.*extra copies/i);
  expect(help).toMatch(/503 with Retry-After.*10 minutes/);
});

test('releases help lists the command, defaults and exit codes', async () => {
  expect(releaseAddress(undefined, {})).toBe('https://ingest.duckpanel.io');
  expect((await run(['--help'])).stdout).toContain('releases new');
  const invalid = await run(['releases', TOKEN], { DUCKPANEL_UPLOAD_TOKEN: TOKEN });
  expect(invalid.status).toBe(2);
  expect(invalid.stderr).not.toContain(TOKEN);
  const help = await run(['releases', '--help']);
  expect(help.status).toBe(0);
  expect(help.stdout).toContain('https://ingest.duckpanel.io');
  expect(help.stdout).toContain('0 registered or no token, 1 not registered, 2 could not start');
  expect(await run(['releases', 'new', '--help'])).toEqual(help);
}, 60_000); // several child processes, slow on a busy machine

function checkout(cwd: string) {
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-b', 'local');
  git('-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'initial');
  git('remote', 'add', 'origin', 'git@github.com:acme/local.git');
  return git;
}

test('releases new uses options before git and git before CI', async () => {
  const { request } = JSON.parse(readFileSync(join(process.env.DUCKPANEL_CONTRACT!, 'fixtures/release-cases.json'), 'utf8'));
  const cwd = scratch();
  const git = checkout(cwd);
  const server = await stub(() => ({ status: 201, body: {} }));
  try {
    const env = { DUCKPANEL_UPLOAD_TOKEN: TOKEN, DUCKPANEL_URL: server.url, DUCKPANEL_RELEASE: 'fallback',
      GITHUB_SHA: 'a'.repeat(40), GITHUB_HEAD_REF: 'ci', CI_PROJECT_URL: 'https://example.com/ci' };
    const result = await run(['releases', 'new', '1.2.0+9fceb02', '--commit', request.body.commit,
      '--branch', 'main', '--repository', request.body.repository, '--update-id', 'update-1',
      '--url', server.url], { ...env, DUCKPANEL_URL: server.url + '/ignored' }, cwd);
    expect(result).toEqual({ status: 0, stdout: 'duckpanel releases new: registered 1.2.0+9fceb02\n', stderr: '' });
    expect(server.requests[0]).toMatchObject({ method: request.method, url: request.path,
      headers: { ...request.headers, authorization: 'Bearer ' + TOKEN } });
    expect(JSON.parse(server.requests[0]!.body.toString())).toEqual(request.body);
    expect((await run(['releases', 'new'], { ...env, DUCKPANEL_UPLOAD_COMMITS: 'false' }, cwd)).status).toBe(0);
    expect(server.requests[1]!.url).toBe('/v1/releases/fallback');
    expect(JSON.parse(server.requests[1]!.body.toString())).toEqual({
      commit: git('rev-parse', 'HEAD'), branch: 'local', repository: 'https://github.com/acme/local',
    });
  } finally {
    await server.close();
  }
}, 60_000); // several child processes, slow on a busy machine

test.each([200, 201, 500])('releases new makes one attempt on HTTP %i', async status => {
  const server = await stub(() => ({ status, body: TOKEN }));
  try {
    const result = await run(['releases', 'new', TOKEN], {
      DUCKPANEL_UPLOAD_TOKEN: TOKEN, DUCKPANEL_URL: server.url, GITHUB_SHA: 'A'.repeat(40),
      GITHUB_HEAD_REF: 'ci', GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'acme/app',
    }, scratch());
    expect(result).toEqual(status !== 500
      ? { status: 0, stdout: 'duckpanel releases new: registered [redacted]\n', stderr: '' }
      : { status: 1, stdout: '', stderr: 'duckpanel releases new: registration failed: HTTP 500\n' });
    expect(server.requests).toHaveLength(1);
    expect(JSON.parse(server.requests[0]!.body.toString())).toEqual({
      commit: 'a'.repeat(40), branch: 'ci', repository: 'https://github.com/acme/app',
    });
  } finally {
    await server.close();
  }
}, 60_000); // several child processes, slow on a busy machine

test('releases new sends nothing for missing token or invalid input', async () => {
  const server = await stub(() => ({ status: 200, body: {} }));
  try {
    const invoke = (args: string[], token = TOKEN) => run(['releases', 'new', ...args],
      { DUCKPANEL_URL: server.url, DUCKPANEL_UPLOAD_TOKEN: token }, scratch());
    expect(await invoke(['app'], '')).toEqual({ status: 0, stderr: '',
      stdout: 'duckpanel releases new: DUCKPANEL_UPLOAD_TOKEN is not set, so no release was registered\n' });
    for (const args of [[], ['a'.repeat(201)], ['app', '--url', server.url + '?' + TOKEN],
      ['app', '--url', server.url + '#'], ['app', 'other'], ['app', '--unknown'],
      ['app', '--branch'], ['app', '--commit', '--branch', 'main']]) {
      expect(await invoke(args)).toEqual({ status: 2, stdout: '', stderr: expect.stringMatching(/^duckpanel releases new: [^\n]+\n$/) });
    }
    expect(server.requests).toHaveLength(0);
  } finally {
    await server.close();
  }
}, 60_000); // several child processes, slow on a busy machine

test('releases new checks the token before validating DUCKPANEL_URL', async () => {
  const server = await stub(() => ({ status: 200, body: {} }));
  try {
    const invoke = (token: string) => run(['releases', 'new', 'app'],
      { DUCKPANEL_URL: server.url + '?x', DUCKPANEL_UPLOAD_TOKEN: token }, scratch());
    expect(await invoke(TOKEN)).toEqual({ status: 2, stdout: '',
      stderr: 'duckpanel releases new: invalid server address\n' });
    expect(await invoke('')).toEqual({ status: 0, stderr: '',
      stdout: 'duckpanel releases new: DUCKPANEL_UPLOAD_TOKEN is not set, so no release was registered\n' });
    expect(server.requests).toHaveLength(0);
  } finally {
    await server.close();
  }
}, 60_000); // several child processes, slow on a busy machine

const registered = () => ({ status: 201, body: {} });

function register(server: Stub, env: Record<string, string> = {}, cwd = scratch()) {
  return run(['releases', 'new', 'app'], {
    DUCKPANEL_URL: server.url, DUCKPANEL_UPLOAD_TOKEN: TOKEN, ...env,
  }, cwd);
}

test('releases new does not follow a redirect', async ctx => {
  const target = await stub(registered);
  ctx.onTestFinished(target.close);
  const server = await stub(() => ({ status: 302, headers: { location: target.url }, body: {} }));
  ctx.onTestFinished(server.close);
  const result = await register(server);
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/^duckpanel releases new: registration failed: /);
  expect(server.requests).toHaveLength(1);
  expect(target.requests).toHaveLength(0);
}, 60_000);

test('releases new gives up after ten seconds without a response', async ctx => {
  const server = await stub(() => null);
  ctx.onTestFinished(server.close);
  const start = performance.now();
  const result = await register(server);
  const elapsed = performance.now() - start;
  expect(server.requests).toHaveLength(1);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('registration failed');
  expect(elapsed).toBeGreaterThanOrEqual(9_000);
  expect(elapsed).toBeLessThan(25_000);
}, 60_000);

test('releases new omits git metadata when git is missing from PATH', async ctx => {
  const server = await stub(registered);
  ctx.onTestFinished(server.close);
  const cwd = scratch('checkout');
  checkout(cwd);
  expect((await register(server, { PATH: scratch('empty') }, cwd)).status).toBe(0);
  const body = JSON.parse(server.requests[0]!.body.toString());
  for (const key of ['commit', 'branch', 'repository']) expect(body).not.toHaveProperty(key);
}, 60_000);

test('releases new uses proxy variables only when standalone', async ctx => {
  const server = await stub(registered);
  ctx.onTestFinished(server.close);
  const proxy = await stub(registered);
  ctx.onTestFinished(proxy.close);
  const env = { HTTP_PROXY: proxy.url, http_proxy: proxy.url, HTTPS_PROXY: proxy.url, https_proxy: proxy.url };
  expect((await register(server, env)).status).toBe(0);
  if (standalone) {
    expect(server.requests).toHaveLength(0);
    expect(proxy.requests.map(r => r.url)).toEqual([server.url + '/v1/releases/app']);
    expect((await register(server, { ...env, NO_PROXY: '127.0.0.1' })).status).toBe(0);
  }
  expect(proxy.requests).toHaveLength(standalone ? 1 : 0);
  expect(server.requests.map(r => r.url)).toEqual(['/v1/releases/app']);
}, 60_000);

test('releases new trusts a private certificate only with NODE_EXTRA_CA_CERTS', async ctx => {
  const key = join(scratch(), 'key.pem');
  const cert = join(scratch(), 'cert.pem');
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
      '-keyout', key, '-out', cert], { stdio: 'pipe' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ctx.skip();
    throw error;
  }
  const server = await stub(registered, { key: readFileSync(key), cert: readFileSync(cert) });
  ctx.onTestFinished(server.close);
  expect((await register(server, { NODE_EXTRA_CA_CERTS: cert })).status).toBe(0);
  expect(server.requests).toHaveLength(1);
  const result = await register(server);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('registration failed');
  expect(server.requests).toHaveLength(1);
}, 60_000);

test('releases new ignores a project .env', async ctx => {
  const server = await stub(registered);
  ctx.onTestFinished(server.close);
  writeFileSync(join(scratch(), '.env'), 'DUCKPANEL_UPLOAD_TOKEN=' + TOKEN);
  const result = await run(['releases', 'new', 'app'], { DUCKPANEL_URL: server.url }, scratch());
  expect(result.status).toBe(0);
  expect(result.stdout).toBe('duckpanel releases new: DUCKPANEL_UPLOAD_TOKEN is not set, so no release was registered\n');
  expect(server.requests).toHaveLength(0);
}, 60_000);
