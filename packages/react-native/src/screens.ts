import { useEffect } from 'react';
import { routeName } from '../../internal/route';
import { current } from './current';
import { routerModule } from './optional';

/**
 * Sets the normalised screen name on every navigation, so a report says what the user was looking at
 * when it happened.
 *
 * One line in the app's root `_layout.tsx`:
 *
 * ```tsx
 * useDuckpanelScreens();
 * ```
 */
export function useDuckpanelScreens(): void {
  // `expo-router` is optional (`package.json`'s `peerDependenciesMeta`), so it is looked up
  // like `expo-updates`: a static import would make this package unimportable in an app that
  // routes some other way. The module is there or not for the life of the install, so the
  // number of hooks called never changes between renders.
  const pathname = routerModule<{ usePathname(): string }>()?.usePathname();
  useEffect(() => {
    // An empty pathname is a route too: only a missing one means "no router here".
    if (pathname !== undefined) current.client?.screen(routeName(pathname));
  }, [pathname]);
}
