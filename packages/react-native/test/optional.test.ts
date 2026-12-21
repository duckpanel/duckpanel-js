import { afterEach, expect, it } from 'vitest';
import { rejectionTrackerModule, routerModule, updatesModule } from '../src/optional';
import { installModules, restoreModules } from './mocks/modules';
import { usePathname } from './mocks/expo-router';

afterEach(restoreModules);

it('each optional module is looked up by its own literal id', () => {
  // The module is installed under one id only, so a lookup that asked for anything else would
  // come back `undefined`.
  installModules({
    'expo-router': { usePathname },
    'expo-updates': { updateId: 'upd-1' },
    'promise/setimmediate/rejection-tracking': { enable: () => {} },
  });

  expect(routerModule<{ usePathname(): string }>()?.usePathname()).toBe('/vault');
  expect(updatesModule<{ updateId?: string }>()?.updateId).toBe('upd-1');
  expect(typeof rejectionTrackerModule<{ enable(options: unknown): void }>()?.enable).toBe('function');
});

it('a module the app did not install comes back as undefined, not a throw', () => {
  // Metro's answer for a module outside the bundle is a throwing `require`. All three are
  // genuinely absent here — nothing is installed — so this is the real path, not a mock.
  expect(routerModule()).toBeUndefined();
  expect(updatesModule()).toBeUndefined();
  expect(rejectionTrackerModule()).toBeUndefined();
});
