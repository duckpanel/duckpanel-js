import * as web from '@duckpanel/web';
import type { DuckpanelClient, InitOptions } from '@duckpanel/web';

type PublicClient = Omit<DuckpanelClient, 'sendError' | 'trailSnapshot' | 'distinctId'>;

let client: DuckpanelClient | undefined;
let initial: InitOptions;
let warned = false;

export function getDuckpanel(): PublicClient {
  return client ?? web;
}

export function initDuckpanel(options: InitOptions): PublicClient {
  if (typeof window === 'undefined') return web;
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
  return client;
}

type HandleClientErrorEvent = { error: unknown; status?: number; message?: string };

export function handleError(
  event: HandleClientErrorEvent,
  options?: { toMessage?: (error: unknown, event: HandleClientErrorEvent) => string },
) {
  const { error } = event;
  try {
    getDuckpanel().captureError(error);
  } catch {
    // Reporting must never replace the original error.
  }
  return { message: options?.toMessage?.(error, event) ?? 'Internal Error' };
}
