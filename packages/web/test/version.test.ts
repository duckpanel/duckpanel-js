// @vitest-environment node
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { SDK_VERSION } from '../src/version';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('the version every event reports is 0.1.0, the same as package.json', () => {
  expect(SDK_VERSION).toBe('0.1.0');
  expect(pkg.version).toBe(SDK_VERSION);
  expect(pkg.license).toBe('MIT');
});
