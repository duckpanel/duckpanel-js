import type { Client } from '../../web/src/client';
import { startCapture } from '../../web/src/errors/capture';

let capture: Promise<() => void> | undefined;

export function measureNetwork(): Promise<() => void> {
  return capture ??= startNetwork();
}

async function startNetwork(): Promise<() => void> {
  try {
    const bridge = Reflect.get(window, 'duckpanel');
    if ((await bridge.measuring())?.network) {
      const proxy = {
        measures: (kind: string) => kind === 'network',
        recordRequest: (...args: Parameters<Client['recordRequest']>) => bridge.recordRequest(...args),
        screen() {},
        currentScreen: () => undefined,
        hasOptedOut: () => false,
        trailSnapshot: () => [],
      };
      return startCapture({ client: proxy as unknown as Client, captureErrors: false, environment: 'production' }).stop;
    }
  } catch { /* The bridge may be unavailable. */ }
  return () => {};
}
