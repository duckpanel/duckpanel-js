import { contextBridge, ipcRenderer } from 'electron';
import { routeName } from '../../internal/route';
import { channel, methods } from './bridge';

export function exposeDuckpanel() {
  let warned = false;
  async function invoke(method: string, ...args: unknown[]) {
    try {
      if (method === 'captureError') {
        const error = args[0] as Partial<Error> | null;
        args[0] = {
          name: error?.name ?? 'Error',
          message: error?.message ?? String(error),
          stack: error?.stack,
        };
      }
      return await ipcRenderer.invoke(channel, { method, args });
    } catch {
      if (!warned) console.warn('duckpanel: a value could not be sent to the main process');
      warned = true;
    }
  }

  async function observeStart() {
    try {
      const kinds = await ipcRenderer.invoke(channel, { method: 'measuring', args: [] });
      if (!kinds?.appStart || typeof PerformanceObserver === 'undefined') return;
      let sent = false;
      const observer = new PerformanceObserver(list => {
        const entry = list.getEntries()[0];
        if (!entry || sent) return;
        sent = true;
        observer.disconnect();
        void invoke('appStarted', performance.timeOrigin + entry.startTime);
      });
      observer.observe({ type: 'paint', buffered: true });
    } catch {
      // Main may not be initialized, or paint observation may be unavailable.
    }
  }
  void observeStart();

  const api = Object.fromEntries(methods.map(method => [method, (...args: unknown[]) => {
    const result = invoke(method, ...args);
    if (method === 'hasOptedOut' || method === 'flush') return result;
  }]));
  contextBridge.exposeInMainWorld('duckpanel', { ...api, routeName });
  // With context isolation, uncaught page errors don't reach the preload world.
  if (contextBridge.executeInMainWorld) {
    contextBridge.executeInMainWorld({
      func: () => {
        const duckpanel = Reflect.get(window, 'duckpanel');
        window.addEventListener('error', event => duckpanel.captureError(event.error ?? event.message));
        window.addEventListener('unhandledrejection', event => duckpanel.captureError(event.reason));
      },
    });
    return;
  }
  window.addEventListener('error', event => invoke('captureError', event.error ?? event.message));
  window.addEventListener('unhandledrejection', event => invoke('captureError', event.reason));
}
