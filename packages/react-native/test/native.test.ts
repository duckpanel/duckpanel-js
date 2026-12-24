import { afterEach, expect, it, vi } from 'vitest';
import { expoStorage } from '../src/storage';
import { current } from '../src/current';
import { init } from '../src/index';
import { kvStore } from './mocks/expo-sqlite-kv-store';
import { installModules, restoreModules } from './mocks/modules';

const options = { key: 'test_key', performance: { hangs: false } };

function install(requireOptionalNativeModule: (name: string) => unknown) {
  installModules({ 'expo-modules-core': { requireOptionalNativeModule } });
}

afterEach(() => {
  current.client?.destroy();
  restoreModules();
  kvStore.clear();
});

it('starts DuckpanelNative once per opted-in period and stops on destroy', () => {
  const native = { start: vi.fn(), stop: vi.fn() };
  const lookup = vi.fn(() => native);
  install(lookup);
  const client = init({
    ...options,
    beforeSend: () => null,
    storage: expoStorage(),
    performanceSampleRate: 0,
    hangThresholdMs: 750,
  });
  const payload = {
    captureErrors: true, appStart: true, frames: false, hangs: false,
    hangThresholdMs: 750, hangErrorMs: 2000, sampled: false,
  };
  expect(lookup).toHaveBeenCalledWith('DuckpanelNative');
  expect(native.start.mock.calls).toStrictEqual([[payload]]);
  client.optOut();
  expect(native.stop).toHaveBeenCalledOnce();
  client.optIn();
  expect(native.start).toHaveBeenCalledTimes(2);
  expect(native.start).toHaveBeenLastCalledWith(payload);
  client.destroy();
  expect(native.stop).toHaveBeenCalledTimes(2);
});

it('waits for consent and ignores a destroyed client', () => {
  const native = { start: vi.fn(), stop: vi.fn() };
  install(() => native);
  const client = init({ ...options, optOutByDefault: true });
  expect(native.start).not.toHaveBeenCalled();
  client.optIn();
  client.optIn();
  client.destroy();
  client.optIn();
  expect(native.start).toHaveBeenCalledOnce();
});

function fail(): never { throw new Error('native failure'); }

it.each([
  ['absent', (): null => null],
  ['lookup throws', fail],
  ['hooks throw', () => ({ start: fail, stop: fail })],
] as const)('keeps JS working when native is unavailable (%s)', (_, lookup) => {
  install(lookup);
  const client = init(options);
  client.optOut();
  client.optIn();
  client.track('still working');
  expect(kvStore.dump()).toContain('still working');
  client.destroy();
});
