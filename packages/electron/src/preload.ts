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
