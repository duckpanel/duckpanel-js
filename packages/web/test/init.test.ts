import { readFileSync } from 'node:fs';
import { expect, test, vi } from 'vitest';
import * as sdk from '../src/index';

test('warns once per call name before init', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  for (let i = 0; i < 2; i++) {
    sdk.track('early');
    sdk.time('early');
    sdk.timeEnd('early');
    await sdk.flush();
    expect(sdk.hasOptedOut()).toBe(false);
  }
  expect(warn.mock.calls).toEqual(['track', 'time', 'timeEnd', 'flush', 'hasOptedOut'].map(
    name => [`duckpanel: ${name} before init is ignored`],
  ));
  warn.mockRestore();
});

test('README explains repeated init', () => {
  expect(readFileSync('../../README.md', 'utf8')).toContain('A second `init` is ignored with a warning. The first settings stand.');
});
