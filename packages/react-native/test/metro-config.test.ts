/**
 * The Metro wrapper's own decisions, on plain data: the serializer's guard, the two shapes a
 * bundle arrives in, and the fallback id for a toolchain that stamps none. No Expo and no export
 * here — `test/metro.test.ts` is the proof against the real thing; this file is the branches that
 * export never reaches.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { duckpanelSerializer } from '../metro.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const android = { transformOptions: { platform: 'android' } };

let root: string | null = null;
function scratch(): string {
  root ??= mkdtempSync(join(tmpdir(), 'duckpanel-metro-'));
  return root;
}
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = null;
});

/** A bundle as Metro's own serializer answers it: `{code, map}`, with no `debugId` in the map. */
const unstamped = async () => ({
  code: 'var __BUNDLE_START_TIME__ = 1;',
  map: JSON.stringify({ version: 3, sources: ['app/index.tsx'], names: [], mappings: 'AAAA' }),
});

test('serializer with no serializer to wrap refuses to run', () => {
  expect(() => duckpanelSerializer(undefined, scratch())).toThrow(/installed no serializer/);
});

test('serializer stamps a {code, map} bundle and derives the id from it', async () => {
  const serialize = duckpanelSerializer(unstamped, scratch());
  const bundle = await serialize('entry', [], android, { dev: false });

  const id = (JSON.parse(bundle.map) as { debugId?: string }).debugId;
  // Nothing stamped an id, so one is derived from the bundle: a UUID v4, because the upload
  // route's path parameter is one.
  expect(id).toMatch(UUID);
  expect(bundle.code).toBe(`globalThis.__DUCKPANEL_DEBUG_ID__ = "${id}";var __BUNDLE_START_TIME__ = 1;`);
  // … and kept for the upload, where Hermes composition may drop the map's own field.
  expect(readFileSync(join(scratch(), 'debug-id-android.txt'), 'utf8').trim()).toBe(id);

  // Derived from the content, so the same bundle always gets the same id.
  const again = await duckpanelSerializer(unstamped, scratch())('entry', [], android, { dev: false });
  expect((JSON.parse(again.map) as { debugId?: string }).debugId).toBe(id);
});

test('serializer leaves an unreadable map as it came', async () => {
  const serialize = duckpanelSerializer(async () => ({ code: 'var x = 1;', map: 'not a map' }), scratch());
  const bundle = await serialize('entry', [], android, { dev: false });

  // The map is not this wrapper's to repair: it is uploaded as it came, and the bundle still
  // names an id (the command passes a map with no id over, so nothing is uploaded under it).
  expect(bundle.map).toBe('not a map');
  expect(bundle.code.startsWith('globalThis.__DUCKPANEL_DEBUG_ID__ = "')).toBe(true);
});
