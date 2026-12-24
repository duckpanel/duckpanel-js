import type { NativeClient } from './measure';

type NativeOptions = ReturnType<NativeClient['nativeOptions']>;

interface DuckpanelNative {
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

export function nativeHooks(options: NativeOptions) {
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
