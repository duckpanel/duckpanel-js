// @vitest-environment node
/**
 * The Vite plugin: one debug id per build, maps kept out of the folder the browser downloads, and
 * a `throw` in a lazily imported chunk that maps back to the file it was written in (plan 10,
 * review focus 4).
 *
 * Every test builds `fixture-vite` for real, because the things being pinned are Vite's own: which
 * chunk is the entry, where the maps land, and what a real Vite source map says a generated
 * position was. The fixture is built from a **copy** in a temp directory, so the map's `sources`
 * are the fixture's own paths rather than this machine's, and the repository is never written by
 * anything but the recording below. Those paths are the plugin's convention, not Vite's default:
 * named from the project root (`src/lazy.ts`), because that is what a report has to read.
 *
 * The last test is the one that crosses into the server: it records the lazy chunk, its map and
 * the build's `web-build.json` into `test/fixture-vite-build`, whose server copy the Rust test
 * `vite_lazy_chunk_frame_maps_to_source` uploads them and resolves the recorded frame. That is why
 * it runs the same build and writes files into the repository: the Rust side has no bundler.
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { SourceMap } from 'node:module';
import * as releases from '../src/upload/release';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build as viteBuild, createLogger, createServer } from 'vite';
import { afterAll, afterEach, beforeEach, expect, test, vi } from 'vitest';
import { duckpanel } from '../src/vite';
import { LAZY_MESSAGE } from './fixture-vite/src/lazy';

/** A real build takes a second; a cold one on a loaded machine takes a few. */
const TIMEOUT = 60_000;

/** The app being built: an entry, a lazily imported module whose function throws, and a button. */
const FIXTURE = fileURLToPath(new URL('./fixture-vite', import.meta.url));

/** Where the end-to-end test leaves the build the Rust test reads. */
const RECORD = fileURLToPath(
  new URL('./fixture-vite-build', import.meta.url),
);

/** What the entry chunk's first line starts with, per plan 9's rule. */
const STAMP = 'globalThis.__DUCKPANEL_DEBUG_ID__="';

/** The same stamp in a built chunk, to take it off again and compare the code under it. */
const STAMPED = /^globalThis\.__DUCKPANEL_DEBUG_ID__="[^"]*";/;

/** A UUID v4, the only shape `PUT /v1/sourcemaps/{id}` accepts. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** The temp directories the builds used, removed when the file is done. */
const roots: string[] = [];

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** Every file under `dir`, relative to it and sorted, so two builds' output compare directly. */
function files(dir: string, base = ''): string[] {
  return readdirSync(join(dir, base), { withFileTypes: true })
    .flatMap((entry) =>
      entry.isDirectory()
        ? files(dir, join(base, entry.name))
        : entry.isFile()
          ? [join(base, entry.name)]
          : [],
    )
    .sort();
}

interface BuildOptions {
  mode?: string;
  /** `build.outDir` as the app writes it. Default: the absolute `<root>/dist`. */
  release?: string;
  outDir?: string;
  /** The plugin's `mapsDir` option, as the app writes it. Default: the plugin's own. */
  mapsDir?: string;
  /** Where `vite build` runs from, when that is not the app's own directory. */
  cwd?: string;
  /** The `build.sourcemap` the app asks for, which the plugin overrides. */
  sourcemap?: boolean | 'inline' | 'hidden';
  /** Files to add to the copy before it is built, for an app with more than the fixture. */
  prepare?: (root: string) => void;
}

/** One `vite build` of the fixture at `root`, with the plugin exactly as an app installs it. */
async function buildAt(root: string, options: BuildOptions = {}): Promise<void> {
  const outDir = resolve(root, options.outDir ?? 'dist');
  const cwd = process.cwd();
  if (options.cwd) process.chdir(options.cwd);
  try {
    await viteBuild({
      configFile: false,
      root,
      logLevel: 'silent',
      mode: options.mode ?? 'production',
      customLogger: logger,
      plugins: [duckpanel({ mapsDir: options.mapsDir, release: options.release })],
      build: {
        outDir: options.outDir ?? outDir,
        emptyOutDir: true,
        ...(options.sourcemap === undefined ? {} : { sourcemap: options.sourcemap }),
      },
    });
  } finally {
    if (options.cwd) process.chdir(cwd);
  }
}

/** A build of the fixture, in a fresh copy of it. */
async function buildFixture(
  options: BuildOptions = {},
): Promise<{ root: string; outDir: string; mapsDir: string }> {
  const root = mkdtempSync(join(tmpdir(), 'duckpanel-vite-'));
  roots.push(root);
  cpSync(FIXTURE, root, { recursive: true });
  options.prepare?.(root);
  await buildAt(root, options);
  const outDir = resolve(root, options.outDir ?? 'dist');
  const mapsDir = options.mapsDir ? resolve(root, options.mapsDir) : `${outDir}-maps`;
  return { root, outDir, mapsDir };
}

/** `<mapsDir>/web-build.json` as the upload command reads it (plan 10, task 2). */
interface BuildFile {
  debugId: string;
  files: { file: string; map: string }[];
}

function buildFile(mapsDir: string): BuildFile {
  return JSON.parse(readFileSync(join(mapsDir, 'web-build.json'), 'utf8')) as BuildFile;
}

/** The chunk `index.html` loads, relative to `outDir`: the build's entry, as a browser sees it. */
function entryChunk(outDir: string): string {
  const html = readFileSync(join(outDir, 'index.html'), 'utf8');
  const match = /<script[^>]*\ssrc="\/([^"]+\.js)"/.exec(html);
  if (!match?.[1]) throw new Error(`index.html names no entry chunk: ${html}`);
  return match[1];
}

/** Where a string sits in generated code: `line` from 1, `column` from 0 — the wire's bases. */
function positionOf(code: string, needle: string): { line: number; column: number } {
  const at = code.indexOf(needle);
  if (at < 0) throw new Error(`${needle} is not in the chunk`);
  const before = code.slice(0, at);
  return { line: before.split('\n').length, column: at - before.lastIndexOf('\n') - 1 };
}

/** The line a string sits on in a file of the fixture, counted in the file itself, not in a map. */
function lineIn(file: string, needle: string): number {
  const at = readFileSync(file, 'utf8')
    .split('\n')
    .findIndex((line) => line.includes(needle));
  if (at < 0) throw new Error(`${needle} is not in ${file}`);
  return at + 1;
}

/** The `sources` of the map `web-build.json` lists for a chunk: one, for a chunk of this app. */
function sourceOf(mapsDir: string, build: BuildFile, chunk: string): string {
  const listed = build.files.find((entry) => entry.file === chunk);
  if (!listed) throw new Error(`${chunk} is not in web-build.json`);
  const map = JSON.parse(readFileSync(join(mapsDir, listed.map), 'utf8')) as { sources: string[] };
  expect(map.sources).toHaveLength(1);
  return map.sources[0] ?? '';
}

test(
  'build_stamps_entry_and_writes_build_json',
  async () => {
    const { outDir, mapsDir } = await buildFixture();
    const build = buildFile(mapsDir);

    // One debug id for the whole build, of the shape the route takes.
    expect(build.debugId).toMatch(UUID);

    // The maps are out of the folder the browser downloads, and every one of them is listed: a
    // map left behind would be served, and a map not listed would never be uploaded.
    expect(files(outDir).filter((file) => file.endsWith('.map'))).toEqual([]);
    expect(build.files.map((entry) => entry.map).sort()).toEqual(
      files(mapsDir).filter((file) => file.endsWith('.map')),
    );
    const chunks = files(outDir).filter((file) => file.endsWith('.js'));
    expect(build.files.map((entry) => entry.file).sort()).toEqual(
      chunks.map((file) => basename(file)),
    );

    // The stamp is the entry's first statement, and a statement on its own first line rather than
    // a line of its own: the chunk's code starts immediately after it, so no line below it moved
    // and the entry's map still resolves every frame after the line Vite opens with.
    const entry = entryChunk(outDir);
    const stamped = chunks.filter((file) =>
      readFileSync(join(outDir, file), 'utf8').startsWith(STAMP),
    );
    expect(stamped).toEqual([entry]);
    const code = readFileSync(join(outDir, entry), 'utf8');
    const stamp = `${STAMP}${build.debugId}";`;
    expect(code.startsWith(stamp)).toBe(true);
    expect(code[stamp.length]).not.toBe('\n');

    // A build tells no browser where the map is, even though it made one.
    for (const chunk of chunks) {
      expect(readFileSync(join(outDir, chunk), 'utf8')).not.toContain('sourceMappingURL');
    }
  },
  TIMEOUT,
);

test(
  'same_input_same_debug_id',
  async () => {
    // The id is the build's identity, not a timestamp: the same app built twice is the same build,
    // so a report from either one finds the same maps.
    const first = buildFile((await buildFixture()).mapsDir);
    const second = buildFile((await buildFixture()).mapsDir);

    expect(second.debugId).toBe(first.debugId);
    expect(second.files).toEqual(first.files);
  },
  TIMEOUT,
);

/** A build's chunks, by file name, with the entry's stamp taken off again. */
function generatedCode(outDir: string): Record<string, string> {
  const code: Record<string, string> = {};
  for (const file of files(outDir).filter((name) => name.endsWith('.js'))) {
    code[file] = readFileSync(join(outDir, file), 'utf8').replace(STAMPED, '');
  }
  return code;
}

/** The map this build wrote for the chunk carrying `needle`, as its bytes on disk. */
function mapOf(outDir: string, mapsDir: string, needle: string): string {
  const chunk = files(outDir)
    .filter((file) => file.endsWith('.js'))
    .find((file) => readFileSync(join(outDir, file), 'utf8').includes(needle));
  if (!chunk) throw new Error(`no chunk carries ${needle}`);
  const map = buildFile(mapsDir).files.find((entry) => entry.file === basename(chunk))?.map;
  if (!map) throw new Error(`${chunk} is not in web-build.json`);
  return readFileSync(join(mapsDir, map), 'utf8');
}

test(
  'comment_only_edit_changes_debug_id',
  async () => {
    // The id has to name the **map** as well as the code. A comment above a function leaves the
    // minified output byte for byte the same — same file names, same code — and moves every line
    // of the source below it. That is a different map, and the server keeps the first upload of
    // an id, so an id hashed from the code alone would hand this build's reports the old build's
    // line numbers. A comment is the smallest such edit; a blank line is the same edit.
    const before = await buildFixture();
    const after = await buildFixture({
      prepare: (root) => {
        const source = join(root, 'src/lazy.ts');
        writeFileSync(
          source,
          readFileSync(source, 'utf8').replace(
            'export function boom',
            '// a comment the minifier drops, and the map cannot\nexport function boom',
          ),
        );
      },
    });

    // The edit is invisible to the generated code: the same chunks, the same file names (they are
    // content hashes), the same bytes once the entry's stamp is off again.
    expect(generatedCode(after.outDir)).toEqual(generatedCode(before.outDir));

    // The map is not the same, which is exactly what the id now has to see.
    expect(mapOf(after.outDir, after.mapsDir, LAZY_MESSAGE)).not.toBe(
      mapOf(before.outDir, before.mapsDir, LAZY_MESSAGE),
    );

    expect(buildFile(after.mapsDir).debugId).not.toBe(buildFile(before.mapsDir).debugId);
  },
  TIMEOUT,
);

test(
  'the_debug_id_is_the_recorded_one',
  async () => {
    // The id's derivation, not just its determinism: every chunk's code and its map, sorted by
    // file name. The recorded build's id is the hard expectation, so changing what goes into the
    // hash (the order, the chunk set, anything else) fails here until the recording is regenerated
    // and reviewed.
    const recorded = JSON.parse(
      readFileSync(join(RECORD, 'web-build.json'), 'utf8'),
    ) as BuildFile;
    const { mapsDir } = await buildFixture();

    expect(buildFile(mapsDir).debugId).toBe(recorded.debugId);
  },
  TIMEOUT,
);

test(
  'relative_out_dir_resolves_against_the_project_root',
  async () => {
    // `outDir: 'dist'` is what an app writes by default, and Vite leaves it relative. Built from
    // another directory, the maps must land beside the app's own output folder — not beside the
    // shell's cwd, where nothing serves them and the app's maps are left unstamped-in-place.
    const elsewhere = mkdtempSync(join(tmpdir(), 'duckpanel-vite-cwd-'));
    roots.push(elsewhere);
    const { root, outDir, mapsDir } = await buildFixture({ cwd: elsewhere, outDir: 'dist' });

    expect(files(outDir).filter((file) => file.endsWith('.map'))).toEqual([]);
    expect(buildFile(mapsDir).files.map((entry) => entry.map).sort()).toEqual(
      files(mapsDir).filter((file) => file.endsWith('.map')),
    );
    expect(files(elsewhere)).toEqual([]);
    expect(root).not.toBe(elsewhere);
  },
  TIMEOUT,
);

test(
  'a_map_the_page_could_fetch_is_never_written',
  async () => {
    // An app that asks for a browser-visible map gets a map, and still no way for a browser to
    // find it: the file is written and moved out, and no chunk is stamped with a URL.
    for (const sourcemap of [true, 'inline'] as const) {
      const { outDir, mapsDir } = await buildFixture({ sourcemap });
      const chunks = files(outDir).filter((file) => file.endsWith('.js'));
      expect(files(outDir).filter((file) => file.endsWith('.map'))).toEqual([]);
      expect(files(mapsDir).filter((file) => file.endsWith('.js.map'))).not.toEqual([]);
      for (const chunk of chunks) {
        expect(readFileSync(join(outDir, chunk), 'utf8'), `${sourcemap}`).not.toContain(
          'sourceMappingURL',
        );
      }
    }
  },
  TIMEOUT,
);

test(
  'a_map_no_chunk_names_moves_out_but_is_not_listed',
  async () => {
    // A real app ships maps of its own: a stylesheet's, or one copied out of `public` beside a
    // vendored library. Vite 8 writes no stylesheet map, so this fixture copies a vendored one in.
    // It must leave the output folder like the rest — a map left behind is a map the web server
    // serves — and must not be listed, because a frame names a chunk and `web-build.json` is what
    // the upload command walks.
    const { outDir, mapsDir } = await buildFixture({
      prepare: (root) => {
        mkdirSync(join(root, 'public'), { recursive: true });
        writeFileSync(
          join(root, 'public/vendor.css.map'),
          JSON.stringify({ version: 3, sources: [], names: [], mappings: '' }),
        );
      },
    });

    expect(files(outDir).filter((file) => file.endsWith('.map'))).toEqual([]);
    expect(files(mapsDir)).toContain('vendor.css.map');
    expect(buildFile(mapsDir).files.map((entry) => entry.map).sort()).toEqual(
      files(mapsDir).filter((file) => file.endsWith('.js.map')),
    );
  },
  TIMEOUT,
);

test(
  'a_maps_folder_of_the_users_is_not_wiped',
  async () => {
    // `mapsDir` is a path the app chooses, so the folder may be one it already has: a `maps/` of
    // its own, or one it shares with other things. Clearing the whole folder deleted files the
    // plugin never wrote and cannot restore. Only its own writes go — every map and
    // `web-build.json` — so an unrelated file in the folder survives, and a map from an earlier
    // build does not.
    const root = mkdtempSync(join(tmpdir(), 'duckpanel-vite-'));
    roots.push(root);
    cpSync(FIXTURE, root, { recursive: true });
    const mapsDir = join(root, 'shared-maps');
    mkdirSync(join(mapsDir, 'keep'), { recursive: true });
    writeFileSync(join(mapsDir, 'readme.txt'), 'the notes this folder is for\n');
    writeFileSync(join(mapsDir, 'keep/notes.txt'), 'and the files beside them\n');
    // What an earlier build of the app left here, which is the plugin's to clear.
    mkdirSync(join(mapsDir, 'assets'), { recursive: true });
    const stale = join(mapsDir, 'assets/index-STALE1.js.map');
    writeFileSync(stale, '{"version":3,"sources":["src/old.ts"],"mappings":""}');

    await buildAt(root, { mapsDir: 'shared-maps' });

    expect(readFileSync(join(mapsDir, 'readme.txt'), 'utf8')).toBe(
      'the notes this folder is for\n',
    );
    expect(readFileSync(join(mapsDir, 'keep/notes.txt'), 'utf8')).toBe(
      'and the files beside them\n',
    );
    // The build's own files are here, the earlier build's map is not, and no map is left where
    // the browser could fetch it.
    const build = buildFile(mapsDir);
    expect(existsSync(stale)).toBe(false);
    expect(files(mapsDir).filter((file) => file.endsWith('.js.map'))).toEqual(
      build.files.map((entry) => entry.map).sort(),
    );
    expect(files(resolve(root, 'dist')).filter((file) => file.endsWith('.map'))).toEqual([]);
  },
  TIMEOUT,
);

test(
  'the_project_root_is_refused_as_a_maps_folder',
  async () => {
    // A `mapsDir` of the project itself, or of a folder above it, is refused rather than cleared:
    // the plugin clears the maps and `web-build.json` it wrote, and a folder that holds the
    // project's own files is never a folder of the build's own. Refused at config time, so nothing
    // has been written yet and nothing is deleted — the app the build was about to read is whole.
    const root = mkdtempSync(join(tmpdir(), 'duckpanel-vite-'));
    roots.push(root);
    cpSync(FIXTURE, root, { recursive: true });
    const before = files(root);

    for (const mapsDir of ['.', '..']) {
      await expect(buildAt(root, { mapsDir }), mapsDir).rejects.toThrow(
        /is the project root .* or a folder above it/,
      );
      expect(files(root), mapsDir).toEqual(before);
    }
    expect(before).toEqual(['index.html', 'src/lazy.ts', 'src/main.ts']);
  },
  TIMEOUT,
);

test(
  'a_rebuilt_maps_folder_starts_empty',
  async () => {
    // A checkout that builds twice keeps the first build's maps beside the second one's: the
    // folder only ever grew, and a build that died before `web-build.json` was written left the
    // **previous** file standing — so `--build dist-maps` uploaded an old id under a new bundle
    // and exited 0. Every build clears what the plugin wrote there first, so it starts with its
    // own maps only.
    const root = mkdtempSync(join(tmpdir(), 'duckpanel-vite-'));
    roots.push(root);
    cpSync(FIXTURE, root, { recursive: true });
    const outDir = resolve(root, 'dist');
    const mapsDir = `${outDir}-maps`;

    await buildAt(root);
    const first = buildFile(mapsDir);
    // What a previous build leaves behind, as the folder that was never cleared holds it.
    const stale = join(mapsDir, 'assets/index-STALE1.js.map');
    writeFileSync(stale, '{"version":3,"sources":["src/old.ts"],"mappings":""}');

    await buildAt(root);
    const second = buildFile(mapsDir);

    expect(existsSync(stale)).toBe(false);
    expect(files(mapsDir).filter((file) => file.endsWith('.js.map'))).toEqual(
      second.files.map((entry) => entry.map).sort(),
    );
    // The same app built twice is the same build, so only the stale file went.
    expect(second).toEqual(first);
  },
  TIMEOUT,
);

test(
  'dev_server_untouched',
  async () => {
    // `vite dev` serves what it transforms: there is no bundle to stamp and no map to keep out of
    // it, and a dev build's errors are tagged `development` anyway. So the plugin is not even in
    // the dev server, and nothing is written.
    const root = mkdtempSync(join(tmpdir(), 'duckpanel-vite-'));
    roots.push(root);
    cpSync(FIXTURE, root, { recursive: true });
    const server = await createServer({
      configFile: false,
      root,
      logLevel: 'silent',
      plugins: [duckpanel({ release: 'preview' })],
      server: { middlewareMode: true },
    });
    try {
      expect(server.config.plugins.map((plugin) => plugin.name)).not.toContain('duckpanel');

      const transformed = await server.transformRequest('/src/main.ts');
      expect(transformed?.code ?? '').not.toContain('__DUCKPANEL_DEBUG_ID__');
      expect(existsSync(join(root, 'dist'))).toBe(false);
      expect(existsSync(join(root, 'dist-maps'))).toBe(false);
    } finally {
      await server.close();
    }
  },
  TIMEOUT,
);

test(
  'lazy_chunk_frame_maps_end_to_end',
  async () => {
    // Review focus 4, with a real build: a lazily loaded chunk throws, and the frame a browser
    // sends must map through **its own** chunk's map to the file the throw was written in.
    const { outDir, mapsDir } = await buildFixture();
    const build = buildFile(mapsDir);

    // The chunk the throw ended up in, found the way a browser's stack names it: by its message.
    const lazy = files(outDir)
      .filter((file) => file.endsWith('.js'))
      .map((file) => ({ file, code: readFileSync(join(outDir, file), 'utf8') }))
      .find((candidate) => candidate.code.includes(LAZY_MESSAGE));
    if (!lazy) throw new Error('no chunk carries the lazy module');
    const { line, column } = positionOf(lazy.code, LAZY_MESSAGE);
    expect(line).toBe(1);

    // Its map, listed under the name a frame will carry, and naming the file the throw is in.
    const source = sourceOf(mapsDir, build, basename(lazy.file));
    expect(source).toBe('src/lazy.ts');
    const sourceLine = lineIn(join(FIXTURE, 'src/lazy.ts'), 'throw new Error');

    // The **entry** chunk's frame too: the stamp is prepended to the entry's only line, so this is
    // the frame that proves the entry's map was shifted with it. A click reaches the app's own
    // entry module, and that is the position a browser reports for it.
    const entryFile = entryChunk(outDir);
    const entryCode = readFileSync(join(outDir, entryFile), 'utf8');
    const entry = {
      file: basename(entryFile),
      line: positionOf(entryCode, '#go').line,
      column: positionOf(entryCode, '#go').column,
      source: sourceOf(mapsDir, build, basename(entryFile)),
      sourceLine: lineIn(join(FIXTURE, 'src/main.ts'), '#go'),
    };
    expect(entry.source).toBe('src/main.ts');

    // What the build left, kept where the server's own tests can read it: the chunks and the maps
    // as the build laid them out (`assets/`), because `web-build.json` names them that way.
    for (const stale of ['assets', 'web-build.json', 'frame.json']) {
      rmSync(join(RECORD, stale), { recursive: true, force: true });
    }
    cpSync(join(outDir, 'assets'), join(RECORD, 'assets'), { recursive: true });
    cpSync(join(mapsDir, 'assets'), join(RECORD, 'assets'), { recursive: true });
    cpSync(join(mapsDir, 'web-build.json'), join(RECORD, 'web-build.json'));
    writeFileSync(
      join(RECORD, 'frame.json'),
      `${JSON.stringify(
        {
          message: LAZY_MESSAGE,
          frames: [
            { file: basename(lazy.file), line, column, function: 'boom', source, sourceLine },
            entry,
          ],
        },
        null,
        2,
      )}\n`,
    );

    // The recording is what it says: the chunk is here, at the size the build made it.
    expect(statSync(join(RECORD, 'assets', basename(lazy.file))).size).toBe(
      Buffer.byteLength(lazy.code),
    );
  },
  TIMEOUT,
);

test('vite_entry_stays_out_of_the_browser_bundle', () => {
  // `@duckpanel/web/vite` is Node only, like `./upload`: its `node:` imports must not be in the
  // build a page loads, or the SDK would stop loading at all.
  const dist = fileURLToPath(new URL('../dist/', import.meta.url));
  expect(existsSync(join(dist, 'vite.js'))).toBe(true);
  for (const file of ['index.js', 'index.global.js']) {
    expect(readFileSync(join(dist, file), 'utf8')).not.toMatch(/["']node:/);
  }
});

test('stamps a quoted release alongside the debug id', async () => {
  const release = 'app "beta"';
  const { outDir } = await buildFixture({ release });
  const code = readFileSync(join(outDir, entryChunk(outDir)), 'utf8');
  expect(code.replace(STAMPED, '')).toMatch(/^globalThis\.__DUCKPANEL_RELEASE__=/);
  expect(code).toContain(JSON.stringify(release));
}, TIMEOUT);

const cases = JSON.parse(
  readFileSync(join(process.env.DUCKPANEL_CONTRACT!, 'fixtures/release-cases.json'), 'utf8'),
);
const logger = createLogger('silent');
const token = 'fake-upload-secret';

beforeEach(() => {
  for (const key of [
    ...cases.commit_variables, ...cases.branch_variables, 'GITHUB_SERVER_URL', 'GITHUB_REPOSITORY',
    'CI_PROJECT_URL', 'DUCKPANEL_RELEASE', 'DUCKPANEL_UPLOAD_TOKEN',
  ]) vi.stubEnv(key, undefined);
  vi.spyOn(logger, 'info');
  vi.spyOn(logger, 'warn');
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected network request'));
});

afterEach(() => {
  try {
    expect(fetch).not.toHaveBeenCalled();
    // The token only decides whether a release is worked out: no line the plugin prints carries it.
    for (const log of [logger.info, logger.warn]) {
      expect(JSON.stringify(vi.mocked(log).mock.calls)).not.toContain(token);
    }
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

function checkStamp(outDir: string, release: string | null) {
  const code = readFileSync(join(outDir, entryChunk(outDir)), 'utf8');
  if (release) expect(code.replace(STAMPED, '').startsWith(
    `globalThis.__DUCKPANEL_RELEASE__=${JSON.stringify(release)};`,
  )).toBe(true);
  else expect(code).not.toContain('__DUCKPANEL_RELEASE__');
}

test('stamps the checkout release and keeps frames mapped', async () => {
  vi.stubEnv('DUCKPANEL_UPLOAD_TOKEN', token);
  vi.stubEnv('GITHUB_SHA', 'a'.repeat(40));
  let commit = '';
  const { outDir, mapsDir } = await buildFixture({
    prepare(root) {
      const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
      writeFileSync(join(root, 'package.json'), '{"version":"1.2.0"}');
      git('init', '-q', '-b', 'preview');
      git('add', '.');
      git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-qm', 'fixture');
      git('remote', 'add', 'origin', 'https://user:password@github.com/acme/app.git');
      commit = git('rev-parse', 'HEAD');
    },
  });
  const release = '1.2.0+' + commit.slice(0, 7);
  checkStamp(outDir, release);
  const build = buildFile(mapsDir);
  expect(Object.keys(build)).toEqual(['debugId', 'files', 'release', 'commit', 'branch', 'repository']);
  expect(build).toMatchObject({ release, commit, branch: 'preview', repository: 'https://github.com/acme/app' });
  for (const dir of [outDir, mapsDir]) {
    for (const file of files(dir)) expect(readFileSync(join(dir, file), 'utf8')).not.toContain(token);
  }
  for (const [needle, source] of [['#go', 'src/main.ts'], [LAZY_MESSAGE, 'src/lazy.ts']] as const) {
    const chunk = files(outDir).find(file => readFileSync(join(outDir, file), 'utf8').includes(needle))!;
    const { line, column } = positionOf(readFileSync(join(outDir, chunk), 'utf8'), needle);
    const map = new SourceMap(JSON.parse(mapOf(outDir, mapsDir, needle)));
    expect(map.findEntry(line - 1, column - 1)).toMatchObject({
      originalSource: source, originalLine: lineIn(join(FIXTURE, source), needle === '#go' ? needle : 'throw new Error') - 1,
    });
  }
}, TIMEOUT);

for (const { version, commit, release } of cases.web_names) {
  test(`build from environment with version ${version} and commit ${commit}`, async () => {
    vi.stubEnv('DUCKPANEL_UPLOAD_TOKEN', token);
    vi.stubEnv('GITHUB_SHA', commit ?? undefined);
    const { outDir, mapsDir } = await buildFixture({
      prepare(root) {
        if (version !== null) writeFileSync(join(root, 'package.json'), JSON.stringify({ version }));
      },
    });
    checkStamp(outDir, release);
    if (release) expect(buildFile(mapsDir)).toMatchObject({ release, commit: commit.toLowerCase() });
    else {
      expect(buildFile(mapsDir)).not.toHaveProperty('release');
      expect(vi.mocked(logger.info).mock.calls.filter(([msg]) => msg.startsWith('duckpanel:'))).toEqual([
        ['duckpanel: upload token present but no commit found, so no release stamped'],
      ]);
    }
  }, TIMEOUT);
}

test('explicit releases take precedence with and without a token', async () => {
  vi.stubEnv('GITHUB_SHA', 'b'.repeat(40));
  vi.stubEnv('DUCKPANEL_RELEASE', 'environment');
  for (const upload of [undefined, token]) {
    vi.stubEnv('DUCKPANEL_UPLOAD_TOKEN', upload);
    for (const release of ['', 'option']) {
      const { outDir, mapsDir } = await buildFixture({ release });
      checkStamp(outDir, release || 'environment');
      expect(buildFile(mapsDir)).toMatchObject({ release: release || 'environment' });
    }
  }
}, TIMEOUT);

test('without a token the recorded build is unchanged and skips git', async () => {
  const git = vi.spyOn(releases, 'gitValues');
  vi.stubEnv('GITHUB_SHA', 'b'.repeat(40));
  const { outDir, mapsDir } = await buildFixture();
  expect(git).not.toHaveBeenCalled();
  checkStamp(outDir, null);
  expect(readFileSync(join(mapsDir, 'web-build.json'), 'utf8')).toBe(
    readFileSync(join(RECORD, 'web-build.json'), 'utf8'),
  );
  for (const log of [logger.info, logger.warn]) {
    expect(vi.mocked(log).mock.calls.some(([msg]) => msg.startsWith('duckpanel:'))).toBe(false);
  }
}, TIMEOUT);

test('an oversized release warns once and leaves no metadata', async () => {
  vi.stubEnv('DUCKPANEL_RELEASE', 'x'.repeat(201));
  vi.stubEnv('DUCKPANEL_UPLOAD_TOKEN', token);
  vi.stubEnv('GITHUB_SHA', 'b'.repeat(40));
  const { outDir, mapsDir } = await buildFixture();
  checkStamp(outDir, null);
  expect(Object.keys(buildFile(mapsDir))).toEqual(['debugId', 'files']);
  expect(logger.warn).toHaveBeenCalledExactlyOnceWith('duckpanel: release exceeds 200 characters, so no release stamped');
}, TIMEOUT);

test.each(['development', 'staging'])('a build in %s mode is stamped like any other', async mode => {
  vi.stubEnv('DUCKPANEL_UPLOAD_TOKEN', token);
  vi.stubEnv('GITHUB_SHA', 'c'.repeat(40));
  const worked = await buildFixture({ mode });
  checkStamp(worked.outDir, 'c'.repeat(12));
  expect(buildFile(worked.mapsDir)).toMatchObject({ release: 'c'.repeat(12), commit: 'c'.repeat(40) });
  const given = await buildFixture({ mode, release: 'preview' });
  checkStamp(given.outDir, 'preview');
  expect(buildFile(given.mapsDir)).toMatchObject({ release: 'preview' });
}, TIMEOUT);

test.each([undefined, 'preview'])('the dev server stamps nothing (release option %s)', async release => {
  vi.stubEnv('DUCKPANEL_UPLOAD_TOKEN', token);
  vi.stubEnv('GITHUB_SHA', 'c'.repeat(40));
  const git = vi.spyOn(releases, 'gitValues');
  const root = mkdtempSync(join(tmpdir(), 'duckpanel-vite-serve-'));
  roots.push(root);
  cpSync(FIXTURE, root, { recursive: true });
  const server = await createServer({
    root, configFile: false, customLogger: logger, plugins: [duckpanel({ release })],
    server: { middlewareMode: true },
  });
  try {
    // The plugin is a build plugin: the dev server does not load it, so it works nothing out,
    // changes no module and writes no build file, with or without a release given.
    expect(server.config.plugins.some(plugin => plugin.name === 'duckpanel')).toBe(false);
    const entry = await server.transformRequest('/src/main.ts');
    expect(entry?.code).not.toContain('__DUCKPANEL_');
    expect(git).not.toHaveBeenCalled();
    expect(existsSync(join(root, 'dist-maps'))).toBe(false);
  } finally {
    await server.close();
  }
}, TIMEOUT);
