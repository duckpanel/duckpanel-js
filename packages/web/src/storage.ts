/** Where the SDK persists its identity, super properties, queue and outbox. */
export interface KeyValueStorage {
  get(k: string): string | null;
  set(k: string, v: string): void;
  remove(k: string): void;
}

/** A storage that lives as long as the page: the fallback when localStorage is blocked. */
export function memoryStorage(): KeyValueStorage {
  const map = new Map<string, string>();
  return {
    get: (k) => map.get(k) ?? null,
    set: (k, v) => {
      map.set(k, v);
    },
    remove: (k) => {
      map.delete(k);
    },
  };
}

/** localStorage when it works (private mode and sandboxed iframes throw), memory otherwise. */
export function defaultStorage(): KeyValueStorage {
  try {
    const local = globalThis.localStorage;
    if (!local) return memoryStorage();
    local.setItem('dp_probe', '1');
    local.removeItem('dp_probe');
    return {
      get: (k) => local.getItem(k),
      set: (k, v) => local.setItem(k, v),
      remove: (k) => local.removeItem(k),
    };
  } catch {
    return memoryStorage();
  }
}
