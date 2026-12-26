import type { Capture } from './capture';
import type { KeyValueStorage } from '../../web/src/storage';
import { byteLength } from '../../internal/errors/trail';
import type { NativeClient } from './measure';
import type { LogSource, ScreenshotSource } from '../../internal/attachments/attachments';

type NativeOptions = ReturnType<NativeClient['nativeOptions']>;

interface DuckpanelNative {
  addListener(name: 'tap', receive: (event: Omit<import('../../internal/frustration').Click, 'dead'>) => void): { remove(): void };
  addListener(name: 'start', receive: (event: { ms: number; kind: 'cold' | 'warm' }) => void): { remove(): void };
  addListener(name: 'frames', receive: (event: { durations: number[] }) => void): { remove(): void };
  addListener(name: 'hang', receive: (event: { ms: number; error?: string }) => void): { remove(): void };
  version(): string;
  /** The hang a killed run saved (JSON with `$frames` and `$modules`), or null. */
  savedHang?(): string | null;
  clearHang(): void;
  started(): boolean;
  start(options: NativeOptions): { id: string; time?: number; fields: Record<string, unknown> }[] | void;
  clearRecord(id: string): void;
  /** Deletes every saved crash record and the run file: the person opted out. */
  clearRecords?(): void;
  setContext(json: string): void;
  /** Whether an uncaught crash has started in this process. */
  crashed?(): boolean;
  /** A JS fatal's report is saved: marks this run, so the next launch drops its native, system and exit records. */
  markFatal?(): void;
  stop(): void;
  /**
   * The key (iOS) or resumed (Android) window as JPEG: quality 0.7, then 0.4 when the first is above 300 KiB. Null
   * whenever masking cannot be proven (no window, a no-capture view shown, too many layers or views, a bad rect, the
   * main thread busy past the deadline; on Android also below API 26, `FLAG_SECURE` or a view animation running).
   */
  screenshot?(mask: boolean): Promise<unknown>;
  /**
   * The app's own recent native log lines, oldest first, each starting with an ISO time: at most 500 (iOS: the unified
   * log of this process for the last 10 minutes, its entries read for up to 1 s once the store has them, the whole read
   * cut at 1.5 s; Android: logcat for this process, within 1 s). React Native's own copy of the JS console is left out.
   * Empty when the log cannot be read in time.
   */
  logs?(): Promise<unknown>;
  /** Makes the first `logs()` of the process quick (iOS: the log store's first query is the slow one). */
  prepareLogs?(): void;
}

function nativeModule(): DuckpanelNative | undefined {
  try {
    const { requireOptionalNativeModule } = require('expo-modules-core');
    return requireOptionalNativeModule('DuckpanelNative') ?? undefined;
  } catch {
    return undefined;
  }
}

/** The native stack of a hang error, or nothing if the saved JSON is unusable. */
function hangReport(json: unknown, hangErrorMs: number) {
  try {
    const { $frames, $modules, time } = JSON.parse(json as string);
    if (!Array.isArray($frames) || !$frames.length) return;
    const fields = {
      $error_type: 'Hang',
      $error_message: `Main thread blocked for at least ${hangErrorMs} ms`,
      $mechanism: 'hang',
      $frames,
      ...(Array.isArray($modules) && { $modules }),
    };
    return { fields, time };
  } catch {
    return undefined;
  }
}

/**
 * What the native module can capture, or nothing when it is absent or cannot take screenshots. Native's
 * encodings as the attachment capture wants them; anything unusable is no screenshot.
 */
export function nativeScreenshots(): ScreenshotSource | undefined {
  const native = nativeModule();
  try {
    if (typeof native?.screenshot !== 'function') return;
  } catch {
    return;
  }
  return async ({ mask }) => {
    try {
      const images = await native.screenshot!(mask);
      if (!Array.isArray(images) || !(images[0] instanceof Uint8Array)) return null;
      return {
        type: 'image/jpeg',
        encode: step => images[step] instanceof Uint8Array ? images[step] : null,
      };
    } catch {
      return null;
    }
  };
}

/**
 * The phone's own log for a report's log attachment, or nothing when the module is absent or cannot read it. Lines
 * from before `since()` (a reset or an opt-in) are left out, as the console lines from then are.
 */
export function nativeLogs(since: () => number, attachLogs: boolean): LogSource | undefined {
  const native = nativeModule();
  try {
    if (typeof native?.logs !== 'function') return;
  } catch {
    return;
  }
  try {
    if (attachLogs && typeof native.prepareLogs === 'function') native.prepareLogs();
  } catch {
    // Still a source: a failed preparation only makes the first read slower.
  }
  return async () => {
    try {
      const lines = await native.logs!();
      if (!Array.isArray(lines)) return [];
      const from = since();
      let keep = from === -Infinity;
      return lines.filter((line): line is string => {
        if (typeof line !== 'string') return false;
        const time = Date.parse(line.slice(0, line.indexOf(' ')));
        // A line without a time continues the one before it.
        if (!Number.isNaN(time)) keep = time >= from;
        return keep;
      });
    } catch {
      return [];
    }
  };
}

export function nativeHooks(
  client: NativeClient, capture: Capture, storage: KeyValueStorage, key: string,
  release: unknown, appVersion: unknown, environment: string,
) {
  const options = client.nativeOptions();
  let taps: { remove(): void } | undefined;
  let subscription: { remove(): void } | undefined;
  let frames: { remove(): void } | undefined;
  let hangs: { remove(): void } | undefined;
  const native = nativeModule();
  if (native?.crashed) client.crashCheck = () => native.crashed!();
  // Older watchdogs save only frames. Keep their context across a process kill.
  const hangKey = 'duckpanel.hang.' + key;
  let retainHang = false;
  let active = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending = false;
  function refresh() {
    if (!active || !native) return;
    try {
      const context = {
        $environment: environment, $update_id: client.releaseFields.$update_id, $release: release, $app_version: appVersion, $session_id: client.currentSession(),
        $screen_name: client.currentScreen(), $groups: client.currentGroups(), $trail: capture.snapshot(),
      };
      // Count each crumb once, including the separator between entries.
      const trail = context.$trail;
      context.$trail = [];
      const budget = () => 12 * 1024 - byteLength(JSON.stringify(context));
      if (budget() < 0) context.$screen_name = undefined;
      // Even a caller-supplied version string can exceed the entire budget.
      if (budget() < 0) {
        if (byteLength(String(release)) >= byteLength(String(appVersion))) context.$release = undefined;
        else context.$app_version = undefined;
        if (budget() < 0) context.$release = context.$app_version = undefined;
      }
      if (budget() < 0) context.$update_id = undefined;
      if (budget() < 0) context.$groups = undefined;
      let remaining = budget();
      for (let i = trail.length - 1; i >= 0; i--) {
        remaining -= byteLength(JSON.stringify(trail[i])) + (context.$trail.length ? 1 : 0);
        if (remaining < 0) break;
        context.$trail.unshift(trail[i]!);
      }
      const json = JSON.stringify(context);
      native.setContext?.(json);
      if (options.hangs && native.savedHang && !retainHang) storage.set(hangKey, json);
    } catch { /* Optional crash capture must never interrupt the app. */ }
  }
  function changed() {
    if (!active || !native) return;
    if (timer !== undefined) { pending = true; return; }
    refresh();
    timer = setTimeout(() => {
      timer = undefined;
      if (pending) { pending = false; changed(); }
    }, 250);
  }
  return {
    changed, refresh,
    fatalSaved() {
      try { native?.markFatal?.(); } catch { /* The native record of this death is sent instead. */ }
    },
    start() {
      retainHang = false;
      let saved;
      try { saved = native?.savedHang?.(); } catch { /* No saved hang. */ }
      if (options.hangs) {
        try {
          hangs = native?.addListener('hang', event => {
            try {
              if (Number.isFinite(event.ms)) client.recordHang(event.ms);
              const hang = event.error ? hangReport(event.error, options.hangErrorMs) : undefined;
              if (hang) capture.reportNative(hang.fields, false);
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
      if (options.frustration) {
        try {
          taps = native?.addListener('tap', event => {
            if (active) client.recordClick({ ...event, dead: false });
          });
        } catch { /* Older modules have no tap observer. */ }
      }
      let hasRecord = false;
      try {
        for (const { id, fields, time } of native?.start(options) ?? []) {
          hasRecord = true;
          try {
            if (capture.reportNative(fields, true, time)) native?.clearRecord(id);
          } catch { /* Keep this record and continue recovery. */ }
        }
      } catch { /* JS capture stays active. */ }
      try {
        if (saved) {
          const hang = !hasRecord && options.hangs ? hangReport(saved, options.hangErrorMs) : undefined;
          let context = {};
          try { context = JSON.parse(storage.get(hangKey) ?? '{}'); } catch { /* Missing context. */ }
          retainHang = !!hang && !capture.reportNative({ ...context, ...hang.fields }, true, hang.time);
          if (!retainHang) native?.clearHang();
        }
      } catch { /* No saved hang. */ }
      active = true;
      refresh();
    },
    stop(optOut = false) {
      if (optOut) {
        try { storage.set(hangKey, '{}'); } catch { /* Storage unavailable. */ }
        try { native?.clearHang(); } catch { /* No watchdog. */ }
        try { native?.clearRecords?.(); } catch { /* No crash records. */ }
      }
      active = pending = false;
      clearTimeout(timer);
      timer = undefined;
      try { taps?.remove(); } catch { /* Continue cleanup. */ }
      taps = undefined;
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
