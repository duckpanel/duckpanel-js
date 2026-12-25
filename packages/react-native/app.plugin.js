/**
 * The Expo config plugin: `["@duckpanel/react-native", { "url": "https://…" }]` in the app's
 * `app.config.js` / `app.json`.
 *
 * Two things, both for release builds:
 *
 * 1. **iOS keeps its source map.** React Native's "Bundle React Native code and images" build
 *    phase bundles the JS, and a release build writes the map only when `SOURCEMAP_FILE` is
 *    set: without it the map of the very build that ships is thrown away, and a crash in the
 *    App Store build can never be mapped back. The phase gets two lines, so the map lands where
 *    the upload command looks for it (`.duckpanel` beside the app's sources is the id's home;
 *    this is the map's).
 * 2. **Android keeps source maps automatically.** A release build keeps
 *    `android/app/build/generated/sourcemaps/react/release/index.android.bundle.map` by default,
 *    which is one of the two paths the upload command reads.
 *
 * It also puts the project's `url` in the resolved config's `extra.duckpanel.url`. That is a
 * convenience for anything reading the resolved config; the upload command finds the address in
 * this plugin's own entry in `app.json`, because a resolved config is never written back to disk.
 *
 * `@expo/config-plugins` is the app's own copy (Expo installs it), so this file imports it
 * normally: the app has it, this package does not install it.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createRunOncePlugin, withAppBuildGradle, withXcodeProject } from '@expo/config-plugins';

/** React Native's own name for the phase, as the pbxproj stores it. */
const PHASE_NAME = 'Bundle React Native code and images';

/**
 * Where the bundle phase writes the map: app-relative, and the upload command's iOS path. The
 * lines below are written in the pbxproj's own spelling (quoted, with `\\"` and `\\n`), so a path
 * with a space in it still works.
 */
const MAP_DIR = 'duckpanel-sourcemaps';
const MAP_FILE = `\\"$SRCROOT/${MAP_DIR}/main.jsbundle.map\\"`;

/**
 * Adds the `SOURCEMAP_FILE` export to that phase, once, if it is not there already.
 *
 * The pbxproj is a property list and `xcode` hands its values back as quoted strings with `\\n`
 * escapes, so the new lines are written in the same spelling: only the leading quote is
 * reopened, and everything React Native wrote stays exactly as it was.
 *
 * Answers how many phases were changed, 0 when there was nothing to change.
 */
export function setSourcemapFile(objects) {
  const phases = objects?.PBXShellScriptBuildPhase ?? {};
  let changed = 0;
  for (const [key, phase] of Object.entries(phases)) {
    // The parser keeps a `…_comment` twin of every entry, a bare string.
    if (key.endsWith('_comment') || typeof phase !== 'object' || phase === null) continue;
    if (!String(phase.name ?? '').includes(PHASE_NAME)) continue;
    const script = String(phase.shellScript ?? '');
    if (script.includes('SOURCEMAP_FILE')) continue;
    phase.shellScript = `"mkdir -p \\"$SRCROOT/${MAP_DIR}\\"\\nexport SOURCEMAP_FILE=${MAP_FILE}\\n${script.replace(/^"/, '')}`;
    changed += 1;
  }
  return changed;
}

/**
 * The plugin itself: Expo calls it while it reads the app's config, and again for each mod on
 * `npx expo prebuild`.
 */
export function withDuckpanel(config, props = {}) {
  const extra = { ...(config.extra ?? {}) };
  extra.duckpanel = { ...(extra.duckpanel ?? {}), ...(props.url ? { url: props.url } : {}) };

  const android = withAppBuildGradle({ ...config, extra }, (mod) => {
    const gradle = mod.modResults;
    if (gradle?.language === 'groovy' && !gradle.contents.includes('// Duckpanel native symbols')) {
      gradle.contents += '\n' + readFileSync(new URL('./android/upload-symbols.gradle', import.meta.url), 'utf8');
    }
    return mod;
  });
  return withXcodeProject(android, (withProject) => {
    const project = withProject.modResults;
    const objects = project?.hash?.project?.objects;
    setSourcemapFile(objects);
    const name = 'Upload Duckpanel symbols';
    const phases = Object.values(objects?.PBXShellScriptBuildPhase ?? {});
    if (objects && !phases.some(phase => phase.name === JSON.stringify(name))) {
      project.addBuildPhase([], 'PBXShellScriptBuildPhase', name, project.getFirstTarget().uuid, {
        shellPath: '/bin/sh',
        shellScript: readFileSync(new URL('./ios/upload-symbols.sh', import.meta.url), 'utf8').replaceAll('\n', '\\n'),
        alwaysOutOfDate: true,
      });
    }
    return withProject;
  });
}

export default createRunOncePlugin(withDuckpanel, 'duckpanel', createRequire(import.meta.url)('./package.json').version);
