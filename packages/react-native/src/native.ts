import type { NativeClient } from './measure';

type NativeOptions = ReturnType<NativeClient['nativeOptions']>;

interface DuckpanelNative {
  addListener(name: 'start', receive: (event: { ms: number; kind: 'cold' | 'warm' }) => void): { remove(): void };
  version(): string;
  started(): boolean;
  start(options: NativeOptions): void;
  stop(): void;
}

function nativeModule(): DuckpanelNative | undefined {
  try {
    const { requireOptionalNativeModule } = require('expo-modules-core');
    return requireOptionalNativeModule('DuckpanelNative') ?? undefined;
  } catch {
    return undefined;
  }
}

export function nativeHooks(client: NativeClient) {
  const options = client.nativeOptions();
  let subscription: { remove(): void } | undefined;
  const native = nativeModule();
  return {
    start() {
      if (options.appStart) {
        try {
          subscription = native?.addListener('start', event => {
            try {
              if (event.kind === 'cold' || event.kind === 'warm') client.recordAppStart(event.ms, event.kind);
            } catch { /* Ignore malformed events. */ }
          });
        } catch { /* Other hooks can still start. */ }
      }
      try { native?.start(options); } catch { /* JS capture stays active. */ }
    },
    stop() {
      try { subscription?.remove(); } catch { /* Continue cleanup. */ }
      subscription = undefined;
      try { native?.stop(); } catch { /* Finish JS cleanup even if native fails. */ }
    },
  };
}
