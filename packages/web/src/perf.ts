import type { Client } from './client';

export function startMeasuring(client: Client): () => void {
  if (typeof globalThis.performance?.now !== 'function') return () => {};
  const observers: PerformanceObserver[] = [];
  function observe(type: string, record: (entry: PerformanceEntry & {
    interactionId?: number; hadRecentInput?: boolean; value?: number; responseStart?: number;
  }) => void) {
    try {
      if (typeof PerformanceObserver === 'undefined' || !PerformanceObserver.supportedEntryTypes?.includes(type)) return;
      const observer = new PerformanceObserver(list => {
        try {
          for (const entry of list.getEntries()) record(entry);
        } catch { /* Recording must not interrupt the page. */ }
      });
      observers.push(observer);
      observer.observe({ type, buffered: true, ...(type === 'event' && { durationThreshold: 16 }) });
    } catch { /* Some browsers support only a subset of the options. */ }
  }
  if (client.measures('hangs')) observe('longtask', entry => client.recordHang(entry.duration));
  if (client.measures('webVitals')) {
    let inp = 0, cls = 0, sum = 0, start = 0, last = 0;
    observe('paint', entry => {
      if (entry.name === 'first-contentful-paint') client.recordVitals({ fcp: entry.startTime });
    });
    observe('largest-contentful-paint', entry => client.recordVitals({ lcp: entry.startTime }));
    observe('navigation', entry => client.recordVitals({ ttfb: entry.responseStart! }));
    observe('layout-shift', entry => {
      if (entry.hadRecentInput) return;
      const time = entry.startTime;
      if (!sum || time - last >= 1000 || time - start >= 5000) {
        start = time;
        sum = 0;
      }
      last = time;
      sum += entry.value!;
      cls = Math.max(cls, sum);
      client.recordVitals({ cls });
    });
    function interaction(entry: PerformanceEntry) {
      inp = Math.max(inp, entry.duration);
      client.recordVitals({ inp });
    }
    observe('first-input', interaction);
    observe('event', entry => {
      if (entry.interactionId! > 0) interaction(entry);
    });
  }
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
    for (const observer of observers) observer.disconnect();
  };
}

export function measureXHR(client: Client, skip?: (xhr: XMLHttpRequest) => boolean) {

  const proto = XMLHttpRequest.prototype;
  const { open, send } = proto;
  const requests = new WeakMap<XMLHttpRequest, { method: string; url: string; start: number }>();

  function onOpen(this: XMLHttpRequest, method: string, url: string | URL) {
    const result = Reflect.apply(open, this, arguments);
    requests.delete(this);
    try {
      if (skip?.(this)) return result;
      requests.set(this, { method, url: new URL(url, globalThis.location?.href).href, start: 0 });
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
