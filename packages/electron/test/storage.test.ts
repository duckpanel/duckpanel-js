import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fileStorage } from '../src/storage';

let dir: string;
beforeEach(() => { dir = mkdtempSync('.storage-'); });
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

it('persists arbitrary strings under SHA-256 hex and ignores corrupt files', () => {
  const store = fileStorage(dir);
  expect(store.get('abc')).toBeNull();
  store.set('abc', 'hello');
  expect(fileStorage(dir).get('abc')).toBe('hello');
  writeFileSync(join(dir, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'), 'garbage');
  expect(fileStorage(dir).get('abc')).toBeNull();
  store.set('abc', 'again');
  store.remove('abc');
  expect(fileStorage(dir).get('abc')).toBeNull();
});

it('warns once and keeps working in memory when the path is a file', () => {
  rmSync(dir, { recursive: true });
  writeFileSync(dir, 'blocked');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const store = fileStorage(dir);
  store.set('abc', 'first');
  store.set('abc', 'second');
  expect(store.get('abc')).toBe('second');
  expect(warn).toHaveBeenCalledTimes(1);
});
