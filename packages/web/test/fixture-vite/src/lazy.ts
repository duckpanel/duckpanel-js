/**
 * The lazily imported module: its function throws, so a real build of this fixture has a frame in
 * the lazy chunk to map back to this file (plan 10, review focus 4). The message is unique on
 * purpose — the test finds the `throw` in the built chunk by searching for it.
 */
export const LAZY_MESSAGE = 'duckpanel fixture: the lazy chunk threw';

export function boom(): never {
  throw new Error(LAZY_MESSAGE);
}
