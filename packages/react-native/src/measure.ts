import { AppState } from 'react-native';
import { Client } from '../../web/src/client';

declare const __DEV__: boolean | undefined;

export class NativeClient extends Client {
  override recordRequest(...args: Parameters<Client['recordRequest']>) {
    if (AppState.currentState !== 'background') super.recordRequest(...args);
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
  let warm: number | undefined;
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
    frame = timer = screen = warm = undefined;
  }

  function requestFrame() {
    if (frame !== undefined) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      const start = warm;
      warm = undefined;
      if (AppState.currentState !== 'active') return;
      if (start !== undefined) safely(() => client.recordAppStart(performance.now() - start, 'warm'));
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
      if (client.measures('appStart')) {
        warm = performance.now();
        requestFrame();
      }
    }
  }));

  return () => {
    subscription.remove();
    clearInterval(heartbeat);
    client.onScreen = undefined;
    cancel();
  };
}
