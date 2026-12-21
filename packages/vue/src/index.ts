import { hasInjectionContext, inject, type App, type InjectionKey } from 'vue';
import * as web from '@duckpanel/web';
import type { DuckpanelClient, InitOptions } from '@duckpanel/web';

const key: InjectionKey<DuckpanelClient> = Symbol('duckpanel');
let client: DuckpanelClient | undefined;
let initial: InitOptions;
let warned = false;

export const duckpanel = {
  install(app: App, options: InitOptions) {
    if (typeof window === 'undefined') return;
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

    const current = client;
    app.provide(key, current);
    const previous = app.config.errorHandler;
    app.config.errorHandler = (error, instance, info) => {
      const component = instance?.$options.name ?? instance?.$options.__name;
      try {
        current.captureError(error, { info, component });
      } catch {
        // Reporting must never replace the original error.
      }
      if (previous) return previous(error, instance, info);
      throw error;
    };
  },
};

type PublicClient = Omit<DuckpanelClient, 'sendError' | 'trailSnapshot' | 'distinctId'>;

export function useDuckpanel(): PublicClient {
  return (hasInjectionContext() ? inject(key, undefined) : undefined) ?? web;
}
