import type { Client } from './client';

export function startMeasuring(client: Client): () => void {
  if (typeof globalThis.performance?.now !== 'function') return () => {};
  const stopXHR = client.measures('network') && typeof XMLHttpRequest !== 'undefined'
    ? measureXHR(client) : undefined;

  function onScreen() {
    if (document.visibilityState === 'hidden') return;
    const start = performance.now();
    requestAnimationFrame(() => {
      if (client.onScreen !== onScreen) return;
      setTimeout(() => {
        try {
          if (client.onScreen === onScreen) client.recordScreenLoad(performance.now() - start);
        } catch { /* Recording must not interrupt the page. */ }
      }, 0);
    });
  }

  if (client.measures('screenLoad') && typeof requestAnimationFrame === 'function') {
    client.onScreen = onScreen;
  }
  return () => {
    if (client.onScreen === onScreen) client.onScreen = undefined;
    stopXHR?.();
  };
}

function measureXHR(client: Client) {

  const proto = XMLHttpRequest.prototype;
  const { open, send } = proto;
  const requests = new WeakMap<XMLHttpRequest, { method: string; url: string; start: number }>();

  function onOpen(this: XMLHttpRequest, method: string, url: string | URL) {
    const result = Reflect.apply(open, this, arguments);
    requests.delete(this);
    try {
      requests.set(this, { method, url: new URL(url, location.href).href, start: 0 });
    } catch {
      // An unnameable request still goes through.
    }
    return result;
  }

  function onSend(this: XMLHttpRequest, ...args: Parameters<typeof send>) {
    const request = requests.get(this);
    if (!request) return send.apply(this, args);
    const finish = () => {
      try {
        if (requests.get(this) === request) {
          client.recordRequest(request.url, request.method, performance.now() - request.start, this.status || undefined);
        }
      } catch {
        // Recording must never interrupt the page's listeners.
      }
    };
    try {
      request.start = performance.now();
      this.addEventListener('loadend', finish, { once: true });
    } catch {
      // Measurement is optional.
    }
    try {
      return send.apply(this, args);
    } catch (error) {
      this.removeEventListener('loadend', finish);
      throw error;
    }
  }

  proto.open = onOpen;
  proto.send = onSend;
  return () => {
    if (proto.open === onOpen) proto.open = open;
    if (proto.send === onSend) proto.send = send;
  };
}
