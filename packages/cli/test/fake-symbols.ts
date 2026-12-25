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
  spoolFull?: number;
  busyPoll?: boolean;
  onBusyPoll?: () => void;
  busyRetryAfter?: number;
  throttlePut?: boolean;
  throttlePoll?: boolean;
} = {}) {
  const uploads = new Map<string, State | State[]>();
  const requests: { method?: string; url?: string; headers: IncomingHttpHeaders; bytes: number }[] = [];
  let puts = 0;
  const server = createServer(async (req, res) => {
    const call = { method: req.method, url: req.url, headers: req.headers, bytes: 0 };
    requests.push(call);
    const { pathname, searchParams } = new URL(req.url!, url);
    const sha = searchParams.get('fingerprint')!;
    const reply = (status: number, body: object) => {
      res.writeHead(status);
      res.end(JSON.stringify(body));
    };
    const id = searchParams.get('debug_id');
    if (id !== null && !/^[a-f0-9]+(-[a-f0-9]+)*$/i.test(id))
      return reply(400, { error: 'debug_id is not a debug id' });
    const fingerprint = id ? sha + '-' + id : sha;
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
    if ((held && options.busyPoll && req.method === 'GET') ||
        (req.method === 'PUT' && ++puts <= (options.spoolFull ?? 0))) {
      if (req.method === 'GET') options.onBusyPoll?.();
      res.setHeader('Retry-After', String(options.busyRetryAfter ?? 600));
      return reply(503, { error: 'symbol spool is full' });
    }
    if (req.method === 'GET' && pathname === '/v1/symbols/check') {
      if (Array.isArray(stored) && stored.length > 1) uploads.set(fingerprint, stored.slice(1));
      return held ? reply(200, { ...record, ...held }) : reply(404, { error: 'unknown fingerprint' });
    }
    if (req.method !== 'PUT' || pathname !== '/v1/symbols') return reply(400, { error: 'bad route' });
    if (options.noWorker) return reply(503, { error: 'symbol conversion is not set up on this server' });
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
    if (hash.digest('hex') !== sha) return reply(400, { error: 'fingerprint mismatch' });
    const state = (options.acceptResend ? undefined : held) ?? { state: 'waiting' };
    uploads.set(fingerprint, options.states?.[searchParams.get('name')!] ?? state);
    reply(held && !options.acceptResend ? 200 : 202, { ...record, ...state });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  return { url, requests, uploads, close: () => server.close() };
}

export function elf(section: string, wide = true, little = true, id = '', type = 3) {
  const stride = wide ? 64 : 40;
  const names = Buffer.from('\0.shstrtab\0' + section + '\0');
  const count = id ? 4 : 3;
  const start = 64 + count * stride;
  const note = start + names.length;
  const bytes = Buffer.alloc(note + (id ? 16 + id.length / 2 : 0));
  bytes.set([127, 69, 76, 70, wide ? 2 : 1, little ? 1 : 2]);
  const view = new DataView(bytes.buffer);
  function word(at: number, value: number) {
    if (wide) view.setBigUint64(at, BigInt(value), little);
    else view.setUint32(at, value, little);
  }
  view.setUint16(16, type, little);
  word(wide ? 40 : 32, 64);
  view.setUint16(wide ? 58 : 46, stride, little);
  view.setUint16(wide ? 60 : 48, count, little);
  view.setUint16(wide ? 62 : 50, 1, little);
  view.setUint32(64 + stride, 1, little);
  word(64 + stride + (wide ? 24 : 16), start);
  word(64 + stride + (wide ? 32 : 20), names.length);
  view.setUint32(64 + 2 * stride, 11, little);
  bytes.set(names, start);
  if (id) {
    const entry = 64 + 3 * stride;
    view.setUint32(entry + 4, 7, little);
    word(entry + (wide ? 24 : 16), note);
    word(entry + (wide ? 32 : 20), bytes.length - note);
    view.setUint32(note, 4, little);
    view.setUint32(note + 4, id.length / 2, little);
    view.setUint32(note + 8, 3, little);
    bytes.write('GNU', note + 12);
    bytes.write(id, note + 16, 'hex');
  }
  return bytes;
}

export function mach(id: string) {
  const data = Buffer.alloc(56);
  data.writeUInt32LE(0xfeedfacf);
  data.writeUInt32LE(1, 16);
  data.writeUInt32LE(24, 20);
  data.writeUInt32LE(0x1b, 32);
  data.writeUInt32LE(24, 36);
  data.write(id.replaceAll('-', ''), 40, 'hex');
  return data;
}

export function fatMach(a: string, b: string, wide = false) {
  const stride = wide ? 32 : 20;
  const header = Buffer.alloc(8 + 2 * stride);
  header.writeUInt32BE(wide ? 0xcafebabf : 0xcafebabe);
  header.writeUInt32BE(2, 4);
  const slices = [mach(a), mach(b)];
  let offset = header.length;
  slices.forEach((slice, i) => {
    const at = 16 + i * stride;
    header.writeUInt32BE(offset, at + (wide ? 4 : 0));
    header.writeUInt32BE(slice.length, at + (wide ? 12 : 4));
    offset += slice.length;
  });
  return Buffer.concat([header, ...slices]);
}
