// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Client } from '../src/client';
import { memoryStorage } from '../src/storage';

let client: Client;
const puts: { url: string; init: RequestInit; time: number }[] = [];
const wanted = (id: string) => ({ id, token: 'opaque' });
let answer: unknown;
let postStatus: number;
const upload = vi.fn(async () => new Response(null, { status: 201 }));
function queue(...ids: string[]) {
  client.sendError({}, ids.map(id => ({
    id, kind: 'log', body: new Uint8Array(17), type: 'text/plain',
    attempts: 0, dueAt: 0, capturedAt: Date.now(),
  })));
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('CompressionStream', undefined);
  postStatus = 200;
  answer = { attachments: [wanted('a')] };
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'POST') return new Response(JSON.stringify(answer), { status: postStatus });
    puts.push({ url, init, time: Date.now() });
    return upload();
  });
  client = new Client({ key: 'test', storage: memoryStorage(), maxQueuedEvents: 100, flushAt: 500 });
  queue('a', 'b');
});
afterEach(() => {
  client.destroy();
  puts.length = 0;
  upload.mockReset();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each([{}, { attachments: [wanted('foreign'), { id: 'a', token: '' }, { id: 'b', token: 'x\n' }] },
  { attachments: [wanted('a')], padding: 'é'.repeat(32768) }])('discards unwanted items %#', async value => {
  answer = value;
  await client.flush();
  expect(puts).toHaveLength(0);
  expect(client['held'].size).toBe(0);
});

it.each([409, 400])('uploads only the requested bytes even with ok false and finishes on %i', async status => {
  answer = { ok: false, attachments: [wanted('a')] };
  upload.mockResolvedValue(new Response(null, { status }));
  const [listed] = client['queue'][0]!.props.$attachments as { bytes: number }[];
  await client.flush();
  await vi.advanceTimersByTimeAsync(30000);
  expect(puts).toHaveLength(1);
  expect(puts[0]).toMatchObject({
    url: 'https://ingest.duckpanel.io/v1/attachments/a?key=test',
    init: { method: 'PUT', redirect: 'error', headers: { Authorization: 'Bearer opaque', 'Content-Type': 'text/plain' } },
  });
  expect((puts[0]!.init.body as Uint8Array).byteLength).toBe(listed!.bytes);
  expect(client['held'].size).toBe(0);
});

it.each([2, 5])('backs off until success or exhaustion after %i attempts', async count => {
  const failure = new Response(null, { status: 503 });
  if (count === 2) upload.mockResolvedValueOnce(failure);
  else upload.mockResolvedValue(failure);
  await client.flush();
  await vi.advanceTimersByTimeAsync(40000);
  expect(puts).toHaveLength(count);
  expect(puts[1]!.time - puts[0]!.time).toBeGreaterThanOrEqual(800);
  expect(client['held'].size).toBe(0);
});

it.each([true, false])('serializes uploads and respects opt-out=%s', async stop => {
  answer = { attachments: [wanted('a'), wanted('b')] };
  let finish!: (response: Response) => void;
  upload.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await client.flush();
  expect(puts).toHaveLength(1);
  if (stop) client.optOut();
  finish(new Response(null, { status: stop ? 503 : 201 }));
  await vi.advanceTimersByTimeAsync(3000);
  expect(puts).toHaveLength(stop ? 1 : 2);
  expect(client['held'].size).toBe(0);
});

it.each(['drop', 'evict', 'expire', 'retry'])('handles batch %s', async action => {
  if (action === 'expire') vi.setSystemTime(Date.now() + 86400000);
  else postStatus = action === 'drop' ? 400 : 503;
  await client.flush();
  if (postStatus === 503) expect(client['held'].size).toBe(2);
  if (action === 'evict') for (let i = 0; i < 100; i++) client.track('event');
  postStatus = 200;
  await vi.advanceTimersByTimeAsync(2000);
  expect(puts).toHaveLength(action === 'retry' ? 1 : 0);
  expect(client['held'].size).toBe(0);
});

it('ignores a requested id held for another batch', async () => {
  postStatus = 503;
  await client.flush();
  queue('c');
  postStatus = 200;
  await client.flush();
  expect(puts).toHaveLength(0);
  expect([...client['held'].keys()]).toEqual(['a', 'b']);
});

it('releases held items when a native beacon accepts the batch', async () => {
  const sendBeacon = vi.fn(() => true);
  vi.stubGlobal('navigator', { sendBeacon });
  client['onPageHide']();
  await vi.advanceTimersByTimeAsync(0);
  expect(sendBeacon).toHaveBeenCalledOnce();
  expect(client['held'].size).toBe(0);
  expect(puts).toHaveLength(0);
});
