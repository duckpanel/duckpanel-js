/**
 * The Metro wrapper: `getDuckpanelExpoConfig` is Expo's own config with one serializer wrapped
 * around it, so that a non-development bundle and its source map share one **debug id**.
 *
 * Why an id at all: a map is matched to a report by id, not by release name, because an EAS
 * Update's map belongs to no single release (design §7.7). A report carries
 * `$debug_id` from `globalThis.__DUCKPANEL_DEBUG_ID__`, which this wrapper writes into the
 * bundle's prelude; the server finds the map by that id.
 *
 * Expo SDK 58 already stamps a debug id of its own: `expo export` writes `//# debugId=<uuid>`
 * at the end of the bundle and `"debugId"` into the map, and the uuid is a hash of the bundle.
 * Its value is reused rather than replaced — the plan's "check first" — so nothing downstream
 * (Hermes composition, EAS Update) sees a second, different id. Only a serializer that stamps
 * nothing (an older Metro) gets an id made here, from the same kind of hash.
 *
 * Development bundles are left alone: Metro serves them with no map to upload, and a dev
 * build's errors are tagged `development` and filtered out by default.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

/** Where the id is kept for the upload, because Hermes composition can drop the map's field. */
const SIDE_DIR = '.duckpanel';

/**
 * Expo's config for the app, with the duckpanel serializer in it.
 *
 * @param {string} projectRoot the app's root, `__dirname` in its own `metro.config.js`
 * @param {{debugIdDir?: string}} [opts] where the side file goes (default `<projectRoot>/.duckpanel`)
 */
export function getDuckpanelExpoConfig(projectRoot, opts = {}) {
  // `expo/metro-config` is the app's copy, not ours: this package installs no Expo.
  const appRequire = createRequire(join(projectRoot, 'package.json'));
  const { getDefaultConfig } = appRequire('expo/metro-config');
  const config = getDefaultConfig(projectRoot);
  const debugIdDir = opts.debugIdDir ?? join(projectRoot, SIDE_DIR);

  config.serializer = config.serializer ?? {};
  config.serializer.customSerializer = duckpanelSerializer(
    config.serializer.customSerializer,
    debugIdDir,
  );
  return config;
}

/**
 * The serializer: Expo's, then the debug id.
 *
 * `previous` is Expo's own serializer, which `getDefaultConfig` installs; without it there is no
 * bundle or map to stamp, so a config that has none is a loud error rather than a silent miss.
 */
export function duckpanelSerializer(previous, debugIdDir) {
  if (typeof previous !== 'function') {
    throw new Error(
      'duckpanel: expo/metro-config installed no serializer to wrap. Call getDuckpanelExpoConfig after expo\'s own getDefaultConfig, or update @duckpanel/react-native.',
    );
  }
  return async function duckpanelSerializer(entryPoint, preModules, graph, options) {
    const bundle = await previous(entryPoint, preModules, graph, options);
    // A development bundle has no map to upload, so it gets no id either.
    if (options?.dev) return bundle;

    const built = read(bundle);
    if (!built) return bundle;

    const id = debugIdOf(built.map, built.code);
    built.write(withPrelude(built.code, id), withDebugId(built.map, id));

    const platform = graph?.transformOptions?.platform ?? 'unknown';
    mkdirSync(debugIdDir, { recursive: true });
    writeFileSync(join(debugIdDir, `debug-id-${platform}.txt`), `${id}\n`);
    return bundle;
  };
}

/**
 * The serializer's answer as one code and one map, and the one way to put them back: Expo
 * answers `{artifacts: [{type: 'js'}, {type: 'map'}]}`, Metro's own contract is `{code, map}`.
 * A bundle without a map (an app that asked for none) is `null`: there is nothing to match.
 */
function read(bundle) {
  if (Array.isArray(bundle?.artifacts)) {
    const js = bundle.artifacts.find((artifact) => artifact?.type === 'js');
    const map = bundle.artifacts.find((artifact) => artifact?.type === 'map');
    if (typeof js?.source !== 'string' || typeof map?.source !== 'string') return null;
    return {
      code: js.source,
      map: map.source,
      write: (code, next) => {
        js.source = code;
        map.source = next;
      },
    };
  }
  if (typeof bundle?.code === 'string' && typeof bundle?.map === 'string') {
    return {
      code: bundle.code,
      map: bundle.map,
      write: (code, next) => {
        bundle.code = code;
        bundle.map = next;
      },
    };
  }
  return null;
}

/** The map's own id when it has one (Expo SDK 58), else one derived from the bundle it matches. */
function debugIdOf(mapText, code) {
  let map;
  try {
    map = JSON.parse(mapText);
  } catch {
    map = null;
  }
  const stamped = map?.debugId;
  if (typeof stamped === 'string' && stamped.length > 0) return stamped;
  return uuidFrom(code);
}

/**
 * The bundle's first statement: the one thing a report needs to name its own map.
 *
 * It goes on the bundle's **own first line**, not on a line of its own: a new line would move
 * every line below it, and the map's mappings are line numbers of the bundle Metro wrote — the
 * whole point is that a frame in the bundle resolves through them. Columns on that one line
 * shift, and that line is Metro's own preamble (`__BUNDLE_START_TIME__`, `__DEV__`), not app code.
 */
function withPrelude(code, id) {
  return `globalThis.__DUCKPANEL_DEBUG_ID__ = "${id}";${code}`;
}

/** The map's `debugId`, set to the id the bundle carries. */
function withDebugId(mapText, id) {
  let map;
  try {
    map = JSON.parse(mapText);
  } catch {
    // An unreadable map is not this wrapper's to repair: it is uploaded as it came.
    return mapText;
  }
  if (map === null || typeof map !== 'object') return mapText;
  map.debugId = id;
  return JSON.stringify(map);
}

/**
 * A UUID v4 out of a bundle's hash, the way Expo makes one (`@expo/metro-config`'s
 * `stringToUUID`): the id must be a UUID because the route's path parameter is one, and it must
 * be derived from the content so the same bundle always gets the same id.
 */
function uuidFrom(code) {
  const hex = createHash('md5').update(code).digest('hex');
  const variant = ['8', '9', 'a', 'b'][Number.parseInt(hex[16] ?? '0', 16) % 4];
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `${variant}${hex.slice(17, 20)}`,
    hex.slice(20),
  ].join('-');
}
