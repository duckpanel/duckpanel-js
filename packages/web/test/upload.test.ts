// @vitest-environment node
/**
 * The upload command, against a local HTTP stub that stands in for `/v1/sourcemaps`: what it
 * sends (gzip, bearer, path), what it prints, and what it exits with.
 *
 * These are the tests for the React Native SDK's command, moved here with it: there is one
 * upload command now, and the React Native package wraps this one. The maps are synthetic and
 * small, so each test says exactly what it uploads. The one shape that matters beyond "a flat
 * map" is Metro's: since Metro 0.87 every bundle's map is an **indexed** map (`sections`), which
 * the route's shape check refuses, so the command merges it into one flat map before uploading.
 * That merge is what `upload flattens an indexed map` pins, down to the VLQ it writes.
 *
 * The last test is the web SDK's own mode: one build, one debug id, and every chunk's map
 * uploaded under that chunk's file name (`PUT /v1/sourcemaps/{id}?file=<name>`).
 */
import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { afterEach, expect, test, vi } from 'vitest';
import { DEFAULT_URL } from '../src/upload/release';
import { projectUrl, runUpload } from '../src/upload/index';

vi.setConfig({ testTimeout: 60_000 });

const cli = fileURLToPath(new URL('../bin/duckpanel-upload-sourcemaps.mjs', import.meta.url));
const TOKEN = 'dp_up_test_token';

/** UUID v4s, the only shape `PUT /v1/sourcemaps/{id}` accepts. Synthetic, like every fixture. */
const ID_A = '3f2a7c58-9b1d-4e64-8a01-6d3c5b7e9f21';
const ID_B = 'd81c0a34-6f27-4b95-9c8e-1a2b3c4d5e6f';
const ID_C = '5b7e1c92-4d38-4a06-b1f7-2c9d8e3a6b40';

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
 * A stand-in for the server: it records every request and answers as told. An answer of `'cut'`
 * sends the headers and half a body, then drops the socket: a connection that dies mid-answer.
 */
async function stub(
  answer: (request: Captured) => { status: number; body: unknown } | 'cut' = (request) => ({
    status: 200,
    body: {
      debug_id: request.url.split('/').pop(),
      new: true,
      bytes: gunzipSync(request.body).length,
    },
  }),
): Promise<Stub> {
  const requests: Captured[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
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
      const told = answer(captured);
      if (told === 'cut') {
        response.writeHead(200, { 'content-type': 'application/json', 'content-length': '4096' });
        response.write('{"debug_id":');
        // Long enough for the headers to arrive, so the failure is the body, not the connect.
        setTimeout(() => response.destroy(), 100);
        return;
      }
      const { status, body } = told;
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the stub has no port');
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

/** One project directory per test, and a path inside it for each `scratch('dist', …)` call. */
let root: string | null = null;
function scratch(...parts: string[]): string {
  root ??= mkdtempSync(join(tmpdir(), 'duckpanel-upload-'));
  const path = join(root, ...parts);
  mkdirSync(path, { recursive: true });
  return path;
}
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = null;
});

/** The command, run as an app would run it, with only the environment the test sets. */
function run(
  cwd: string,
  args: string[],
  env: Record<string, string> = {},
): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [cli, ...args],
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

/** A flat version 3 map with one source, as `dist` would hold it after a bundle. */
function map(debugId?: string): Record<string, unknown> {
  return {
    version: 3,
    file: 'entry.js',
    sources: ['app/index.tsx'],
    sourcesContent: ['export default function Index() {}\n'],
    names: [],
    mappings: 'AAAA',
    ...(debugId ? { debugId } : {}),
  };
}

const mapText = (debugId?: string): string => JSON.stringify(map(debugId));

/** Metro's own shape: an indexed map, whose sections each carry `x_facebook_sources`. */
function indexedMap(sections: unknown[], debugId: string): Record<string, unknown> {
  return { version: 3, sections, debugId };
}

function section(line: number, source: string, column = 0): unknown {
  return {
    offset: { line, column },
    map: {
      version: 3,
      sources: [source],
      sourcesContent: [`// ${source}\n`],
      names: [],
      mappings: 'AAAA',
      x_facebook_sources: [[null]],
    },
  };
}

test('upload sends gzip PUT with bearer', async () => {
  const dist = scratch('dist', '_expo', 'static', 'js', 'android');
  writeFileSync(join(dist, 'entry-a.js.map'), mapText(ID_A));
  // A map with no id cannot be matched to a report, so it is passed over, not uploaded.
  writeFileSync(join(dist, 'entry-b.js.map'), mapText());

  const server = await stub();
  try {
    const result = await run(scratch(), ['dist', '--url', server.url + '/prefix///'], { DUCKPANEL_UPLOAD_TOKEN: TOKEN });

    expect(result.stdout).not.toMatch(/registered|init/);
    expect(server.requests).toHaveLength(1);
    const [request] = server.requests;
    expect(request?.method).toBe('PUT');
    expect(request?.url).toBe(`/prefix/v1/sourcemaps/${ID_A}`);
    expect(request?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(request?.headers['content-encoding']).toBe('gzip');
    // The body is the map itself, gzipped, and nothing else.
    expect(JSON.parse(gunzipSync(request?.body as Buffer).toString())).toEqual(map(ID_A));

    expect(result.stdout).toContain(`uploaded ${ID_A} (${mapText(ID_A).length})`);
    expect(result.stdout).toContain('entry-b.js.map');
    expect(result.stdout).toContain('no debug id');
  } finally {
    await server.close();
  }
});

test('upload says already there when the server kept the map', async () => {
  const dist = scratch('dist');
  writeFileSync(join(dist, 'entry-a.js.map'), mapText(ID_A));

  const server = await stub((request) => ({
    status: 200,
    body: { debug_id: ID_A, new: false, bytes: gunzipSync(request.body).length },
  }));
  try {
    const result = await run(scratch(), ['dist', '--url', server.url], { DUCKPANEL_UPLOAD_TOKEN: TOKEN });

    expect(server.requests).toHaveLength(1);
    expect(result.stdout).toContain(`already there ${ID_A}`);
  } finally {
    await server.close();
  }
});

test('upload --eas finds android map and side-file id', async () => {
  const generated = scratch('android', 'app', 'build', 'generated', 'sourcemaps', 'react', 'release');
  // No `debugId` in the map at all: only the side file can say which bundle this is, which is
  // exactly why the wrapper writes one (Hermes composition can drop the map's field).
  writeFileSync(join(generated, 'index.android.bundle.map'), mapText());
  writeFileSync(join(scratch('.duckpanel'), 'debug-id-android.txt'), `${ID_B}\n`);

  const server = await stub(() => ({ status: 200, body: {} }));
  try {
    // `EAS_BUILD_PLATFORM` is not set here: the one map that exists is the platform.
    const result = await run(scratch(), ['--eas', '--release', 'mobile', '--url', server.url], {
      DUCKPANEL_UPLOAD_TOKEN: TOKEN,
      EAS_BUILD_PROFILE: 'production',
    });

    expect(result.status).toBe(0);
    expect(server.requests.map(r => r.url)).toEqual(['/v1/releases/mobile', `/v1/sourcemaps/${ID_B}`]);
    expect(result.stdout.match(/init/g)).toHaveLength(1);
    expect(result.stdout).toContain(`uploaded ${ID_B}`);
  } finally {
    await server.close();
  }
});

test('upload --eas skips a development-client profile', async () => {
  const generated = scratch('android', 'app', 'build', 'generated', 'sourcemaps', 'react', 'release');
  writeFileSync(join(generated, 'index.android.bundle.map'), mapText());
  writeFileSync(join(scratch('.duckpanel'), 'debug-id-android.txt'), `${ID_B}\n`);

  const server = await stub();
  try {
    const result = await run(scratch(), ['--eas', '--release', 'mobile', '--url', server.url], {
      DUCKPANEL_UPLOAD_TOKEN: TOKEN,
      EAS_BUILD_PROFILE: 'development-client',
    });

    expect(server.requests).toHaveLength(0);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('development-client');
  } finally {
    await server.close();
  }
});

test('upload --eas skips a development-client profile with no token', async () => {
  // A development-client build has no map to upload, so it is not a failure to have no upload
  // token for it either: the skip has to come before the token check, or every dev build's
  // `eas-build-on-success` script fails.
  const result = await run(scratch(), ['--eas'], { EAS_BUILD_PROFILE: 'development-client' });

  expect(result.status).toBe(0);
  expect(result.stdout).toContain('development-client');
  expect(result.stderr).toBe('');
});

test('upload --eas without a token exits 0 and sends nothing', async () => {
  // The map is there, so only the missing token stands between this build and an upload. A build
  // whose profile has no upload token must still succeed: `eas-build-on-success` runs inside EAS,
  // so a non-zero exit is a failed build, not a note that the maps were left out.
  const generated = scratch('android', 'app', 'build', 'generated', 'sourcemaps', 'react', 'release');
  writeFileSync(join(generated, 'index.android.bundle.map'), mapText());
  writeFileSync(join(scratch('.duckpanel'), 'debug-id-android.txt'), `${ID_B}\n`);

  const server = await stub();
  try {
    const result = await run(scratch(), ['--eas', '--release', 'mobile', '--url', server.url], {
      EAS_BUILD_PROFILE: 'production',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toBe(
      'duckpanel-upload-sourcemaps: no DUCKPANEL_UPLOAD_TOKEN, source maps not uploaded\n',
    );
    expect(result.stderr).toBe('');
    expect(server.requests).toHaveLength(0);
  } finally {
    await server.close();
  }
});

test('upload picks the default address only after app.json', () => {
  const root = scratch();
  const url = 'http://127.0.0.1:1';
  expect(projectUrl({ eas: false }, root, {})).toBe(DEFAULT_URL);
  writeFileSync(join(root, 'app.json'), JSON.stringify({
    expo: { plugins: [['@duckpanel/react-native', { url }]] },
  }));
  expect(projectUrl({ eas: false }, root, {})).toBe(url);
  expect(projectUrl({ eas: true }, root, {})).toBe(url);
});

test('upload with a missing directory exits 2 with one line', async () => {
  const result = await run(scratch(), ['nope', '--url', 'http://127.0.0.1:1'], {
    DUCKPANEL_UPLOAD_TOKEN: TOKEN,
  });

  expect(result.status).toBe(2);
  expect(result.stderr.trim().split('\n')).toHaveLength(1);
  expect(result.stderr).toContain('nope');
  expect(result.stderr).not.toContain('ENOENT');
});

test('upload without token exits 2', async () => {
  const dist = scratch('dist');
  writeFileSync(join(dist, 'a.js.map'), mapText(ID_A));

  const result = await run(scratch(), ['dist', '--url', 'http://127.0.0.1:1']);

  expect(result.status).toBe(2);
  expect(result.stderr.trim().split('\n')).toHaveLength(1);
  expect(result.stderr).toContain('DUCKPANEL_UPLOAD_TOKEN');
});

test('upload reports failures and exits 1', async () => {
  const dist = scratch('dist');
  writeFileSync(join(dist, 'entry-a.js.map'), mapText(ID_A));
  writeFileSync(join(dist, 'entry-b.js.map'), mapText(ID_B));

  // The first upload is refused the way a wrong token is refused (401), the second is kept: the
  // command tries the rest and only then reports the failure.
  const server = await stub((request) => {
    if (request.url.endsWith(ID_A)) {
      return { status: 401, body: { error: 'invalid or expired upload token' } };
    }
    return {
      status: 200,
      body: { debug_id: ID_B, new: true, bytes: gunzipSync(request.body).length },
    };
  });
  try {
    const result = await run(scratch(), ['dist', '--url', server.url], { DUCKPANEL_UPLOAD_TOKEN: TOKEN });

    expect(server.requests).toHaveLength(2);
    expect(result.status).toBe(1);
    const said = result.stdout + result.stderr;
    expect(said).toContain(`failed ${ID_A}`);
    expect(said).toContain('401');
    expect(said).toContain('invalid or expired upload token');
    expect(result.stdout).toContain(`uploaded ${ID_B}`);
  } finally {
    await server.close();
  }
});

test('upload keeps going when the connection is refused', async () => {
  // A wrong `--url`, a box with no network, a server that is not up yet: `fetch` rejects with a
  // `TypeError` and there is no answer to read a reason out of. That is one map's problem — one
  // `failed` line naming it — and the run still tries the rest.
  const dist = scratch('dist');
  writeFileSync(join(dist, 'a.js.map'), mapText(ID_A));
  writeFileSync(join(dist, 'b.js.map'), mapText(ID_B));
  writeFileSync(join(dist, 'c.js.map'), mapText(ID_C));

  // A port nothing listens on: bound, then closed, so a connect to it is refused.
  const nothing = await stub();
  await nothing.close();

  const result = await run(scratch(), ['dist', '--url', nothing.url], {
    DUCKPANEL_UPLOAD_TOKEN: TOKEN,
  });

  const complaints = result.stderr.split('\n').filter((line) => line.startsWith('failed '));
  expect(complaints).toHaveLength(3);
  for (const name of ['a.js.map', 'b.js.map', 'c.js.map']) {
    expect(complaints.some((line) => line.includes(name))).toBe(true);
  }
  // The network's own words, not just "fetch failed".
  expect(result.stderr).toContain('ECONNREFUSED');
  // One line per map, and no stack trace: this is a person's wrong address, not a crash.
  expect(result.stderr).not.toMatch(/^\s+at /m);
  expect(result.status).toBe(1);
});

test('upload keeps going when the answer is cut off mid-body', async () => {
  // The headers arrive and the body stops halfway, the way a dying connection looks. Reading the
  // answer rejects, and the map did not arrive either: one `failed` line, and the rest still go.
  const dist = scratch('dist');
  writeFileSync(join(dist, 'a.js.map'), mapText(ID_A));
  writeFileSync(join(dist, 'b.js.map'), mapText(ID_B));

  const server = await stub((request) =>
    request.url.endsWith(ID_A)
      ? 'cut'
      : { status: 200, body: { debug_id: ID_B, new: true, bytes: gunzipSync(request.body).length } },
  );
  try {
    const result = await run(scratch(), ['dist', '--url', server.url], {
      DUCKPANEL_UPLOAD_TOKEN: TOKEN,
    });

    expect(server.requests).toHaveLength(2);
    expect(result.stdout).toContain(`uploaded ${ID_B}`);

    const complaints = result.stderr.split('\n').filter((line) => line.startsWith('failed '));
    expect(complaints).toHaveLength(1);
    // The line names the map whose answer died, in the network's own words.
    expect(complaints[0]).toContain('a.js.map');
    expect(result.stderr).toContain('other side closed');
    expect(result.stderr).not.toMatch(/^\s+at /m);
    expect(result.status).toBe(1);
  } finally {
    await server.close();
  }
});

test('upload flattens an indexed map', async () => {
  const dist = scratch('dist');
  const file = join(dist, 'entry-a.js.map');
  const text = JSON.stringify(indexedMap([section(0, 'app/a.ts'), section(3, 'app/b.ts')], ID_A));
  writeFileSync(file, text);

  const server = await stub();
  try {
    const result = await run(scratch(), ['dist', '--url', server.url], { DUCKPANEL_UPLOAD_TOKEN: TOKEN });

    expect(server.requests).toHaveLength(1);
    const uploaded = JSON.parse(gunzipSync(server.requests[0]?.body as Buffer).toString()) as {
      version: number;
      sections?: unknown;
      sources: string[];
      sourcesContent: string[];
      mappings: string;
      debugId: string;
    };

    // One flat version 3 map: the shape the server's check accepts (`sources` and `mappings`).
    expect(uploaded.sections).toBeUndefined();
    expect(uploaded.version).toBe(3);
    expect(uploaded.debugId).toBe(ID_A);
    expect(uploaded.sources).toEqual(['app/a.ts', 'app/b.ts']);
    expect(uploaded.sourcesContent).toEqual(['// app/a.ts\n', '// app/b.ts\n']);
    // The second section sits on line 3, so three line groups; its `source` index is rebased
    // from 0 to 1, which is the one VLQ field that changes (`A` → `C`).
    expect(uploaded.mappings).toBe('AAAA;;;ACAA');

    // … and decoding it says what a reader would: generated line 1 is `app/a.ts` line 1,
    // generated line 4 is `app/b.ts` line 1.
    const decoded = decode(uploaded.mappings, uploaded.sources);
    expect(decoded.get(1)).toEqual({ source: 'app/a.ts', line: 1, column: 1 });
    expect(decoded.get(4)).toEqual({ source: 'app/b.ts', line: 1, column: 1 });
    expect(result.stdout).toContain('flattened');
    expect(result.stdout).toContain(`uploaded ${ID_A}`);
  } finally {
    await server.close();
  }

  // The file Metro wrote is left exactly as it was: only the upload is flattened.
  expect(readFileSync(file, 'utf8')).toBe(text);
});

test('upload shifts a section by its column offset', async () => {
  const dist = scratch('dist');
  // The first section starts 3 lines down and 20 columns in, so its first-line segment is
  // generated column 20, and `app/b.ts` starts 6 lines down (generated line 7), column 0.
  writeFileSync(
    join(dist, 'entry-a.js.map'),
    JSON.stringify(indexedMap([section(3, 'app/a.ts', 20), section(6, 'app/b.ts')], ID_A)),
  );

  const server = await stub();
  try {
    const result = await run(scratch(), ['dist', '--url', server.url], { DUCKPANEL_UPLOAD_TOKEN: TOKEN });

    expect(server.requests).toHaveLength(1);
    const uploaded = JSON.parse(gunzipSync(server.requests[0]?.body as Buffer).toString()) as {
      sources: string[];
      mappings: string;
    };
    expect(uploaded.sources).toEqual(['app/a.ts', 'app/b.ts']);

    // This decoder counts columns from one, so generated column 20 reads as 21.
    const decoded = decode(uploaded.mappings, uploaded.sources);
    expect(decoded.get(4)).toEqual({ source: 'app/a.ts', line: 1, column: 21 });
    expect(decoded.get(7)).toEqual({ source: 'app/b.ts', line: 1, column: 1 });
    expect(result.stdout).toContain(`uploaded ${ID_A}`);
  } finally {
    await server.close();
  }
});

test('upload refuses a section that only points at another map', async () => {
  const dist = scratch('dist');
  writeFileSync(
    join(dist, 'pointing-away.js.map'),
    JSON.stringify({
      version: 3,
      sections: [{ offset: { line: 0, column: 0 }, url: 'x.map' }],
      debugId: ID_A,
    }),
  );

  const server = await stub();
  try {
    const result = await run(scratch(), ['dist', '--url', server.url], { DUCKPANEL_UPLOAD_TOKEN: TOKEN });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('pointing-away.js.map');
    expect(result.stderr).toContain('url');
    expect(server.requests).toHaveLength(0);
  } finally {
    await server.close();
  }
});

test('upload refuses a nested indexed map', async () => {
  const dist = scratch('dist');
  // A section whose map is itself indexed: there is no single flat map to merge it into.
  // A section is `{offset, map}`, and here its `map` is itself indexed.
  const nestedSection = {
    offset: { line: 0, column: 0 },
    map: indexedMap([section(0, 'app/a.ts')], ID_B),
  };
  writeFileSync(join(dist, 'nested.js.map'), JSON.stringify(indexedMap([nestedSection], ID_B)));

  const server = await stub();
  try {
    const result = await run(scratch(), ['dist', '--url', server.url], { DUCKPANEL_UPLOAD_TOKEN: TOKEN });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('nested.js.map');
    expect(result.stderr).toContain('sections');
    expect(server.requests).toHaveLength(0);
  } finally {
    await server.close();
  }
});

test('upload [dir] carries on when one map is not JSON', async () => {
  // Reading a map is the loop's work now, not the start-up's: one unreadable map among good ones
  // is one `failed` line and exit 1, the same outcome as the two refusals above — not a start-up
  // stop that leaves every good map unuploaded.
  const dist = scratch('dist');
  writeFileSync(join(dist, 'a.js.map'), mapText(ID_A));
  writeFileSync(join(dist, 'broken.js.map'), '{"version": 3, "sections":');
  writeFileSync(join(dist, 'z.js.map'), mapText(ID_B));

  const server = await stub();
  try {
    const result = await run(scratch(), ['dist', '--url', server.url], {
      DUCKPANEL_UPLOAD_TOKEN: TOKEN,
    });

    // Both good maps went, one on each side of the broken one.
    expect(server.requests.map((request) => request.url).sort()).toEqual([
      `/v1/sourcemaps/${ID_A}`,
      `/v1/sourcemaps/${ID_B}`,
    ]);
    const complaints = result.stderr.split('\n').filter((line) => line.startsWith('failed '));
    expect(complaints).toHaveLength(1);
    expect(complaints[0]).toContain('broken.js.map');
    expect(result.stderr).toContain('not a source map');
    expect(result.stderr).not.toMatch(/^\s+at /m);
    expect(result.status).toBe(1);
  } finally {
    await server.close();
  }
});

test('upload [dir] counts every map it read, skipped ones included', async () => {
  // The line's denominator is the maps the run was given, not just the ones it tried to send: a
  // skipped map is one of them, so three maps on disk with one failed reads "1 of 3".
  const dist = scratch('dist');
  writeFileSync(join(dist, 'a.js.map'), mapText(ID_A));
  writeFileSync(join(dist, 'broken.js.map'), '{"version": 3, "sections":');
  writeFileSync(join(dist, 'z.js.map'), mapText());

  const server = await stub();
  try {
    const result = await run(scratch(), ['dist', '--url', server.url], {
      DUCKPANEL_UPLOAD_TOKEN: TOKEN,
    });

    expect(result.stderr).toContain('1 of 3 maps did not upload');
    expect(result.status).toBe(1);
  } finally {
    await server.close();
  }
});

test('upload [dir] with no map carrying a debug id exits 2', async () => {
  // An id is a field of the map itself, so "none of them carry one" is only known after reading
  // them all — and it is a start-up refusal, not a map's failure: no map with an id means
  // the wrapper that stamps them (Metro's config, the Vite plugin) is not wired in, and a build
  // that uploaded nothing must not look fine. The `skipped` lines were already printed, so the
  // reader still sees why.
  const dist = scratch('dist');
  writeFileSync(join(dist, 'a.js.map'), mapText());
  writeFileSync(join(dist, 'b.js.map'), mapText());

  const server = await stub();
  try {
    const result = await run(scratch(), ['dist', '--url', server.url], {
      DUCKPANEL_UPLOAD_TOKEN: TOKEN,
    });

    expect(server.requests).toHaveLength(0);
    const skipped = result.stdout.split('\n').filter((line) => line.startsWith('skipped '));
    expect(skipped).toHaveLength(2);
    expect(skipped[0]).toContain('a.js.map');
    expect(skipped[0]).toContain('no debug id');
    expect(result.status).toBe(2);
    expect(result.stderr.trim().split('\n')).toHaveLength(1);
    expect(result.stderr).toContain('no *.map with a debug id');
  } finally {
    await server.close();
  }
});

test('upload [dir] with no map at all exits 2', async () => {
  // No map is a start-up refusal, not a map's failure: there is nothing this command could send.
  scratch('dist');

  const server = await stub();
  try {
    const result = await run(scratch(), ['dist', '--url', server.url], {
      DUCKPANEL_UPLOAD_TOKEN: TOKEN,
    });

    expect(server.requests).toHaveLength(0);
    expect(result.status).toBe(2);
    expect(result.stderr.trim().split('\n')).toHaveLength(1);
    expect(result.stderr).toContain('no *.map');
  } finally {
    await server.close();
  }
});

test('upload [dir] with an unreadable folder exits 2 with one line', async () => {
  // A folder the command cannot read is not a map's failure: the walk is how it finds the maps,
  // so nothing has been sent and nothing can be. One line and exit 2, like a missing directory —
  // not a stack trace that leaves a reader guessing, with a good map never even tried.
  const dist = scratch('dist');
  writeFileSync(join(dist, 'a.js.map'), mapText(ID_A));
  const secret = join(dist, 'secret');
  mkdirSync(secret);
  chmodSync(secret, 0o000);

  const server = await stub();
  try {
    const result = await run(scratch(), ['dist', '--url', server.url], {
      DUCKPANEL_UPLOAD_TOKEN: TOKEN,
    });

    expect(server.requests).toHaveLength(0);
    expect(result.status).toBe(2);
    expect(result.stderr.trim().split('\n')).toHaveLength(1);
    expect(result.stderr).toContain('secret');
    expect(result.stderr).toContain('EACCES');
    expect(result.stderr).not.toMatch(/^\s+at /m);
  } finally {
    // The temp directory is removed in `afterEach`: it cannot be without this.
    chmodSync(secret, 0o755);
    await server.close();
  }
});

test.each([undefined, 5, ''])('upload --build uploads each chunk without a usable release (%j)', async release => {
  // What a Vite build leaves behind (the plugin's own task writes this file): one debug id for
  // the build, and one map per chunk, each named after the chunk a browser frame will name.
  const maps = scratch('dist-maps');
  writeFileSync(join(maps, 'index-a1.js.map'), mapText());
  writeFileSync(join(maps, 'lazy-b2.js.map'), mapText());
  writeFileSync(
    join(maps, 'web-build.json'),
    JSON.stringify({
      debugId: ID_A,
      release,
      files: [
        { file: 'index-a1.js', map: 'index-a1.js.map' },
        { file: 'lazy-b2.js', map: 'lazy-b2.js.map' },
      ],
    }),
  );

  const server = await stub();
  try {
    const result = await run(scratch(), ['--build', 'dist-maps', '--url', server.url], {
      DUCKPANEL_UPLOAD_TOKEN: TOKEN,
    });

    expect(result.stdout).not.toMatch(/registered|init/);
    // Both maps carry the build's one debug id, and each names its own chunk.
    expect(server.requests.map((request) => request.url).sort()).toEqual([
      `/v1/sourcemaps/${ID_A}?file=index-a1.js`,
      `/v1/sourcemaps/${ID_A}?file=lazy-b2.js`,
    ]);
    for (const request of server.requests) {
      expect(JSON.parse(gunzipSync(request.body).toString())).toEqual(map());
    }
    // One line per map, and the chunk's name is in it: two maps of one build are two lines a
    // reader can tell apart.
    const lines = result.stdout.trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(result.stdout).toContain(`uploaded ${ID_A} index-a1.js (${mapText().length})`);
    expect(result.stdout).toContain(`uploaded ${ID_A} lazy-b2.js (${mapText().length})`);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
  } finally {
    await server.close();
  }
});

test('upload --build carries on when one map is missing from disk', async () => {
  // A map the build file names but disk does not hold is one failed map, not the end of the run:
  // the other chunks still go, one `failed` line names it, and the exit code is 1.
  const maps = scratch('dist-maps');
  writeFileSync(join(maps, 'index-a1.js.map'), mapText());
  writeFileSync(join(maps, 'lazy-b2.js.map'), mapText());
  writeFileSync(
    join(maps, 'web-build.json'),
    JSON.stringify({
      debugId: ID_A,
      files: [
        { file: 'index-a1.js', map: 'index-a1.js.map' },
        // The middle one was never written: the plugin listed it, the folder lost it.
        { file: 'gone-c3.js', map: 'gone-c3.js.map' },
        { file: 'lazy-b2.js', map: 'lazy-b2.js.map' },
      ],
    }),
  );

  const server = await stub();
  try {
    const result = await run(scratch(), ['--build', 'dist-maps', '--url', server.url], {
      DUCKPANEL_UPLOAD_TOKEN: TOKEN,
    });

    // Both maps that are on disk went, before and after the one that did not.
    expect(server.requests.map((request) => request.url).sort()).toEqual([
      `/v1/sourcemaps/${ID_A}?file=index-a1.js`,
      `/v1/sourcemaps/${ID_A}?file=lazy-b2.js`,
    ]);
    expect(result.stdout).toContain(`uploaded ${ID_A} index-a1.js`);
    expect(result.stdout).toContain(`uploaded ${ID_A} lazy-b2.js`);

    // Exactly one line complains, it names the missing map, and it is not a stack trace.
    const complaints = result.stderr.trim().split('\n').filter((line) => line.startsWith('failed '));
    expect(complaints).toHaveLength(1);
    expect(complaints[0]).toContain('gone-c3.js.map');
    expect(result.stderr).not.toContain('ENOENT');
    expect(result.stderr).not.toMatch(/^\s+at /m);

    expect(result.status).toBe(1);
  } finally {
    await server.close();
  }
});

test('upload --build without a build file exits 2 with one line', async () => {
  // Nothing to read means nothing can be sent, and a build script has to learn that in one line.
  const result = await run(scratch(), ['--build', 'dist-maps', '--url', 'http://127.0.0.1:1'], {
    DUCKPANEL_UPLOAD_TOKEN: TOKEN,
  });

  expect(result.status).toBe(2);
  expect(result.stderr.trim().split('\n')).toHaveLength(1);
  expect(result.stderr).toContain('web-build.json');
});

test('upload names the command that ran it in its one-line stops', async () => {
  const written: string[] = [];
  const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    written.push(String(chunk));
    return true;
  });
  try {
    const dir = mkdtempSync(join(tmpdir(), 'dp-name-'));
    const status = await runUpload(
      [dir, '--url', 'http://127.0.0.1:9'],
      {},
      'duckpanel sourcemaps upload',
    );
    expect(status).toBe(2);
    expect(written.join('')).toMatch(/^duckpanel sourcemaps upload: .*DUCKPANEL_UPLOAD_TOKEN/);
  } finally {
    spy.mockRestore();
  }
});

/**
 * The smallest VLQ decoder this test needs: a flat map's `mappings` into "1-based generated line
 * → the segment it starts with", which is what a symbolicator reads. Deliberately its own code,
 * not the command's: a test that shares the implementation under test cannot catch a wrong one.
 */
function decode(
  mappings: string,
  sources: string[],
): Map<number, { source: string; line: number; column: number }> {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const read = (segment: string): number[] => {
    const values: number[] = [];
    let value = 0;
    let shift = 0;
    for (const char of segment) {
      const digit = alphabet.indexOf(char);
      value += (digit & 31) << shift;
      if (digit & 32) {
        shift += 5;
      } else {
        values.push(value & 1 ? -(value >> 1) : value >> 1);
        value = 0;
        shift = 0;
      }
    }
    return values;
  };

  const found = new Map<number, { source: string; line: number; column: number }>();
  let source = 0;
  let line = 0;
  mappings.split(';').forEach((group, index) => {
    let generated = 0;
    for (const segment of group.split(',').filter(Boolean)) {
      const fields = read(segment);
      generated += fields[0] ?? 0;
      if (fields.length < 4) continue;
      source += fields[1] ?? 0;
      line += fields[2] ?? 0;
      if (!found.has(index + 1)) {
        found.set(index + 1, {
          source: sources[source] ?? '',
          line: line + 1,
          column: generated + 1,
        });
      }
    }
  });
  return found;
}

const { request } = JSON.parse(
  readFileSync(join(process.env.DUCKPANEL_CONTRACT!, 'fixtures/release-cases.json'), 'utf8'),
);
const release = decodeURIComponent(request.path.split('/').pop());

test.each([
  { status: 201 }, { status: 200 }, { status: 500 }, { status: 500, mapFails: true },
  { status: 0, reason: 'invalid server address', query: '?test' },
  { status: 0, reason: 'release must be 1 to 200 characters', long: true },
])('upload --build registers before uploading maps %j', async ({ status, mapFails, reason, query, long }) => {
  const { commit, branch, repository } = request.body;
  const files = ['a.js', 'b.js'].map(file => ({ file, map: file + '.map' }));
  const name = long ? TOKEN + 'x'.repeat(201) : release;
  writeFileSync(join(scratch(), 'web-build.json'), JSON.stringify({
    debugId: ID_A, files, release: query ? undefined : name, commit, branch, repository,
  }));
  for (const file of files) writeFileSync(join(scratch(), file.map), mapText());
  const server = await stub(({ url }) => ({
    status: url.startsWith('/v1/releases/') ? status || 500 : mapFails && url.endsWith('a.js') ? 400 : 200,
    body: {},
  }));
  try {
    const result = await run(scratch(), ['--build', '.', '--url', server.url + (query ?? '')], {
      DUCKPANEL_UPLOAD_TOKEN: TOKEN, ...(query && { DUCKPANEL_RELEASE: name }),
    });
    expect(result.stdout).not.toContain('init');
    expect(result.status).toBe(mapFails ? 1 : 0);
    expect(result.stdout + result.stderr).not.toContain(TOKEN);
    expect(server.requests.map(r => r.url)).toEqual([
      ...(status ? [request.path] : []),
      ...files.map(({ file }) => (query ? '/' + query : '') + '/v1/sourcemaps/' + ID_A + '?file=' + file),
    ]);
    if (status) {
      const put = server.requests[0]!;
      expect(put.method).toBe(request.method);
      expect(put.headers).toMatchObject({ ...request.headers, authorization: 'Bearer ' + TOKEN });
      expect(JSON.parse(put.body.toString())).toEqual({ commit, branch, repository });
    }
    if (status === 200 || status === 201) {
      expect(result.stdout.split('\n')[0]).toBe('duckpanel-upload-sourcemaps: registered release ' + release);
      expect(result.stderr).toBe('');
    } else {
      const warning = 'duckpanel-upload-sourcemaps: release ' + name.replaceAll(TOKEN, '') +
        ' not registered: ' + (reason ?? 'HTTP 500') + '\n';
      expect(result.stderr).toContain(warning);
      if (!mapFails) expect(result.stderr).toBe(warning);
    }
  } finally {
    await server.close();
  }
});

test.each([
  { args: ['--release', ''], env: '', expected: 'build', recorded: 'build' },
  { args: [], env: '', expected: 'build', recorded: 'build' },
  { args: ['--release', 'option'], env: 'env', expected: 'option', recorded: 'build' },
  { args: [], env: 'env', expected: 'env', recorded: 'build' },
  { args: [], env: 'build', expected: 'build', recorded: 'build' },
  { args: [], env: 'env', expected: 'env', recorded: undefined },
])('upload selects the build release %j', async ({ args, env, expected, recorded }) => {
  writeFileSync(join(scratch(), 'web-build.json'), JSON.stringify({
    debugId: ID_A, release: recorded, files: [{ file: 'a.js', map: 'a.map' }],
  }));
  writeFileSync(join(scratch(), 'a.map'), mapText());
  const server = await stub(() => ({ status: 200, body: {} }));
  try {
    const result = await run(scratch(), ['--build', '.', ...args], {
      DUCKPANEL_URL: server.url, DUCKPANEL_UPLOAD_TOKEN: TOKEN, DUCKPANEL_RELEASE: env,
    });
    expect(result.status).toBe(0);
    expect(server.requests.map(r => r.url)).toEqual([
      '/v1/releases/' + expected, '/v1/sourcemaps/' + ID_A + '?file=a.js',
    ]);
    expect(result.stdout.split('init').length - 1).toBe(expected === recorded ? 0 : 1);
  } finally {
    await server.close();
  }
});

test.each([true, false])('upload registers the directory release with checkout=%s', async checkout => {
  const cwd = scratch();
  writeFileSync(join(scratch('dist'), 'a.map'), mapText(ID_A));
  const sha = 'a'.repeat(40);
  let commit = sha;
  if (checkout) {
    const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    git('init', '-q');
    writeFileSync(join(cwd, 'index.js'), '');
    git('add', 'index.js');
    git('-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial');
    commit = git('rev-parse', 'HEAD');
  }
  const server = await stub(({ url }) => ({
    status: !checkout && url.startsWith('/v1/releases/') ? 500 : 200, body: {},
  }));
  try {
    const result = await run(cwd, ['dist', '--url', server.url], {
      DUCKPANEL_UPLOAD_TOKEN: TOKEN, DUCKPANEL_RELEASE: 'mobile', GITHUB_SHA: sha,
    });
    expect(result.status).toBe(0);
    if (checkout) expect(server.requests.shift()?.url).toMatch(/^\/v1\/release-commits\?branch=/);
    expect(server.requests.map(r => r.url)).toEqual(['/v1/releases/mobile', `/v1/sourcemaps/${ID_A}`]);
    expect(JSON.parse(server.requests[0]!.body.toString()).commit).toBe(commit);
    const hint = 'duckpanel-upload-sourcemaps: the app must pass the same release to init for the registration to match';
    const lines = result.stdout.split('\n');
    expect(lines.filter(line => line.includes('init'))).toEqual(checkout ? [hint] : []);
    if (checkout) expect(lines.slice(0, 2)).toEqual(['duckpanel-upload-sourcemaps: registered release mobile', hint]);
    expect(result.stderr).toBe(checkout
      ? 'duckpanel-upload-sourcemaps: commit list not sent (no answer)\n'
      : 'duckpanel-upload-sourcemaps: release mobile not registered: HTTP 500\n');
  } finally {
    await server.close();
  }
});

test('upload requires a value after --release', async () => {
  const result = await run(scratch(), ['--url', 'http://127.0.0.1:1', '--release']);
  expect(result.status).toBe(2);
  expect(result.stderr).toContain('--release needs a value');
});

test('upload refuses --url as a release value', async () => {
  const server = await stub();
  try {
    const result = await run(scratch(), ['--release', '--url', server.url], {
      DUCKPANEL_URL: server.url, DUCKPANEL_UPLOAD_TOKEN: TOKEN,
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--release needs a value');
    expect(server.requests).toEqual([]);
  } finally {
    await server.close();
  }
});

test('upload registers before reporting an empty directory', async () => {
  const events: string[] = [];
  const server = await stub(({ url }) => {
    events.push(url);
    return { status: 201, body: {} };
  });
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(chunk => {
    events.push(String(chunk));
    return true;
  });
  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  try {
    const status = await runUpload([scratch('dist'), '--release', 'mobile', '--url', server.url], {
      DUCKPANEL_UPLOAD_TOKEN: TOKEN, DUCKPANEL_UPLOAD_COMMITS: 'false',
    });
    expect(status).toBe(2);
    expect(events).toEqual(['/v1/releases/mobile', expect.stringContaining('no *.map')]);
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
    await server.close();
  }
});
