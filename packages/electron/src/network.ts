import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import type { ClientRequest } from 'node:http';
import type { Client } from '../../web/src/client';

type Request = ClientRequest | { origin: string; path: string; method: string };
type Message = { request: Request; response?: { statusCode: number } };

export function measureMainNetwork(client: Client) {
  const starts = new WeakMap<Request, number>();
  function start(message: unknown) {
    try {
      const { request } = message as Message;
      if (!starts.has(request)) starts.set(request, performance.now());
    } catch { /* Ignore malformed messages. */ }
  }
  function finish(message: unknown) {
    try {
      const { request, response } = message as Message;
      const now = performance.now();
      const began = starts.get(request);
      if (began === undefined) return;
      starts.delete(request);
      let url = request.path;
      if (!/^https?:\/\//i.test(url)) {
        const origin = 'origin' in request ? request.origin : request.protocol + '//' + request.getHeader('host');
        url = origin + url;
      }
      client.recordRequest(url, request.method, now - began, response?.statusCode);
    } catch { /* Diagnostics subscribers must never throw into the application. */ }
  }
  const hooks = [
    ['undici:request:create', start],
    ['undici:request:headers', finish],
    ['undici:request:error', finish],
    ['http.client.request.created', start],
    ['http.client.request.start', start],
    ['http.client.response.finish', finish],
    ['http.client.request.error', finish],
  ] as const;
  for (const [name, hook] of hooks) subscribe(name, hook);
  return () => {
    for (const [name, hook] of hooks) unsubscribe(name, hook);
  };
}
