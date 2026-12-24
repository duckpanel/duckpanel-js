import { expect, it, vi } from 'vitest';

import { Client } from '../../web/src/client';
import { init, type InitOptions } from '../src/index';

it('accepts release but rejects the web captureErrors switch', () => {
  const base: InitOptions = { key: 'pk_test', endpoint: 'http://ingest.test' };
  // @ts-expect-error `captureErrors` is the web SDK's: the phone's capture ignores it.
  const captureErrors: InitOptions = { ...base, captureErrors: false };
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
