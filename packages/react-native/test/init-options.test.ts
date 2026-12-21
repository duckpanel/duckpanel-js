import { expect, it } from 'vitest';

import type { InitOptions } from '../src/index';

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
