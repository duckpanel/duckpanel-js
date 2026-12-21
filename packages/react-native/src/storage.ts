import Storage from 'expo-sqlite/kv-store';
import type { KeyValueStorage } from '../../web/src/storage';

/**
 * The SDK's storage on the phone: `expo-sqlite`'s key-value store through its
 * **synchronous** API.
 *
 * Synchronous is the requirement, not a preference. A fatal error kills the JS runtime when
 * its handler returns, so the report has to be on disk by then: a promise would never get
 * the chance to resolve, and the crash would be lost (§7.1, review focus 1).
 */
export function expoStorage(): KeyValueStorage {
  return {
    get: (key) => Storage.getItemSync(key),
    set: (key, value) => {
      Storage.setItemSync(key, value);
    },
    remove: (key) => {
      // Nothing the SDK removes is a report: the outbox and the queue are overwritten, and
      // this path only exists to satisfy `KeyValueStorage`.
      void Storage.removeItem(key);
    },
  };
}
