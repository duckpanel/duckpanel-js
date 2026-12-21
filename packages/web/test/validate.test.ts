import { expect, test } from 'vitest';
import { validateEvent } from '../src/validate';

test('names contain 1 to 255 Unicode characters', () => {
  expect(validateEvent('', {})).toBeTruthy();
  expect(validateEvent('a', {})).toBeNull();
  expect(validateEvent('🦆'.repeat(255), {})).toBeNull();
  expect(validateEvent('🦆'.repeat(256), {})).toBeTruthy();
});

test('up to 255 properties', () => {
  const props = Object.fromEntries(Array.from({ length: 255 }, (_, i) => [i, i]));
  expect(validateEvent('a', props)).toBeNull();
  expect(validateEvent('a', { ...props, extra: 1 })).toBeTruthy();
});

test('8192 UTF-8 bytes per value including JSON quotes', () => {
  const text = 'é'.repeat(4095);
  expect(validateEvent('a', { text })).toBeNull();
  expect(validateEvent('a', { text: text + 'a' })).toBeTruthy();
});

test('arrays and objects each add one level up to three', () => {
  const value = [{ nested: [1] }];
  expect(validateEvent('a', { value })).toBeNull();
  expect(validateEvent('a', { value: [value] })).toBeTruthy();
});
