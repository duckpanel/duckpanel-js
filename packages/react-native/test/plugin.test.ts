import { execFileSync } from 'node:child_process';
/**
 * The Expo config plugin's own decisions, on plain data: what it puts in the app's `extra`, and
 * what it adds to the "Bundle React Native code and images" phase. The Xcode project itself is
 * Expo's (`withXcodeProject`); what is ours is the line that makes a release build keep its map.
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { setSourcemapFile, withDuckpanel } from '../app.plugin.js';

const packageJson = JSON.parse(
  readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'),
) as {
  peerDependencies: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
};

test('the plugin declares the Expo package it imports', () => {
  // `app.plugin.js` imports `@expo/config-plugins`, which is the app's own copy: undeclared, it
  // resolves only through npm's hoisting, and an app that nests it breaks the plugin.
  expect(packageJson.peerDependencies['@expo/config-plugins']).toBe('*');
  expect(packageJson.peerDependenciesMeta?.['@expo/config-plugins']).toEqual({ optional: true });
});

/** The shape `xcode`'s parser hands a mod: quoted strings, with `\n` escaped, and a comment twin. */
function project(): { phase: Record<string, unknown>; objects: Record<string, unknown> } {
  const phase = {
    isa: 'PBXShellScriptBuildPhase',
    name: '"Bundle React Native code and images"',
    shellPath: '/bin/sh',
    shellScript: '"set -e\\n\\nWITH_ENVIRONMENT=\\"$SRCROOT/../node_modules/react-native/scripts/xcode/with-environment.sh\\"\\n"',
  };
  return {
    phase,
    objects: {
      PBXShellScriptBuildPhase: {
        '13B07F8C1A680F5B00A75B9A_comment': 'Bundle React Native code and images',
        '13B07F8C1A680F5B00A75B9A': phase,
      },
    },
  };
}

test('plugin stores the url for the upload command', () => {
  const config = withDuckpanel({ name: 'fixture' }, { url: 'https://dp.example' });

  expect(config.extra).toEqual({ duckpanel: { url: 'https://dp.example' } });
});

test('plugin sets SOURCEMAP_FILE on the bundle phase', () => {
  const { phase, objects } = project();

  expect(setSourcemapFile(objects)).toBe(1);

  const script = phase.shellScript as string;
  // The map goes to a directory of ours, where the upload command looks for it, created first
  // (`mkdir -p`, which is quiet when it exists), and exported quoted so a path with a space in it
  // still works. Written in the pbxproj's own spelling: a quoted string, `\\"` and `\\n` escapes.
  const expected =
    '"mkdir -p \\"$SRCROOT/duckpanel-sourcemaps\\"\\n' +
    'export SOURCEMAP_FILE=\\"$SRCROOT/duckpanel-sourcemaps/main.jsbundle.map\\"\\n';
  expect(script.startsWith(expected)).toBe(true);
  // … and the script React Native wrote is still there, unchanged, behind our two lines.
  expect(script.slice(expected.length)).toContain('WITH_ENVIRONMENT=');
  // … and the quotes are still balanced, which is what makes the pbxproj file valid.
  expect((script.match(/"/g) ?? []).length % 2).toBe(0);
});

test('plugin leaves a phase that already sets the map alone', () => {
  const { phase, objects } = project();
  phase.shellScript = '"export SOURCEMAP_FILE=/tmp/kept.map\\nset -e\\n"';

  expect(setSourcemapFile(objects)).toBe(0);
  expect(phase.shellScript).toBe('"export SOURCEMAP_FILE=/tmp/kept.map\\nset -e\\n"');
});

test('prebuild appends one Release upload phase to the app target', () => {
  const { objects } = project();
  const scripts: string[] = [];
  const modResults = {
    hash: { project: { objects } },
    getFirstTarget: () => ({ uuid: 'APP' }),
    addBuildPhase(_: unknown, type: string, name: string, target: string, options: { shellScript: string }) {
      expect([type, target]).toEqual(['PBXShellScriptBuildPhase', 'APP']);
      Object.assign(objects.PBXShellScriptBuildPhase!, { upload: { name: JSON.stringify(name) } });
      scripts.push(options.shellScript);
    },
  };
  withDuckpanel(withDuckpanel({ modResults }));
  expect(scripts).toHaveLength(1);
  expect(scripts[0]).toContain('npx --no-install duckpanel symbols upload "$DWARF_DSYM_FOLDER_PATH"');
  for (const key of ['releases new', 'CONFIGURATION', 'Release', 'DUCKPANEL_UPLOAD_TOKEN', 'DUCKPANEL_UPLOAD_SYMBOLS', 'exit 0'])
    expect(scripts[0]).toContain(key);
});

test('prebuild adds one Gradle release step with only merged libraries and minified mapping', () => {
  const modResults = { language: 'groovy', contents: 'android { }\n' };
  withDuckpanel(withDuckpanel({ modResults }));
  expect(modResults.contents.match(/assembleRelease/g)).toHaveLength(1);
  for (const text of ['android { }', 'bundleRelease', 'merged_native_libs/release/mergeReleaseNativeLibs/out/lib',
    'minifyEnabled', 'outputs/mapping/release/mapping.txt', 'DUCKPANEL_UPLOAD_TOKEN', 'DUCKPANEL_UPLOAD_SYMBOLS',
    "'npx', '--no-install', 'duckpanel', 'symbols', 'upload'"])
    expect(modResults.contents).toContain(text);
});

const stub = `npx() {
  if [ "$3" = releases ]; then printf 'duckpanel releases new: %s ' "$PWD"; fi
  printf '[%s]' "$@"
  echo
}`;
const upload = (env: Record<string, string>, command = stub) => execFileSync('/bin/sh', [
  '-c', command + '\n. ios/upload-symbols.sh',
], {
  encoding: 'utf8',
  env: {
    PATH: '/nonexistent', CONFIGURATION: 'Release', SRCROOT: join(process.cwd(), 'ios'),
    DWARF_DSYM_FOLDER_PATH: '.', DUCKPANEL_UPLOAD_TOKEN: 'fixture',
    MARKETING_VERSION: '2', CURRENT_PROJECT_VERSION: '7', ...env,
  },
});
const registration = `duckpanel releases new: ${process.cwd()} [--no-install][duckpanel][releases][new]`;
const symbols = '[--no-install][duckpanel][symbols][upload][.]\n';
const unavailable = 'duckpanel: release not registered (CLI unavailable)\n';

test('iOS skips debug builds and tolerates missing credentials, CLI and failed uploads', () => {
  expect(upload({ CONFIGURATION: 'Debug' })).toBe('');
  expect(upload({ DUCKPANEL_UPLOAD_TOKEN: '' })).toBe('duckpanel: skipping release and symbols (no upload token)\n');
  expect(upload({}, '')).toBe(unavailable + 'duckpanel: symbol upload failed or CLI unavailable\n');
});

test('iOS registers build settings or an override independently of symbols', () => {
  expect(upload({ DUCKPANEL_UPLOAD_SYMBOLS: 'false' })).toBe(registration + '[--][2 (7)]\n');
  expect(upload({ CURRENT_PROJECT_VERSION: '' })).toBe(registration + '[--][2]\n' + symbols);
  expect(upload({ MARKETING_VERSION: '' })).toBe('duckpanel: no app version, so no release was registered\n' + symbols);
  expect(upload({ DUCKPANEL_RELEASE: 'custom' })).toBe(registration + '\n' + symbols);
});

test('iOS prints only the first CLI diagnostic and suppresses unrelated errors', () => {
  const env = { DUCKPANEL_UPLOAD_SYMBOLS: 'false' };
  const failure = 'duckpanel releases new: registration failed: HTTP 401';
  expect(upload(env, `npx() { echo "${failure}" >&2; echo noise; return 1; }`)).toBe(failure + '\n');
  expect(upload(env, 'npx() { echo noise; echo more >&2; return 1; }')).toBe(unavailable);
  expect(upload(env, 'npx() { echo "duckpanel releases new: $DUCKPANEL_UPLOAD_TOKEN"; }'))
    .toBe('duckpanel releases new: [redacted]\n');
});

test.skipIf(process.platform !== 'darwin')('iOS prefers the built plist version and build', () => {
  const dir = mkdtempSync(join(tmpdir(), 'app build-'));
  try {
    writeFileSync(join(dir, 'Info.plist'), `<plist version="1.0"><dict>
      <key>CFBundleShortVersionString</key><string>1.4.2</string>
      <key>CFBundleVersion</key><string>42</string>
    </dict></plist>`);
    expect(upload({ TARGET_BUILD_DIR: dir, INFOPLIST_PATH: 'Info.plist' }))
      .toBe(registration + '[--][1.4.2 (42)]\n' + symbols);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('prebuild registers each Android release independently of symbol uploads', () => {
  const modResults = { language: 'groovy', contents: 'android { }\n' };
  withDuckpanel(withDuckpanel({ modResults }));
  const { contents } = modResults;
  expect(contents.match(/registerDuckpanelRelease/g)).toHaveLength(1);
  expect(contents.match(/duckpanel: skipping release and symbols \(no upload token\)/g)).toHaveLength(1);
  expect(contents).not.toMatch(/debug|--update-id|update_id/i);
  const [registration, symbols] = contents.split('def uploadDuckpanelSymbols');
  expect(symbols).toContain('DUCKPANEL_UPLOAD_SYMBOLS');
  expect(symbols).not.toContain('no upload token');
  expect(registration).not.toContain('DUCKPANEL_UPLOAD_SYMBOLS');
  for (const text of ['androidComponents.onVariants(androidComponents.selector().withBuildType("release"))',
    'assemble${suffix}', 'bundle${suffix}', 'finalizedBy(registerRelease)', 'rootDir.parentFile',
    "'npx', '--no-install', 'duckpanel', 'releases', 'new'", "['--', name]",
    '${versionName} (${versionCode})', 'redirectErrorStream(true)', 'duckpanel releases new:',
    'duckpanel: no app version, so no release was registered', 'duckpanel: release not registered (CLI unavailable)'])
    expect(registration).toContain(text);
  expect(registration).toMatch(/if \(System.getenv\("DUCKPANEL_RELEASE"\)\) \{\s*register\(\[\]\)/);
});
