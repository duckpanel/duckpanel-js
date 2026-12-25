import { crc32, gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { current } from '../src/current';
import { init } from '../src/index';
import { kvStore } from './mocks/expo-sqlite-kv-store';

const previous = vi.fn();
let handler: (error: Error, fatal: boolean) => void;
let reports: Record<string, unknown>[];
let upload: Uint8Array;

beforeEach(() => {
  kvStore.clear();
  previous.mockClear();
  handler = previous;
  vi.stubGlobal('ErrorUtils', {
    getGlobalHandler: () => handler,
    setGlobalHandler(next: typeof handler) { handler = next; },
  });
  vi.stubGlobal('CompressionStream', undefined);
  vi.stubGlobal('console', { ...console, log: vi.fn(), warn: vi.fn() });
  reports = [];
  vi.stubGlobal('fetch', async (_url: string, request: RequestInit) => {
    if (request.method === 'PUT') {
      upload = request.body as Uint8Array;
      return new Response(null, { status: 201 });
    }
    const attachments = [];
    for (const event of JSON.parse(String(request.body)).events) {
      if (event.event !== '$error') continue;
      reports.push(event.props);
      for (const { id } of event.props.$attachments ?? []) attachments.push({ id, token: 'test' });
    }
    return Response.json({ attachments });
  });
});

afterEach(() => {
  current.client?.destroy();
  vi.unstubAllGlobals();
});

it('uploads console lines for an unhandled non-fatal error without CompressionStream', async () => {
  console.log('before');
  const client = init({ key: 'test', attachLogs: true });
  client.optOut();
  console.log('private');
  client.optIn();
  console.log('step', 1);
  console.warn('café');
  handler(new Error('failure'), false);
  await client.flush();
  expect(reports[0]).toMatchObject({ $handled: false, $fatal: false, $attachments: [{ kind: 'log' }] });
  await vi.waitFor(() => expect(upload).toBeDefined());
  const body = Buffer.from(upload);
  expect(reports[0]!.$attachments).toMatchObject([{ bytes: body.length }]);
  const plain = gunzipSync(body);
  expect(body.readUInt32LE(body.length - 8)).toBe(crc32(plain));
  expect(body.readUInt32LE(body.length - 4)).toBe(plain.length);
  expect(plain.toString().split('\n')).toEqual([
    expect.stringMatching(/^\S+\.\d{3}Z log step 1$/),
    expect.stringMatching(/^\S+\.\d{3}Z warn café$/),
  ]);
});

it('chains fatal errors to the previous handler without listing a log', async () => {
  const client = init({ key: 'test', attachLogs: true });
  console.log('step');
  const error = new Error('fatal');
  handler(error, true);
  expect(previous).toHaveBeenCalledWith(error, true);
  await client.flush();
  // Nothing is sent from a crashing process: the report goes at the next launch.
  expect(reports).toHaveLength(0);
  client.destroy();
  await init({ key: 'test' }).flush();
  expect(reports[0]).toMatchObject({ $fatal: true });
  expect(reports[0]).not.toHaveProperty('$attachments');
});

it('warns once and lists nothing when screenshots are requested', async () => {
  const client = init({ key: 'test', attachScreenshot: true });
  handler(new Error('first'), false);
  handler(new Error('second'), false);
  await client.flush();
  expect(console.warn).toHaveBeenCalledExactlyOnceWith(
    'duckpanel: screenshots need the native module, which this version does not include',
  );
  expect(reports).toHaveLength(2);
  for (const report of reports) expect(report).not.toHaveProperty('$attachments');
});

it('preserves LogBox wrappers installed before and after init', () => {
  const before = vi.fn(() => 42);
  console.warn = before;
  const client = init({ key: 'test', attachLogs: true });
  const wrapped = console.warn;
  expect(wrapped).not.toBe(before);
  const after = vi.fn((...args: unknown[]) => wrapped.apply(console, args));
  console.warn = after;
  expect(console.warn('step', 1)).toBe(42);
  expect(before).toHaveBeenCalledWith('step', 1);
  expect(before.mock.contexts[0]).toBe(console);
  client.destroy();
  expect(console.warn).toBe(after);
  expect(console.warn('step', 2)).toBe(42);
  expect(before).toHaveBeenCalledWith('step', 2);
});
