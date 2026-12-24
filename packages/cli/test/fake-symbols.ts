import { createServer, type IncomingHttpHeaders } from 'node:http';
import { createHash } from 'node:crypto';
import { createGunzip } from 'node:zlib';
import { once } from 'node:events';

interface State {
  state: string;
  reason?: string;
  resend?: boolean;
  debug_ids?: { debug_id: string; state: string }[];
}

export async function fakeSymbols(options: {
  token?: string;
  acceptResend?: boolean;
  noWorker?: boolean;
  tooMany?: number;
  states?: Record<string, State | State[]>;
  limit?: boolean;
  full?: boolean;
  throttlePut?: boolean;
  throttlePoll?: boolean;
} = {}) {
  const uploads = new Map<string, State | State[]>();
  const requests: { method?: string; url?: string; headers: IncomingHttpHeaders; bytes: number }[] = [];
  const server = createServer(async (req, res) => {
    const call = { method: req.method, url: req.url, headers: req.headers, bytes: 0 };
    requests.push(call);
    const { pathname, searchParams } = new URL(req.url!, url);
    const fingerprint = searchParams.get('fingerprint')!;
    const reply = (status: number, body: object) => {
      res.writeHead(status);
      res.end(JSON.stringify(body));
    };
    const stored = uploads.get(fingerprint);
    const held = Array.isArray(stored) ? stored[0] : stored;
    if (held && options.throttlePoll) {
      res.setHeader('Retry-After', '60');
      return reply(429, { error: 'too many symbol uploads' });
    }
    const record = { id: 1, fingerprint, debug_ids: [], reason: null };
    if (req.headers.authorization !== 'Bearer ' + options.token)
      return reply(401, { error: 'upload token required' });
    if (requests.length <= (options.tooMany ?? 0) || (options.throttlePut && req.method === 'PUT')) {
      options.throttlePut = false;
      res.setHeader('Retry-After', '0');
      return reply(429, { error: 'too many symbol uploads' });
    }
    if (req.method === 'GET' && pathname === '/v1/symbols/check') {
      if (Array.isArray(stored) && stored.length > 1) uploads.set(fingerprint, stored.slice(1));
      return held ? reply(200, { ...record, ...held }) : reply(404, { error: 'unknown fingerprint' });
    }
    if (req.method !== 'PUT' || pathname !== '/v1/symbols') return reply(400, { error: 'bad route' });
    if (options.noWorker) return reply(503, { error: 'symbol conversion is not set up on this server' });
    if (options.full) {
      res.setHeader('Retry-After', '600');
      return reply(503, { error: 'symbol spool is full' });
    }
    if (options.limit) return reply(409, { error: 'storage limit reached' });
    const hash = createHash('sha256');
    try {
      for await (const chunk of req.pipe(createGunzip())) {
        hash.update(chunk);
        call.bytes += chunk.length;
      }
    } catch {
      return reply(400, { error: 'bad gzip' });
    }
    if (hash.digest('hex') !== fingerprint) return reply(400, { error: 'fingerprint mismatch' });
    const state = (options.acceptResend ? undefined : held) ?? { state: 'waiting' };
    uploads.set(fingerprint, options.states?.[searchParams.get('name')!] ?? state);
    reply(held && !options.acceptResend ? 200 : 202, { ...record, ...state });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  return { url, requests, uploads, close: () => server.close() };
}
