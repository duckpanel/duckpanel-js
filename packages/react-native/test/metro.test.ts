/**
 * The Metro wrapper, against the real thing: the fixture app's own `expo export`, with
 * `metro.config.js` calling this package's `getDuckpanelExpoConfig`. Nothing is mocked here,
 * because what has to be proven is that Expo and Metro accept the wrapper and that the id in
 * the bundle, the id in the map and the id in the side file are one.
 *
 * The first run installs the fixture app's dependencies (`npm ci`), so a fresh checkout runs
 * this file too; every run after that is only the export.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, expect, test, vi } from 'vitest';

// A cold export of the fixture takes about a minute; the timeout is the harness's, not the code's.
vi.setConfig({ testTimeout: 900_000 });

const fixture = fileURLToPath(new URL('./fixture-app/', import.meta.url));
const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const dist = join(fixture, 'dist');
const expo = join(fixture, 'node_modules', '.bin', 'expo');
const sideFile = (platform: string): string => join(fixture, '.duckpanel', `debug-id-${platform}.txt`);

beforeAll(() => {
  if (!existsSync(join(fixture, 'node_modules', 'expo'))) {
    // npm 11 rejects the developer's global allow-scripts setting when it leaks into a project-scoped install.
    const env = { ...process.env };
    delete env.npm_config_allow_scripts;
    execFileSync('npm', ['ci', '--no-audit', '--no-fund'], { cwd: fixture, env, stdio: 'inherit' });
  }
  // The app installs this package, so the app resolves it (and its `@expo/config-plugins`) out of
  // its own `node_modules`, exactly as it would a `file:vendor/….tgz`. A copy, not a symlink:
  // Node resolves a module's imports from its real path, and the package's own directory has no
  // Expo in it. Whatever is there first — a symlink from `npm i ../..`, a stale copy — goes: a
  // write through a symlink would land in this package's own directory.
  const installed = join(fixture, 'node_modules', '@duckpanel', 'react-native');
  rmSync(installed, { recursive: true, force: true });
  mkdirSync(installed, { recursive: true });
  for (const file of ['metro.js', 'app.plugin.js']) {
    copyFileSync(join(packageRoot, file), join(installed, file));
  }
  writeFileSync(
    join(installed, 'package.json'),
    JSON.stringify({ name: '@duckpanel/react-native', version: '0.0.2', type: 'module' }),
  );
}, 900_000);

/** Exports the fixture for Android and answers what landed on disk. */
function exportApp(extra: string[] = []): { bundle: string; map: Record<string, unknown> } {
  rmSync(dist, { recursive: true, force: true });
  execFileSync(
    expo,
    ['export', '--platform', 'android', '--no-bytecode', '--dump-sourcemap', ...extra],
    { cwd: fixture, stdio: 'pipe', env: { ...process.env, CI: '1' } },
  );
  const dir = join(dist, '_expo', 'static', 'js', 'android');
  const name = readdirSync(dir).find((file) => file.endsWith('.js'));
  if (!name) throw new Error(`no bundle in ${dir}`);
  const bundle = readFileSync(join(dir, name), 'utf8');
  const map = JSON.parse(readFileSync(join(dir, `${name}.map`), 'utf8')) as Record<string, unknown>;
  return { bundle, map };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test('metro stamps bundle and map with the same id', () => {
  const { bundle, map } = exportApp();
  const id = map.debugId;

  // Expo SDK 58 stamps a debug id of its own (a UUID v4 derived from the bundle's hash); the
  // wrapper reuses it rather than making a second one.
  expect(typeof id).toBe('string');
  expect(id).toMatch(UUID);
  // The map carries it …
  expect(map.debugId).toBe(id);
  // … the bundle says it at runtime, so a report knows which map it belongs to, on its own
  // first line, so that no line number below it moves and the map's lines stay the bundle's …
  expect(bundle.startsWith(`globalThis.__DUCKPANEL_DEBUG_ID__ = "${id}";var __BUNDLE_START_TIME__`)).toBe(true);
  // … Metro's own trailing comment agrees, for anyone reading the file …
  expect(bundle).toContain(`//# debugId=${id}`);
  // … and the side file holds it for the upload, because Hermes composition can drop the map's.
  expect(readFileSync(sideFile('android'), 'utf8').trim()).toBe(id);
});

test('development bundle not stamped', () => {
  rmSync(sideFile('android'), { force: true });
  const { bundle } = exportApp(['--dev']);

  expect(bundle).not.toContain('__DUCKPANEL_DEBUG_ID__');
  // A development bundle's map is never uploaded, so there is no id to keep either.
  expect(existsSync(sideFile('android'))).toBe(false);
});
