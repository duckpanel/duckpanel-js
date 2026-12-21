/**
 * The Expo config plugin's own decisions, on plain data: what it puts in the app's `extra`, and
 * what it adds to the "Bundle React Native code and images" phase. The Xcode project itself is
 * Expo's (`withXcodeProject`); what is ours is the line that makes a release build keep its map.
 */
import { readFileSync } from 'node:fs';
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
