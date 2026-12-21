/**
 * The SDK's own source of ids: the distinct id, the session id, the anonymous id and every
 * `batch_id`.
 *
 * It is handed to the shared client (`newId`), so the client never reaches for the global
 * `crypto` on a phone. That matters for more than ids: a stand-in `getRandomValues` installed
 * on `globalThis.crypto` would be picked up by the next library in the app (Supabase auth, for
 * one) as if it were a CSPRNG.
 */
import { expoCryptoModule } from './optional';

interface RandomUUIDSource {
  randomUUID?(): string;
}

/**
 * A fresh id, from the best source the runtime has: its own `crypto.randomUUID`, else the
 * app's `expo-crypto`, else a private v4-shaped id.
 */
export function newId(): string {
  const runtime = globalThis as { crypto?: RandomUUIDSource };
  if (typeof runtime.crypto?.randomUUID === 'function') return runtime.crypto.randomUUID();

  const expo = expoCryptoModule<RandomUUIDSource>();
  if (typeof expo?.randomUUID === 'function') return expo.randomUUID();

  return fallbackId();
}

/**
 * A v4-shaped id. `Math.random` is not a cryptographic source, and does not need to be: this
 * only mints an id (a distinct id, a session id, a batch id), never a token or a secret.
 */
function fallbackId(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (char) => {
    const nibble = (Math.random() * 16) | 0;
    return (char === 'x' ? nibble : (nibble & 0x3) | 0x8).toString(16);
  });
}
