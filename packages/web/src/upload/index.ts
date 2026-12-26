/**
 * The upload command, shared by both SDKs: `duckpanel-upload-sourcemaps`, and `duckpanel sourcemaps
 * upload` from the `duckpanel` package.
 *
 * `packages/web/bin/duckpanel-upload-sourcemaps.mjs` is the web SDK's bin, and the React Native SDK's
 * bin calls this same function, so one command keeps one set of exit codes and one set of lines;
 * the `duckpanel` package's command names its own lines through `runUpload`'s `name`.
 * It uploads a build's source maps, one `PUT /v1/sourcemaps/<debug id>` each, so a report from
 * that build can be read back as the app's own `.ts` file and line.
 *
 * Three ways to use it:
 *
 * - after `eas update` (or `npx expo export`), with the directory it wrote: every `*.map` under
 *   it that carries a debug id is uploaded — `npx duckpanel-upload-sourcemaps dist`;
 * - inside `eas-build-on-success`, where a **release build**'s map sits at the path the build
 *   wrote — `duckpanel-upload-sourcemaps --eas`. A development-client build has no map worth
 *   uploading, so that profile exits 0 without sending anything; and a build whose profile has
 *   no `DUCKPANEL_UPLOAD_TOKEN` prints one line and exits 0 too, with the maps simply not
 *   uploaded, because a build script that exits non-zero fails the build.
 * - after a `vite build`, with the folder the bundler's plugin kept the maps in —
 *   `npx duckpanel-upload-sourcemaps --build dist-maps`. That folder's `web-build.json` says
 *   which debug id the build got and which map belongs to which chunk; each map is uploaded
 *   under its chunk's file name (`?file=`), so a frame in one chunk maps through its own map.
 *
 * The token is `DUCKPANEL_UPLOAD_TOKEN` (created in the project's Settings, "Upload tokens"), a
 * build secret and never a person's MCP token. The route answers 401 to a wrong token; a request
 * with no bearer at all is refused with 403 by the server's Origin check before the route runs,
 * so the token is always sent.
 *
 * Exit codes: 0 everything uploaded or nothing to do, 1 an upload failed (the rest were still
 * tried), 2 the command cannot start (no token in a run without `--eas`, no directory,
 * nothing to upload).
 *
 * Where the address comes from: `--url`, else `DUCKPANEL_URL`, else the app's `app.json` —
 * `plugins: [["@duckpanel/react-native", {"url": "…"}]]`, else `https://ingest.duckpanel.io`.
 * Register `--release R`, else `DUCKPANEL_RELEASE`, else the release in `web-build.json`.
 *
 * One shape to know about: since Metro 0.87 a bundle's map is **indexed** (`sections`, one per
 * module), while the route accepts one flat version 3 map. So an indexed map is merged here,
 * before it is gzipped — the file Metro wrote is never touched. A section that only points at
 * another map by url, or one whose map is itself indexed, is refused rather than half-uploaded.
 */
import { readFileSync, readdirSync, statSync, type Dirent } from 'node:fs';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { flatten, Refused, type SourceMapShape } from './flatten';
import { gitValues, registerRelease, releaseSources } from './release';

export { Refused };
export const TOKEN_ENV = 'DUCKPANEL_UPLOAD_TOKEN';
export const URL_ENV = 'DUCKPANEL_URL';
const EAS_PROFILE_ENV = 'EAS_BUILD_PROFILE';
const EAS_PLATFORM_ENV = 'EAS_BUILD_PLATFORM';
const PLUGIN_NAME = '@duckpanel/react-native';
/** What a bundler's plugin leaves beside the maps it kept out of the output folder. */
const BUILD_FILE = 'web-build.json';
const USAGE = '[dir] [--eas] [--url U] [--release R] or --build <mapsDir> [--url U] [--release R]' +
  ' (release defaults to DUCKPANEL_RELEASE, address to DUCKPANEL_URL, app.json or https://ingest.duckpanel.io)';

/** Where a release build leaves its map, per platform (see the React Native `app.plugin.js`). */
const EAS_MAPS = {
  android: 'android/app/build/generated/sourcemaps/react/release/index.android.bundle.map',
  ios: 'ios/duckpanel-sourcemaps/main.jsbundle.map',
};

/** One map to send, and the id of the build it belongs to. */
interface UploadTarget {
  /** The map on disk. */
  path: string;
  /**
   * The id to upload under. `--build` and `--eas` know it up front, from `web-build.json` and the
   * build's side file; a `[dir]` map carries it as a field of its own, so it is read there.
   */
  debugId?: string;
  /** The chunk's file name, sent as `?file=`, when a build has one map per chunk. */
  name?: string;
}

/** `<mapsDir>/web-build.json`, written by the bundler's plugin: one debug id, one map per file. */
interface BuildFile {
  release?: string;
  commit?: string;
  branch?: string;
  repository?: string;
  debugId?: string;
  files?: { file?: string; map?: string }[];
}

interface Args {
  dir?: string;
  eas: boolean;
  url?: string;
  build?: string;
  release?: string;
}

const said = (line: string): void => void process.stdout.write(`${line}\n`);
const complained = (line: string): void => void process.stderr.write(`${line}\n`);

/**
 * The command as the bins run it: the exit code, and every message on stdout or stderr. A
 * command that cannot start is one line and exit 2 (a build script's "you are not set up").
 * `name` is the command's own name, so each line says who ran it: the SDK bins keep the default
 * `duckpanel-upload-sourcemaps`, and the `duckpanel` package says `duckpanel sourcemaps upload`.
 */
export async function runUpload(
  argv: string[],
  env: NodeJS.ProcessEnv,
  name = 'duckpanel-upload-sourcemaps',
): Promise<number> {
  try {
    return await run(argv, env, name);
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    complained(`${name}: ${error.message}`);
    return 2;
  }
}

function parseArgs(argv: string[]): Args {
  const args: Args = { eas: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    if (arg === '--eas') {
      args.eas = true;
    } else if (arg === '--release') {
      args.release = argv[++index];
      if (args.release === undefined || args.release.startsWith('--')) {
        throw new Refused('--release needs a value');
      }
    } else if (arg === '--url') {
      index += 1;
      args.url = argv[index];
      if (!args.url) throw new Refused("--url needs a value, the project's address");
    } else if (arg === '--build') {
      index += 1;
      args.build = argv[index];
      if (!args.build) throw new Refused('--build needs the maps directory the bundler wrote');
    } else if (arg.startsWith('--')) {
      throw new Refused(`unknown option ${arg}. Use ${USAGE}`);
    } else if (args.dir === undefined) {
      args.dir = arg;
    } else {
      throw new Refused(`unexpected argument ${arg}. Use ${USAGE}`);
    }
  }
  return args;
}

/**
 * The project's address: `--url`, else `DUCKPANEL_URL`, else the app's `app.json`, where the
 * config plugin's entry carries it.
 */
export function projectUrl(args: Args, root: string, env: NodeJS.ProcessEnv): string {
  if (args.url) return args.url;
  if (env[URL_ENV]) return env[URL_ENV];
  // An npm script runs at the app's root; `dir` is where the maps went, which `expo export` makes
  // a subdirectory (`dist`). Both are looked in, the app's own directory first.
  for (const at of [process.cwd(), root]) {
    try {
      const config = JSON.parse(readFileSync(join(at, 'app.json'), 'utf8'));
      const url = config?.expo?.extra?.duckpanel?.url ?? pluginUrl(config?.expo?.plugins);
      if (typeof url === 'string' && url.length > 0) return url;
    } catch {
      // No app.json there, or not JSON: the next source has to answer.
    }
  }
  return 'https://ingest.duckpanel.io';
}

/**
 * The address as the plugin entry spells it: `["@duckpanel/react-native", {"url": "…"}]`. The
 * plugin puts `url` into the **resolved** config only and never writes it back to `app.json`, so
 * the entry is where it stays on disk.
 */
function pluginUrl(plugins: unknown): string | undefined {
  for (const plugin of Array.isArray(plugins) ? plugins : []) {
    if (!Array.isArray(plugin) || plugin[0] !== PLUGIN_NAME) continue;
    const url = plugin[1]?.url;
    if (typeof url === 'string' && url.length > 0) return url;
  }
  return undefined;
}

/** Every `*.map` under a directory, in a stable order so a failure is the same failure twice. */
function mapFiles(dir: string): string[] {
  try {
    statSync(dir);
  } catch {
    throw new Refused(`no such directory ${dir}`);
  }
  const found: string[] = [];
  const walk = (at: string): void => {
    // A folder that cannot be read is the walk's own start-up failure, not a map's: nothing has
    // been sent yet, so it is one line and exit 2, the same as a missing directory.
    let entries: Dirent[];
    try {
      entries = readdirSync(at, { withFileTypes: true });
    } catch (error) {
      throw new Refused(`${at}: ${(error as Error).message}`);
    }
    for (const entry of entries) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && entry.name.endsWith('.map')) found.push(path);
    }
  };
  walk(dir);
  return found.sort();
}

/** `EAS_BUILD_PROFILE` of a development client: no release bundle, so no map to upload. */
function isDevelopmentProfile(profile: string): boolean {
  return /^dev(elopment)?$|(^|-)(dev|development)(-|$)|development-client/i.test(profile);
}

/** The map of a release build, and the id the Metro wrapper kept beside the app's sources. */
function releaseMaps(root: string, env: NodeJS.ProcessEnv): UploadTarget[] {
  const platform = env[EAS_PLATFORM_ENV];
  const platforms = platform ? [platform] : Object.keys(EAS_MAPS);
  const present = platforms.filter((name) => {
    try {
      return statSync(join(root, EAS_MAPS[name as keyof typeof EAS_MAPS])).isFile();
    } catch {
      return false;
    }
  });
  if (present.length !== 1) {
    throw new Refused(
      present.length === 0
        ? `no release build's map under ${root} (looked for ${platforms.join(' and ')}). Is a source map kept for this build? See the setup in docs/errors.md`
        : `two release maps under ${root} (${present.join(', ')}): set ${EAS_PLATFORM_ENV} to the platform being built`,
    );
  }
  const name = present[0] as keyof typeof EAS_MAPS;
  let id: string;
  try {
    id = readFileSync(join(root, '.duckpanel', `debug-id-${name}.txt`), 'utf8').trim();
  } catch {
    throw new Refused(
      `no debug id for ${name}: ${join(root, '.duckpanel', `debug-id-${name}.txt`)} is missing. A Hermes composed map can lose its own id, so the Metro wrapper writes it here; was metro.config.js using getDuckpanelExpoConfig?`,
    );
  }
  if (!id) throw new Refused(`the debug id in .duckpanel/debug-id-${name}.txt is empty`);
  return [{ path: join(root, EAS_MAPS[name]), debugId: id }];
}

/**
 * The maps of a bundler build: `<mapsDir>/web-build.json` names the build's one debug id and
 * every chunk's map, so each is sent under its own file name. A missing or unreadable build file
 * is one line, not a guess: with no ids there is nothing this command could upload.
 */
function buildMaps(dir: string) {
  const from = join(dir, BUILD_FILE);
  let build: BuildFile;
  try {
    build = JSON.parse(readFileSync(from, 'utf8')) as BuildFile;
  } catch {
    throw new Refused(`${from}: not a readable ${BUILD_FILE}`);
  }
  const debugId = build?.debugId;
  if (typeof debugId !== 'string' || debugId.length === 0) {
    throw new Refused(`${from}: no debugId, so there is no build to upload against`);
  }
  const files = build?.files;
  if (!Array.isArray(files) || files.length === 0) {
    throw new Refused(`${from}: no files, so there is no map to upload`);
  }
  const maps = files.map((entry) => {
    if (typeof entry?.file !== 'string' || typeof entry?.map !== 'string') {
      throw new Refused(`${from}: every file needs a "file" and a "map"`);
    }
    return { path: join(dir, entry.map), debugId, name: entry.file };
  });
  return { build, maps };
}

/**
 * One map: read it, learn the id it is uploaded under, flatten it if Metro indexed it, gzip it,
 * `PUT` it. A map that carries no id is passed over with a line of its own — it cannot be matched
 * to a report, and that is not a failure. Answers what became of it, so the run can go on: every
 * map is tried, whatever the one before it did.
 */
async function upload(
  url: string,
  token: string,
  target: UploadTarget,
): Promise<'uploaded' | 'failed' | 'skipped'> {
  const { path, name } = target;
  let map: SourceMapShape;
  let text: string;
  try {
    // A map the build file names but disk does not hold is one failed map, not the end of the
    // run: the loop below counts it and goes on, so every map after it still uploads.
    text = readFileSync(path, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const reason = code === 'ENOENT' ? 'no such file or directory' : (error as Error).message;
    throw new Refused(`${path}: ${reason}`);
  }
  try {
    map = JSON.parse(text) as SourceMapShape;
  } catch (error) {
    throw new Refused(`${path}: not a source map (${(error as Error).message})`);
  }
  if (typeof map !== 'object' || map === null) throw new Refused(`${path}: not a source map`);

  // A `[dir]` map's id is inside it, and only reading it says which map this is.
  const carried = map.debugId;
  const debugId =
    target.debugId ?? (typeof carried === 'string' && carried.length > 0 ? carried : undefined);
  if (debugId === undefined) {
    said(`skipped ${path} (no debug id)`);
    return 'skipped';
  }

  let body = text;
  if (Array.isArray(map.sections)) {
    const flat = flatten(map);
    body = JSON.stringify(flat);
    // Bytes, not JavaScript code units: the number the server will report back is bytes.
    said(`flattened ${path} (${Buffer.byteLength(body)} bytes)`);
  }

  // A build's one debug id names many chunks, so the chunk's file name says which map this is.
  const at = name ? `${debugId} ${name}` : debugId;
  const query = name ? `?file=${encodeURIComponent(name)}` : '';
  let answer: Response;
  try {
    answer = await fetch(`${url.replace(/\/+$/, '')}/v1/sourcemaps/${debugId}${query}`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${token}`,
        'content-encoding': 'gzip',
        'content-type': 'application/json',
      },
      body: gzipSync(body),
    });
  } catch (error) {
    // A wrong `--url`, a box with no network, a server that is not up yet: `fetch` rejects with a
    // `TypeError` there is no answer to read, so this map is one `failed` line and the run goes on
    // rather than ending with a stack trace and the rest of the maps unuploaded.
    throw new Refused(networkReason(error));
  }

  let detail: string;
  try {
    detail = await answer.text();
  } catch (error) {
    // The connection died mid-body: the map did not arrive either, and the rest still go.
    throw new Refused(networkReason(error));
  }
  if (!answer.ok) {
    const reason = reasonOf(answer.status, detail);
    complained(`failed ${at}: ${answer.status} ${reason}`);
    return 'failed';
  }
  let stored: { new?: boolean; bytes?: number } | undefined;
  try {
    stored = JSON.parse(detail);
  } catch {
    stored = undefined;
  }
  if (stored?.new === false) said(`already there ${at}`);
  else said(`uploaded ${at} (${typeof stored?.bytes === 'number' ? stored.bytes : body.length})`);
  return 'uploaded';
}

/**
 * What the network said. Node's `fetch` reports the reason in `cause` and leaves its own message
 * at "fetch failed" or "terminated", so a refused connection reads
 * "fetch failed: connect ECONNREFUSED 127.0.0.1:8080" and a cut body "terminated: other side closed".
 */
export function networkReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const cause = (error as { cause?: unknown }).cause;
  const reason = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : '';
  return reason && reason !== message ? `${message}: ${reason}` : message;
}

/** The server's own words when it gave any: "invalid or expired upload token", and so on. */
export function reasonOf(status: number, detail: string): string {
  try {
    const parsed = JSON.parse(detail);
    if (typeof parsed?.error === 'string') return parsed.error;
  } catch {
    // Not JSON: the status has to be enough.
  }
  if (status === 401) return 'the upload token is wrong, revoked or expired';
  return detail.slice(0, 200) || 'no answer body';
}

async function run(argv: string[], env: NodeJS.ProcessEnv, name: string): Promise<number> {
  const args = parseArgs(argv);
  if (args.build !== undefined && (args.eas || args.dir !== undefined)) {
    throw new Refused(`--build takes the maps directory on its own. Use ${USAGE}`);
  }
  const root = resolve(args.dir ?? process.cwd());

  // Before the token: a development-client build has no map to upload, so having no token for it
  // is not a failure — its `eas-build-on-success` script must exit 0.
  if (args.eas) {
    const profile = env[EAS_PROFILE_ENV];
    if (profile && isDevelopmentProfile(profile)) {
      said(`skipped: ${EAS_PROFILE_ENV}=${profile} is a development profile, and its bundle has no map to upload`);
      return 0;
    }
  }

  const token = env[TOKEN_ENV];
  if (!token) {
    // Inside a build the token is a build secret the profile may simply not carry, and a build
    // script that exits non-zero fails the build: say the maps were left out and succeed. Run by
    // hand, a missing token is a person's mistake, so it stays a one-line stop (exit 2).
    if (args.eas) {
      said(`${name}: no ${TOKEN_ENV}, source maps not uploaded`);
      return 0;
    }
    throw new Refused(`set ${TOKEN_ENV} to an upload token from the project's Settings, "Upload tokens"`);
  }

  const url = projectUrl(args, root, env);
  const bundle = args.build !== undefined ? buildMaps(args.build) : undefined;
  const maps = bundle?.maps ?? (args.eas ? releaseMaps(root, env) : sources(root));
  const release = args.release || env.DUCKPANEL_RELEASE || bundle?.build.release;
  if (typeof release === 'string' && release) {
    const { commit, branch, repository } = bundle?.build ?? {};
    const values = releaseSources({
      commit: typeof commit === 'string' ? commit : undefined,
      branch: typeof branch === 'string' ? branch : undefined,
      repository: typeof repository === 'string' ? repository : undefined,
    }, gitValues(args.eas ? root : process.cwd()), env);
    const result = await registerRelease({ address: url, token, release, values });
    const label = release.replaceAll(token, '').replace(/[\r\n]+/g, ' ');
    if (release !== bundle?.build.release) {
      said(`${name}: the app must pass the same release to init for the registration to match`);
    }
    if (result.registered) said(`${name}: registered release ${label}`);
    else complained(`${name}: release ${label} not registered: ${result.reason}`);
  }
  if (maps.length === 0) {
    throw new Refused(args.eas ? 'nothing to upload' : `no *.map under ${root}`);
  }

  let failed = 0;
  let skipped = 0;
  for (const map of maps) {
    try {
      const outcome = await upload(url, token, map);
      if (outcome === 'failed') failed += 1;
      else if (outcome === 'skipped') skipped += 1;
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      complained(`failed ${map.path}: ${error.message}`);
      failed += 1;
    }
  }

  if (failed > 0) {
    // Out of the maps the run was given, skipped ones included: three maps read with one failed
    // is "1 of 3", not "1 of 2".
    complained(`${name}: ${failed} of ${maps.length} maps did not upload`);
    return 1;
  }

  // A map's id is a field of the map, so "none of them carry one" is only known once they are all
  // read. That is a start-up refusal, not a map's failure: no id means the wrapper that
  // stamps them is not wired in, and an automated build must not look fine while nothing was
  // uploaded. A skipped map beside maps that did upload is not a failure, so only an all-skipped
  // run stops.
  if (skipped === maps.length) throw new Refused(`no *.map with a debug id under ${root}`);
  return 0;
}

/**
 * The maps of an exported directory: every `*.map` under it. Which id each one belongs to is a
 * field of the map, so the loop reads them one by one — one unreadable map is then one line, not
 * the end of the run.
 */
function sources(root: string): UploadTarget[] {
  return mapFiles(root).map((path) => ({ path }));
}
