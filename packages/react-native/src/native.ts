import type { NativeClient } from './measure';

type NativeOptions = ReturnType<NativeClient['nativeOptions']>;

interface DuckpanelNative {
  addListener(name: 'start', receive: (event: { ms: number; kind: 'cold' | 'warm' }) => void): { remove(): void };
  addListener(name: 'frames', receive: (event: { durations: number[] }) => void): { remove(): void };
  addListener(name: 'hang', receive: (event: { ms: number; error?: string }) => void): { remove(): void };
  version(): string;
  /** The hang a killed run saved (JSON with `$frames` and `$modules`), or null. */
  savedHang(): string | null;
  clearHang(): void;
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

/** Sends a UI-thread hang's stack as an error report. */
export type ReportHang = (fields: Record<string, unknown>, fatal: boolean) => void;

/** The native stack of a hang error, or nothing if the saved JSON is unusable. */
function hangFields(json: unknown, hangErrorMs: number): Record<string, unknown> | undefined {
  try {
    const { $frames, $modules } = JSON.parse(json as string);
    if (!Array.isArray($frames) || !$frames.length) return;
    return {
      $error_type: 'Hang',
      $error_message: `Main thread blocked for at least ${hangErrorMs} ms`,
      $mechanism: 'hang',
      $frames,
      ...(Array.isArray($modules) && { $modules }),
    };
  } catch {
    return undefined;
  }
}

export function nativeHooks(client: NativeClient, reportHang: ReportHang) {
  const options = client.nativeOptions();
  let subscription: { remove(): void } | undefined;
  let frames: { remove(): void } | undefined;
  let hangs: { remove(): void } | undefined;
  const native = nativeModule();
  return {
    start() {
      try {
        // A hang still held when the last run was killed: sent fatal, then forgotten.
        const saved = native?.savedHang();
        if (saved) {
          const fields = options.hangs ? hangFields(saved, options.hangErrorMs) : undefined;
          if (fields) reportHang(fields, true);
          native?.clearHang();
        }
      } catch { /* No saved hang. */ }
      if (options.hangs) {
        try {
          hangs = native?.addListener('hang', event => {
            try {
              if (Number.isFinite(event.ms)) client.recordHang(event.ms);
              const fields = event.error ? hangFields(event.error, options.hangErrorMs) : undefined;
              if (fields) reportHang(fields, false);
            } catch { /* Ignore malformed events. */ }
          });
        } catch { /* Other hooks can still start. */ }
      }
      if (options.appStart) {
        try {
          subscription = native?.addListener('start', event => {
            try {
              if (event.kind === 'cold' || event.kind === 'warm') client.recordAppStart(event.ms, event.kind);
            } catch { /* Ignore malformed events. */ }
          });
        } catch { /* Other hooks can still start. */ }
      }
      if (options.frames) {
        try {
          frames = native?.addListener('frames', event => {
            try {
              if (!Array.isArray(event.durations)) return;
              for (const ms of event.durations) {
                if (Number.isFinite(ms) && ms >= 0) client.recordFrame(ms);
              }
            } catch { /* Ignore malformed events. */ }
          });
        } catch { /* Other hooks can still start. */ }
      }
      try { native?.start(options); } catch { /* JS capture stays active. */ }
    },
    stop() {
      try { subscription?.remove(); } catch { /* Continue cleanup. */ }
      subscription = undefined;
      try { frames?.remove(); } catch { /* Continue cleanup. */ }
      frames = undefined;
      try { hangs?.remove(); } catch { /* Continue cleanup. */ }
      hangs = undefined;
      try { native?.stop(); } catch { /* Finish JS cleanup even if native fails. */ }
    },
  };
}
