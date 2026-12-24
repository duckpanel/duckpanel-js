import type { InitOptions } from './index';

interface DuckpanelNative {
  version(): string;
  start(options: InitOptions): void;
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

export function nativeHooks(options: InitOptions) {
  const native = nativeModule();
  return {
    start() {
      try { native?.start(options); } catch { /* JS capture stays active. */ }
    },
    stop() {
      try { native?.stop(); } catch { /* Finish JS cleanup even if native fails. */ }
    },
  };
}
