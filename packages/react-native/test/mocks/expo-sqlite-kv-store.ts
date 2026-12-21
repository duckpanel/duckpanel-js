/**
 * The stand-in for `expo-sqlite/kv-store` (aliased in `vitest.config.ts`).
 *
 * It is the synchronous API on an in-memory map, which is what the SDK requires: a fatal
 * report has to reach the disk before the crash handler returns. The exported `kvStore`
 * lets a test read and break it, as the phone's disk would.
 */
const store = new Map<string, string>();
let failing = false;

const Storage = {
  getItemSync: (key: string): string | null => store.get(key) ?? null,
  setItemSync: (key: string, value: string): void => {
    if (failing) throw new Error('the disk is full');
    store.set(key, value);
  },
  removeItem: async (key: string): Promise<void> => {
    store.delete(key);
  },
};

export const kvStore = {
  /** Everything the SDK has written, as one string, for `toContain` assertions. */
  dump: (): string => [...store.values()].join('\n'),
  /** One key, as the SDK left it. */
  get: (key: string): string | null => store.get(key) ?? null,
  clear: (): void => store.clear(),
  failWrites: (fail: boolean): void => {
    failing = fail;
  },
};

export default Storage;
