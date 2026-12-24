import { expect, it, vi } from 'vitest';

import { Client } from '../../web/src/client';
import { init, type InitOptions } from '../src/index';

it('the web only switches are not on the phone options', () => {
  // The phone's capture has no page listeners and its `$release` comes from the device
  // (`device.ts`), so these two would be silently ignored: `tsc` refuses them instead.
  const base: InitOptions = { key: 'pk_test', endpoint: 'http://ingest.test' };
  // @ts-expect-error `captureErrors` is the web SDK's: the phone's capture ignores it.
  const captureErrors: InitOptions = { ...base, captureErrors: false };
  // @ts-expect-error `release` is the web SDK's: a phone's `$release` is the device's.
  const release: InitOptions = { ...base, release: '1.4.0+7' };

  expect([captureErrors, release]).toHaveLength(2);
});

it('passes measurement switches and sample rate to the underlying client', () => {
  const register = vi.spyOn(Client.prototype, 'register');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const client = init({ key: 'pk_test', performance: { screenLoad: false }, performanceSampleRate: 2 });
  try {
    const core = register.mock.contexts[0] as Client;
    expect(core.measures('screenLoad')).toBe(false);
    expect(core.measures('network')).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/performanceSampleRate 2 .*using 1/));
  } finally {
    client.destroy();
    vi.restoreAllMocks();
  }
});
