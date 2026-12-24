import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import type { ClientRequest } from 'node:http';
import type { Client } from '../../web/src/client';

type Request = ClientRequest | { origin: string; path: string; method: string };
type Message = { request: Request; response?: { statusCode: number }; error?: { port?: number } };

export function measureMainNetwork(client: Client) {
  const starts = new WeakMap<Request, number>();
  function start(message: unknown) {
    try { starts.set((message as Message).request, performance.now()); } catch { /* Ignore malformed messages. */ }
  }
  function finish(message: unknown) {
    try {
      const { request, response, error } = message as Message;
      const now = performance.now();
      const began = starts.get(request);
      starts.delete(request);
      // A refused HTTP connection can emit an error before request.start.
      // Undici can also emit an error after headers, which already counted the call.
      if (began === undefined && ('origin' in request || !error)) return;
      let origin;
      if ('origin' in request) {
        origin = request.origin;
      } else {
        const host = request.host.includes(':') ? `[${request.host}]` : request.host;
        const port = request.socket?.remotePort ?? error?.port;
        origin = request.protocol + '//' + host + (port ? ':' + port : '');
        origin = new URL(origin).origin;
      }
      client.recordRequest(origin + request.path, request.method, now - (began ?? now), response?.statusCode);
    } catch { /* Diagnostics subscribers must never throw into the application. */ }
  }
  const hooks = [
    ['undici:request:create', start],
    ['undici:request:headers', finish],
    ['undici:request:error', finish],
    ['http.client.request.start', start],
    ['http.client.response.finish', finish],
    ['http.client.request.error', finish],
  ] as const;
  for (const [name, hook] of hooks) subscribe(name, hook);
  return () => {
    for (const [name, hook] of hooks) unsubscribe(name, hook);
  };
}
