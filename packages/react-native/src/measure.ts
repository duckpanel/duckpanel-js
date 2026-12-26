import { frustrationTarget, type Click } from '../../internal/frustration';
import { AppState } from 'react-native';
import { clamp } from '../../internal/wire';
import { Client } from '../../web/src/client';

declare const __DEV__: boolean | undefined;

export class NativeClient extends Client {
  private readonly captureNativeErrors: boolean;
  private readonly hangErrorMs: number;
  private readonly taps: boolean;
  private readonly screenshots: boolean;

  constructor(opts: ConstructorParameters<typeof Client>[0] & { hangErrorMs?: number }) {
    super(opts);
    this.captureNativeErrors = opts.captureErrors !== false;
    this.taps = opts.frustration !== false;
    this.screenshots = opts.attachScreenshot === true;
    const fallback = Math.max(2000, this.hangThresholdMs);
    const { hangErrorMs = fallback } = opts;
    if (!Number.isFinite(hangErrorMs)) {
      console.warn(`duckpanel: hangErrorMs must be a finite number, using ${fallback}`);
      this.hangErrorMs = fallback;
    } else {
      this.hangErrorMs = clamp('hangErrorMs', hangErrorMs, this.hangThresholdMs, Infinity);
    }
  }

  /** Asks native whether an uncaught crash has started in this process. Set by the native hooks. */
  crashCheck?: () => boolean;

  /** Set when a JS fatal starts, before its report is built. */
  fatalStarted = false;

  currentSession() { return this.sessionId; }

  /** Once an uncaught crash has started, the process builds and sends nothing more. */
  crashed(): boolean {
    if (this.fatalStarted) return true;
    try { return this.crashCheck?.() === true; } catch { return false; }
  }

  flush(): Promise<void> {
    return this.crashed() ? Promise.resolve() : super.flush();
  }

  recordTap(point: Omit<Click, 'target' | 'dead'>, target: Parameters<typeof frustrationTarget>[0]): void {
    this.recordClick({ ...point, dead: false, target: frustrationTarget(target) });
  }

  nativeOptions() {
    return {
      captureErrors: this.captureNativeErrors,
      appStart: this.measures('appStart'),
      frames: this.measures('frames'),
      hangs: this.measures('hangs'),
      hangThresholdMs: this.hangThresholdMs,
      hangErrorMs: this.hangErrorMs,
      sampled: this.sampled,
      frustration: this.taps,
      // Android follows what is drawn from now on, so a screenshot can prove its masking.
      screenshots: this.screenshots,
    };
  }

  background() {
    this.endSummary();
    void this.flush().catch(() => {});
  }
}

function safely(run: () => void) {
  try { run(); } catch { /* Measurement must never interrupt the app. */ }
}

export function startMeasuring(client: NativeClient) {
  let background = AppState.currentState === 'background';
  let screen: number | undefined;
  let frame: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  let heartbeat: ReturnType<typeof setInterval> | undefined;

  function startHeartbeat(resuming: boolean) {
    if (!client.measures('hangs')) return;
    let previous = resuming ? undefined : performance.now();
    heartbeat = setInterval(() => safely(() => {
      const now = performance.now();
      const late = previous === undefined ? 0 : now - previous - 100;
      previous = now;
      if (late < 250) return;
      const globals = globalThis as { __DEBUGGER_SESSION_OBSERVER__?: { hasActiveSession: boolean } };
      if (typeof __DEV__ !== 'undefined' && __DEV__ &&
          globals.__DEBUGGER_SESSION_OBSERVER__?.hasActiveSession === true) return;
      client.recordHang(late);
    }), 100);
  }

  if (!background) startHeartbeat(false);

  function cancel() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    clearTimeout(timer);
    frame = timer = screen = undefined;
  }

  function requestFrame() {
    if (frame !== undefined) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      if (AppState.currentState !== 'active') return;
      if (screen === undefined) return;
      const named = screen;
      screen = undefined;
      timer = setTimeout(() => safely(() => {
        if (AppState.currentState === 'active') client.recordScreenLoad(performance.now() - named);
      }), 0);
    });
  }

  if (client.measures('screenLoad')) {
    client.onScreen = () => {
      if (AppState.currentState !== 'active') return;
      clearTimeout(timer);
      screen = performance.now();
      requestFrame();
    };
  }

  const subscription = AppState.addEventListener('change', state => safely(() => {
    if (state !== 'active') {
      cancel();
      if (state === 'background') {
        background = true;
        clearInterval(heartbeat);
        heartbeat = undefined;
        client.background();
      }
    } else if (background) {
      background = false;
      startHeartbeat(true);
    }
  }));

  return () => {
    subscription.remove();
    clearInterval(heartbeat);
    client.onScreen = undefined;
    cancel();
  };
}
