/**
 * The Vite plugin: one debug id per build, and the build's source maps kept out of the folder the
 * browser downloads (§7.7, plan 10 task 4).
 *
 * A production bundle's frames name generated chunks (`assets/lazy-b2.js:1:26`), so a report needs
 * the map of the build it came from. The map is matched to a report by id, not by release name,
 * because one deployment can serve several builds: this plugin derives **one** id from the build's
 * own code **and maps**, writes it into the entry chunk as `globalThis.__DUCKPANEL_DEBUG_ID__`,
 * and leaves the maps beside the output folder. The SDK sends the id with every report
 * (`$debug_id`), the server looks the maps up by it, and each frame is resolved through the map of
 * **its own** chunk.
 *
 * Usage, in `vite.config.ts`:
 *
 * ```ts
 * import { duckpanel } from '@duckpanel/web/vite';
 * export default { plugins: [duckpanel()], build: { sourcemap: 'hidden' } };
 * ```
 *
 * then, once the build is deployed, `npx duckpanel-upload-sourcemaps --build dist-maps`.
 *
 * Two rules the plugin keeps, because getting either wrong makes the maps useless or public:
 *
 * - it forces `build.sourcemap = 'hidden'`: a map is written, and the bundle carries no
 *   `sourceMappingURL`, so no browser fetches a map and nothing under the output folder can serve
 *   one. Anything that would put the maps back inside the output folder is refused.
 * - the stamp goes on the entry chunk's **own first line**, not on a line of its own: a new line
 *   would move every line below it and the maps' line numbers would no longer be the bundle's.
 *   That line's columns move, so the entry's map moves with them (see `shiftFirstLine`).
 * - a map's `sources` are named from the project root (`src/main.ts`), not from beside the map
 *   (`../../src/main.ts`), so a mapped frame names a file a reader can find.
 * - the maps folder is cleared before each build: every `.map` under it and `web-build.json` go,
 *   whoever wrote them, so no map and no debug id of an earlier build outlives the build. A file
 *   that is not a `.map` is the app's and is kept, and a `mapsDir` that is the project root or a
 *   folder above it is refused: a folder the project lives in is never a folder of the build's own.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import type { Plugin, ResolvedConfig } from 'vite';
import { TOKEN_ENV } from './upload/index';
import { gitValues, releaseSources, validRelease, webRelease } from './upload/release';

/** Where a report reads its build's id; plan 10's capture sends it as `$debug_id`. */
const DEBUG_ID = 'globalThis.__DUCKPANEL_DEBUG_ID__';

/** What the upload command reads beside the maps: the build's id and one map per chunk. */
const BUILD_FILE = 'web-build.json';

export interface DuckpanelOptions {
  release?: string;
  /** Where the maps go. Default: `<outDir>-maps`, a sibling of the output folder. */
  mapsDir?: string;
}

function packageVersion(root: string): unknown {
  try {
    return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  } catch {
    return undefined;
  }
}

function buildRelease(config: ResolvedConfig, option?: string) {
  if (config.mode === 'debug' || config.mode === 'development') return;
  const env = process.env;
  const given = option || env.DUCKPANEL_RELEASE;
  if (!given && !env[TOKEN_ENV]) return;

  const sources = releaseSources({}, gitValues(config.root), env);
  const release = given || webRelease(packageVersion(config.root), sources.commit);
  if (!release) {
    config.logger.info('duckpanel: upload token present but no commit found, so no release stamped');
    return;
  }
  if (!validRelease(release)) {
    config.logger.warn('duckpanel: release exceeds 200 characters, so no release stamped');
    return;
  }
  return { release, ...sources };
}

/**
 * The plugin. Active for `vite build` only (`apply: 'build'`): a dev server has no bundle to stamp
 * and no map to keep out of one.
 */
export function duckpanel(opts: DuckpanelOptions = {}): Plugin {
  let root = '';
  let outDir = '';
  let mapsDir = '';
  let debugId = '';
  let stamped = false;
  let metadata: ReturnType<typeof buildRelease>;

  return {
    name: 'duckpanel',
    apply: 'build',

    config: () => ({
      build: {
        sourcemap: 'hidden',
        rolldownOptions: {
          output: {
            // A map names its sources from the map's own folder, which for `dist/assets` is
            // `../../src/main.ts`. Root-relative is what a frame should read: `src/main.ts`.
            sourcemapPathTransform: (source, mapPath) =>
              relative(root, resolve(dirname(mapPath), source)),
          },
        },
      },
    }),

    configResolved(config) {
      root = config.root;
      metadata = buildRelease(config, opts.release);
      // `build.outDir` is left as written (`dist`), so it means nothing until it is resolved
      // against the project root: read as it is, it is relative to whatever the cwd happens to be.
      outDir = resolve(root, config.build.outDir);
      mapsDir = opts.mapsDir ? resolve(root, opts.mapsDir) : `${outDir}-maps`;
      const inside = relative(outDir, mapsDir);
      if (inside === '' || !inside.startsWith('..')) {
        throw new Error(
          `duckpanel: mapsDir ${mapsDir} is inside the output folder ${outDir}, where the web server would serve the app's source. Put it beside the output folder.`,
        );
      }
      // The folder is cleared before every build (see `writeBundle`), so it must be one the build
      // can call its own: the project root, or a folder above it, holds the files this build is
      // about to read.
      const project = relative(mapsDir, root);
      if (project === '' || !project.startsWith('..')) {
        throw new Error(
          `duckpanel: mapsDir ${mapsDir} is the project root ${root} or a folder above it, which the build clears and must not. Point it at a folder of the build's own: 'dist-maps' by default.`,
        );
      }
    },

    generateBundle(_options, bundle) {
      const release = metadata?.release;
      const chunks = Object.values(bundle)
        .filter((output) => output.type === 'chunk')
        .sort((a, b) => (a.fileName < b.fileName ? -1 : a.fileName > b.fileName ? 1 : 0));
      // The id names the build, and a build is its code **and** its maps: a comment above a
      // function can leave the minified chunks byte for byte the same and move every line of the
      // source below it. Hashed from the code alone, that build would reuse the earlier id, the
      // server would keep the first upload of it and every frame of the new build would resolve to
      // the old line numbers. The map is hashed as Vite made it — `shiftFirstLine` runs after this
      // — so the stamp below never feeds back into the id.
      debugId = uuidFrom(
        chunks
          .map((chunk) => `${chunk.code}\n${chunk.map ? JSON.stringify(chunk.map) : ''}`)
          .join('\n') + (release ? JSON.stringify(release) : ''),
      );

      const entry = chunks.find((chunk) => chunk.isEntry);
      stamped = !!entry && !!release;
      if (!entry) {
        this.warn('duckpanel: this build has no entry chunk, so no report can name its maps');
        return;
      }
      const stamp = `${DEBUG_ID}="${debugId}";`
        + (release ? `globalThis.__DUCKPANEL_RELEASE__=${JSON.stringify(release)};` : '');
      // The map was rendered against the code without the stamp, and the stamp moves every column
      // of the line it goes on, so the map's first line moves by as much.
      if (entry.map) entry.map.mappings = shiftFirstLine(entry.map.mappings, stamp.length);
      entry.code = stamp + entry.code;
    },

    writeBundle() {
      // What this build wrote is the folder's, and what an earlier build wrote is not: a map left
      // from a build that changed its chunks is a map no report of this build can name, and a build
      // that died before `web-build.json` was written would leave that build's id for the upload
      // command to send with this build's bundle. Only those go, because the folder may hold things
      // the plugin never wrote, which it could not put back.
      mkdirSync(mapsDir, { recursive: true });
      for (const stale of [...mapFiles(mapsDir), BUILD_FILE]) {
        rmSync(join(mapsDir, stale), { force: true });
      }
      const maps = mapFiles(outDir);
      // Every map leaves the output folder, listed or not: one left behind is one the web server
      // would serve. Only a chunk's map is listed, because a frame names a chunk — a stylesheet's
      // map has no frame that could resolve through it.
      const files = maps
        .filter((map) => map.endsWith('.js.map'))
        .map((map) => ({ file: basename(map).replace(/\.map$/, ''), map }));
      if (files.length === 0) {
        this.warn(
          `duckpanel: no chunk source maps in ${outDir}, so a report from this build cannot be read back. Is another plugin turning source maps off?`,
        );
      }

      for (const map of maps) {
        const to = join(mapsDir, map);
        mkdirSync(dirname(to), { recursive: true });
        renameSync(join(outDir, map), to);
      }
      writeFileSync(
        join(mapsDir, BUILD_FILE),
        `${JSON.stringify({ debugId, files, ...(stamped && metadata) }, null, 2)}\n`,
      );
    },
  };
}

/** Every `*.map` under a directory, relative to it and sorted, so the build file is stable. */
function mapFiles(dir: string, base = ''): string[] {
  return readdirSync(join(dir, base), { withFileTypes: true })
    .flatMap((entry) =>
      entry.isDirectory()
        ? mapFiles(dir, join(base, entry.name))
        : entry.isFile() && entry.name.endsWith('.map')
          ? [join(base, entry.name)]
          : [],
    )
    .sort();
}

/** The alphabet a map's `mappings` are written in. */
const VLQ = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/**
 * A map's `mappings` with its first generated line moved `by` columns right.
 *
 * A generated column is a delta from the segment before it, so moving the line's first segment
 * moves the rest: this adds the stamp to that one number and leaves the line's other fields alone.
 */
function shiftFirstLine(mappings: string, by: number): string {
  const [first = '', ...rest] = mappings.split(';');
  const comma = first.indexOf(',');
  const segment = comma < 0 ? first : first.slice(0, comma);
  if (segment === '') return mappings; // the line names no position, so there is none to move
  const { value, end } = decodeVlq(segment);
  const moved = `${encodeVlq(value + by)}${segment.slice(end)}`;
  return [comma < 0 ? moved : `${moved}${first.slice(comma)}`, ...rest].join(';');
}

/** The first number of a segment: base64 VLQ, with the sign in the lowest bit. */
function decodeVlq(segment: string): { value: number; end: number } {
  let value = 0;
  let shift = 0;
  for (let at = 0; at < segment.length; at += 1) {
    const digit = VLQ.indexOf(segment[at] ?? '');
    if (digit < 0) throw new Error(`duckpanel: ${segment} is not a source map segment`);
    value += (digit & 31) << shift;
    shift += 5;
    if ((digit & 32) === 0) {
      return { value: value & 1 ? -(value >>> 1) : value >>> 1, end: at + 1 };
    }
  }
  throw new Error(`duckpanel: ${segment} is not a source map segment`);
}

/** One number as base64 VLQ: five bits a digit, low bit set while more follow. */
function encodeVlq(value: number): string {
  let rest = value < 0 ? (-value << 1) | 1 : value << 1;
  let encoded = '';
  do {
    const digit = rest & 31;
    rest >>>= 5;
    encoded += VLQ[digit + (rest > 0 ? 32 : 0)];
  } while (rest > 0);
  return encoded;
}

/**
 * A UUID v4 out of the build's hash, the way plan 9's Metro wrapper makes one from a bundle: the
 * id must be a UUID because the route's path parameter is one, and it must be derived from the
 * content — the code and the maps — so the same build always gets the same id and a different map
 * never shares one.
 */
function uuidFrom(content: string): string {
  const hex = createHash('md5').update(content).digest('hex');
  const variant = ['8', '9', 'a', 'b'][Number.parseInt(hex[16] ?? '0', 16) % 4];
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `${variant}${hex.slice(17, 20)}`,
    hex.slice(20),
  ].join('-');
}
