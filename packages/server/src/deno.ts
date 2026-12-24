import { ServerClient as Core } from './index';
export * from './index';

type Signal = 'SIGTERM' | 'SIGINT';
declare const Deno: {
  version: { deno: string };
  pid: number;
  permissions: { querySync(desc: { name: 'run' }): { state: string } };
  addSignalListener(signal: Signal, fn: () => void): void;
  removeSignalListener(signal: Signal, fn: () => void): void;
  kill(pid: number, signal: Signal): void;
};

const clients = new Set<ServerClient>();
const listeners = new Map<Signal, () => void>();
function closeAll() {
  return Promise.all(Array.from(clients, client => client.shutdown()));
}

// Deno won't await async work started during unload itself.
function beforeUnload(event: Event) {
  event.preventDefault();
  void closeAll();
}

export class ServerClient extends Core {
  protected override get runtime() {
    return { name: 'deno' as const, version: typeof Deno === 'undefined' ? undefined : Deno.version.deno };
  }

  protected override attach(capture: boolean) {
    if (typeof Deno === 'undefined') return undefined;
    if (!clients.size) {
      addEventListener('beforeunload', beforeUnload);
      addEventListener('unload', closeAll);
      for (const signal of ['SIGTERM', 'SIGINT'] as const) {
        const listener = () => void closeAll().finally(() => Deno.kill(Deno.pid, signal));
        try {
          // Installing a listener without permission to re-raise would swallow termination.
          if (Deno.permissions.querySync({ name: 'run' }).state !== 'granted') continue;
          Deno.addSignalListener(signal, listener);
          listeners.set(signal, listener);
        } catch { /* Signal handling may be unavailable. */ }
      }
    }
    clients.add(this);
    const fatal = (event: ErrorEvent | PromiseRejectionEvent) => {
      // Another listener may cancel the event, so the report cannot be known to be fatal.
      this.captureFatal('reason' in event ? event.reason : event.error, false);
      void this.flush();
    };
    if (capture) {
      addEventListener('error', fatal);
      addEventListener('unhandledrejection', fatal);
    }
    return () => {
      removeEventListener('error', fatal);
      removeEventListener('unhandledrejection', fatal);
      clients.delete(this);
      if (!clients.size) {
        removeEventListener('beforeunload', beforeUnload);
        removeEventListener('unload', closeAll);
        for (const [signal, listener] of listeners) Deno.removeSignalListener(signal, listener);
        listeners.clear();
      }
    };
  }
}
