import { isPlatformBrowser } from '@angular/common';
import {
  ErrorHandler, inject, InjectionToken, makeEnvironmentProviders, PLATFORM_ID, provideAppInitializer,
} from '@angular/core';
import * as web from '@duckpanel/web';
import type { DuckpanelClient, InitOptions } from '@duckpanel/web';

type PublicClient = Omit<DuckpanelClient, 'sendError' | 'trailSnapshot' | 'distinctId'>;

export const DUCKPANEL = new InjectionToken<PublicClient>('duckpanel');
let client: DuckpanelClient | undefined;
let initial: InitOptions;
let warned = false;

class DuckpanelErrorHandler extends ErrorHandler {
  override handleError(error: unknown) {
    try {
      (client ?? web).captureError(error);
    } catch {
      // Reporting must never replace the original error.
    }
    super.handleError(error);
  }
}

export function provideDuckpanel(options: InitOptions) {
  return makeEnvironmentProviders([
    provideAppInitializer(() => {
      if (!isPlatformBrowser(inject(PLATFORM_ID))) return;
      if (!client || client.isDestroyed) {
        client = web.init(options);
        initial = { ...options };
      } else if (!warned) {
        const keys = Object.keys({ ...initial, ...options }) as (keyof InitOptions)[];
        if (keys.some(k => !Object.is(initial[k], options[k]))) {
          warned = true;
          console.warn('duckpanel: settings are read once; later changes are ignored');
        }
      }
    }),
    { provide: DUCKPANEL, useFactory: () => client ?? web },
    { provide: ErrorHandler, useFactory: () => new DuckpanelErrorHandler() },
  ]);
}
