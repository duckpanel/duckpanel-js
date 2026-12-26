import { contextBridge, ipcRenderer } from 'electron';
import { locationPath, routeName } from '../../internal/route';
import { watchClicks } from '../../web/src/clicks';
import { startMeasuring } from '../../web/src/perf';
import type { Client } from '../../web/src/client';
import { captureUnhandled, channel, methods, vitalsChannel } from './bridge';

export function exposeDuckpanel() {
  let warned = false;
  async function invoke(method: string, ...args: unknown[]) {
    try {
      if (method === 'captureError' || method === captureUnhandled) {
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

  let proxy: Pick<Client, 'measures' | 'recordHang' | 'recordScreenLoad' | 'recordVitals' | 'onScreen'>;
  async function observeStart() {
    try {
      const kinds = await ipcRenderer.invoke(channel, { method: 'measuring', args: [] });
      if (!kinds) return;
      if (kinds.frustration) {
        const stop = watchClicks({
          recordClick: click => void invoke('click', click),
          recordActivity: () => void invoke('activity'),
        });
        window.addEventListener('pagehide', event => {
          if (!event.persisted) stop();
        });
      }
      if (kinds.webVitals || kinds.hangs || kinds.screenLoad) {
        let page: string | undefined;
        const values = {};
        proxy = {
          measures: kind => kind !== 'network' && kinds[kind],
          recordHang: ms => void invoke('recordHang', ms),
          recordScreenLoad: ms => void invoke('recordScreenLoad', ms),
          recordVitals(update) {
            page ??= [...routeName(locationPath(location))].slice(0, 200).join('');
            Object.assign(values, update);
          },
        };
        const stop = startMeasuring(proxy as Client);
        let sent = false;
        function sendVitals() {
          if (sent || !page) return;
          sent = true;
          try {
            document.removeEventListener('visibilitychange', visibility);
            ipcRenderer.send(vitalsChannel, { page, values });
          } catch { /* The renderer may already be closing. */ }
        }
        function visibility() {
          if (document.visibilityState === 'hidden') sendVitals();
        }
        window.addEventListener('pagehide', event => {
          if (kinds.webVitals) sendVitals();
          if (event.persisted) return;
          try { stop(); } catch { /* Measurement is optional. */ }
        });
        if (kinds.webVitals && typeof document !== 'undefined') {
          document.addEventListener('visibilitychange', visibility);
        }
      }
      if (!kinds.appStart || typeof PerformanceObserver === 'undefined') return;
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
  const ready = observeStart();
  function measureScreen() {
    try { proxy?.onScreen?.(); } catch { /* Still forward the screen. */ }
  }

  const api = Object.fromEntries(methods.map(method => [method, (...args: unknown[]) => {
    if (method === 'screen' && typeof args[0] === 'string' && args[0]) {
      if (proxy) measureScreen();
      else void ready.then(measureScreen);
    }
    const result = invoke(method, ...args);
    if (method === 'hasOptedOut' || method === 'flush') return result;
  }]));
  contextBridge.exposeInMainWorld('duckpanel', {
    ...api, routeName,
    measuring: () => invoke('measuring'),
    recordRequest: (...args: Parameters<Client['recordRequest']>) => void invoke('recordRequest', ...args),
  });
  const unhandled = (error: unknown) => void invoke(captureUnhandled, error);
  function listen(report: (error: unknown) => void) {
    window.addEventListener('error', event => report(event.error ?? event.message));
    window.addEventListener('unhandledrejection', event => report(event.reason));
  }
  // With context isolation, uncaught page errors don't reach the preload world.
  if (contextBridge.executeInMainWorld) {
    contextBridge.executeInMainWorld({ func: listen, args: [unhandled] });
  } else {
    listen(unhandled);
  }
}
