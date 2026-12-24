import { AppState } from 'react-native';
import { Client } from '../../web/src/client';

export class NativeClient extends Client {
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
        client.background();
      }
    } else if (background) {
      background = false;
      if (client.measures('appStart')) {
        warm = performance.now();
        requestFrame();
      }
    }
  }));

  return () => {
    subscription.remove();
    client.onScreen = undefined;
    cancel();
  };
}
