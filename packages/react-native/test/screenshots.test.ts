import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { current } from '../src/current';
import { init } from '../src/index';
import { kvStore } from './mocks/expo-sqlite-kv-store';
import { installModules, restoreModules } from './mocks/modules';

const WARNING = 'duckpanel: screenshots need the native module, which this version does not include';
const options = { key: 'test', performance: { hangs: true, frames: false } };

let handler: (error: Error, fatal: boolean) => void;
let reports: Record<string, unknown>[];
let uploads: { type: string | null; body: Uint8Array }[];

function install(native: object | null) {
  installModules({ 'expo-modules-core': { requireOptionalNativeModule: () => native } });
}

function nativeWith(screenshot: (mask: boolean) => unknown) {
  return { start: vi.fn(() => []), stop: vi.fn(), clearHang: vi.fn(), clearRecord: vi.fn(), screenshot: vi.fn(screenshot),
    addListener: vi.fn(() => ({ remove() {} })) };
}

const jpeg = (size: number, fill = 1) => new Uint8Array(size).fill(fill);

beforeEach(() => {
  kvStore.clear();
  handler = () => {};
  vi.stubGlobal('ErrorUtils', {
    getGlobalHandler: () => handler,
    setGlobalHandler(next: typeof handler) { handler = next; },
  });
  vi.stubGlobal('CompressionStream', undefined);
  vi.stubGlobal('console', { ...console, log: vi.fn(), warn: vi.fn() });
  reports = [];
  uploads = [];
  vi.stubGlobal('fetch', async (_url: string, request: RequestInit) => {
    if (request.method === 'PUT') {
      uploads.push({ type: new Headers(request.headers).get('content-type'), body: request.body as Uint8Array });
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
  restoreModules();
  vi.unstubAllGlobals();
});

it('attaches the native screenshot, masked by default, without the missing-module warning', async () => {
  const native = nativeWith(() => Promise.resolve([jpeg(100)]));
  install(native);
  const client = init({ ...options, attachScreenshot: true });
  handler(new Error('failure'), false);
  await vi.waitFor(() => expect(reports).toHaveLength(1));
  expect(native.screenshot).toHaveBeenCalledExactlyOnceWith(true);
  expect(reports[0]).toMatchObject({ $handled: false, $attachments: [{ kind: 'screenshot', bytes: 100 }] });
  await vi.waitFor(() => expect(uploads).toHaveLength(1));
  expect(uploads[0]).toEqual({ type: 'image/jpeg', body: jpeg(100) });
  expect(console.warn).not.toHaveBeenCalledWith(WARNING);
  await client.flush();
});

it('forwards mask: false', async () => {
  const native = nativeWith(() => Promise.resolve([jpeg(10)]));
  install(native);
  init({ ...options, attachScreenshot: true, mask: false });
  handler(new Error('failure'), false);
  await vi.waitFor(() => expect(reports).toHaveLength(1));
  expect(native.screenshot).toHaveBeenCalledExactlyOnceWith(false);
});

it.each([
  ['not set', {}],
  ['false', { attachScreenshot: false }],
  ['not exactly true', { attachScreenshot: 'yes' as unknown as boolean }],
])('takes no screenshot when attachScreenshot is %s', async (_, extra) => {
  const native = nativeWith(() => Promise.resolve([jpeg(10)]));
  install(native);
  init({ ...options, ...extra });
  handler(new Error('failure'), false);
  await vi.waitFor(() => expect(reports).toHaveLength(1));
  expect(native.screenshot).not.toHaveBeenCalled();
  expect(reports[0]).not.toHaveProperty('$attachments');
  expect(console.warn).not.toHaveBeenCalledWith(WARNING);
});

it.each([
  ['null (masking not proven)', () => Promise.resolve(null)],
  ['an empty list', () => Promise.resolve([])],
  ['not bytes', () => Promise.resolve(['abc'])],
  ['a rejection', () => Promise.reject(new Error('native failure'))],
  ['a throw', () => { throw new Error('native failure'); }],
])('sends the report without a screenshot when native gives %s', async (_, screenshot) => {
  const native = nativeWith(screenshot);
  install(native);
  init({ ...options, attachScreenshot: true });
  handler(new Error('failure'), false);
  await vi.waitFor(() => expect(reports).toHaveLength(1));
  expect(native.screenshot).toHaveBeenCalledOnce();
  expect(reports[0]).toMatchObject({ $error_message: 'failure' });
  expect(reports[0]).not.toHaveProperty('$attachments');
  expect(uploads).toHaveLength(0);
});

it('uses the lower-quality encoding native made when the first is above 300 KiB', async () => {
  install(nativeWith(() => Promise.resolve([jpeg(307201), jpeg(2000, 2)])));
  init({ ...options, attachScreenshot: true });
  handler(new Error('failure'), false);
  await vi.waitFor(() => expect(uploads).toHaveLength(1));
  expect(reports[0]).toMatchObject({ $attachments: [{ kind: 'screenshot', bytes: 2000 }] });
  expect(uploads[0]!.body).toEqual(jpeg(2000, 2));
});

it('drops a screenshot above 300 KiB that has no smaller encoding', async () => {
  install(nativeWith(() => Promise.resolve([jpeg(307201)])));
  init({ ...options, attachScreenshot: true });
  handler(new Error('failure'), false);
  await vi.waitFor(() => expect(reports).toHaveLength(1));
  expect(reports[0]).not.toHaveProperty('$attachments');
});

it.each([
  ['true', { attachScreenshot: true }, true],
  ['not set', {}, false],
  ['not exactly true', { attachScreenshot: 'yes' as unknown as boolean }, false],
])('tells native to get ready for screenshots only when attachScreenshot is %s', (_, extra, ready) => {
  const native = nativeWith(() => Promise.resolve([jpeg(10)]));
  install(native);
  const client = init({ ...options, ...extra });
  expect(native.start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ screenshots: ready }));
  // Stopping (opt-out, destroy) releases what native holds for screenshots, and opting in again restores it.
  client.optOut();
  expect(native.stop).toHaveBeenCalledOnce();
  client.optIn();
  expect(native.start).toHaveBeenLastCalledWith(expect.objectContaining({ screenshots: ready }));
  client.destroy();
  expect(native.stop).toHaveBeenCalledTimes(2);
});

it('warns once when the native module has no screenshot function', async () => {
  const native = nativeWith(() => null) as Record<string, unknown>;
  delete native.screenshot;
  install(native);
  init({ ...options, attachScreenshot: true });
  handler(new Error('first'), false);
  handler(new Error('second'), false);
  await vi.waitFor(() => expect(reports).toHaveLength(2));
  expect(console.warn).toHaveBeenCalledExactlyOnceWith(WARNING);
  for (const report of reports) expect(report).not.toHaveProperty('$attachments');
});

it('warns once and registers nothing when the native module is absent', async () => {
  install(null);
  const client = init({ ...options, attachScreenshot: true });
  handler(new Error('first'), false);
  handler(new Error('second'), false);
  await client.flush();
  expect(console.warn).toHaveBeenCalledExactlyOnceWith(WARNING);
  expect(reports).toHaveLength(2);
  for (const report of reports) expect(report).not.toHaveProperty('$attachments');
});

it.each([
  { $error_type: 'Hang', $mechanism: 'hang' },
  { $error_type: 'EXCESSIVE_RESOURCE_USAGE', $mechanism: 'exit' },
  { $error_type: 'OutOfMemory', $mechanism: 'oom', $probable: true },
])('takes no screenshot for a recovered $mechanism report', async fields => {
  const native = nativeWith(() => Promise.resolve([jpeg(10)]));
  if (fields.$mechanism === 'hang') {
    install({ ...native, savedHang: () => JSON.stringify({ $frames: [{ addr: '0x1' }] }) });
  } else {
    install({ ...native, start: () => [{ id: 'r1', fields: { ...fields, $error_message: '', $fatal: true } }] });
  }
  await init({ ...options, attachScreenshot: true, attachOn: 'all' }).flush();
  await vi.waitFor(() => expect(reports).toHaveLength(1));
  expect(reports[0]).toMatchObject(fields);
  expect(reports[0]).not.toHaveProperty('$attachments');
  expect(native.screenshot).not.toHaveBeenCalled();
});

it('takes no screenshot for a JS fatal, a native crash record or a hang', async () => {
  const native = nativeWith(() => Promise.resolve([jpeg(10)]));
  let hang: ((event: { ms: number; error?: string }) => void) | undefined;
  native.addListener.mockImplementation(((name: string, receive: typeof hang) => {
    if (name === 'hang') hang = receive;
    return { remove() {} };
  }) as never);
  native.start.mockReturnValue([{ id: 'r1', fields: {
    $error_type: 'SIGSEGV', $error_message: 'Invalid memory access', $mechanism: 'signal', $handled: false, $fatal: true,
  } }] as never);
  install(native);
  const client = init({ ...options, attachScreenshot: true, attachOn: 'all' });
  hang!({ ms: 2500, error: JSON.stringify({ $frames: [{ addr: '0x1' }] }) });
  handler(new Error('fatal'), true);
  await client.flush();
  client.destroy();
  // The fatal report is sent by the next launch.
  const restarted = nativeWith(() => Promise.resolve([jpeg(10)]));
  install(restarted);
  await init({ ...options, attachScreenshot: true, attachOn: 'all' }).flush();
  await vi.waitFor(() => expect(new Set(reports.map(r => r.$error_type))).toEqual(new Set(['Error', 'Hang', 'SIGSEGV'])));
  expect(restarted.screenshot).not.toHaveBeenCalled();
  for (const report of reports) expect(report).not.toHaveProperty('$attachments');
  expect(native.screenshot).not.toHaveBeenCalled();
});

it("keeps its own warning out of the app's log attachment", async () => {
  install(null);
  const client = init({ ...options, attachScreenshot: true, attachLogs: true });
  console.log('app line');
  handler(new Error('failure'), false);
  await client.flush();
  await vi.waitFor(() => expect(uploads).toHaveLength(1));
  const lines = gunzipSync(Buffer.from(uploads[0]!.body)).toString().split('\n');
  expect(lines).toEqual([expect.stringMatching(/ log app line$/)]);
});
