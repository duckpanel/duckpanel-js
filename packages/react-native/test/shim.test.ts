import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { init } from '../src/index';
import { installWebGlobals } from '../src/shim';
import { kvStore } from './mocks/expo-sqlite-kv-store';
import { installModules, restoreModules } from './mocks/modules';

const realFetch = globalThis.fetch;
// The Node globals the shims stand in for, kept so each test can take them away and give
// the next one the real thing back.
const nodeCrypto = globalThis.crypto;
const nodeTextEncoder = globalThis.TextEncoder;

function installFetch(): { url: string; body: string }[] {
  const calls: { url: string; body: string }[] = [];
  globalThis.fetch = (async (input: unknown, options?: { body?: unknown }): Promise<unknown> => {
    calls.push({ url: String(input), body: typeof options?.body === 'string' ? options.body : '' });
    return { ok: true, status: 200 };
  }) as typeof fetch;
  return calls;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

beforeEach(() => {
  kvStore.clear();
  vi.stubGlobal('CompressionStream', undefined);
});

afterEach(() => {
  restoreModules();
  vi.unstubAllGlobals();
  globalThis.fetch = realFetch;
  globalThis.crypto = nodeCrypto;
  globalThis.TextEncoder = nodeTextEncoder;
});

it('init works on a runtime without crypto or TextEncoder, and leaves crypto undefined', async () => {
  // Hermes has neither, and this suite runs on Node, where both exist: removed, the SDK is on
  // its own. `init` must not throw, the batch must still go out — and `crypto` must still be
  // absent afterwards, because a stand-in `getRandomValues` would hand the next library
  // (Supabase auth, say) a `Math.random` source it believes is a CSPRNG.
  delete (globalThis as { crypto?: unknown }).crypto;
  delete (globalThis as { TextEncoder?: unknown }).TextEncoder;
  const calls = installFetch();

  const client = init({ key: 'hermes_key', endpoint: 'https://dp.test' });

  expect('crypto' in globalThis).toBe(false);
  expect((globalThis as { crypto?: unknown }).crypto).toBeUndefined();
  client.track('screen_view');
  await client.flush();
  client.destroy();

  const batches = calls.filter((call) => call.url.includes('/v1/batch'));
  expect(batches).toHaveLength(1);
  expect(JSON.parse(batches[0]!.body).events).toHaveLength(1);
});

it('a frozen crypto without the members is left exactly as it is', async () => {
  // A polyfilled `crypto` may be frozen and missing both members. It is not this SDK's to
  // complete: the object is untouched, and the ids come from the SDK's own source.
  const frozen = Object.freeze({ locked: true });
  vi.stubGlobal('crypto', frozen);
  const calls = installFetch();

  const client = init({ key: 'frozen_crypto_key', endpoint: 'https://dp.test' });

  expect(globalThis.crypto).toBe(frozen);
  expect(Object.isFrozen(globalThis.crypto)).toBe(true);
  expect(Object.keys(globalThis.crypto)).toEqual(['locked']);
  client.track('screen_view');
  await client.flush();
  client.destroy();
  expect(calls.filter((call) => call.url.includes('/v1/batch'))).toHaveLength(1);
});

it('the ids the SDK mints on a runtime without crypto are all UUID-shaped', async () => {
  // The private source replaces `crypto.randomUUID` at every call site the client has: the
  // distinct id, the session id and the batch id.
  delete (globalThis as { crypto?: unknown }).crypto;
  const calls = installFetch();

  const client = init({ key: 'shapes_key', endpoint: 'https://dp.test' });
  expect(client.distinctId()).toMatch(UUID);

  client.track('screen_view');
  await client.flush();
  client.destroy();

  const body = JSON.parse(calls.find((call) => call.url.includes('/v1/batch'))!.body);
  expect(body.batch_id).toMatch(UUID);
  expect(body.events[0].props.$session_id).toMatch(UUID);
  expect(body.events[0].distinct_id).toBe(client.distinctId());
});

it('the runtime crypto.randomUUID is the id source when it has one', () => {
  // Hermes has none, a modern runtime does: the global's own function is used, through a
  // lookup that never assumes it is there.
  const randomUUID = vi.fn(() => 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
  vi.stubGlobal('crypto', { randomUUID });

  const client = init({ key: 'runtime_key', endpoint: 'https://dp.test' });

  expect(client.distinctId()).toBe('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
  expect(randomUUID).toHaveBeenCalled();
  client.destroy();
});

it('expo-crypto is the id source when the app installs it, and crypto stays untouched', () => {
  // The app's own `expo-crypto` is a real source, and it is looked up the way every optional
  // module is (a literal `require` in a `try`). Nothing is installed on the global, still.
  installModules({ 'expo-crypto': { randomUUID: () => 'ffffffff-1111-4222-8333-444444444444' } });
  delete (globalThis as { crypto?: unknown }).crypto;

  const client = init({ key: 'expo_crypto_key', endpoint: 'https://dp.test' });

  expect(client.distinctId()).toBe('ffffffff-1111-4222-8333-444444444444');
  expect((globalThis as { crypto?: unknown }).crypto).toBeUndefined();
  client.destroy();
});

it('the stand-in TextEncoder also encodes into the caller’s array', () => {
  // A global this SDK installs must not hand a later caller a `TypeError`: `encodeInto` is
  // part of the interface, and is the one that fills an array the caller already owns.
  const text = 'a ñ 😀';
  const real = new nodeTextEncoder();
  const expected = real.encodeInto(text, new Uint8Array(16));
  delete (globalThis as { TextEncoder?: unknown }).TextEncoder;

  installWebGlobals();

  const destination = new Uint8Array(16);
  const encoder = new TextEncoder() as TextEncoder & {
    encodeInto?(source: string, into: Uint8Array): { read: number; written: number };
  };
  expect(encoder.encodeInto?.(text, destination)).toEqual(expected);
  expect([...destination.subarray(0, expected.written)]).toEqual([
    ...real.encode(text).subarray(0, expected.written),
  ]);
});

it('the stand-in encodeInto stops on the character that does not fit', () => {
  // Truncation is the interesting case: `read` counts the UTF-16 units it consumed, and the
  // character that did not fit is not consumed at all, so the caller can pass it in again.
  const text = 'a😀';
  const expected = new nodeTextEncoder().encodeInto(text, new Uint8Array(3));
  delete (globalThis as { TextEncoder?: unknown }).TextEncoder;

  installWebGlobals();

  const into = new Uint8Array(3);
  const encoder = new TextEncoder() as TextEncoder & {
    encodeInto?(source: string, into: Uint8Array): { read: number; written: number };
  };
  expect(encoder.encodeInto?.(text, into)).toEqual(expected);
});

it('the shim encodes utf-8 the way the platform does', () => {
  // A lone surrogate (`\ud800`) is the case a hand-rolled encoder gets wrong: UTF-8 has no
  // bytes for it, and the platform writes U+FFFD instead.
  const text = 'a ñ 😀 \ud800';
  const expected = [...new TextEncoder().encode(text)];
  delete (globalThis as { TextEncoder?: unknown }).TextEncoder;

  installWebGlobals();

  expect([...new TextEncoder().encode(text)]).toEqual(expected);
});
