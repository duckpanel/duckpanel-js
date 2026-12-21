import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { memoryStorage, type KeyValueStorage } from '../../web/src/storage';

export function fileStorage(dir: string): KeyValueStorage {
  // Stable across launches: lowercase SHA-256 hex of the UTF-8 storage key.
  const path = (key: string) => join(dir, createHash('sha256').update(key).digest('hex'));
  const memory = memoryStorage();
  let blocked = false;
  function fallback() {
    blocked = true;
    console.warn('duckpanel: file storage unavailable, using memory');
  }
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    fallback();
  }
  return {
    get(key) {
      if (blocked) return memory.get(key);
      let raw: string;
      try {
        raw = readFileSync(path(key), 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        fallback();
        return memory.get(key);
      }
      try {
        const value = JSON.parse(raw);
        if (typeof value !== 'string') return null;
        memory.set(key, value);
        return value;
      } catch {
        return null;
      }
    },
    set(key, value) {
      memory.set(key, value);
      if (blocked) return;
      const file = path(key);
      try {
        writeFileSync(file + '.tmp', JSON.stringify(value));
        renameSync(file + '.tmp', file);
      } catch {
        fallback();
      }
    },
    remove(key) {
      memory.remove(key);
      if (blocked) return;
      try {
        rmSync(path(key), { force: true });
      } catch {
        fallback();
      }
    },
  };
}
