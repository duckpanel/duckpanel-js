import type { Client } from './client';

export function startMeasuring(client: Client): () => void {
  if (!client.measures('network') || typeof XMLHttpRequest === 'undefined' ||
      typeof globalThis.performance?.now !== 'function') return () => {};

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
