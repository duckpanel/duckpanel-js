import * as Device from 'expo-device';
import { Platform } from 'react-native';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { deviceProps } from '../src/device';
import { init } from '../src/index';
import { kvStore } from './mocks/expo-sqlite-kv-store';
import { installModules, restoreModules } from './mocks/modules';

const realFetch = globalThis.fetch;

function installFetch(): { url: string; body: string }[] {
  const calls: { url: string; body: string }[] = [];
  globalThis.fetch = (async (input: unknown, options?: { body?: unknown }): Promise<unknown> => {
    calls.push({ url: String(input), body: typeof options?.body === 'string' ? options.body : '' });
    return { ok: true, status: 200 };
  }) as typeof fetch;
  return calls;
}

beforeEach(() => {
  kvStore.clear();
  vi.stubGlobal('CompressionStream', undefined);
  (globalThis as { __DUCKPANEL_DEBUG_ID__?: unknown }).__DUCKPANEL_DEBUG_ID__ = 'dbg-1';
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  restoreModules();
  globalThis.fetch = realFetch;
  delete (globalThis as { __DUCKPANEL_DEBUG_ID__?: unknown }).__DUCKPANEL_DEBUG_ID__;
});

it('device props present', async () => {
  installModules({ 'expo-updates': { updateId: 'upd-1' } });
  vi.stubGlobal('navigator', { language: 'en_GB' });
  const calls = installFetch();
  const client = init({ key: 'test_key', endpoint: 'https://dp.test' });

  client.track('screen_view');
  await client.flush();
  client.destroy();

  const events = calls
    .filter((call) => call.url.includes('/v1/batch'))
    .flatMap((call) => JSON.parse(call.body).events as Record<string, unknown>[]);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ event: 'screen_view' });
  expect(events[0]!.props).toMatchObject({
    $platform: 'android',
    $os: 'android',
    $os_version: '14',
    $locale: 'en-GB',
    $device_model: 'Pixel 7',
    $app_version: '1.4.2',
    $release: '1.4.2 (42)',
    $update_id: 'upd-1',
    $debug_id: 'dbg-1',
  });
});

it('$identify and $set carry the device, not the browser', async () => {
  // These go through the web client's own `track`, not the two paths this SDK wraps: the
  // request they carry is the auto props, which say "a web page" until `init` replaces them.
  const calls = installFetch();
  const client = init({ key: 'identify_key', endpoint: 'https://dp.test' });

  client.identify('user-1');
  client.setUserProperties({ plan: 'pro' });
  await client.flush();
  client.destroy();

  const events = calls
    .filter((call) => call.url.includes('/v1/batch'))
    .flatMap((call) => JSON.parse(call.body).events as Record<string, unknown>[]);
  const identify = events.find((event) => event.event === '$identify');
  const set = events.find((event) => event.event === '$set');
  expect(identify).toBeDefined();
  expect(set).toBeDefined();
  for (const event of [identify!, set!]) {
    expect(event.props).toMatchObject({ $platform: 'android', $os: 'android' });
  }
});

it('a report without a debug id carries none', async () => {
  // Development: Metro's wrapper stamped nothing, so `$debug_id` is absent rather than empty.
  delete (globalThis as { __DUCKPANEL_DEBUG_ID__?: unknown }).__DUCKPANEL_DEBUG_ID__;
  const calls = installFetch();
  const client = init({ key: 'no_debug_id_key', endpoint: 'https://dp.test' });

  client.captureError(new Error('boom'));
  await client.flush();
  client.destroy();

  const reports = calls
    .filter((call) => call.url.includes('/v1/batch'))
    .flatMap((call) => JSON.parse(call.body).events as Record<string, unknown>[])
    .filter((event) => event.event === '$error')
    .map((event) => event.props as Record<string, unknown>);
  expect(reports).toHaveLength(1);
  expect('$debug_id' in reports[0]!).toBe(false);
});

it('the batch names the react native sdk', async () => {
  const calls = installFetch();
  const client = init({ key: 'sdk_name_key', endpoint: 'https://dp.test' });

  client.track('screen_view');
  await client.flush();
  client.destroy();

  const [body] = calls
    .filter((call) => call.url.includes('/v1/batch'))
    .map((call) => JSON.parse(call.body) as { sdk: Record<string, unknown> });
  expect(body!.sdk).toEqual({ name: 'react-native', version: expect.any(String) });
});

it('a logout keeps the device props and drops what the app registered', async () => {
  // `reset()` clears what the app registered for the old user, but the phone is the same
  // phone: events after a logout still say which model, OS and release they came from.
  const calls = installFetch();
  const client = init({ key: 'reset_key', endpoint: 'https://dp.test' });

  client.register({ plan: 'pro' });
  client.reset();
  client.track('after_logout');
  await client.flush();
  client.destroy();

  const event = calls
    .filter((call) => call.url.includes('/v1/batch'))
    .flatMap((call) => JSON.parse(call.body).events as Record<string, unknown>[])
    .find((candidate) => candidate.event === 'after_logout');
  expect(event).toBeDefined();
  expect(event!.props).toMatchObject({
    $os_version: '14',
    $device_model: 'Pixel 7',
    $app_version: '1.4.2',
    $release: '1.4.2 (42)',
    $debug_id: 'dbg-1',
  });
  expect(event!.props).not.toHaveProperty('plan');
});

it('sends ios, a separate version and a hyphenated locale on iPadOS', async () => {
  vi.stubGlobal('navigator', { language: 'zh_Hans_CN' });
  vi.spyOn(Device, 'osName', 'get').mockReturnValue('iPadOS' as typeof Device.osName);
  const original = Platform.OS;
  const calls = installFetch();
  try {
    Platform.OS = 'ios';
    const client = init({ key: 'ipad_key', endpoint: 'https://dp.test' });
    client.track('screen_view');
    await client.flush();
    client.destroy();
  } finally {
    Platform.OS = original;
  }

  const batch = calls.find((call) => call.url.includes('/v1/batch'));
  expect(JSON.parse(batch!.body).events[0].props).toMatchObject({
    $platform: 'ios',
    $os: 'ios',
    $os_version: '14',
    $locale: 'zh-Hans-CN',
  });
});

const embedded = { updateId: 'embedded-1', isEmbeddedLaunch: true };

it('omits the embedded manifest id from device properties', () => {
  installModules({ 'expo-updates': embedded });
  expect(deviceProps()).not.toHaveProperty('$update_id');
});

it.each([
  { launch: embedded, options: {}, expected: undefined },
  { launch: { updateId: 'upd-1', isEmbeddedLaunch: false }, options: {}, expected: 'upd-1' },
  { launch: embedded, options: { updateId: 'mine' }, expected: 'mine' },
])('sets event and error update ids for $launch and $options', async ({ launch, options, expected }) => {
  installModules({ 'expo-updates': launch });
  const calls = installFetch();
  const client = init({ key: 'test_key', ...options });
  client.track('screen_view');
  client.captureError(new Error('boom'));
  await client.flush();
  client.destroy();

  const events = calls
    .filter((call) => call.url.includes('/v1/batch'))
    .flatMap((call) => JSON.parse(call.body).events as Record<string, unknown>[]);
  expect(events.map((event) => event.event).sort()).toEqual(['$error', 'screen_view']);
  for (const event of events) {
    if (expected === undefined) expect(event.props).not.toHaveProperty('$update_id');
    else expect(event.props).toHaveProperty('$update_id', expected);
  }
});
