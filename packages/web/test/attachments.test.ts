// @vitest-environment node
import { gunzipSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import { Client, type InitOptions } from '../src/client';
import { startCapture } from '../src/errors/capture';
import { memoryStorage } from '../src/storage';
import { send } from '../src/transport';

vi.mock('../src/transport', () => ({ send: vi.fn(async () => 'ok') }));
const report = { $mechanism: 'exception', $handled: false };
const shot = { type: 'image/png' as const, encode: () => new Uint8Array(20) };
const source = vi.fn(() => shot);
let client: Client;
let now = 0;
function setup(options: Partial<InitOptions> = {}) {
  client = new Client({ key: 'test', storage: memoryStorage(), clock: () => now, ...options });
  client.setScreenshotSource(source);
  client.recordLog('original');
}
function capture(props: Record<string, unknown> = report) {
  client.sendError(props, client.attachFor(props));
}
function events() {
  return vi.mocked(send).mock.calls.flatMap(call => JSON.parse(call[2]).events);
}
afterEach(() => {
  client.destroy();
  now = 0;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it('defaults off', async () => {
  setup();
  capture();
  await client.flush();
  expect(events()[0].props.$attachments).toBeUndefined();
  expect(source).not.toHaveBeenCalled();
});

it.each(['unhandled', 'all'] as const)('limits %s to eligible exceptions', async attachOn => {
  setup({ attachLogs: true, attachOn });
  capture({ ...report, $handled: true });
  capture({ ...report, $mechanism: 'hang' });
  capture();
  await client.flush();
  const [handled, hang, error] = events();
  expect(handled.props.$attachments?.length).toBe(attachOn === 'all' ? 1 : undefined);
  expect(hang.props.$attachments).toBeUndefined();
  const [item] = client['held'].values();
  expect(error.props.$attachments).toEqual([{ kind: 'log', bytes: item!.body.length,
    id: expect.stringMatching(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/) }]);
  expect(gunzipSync(item!.body).toString()).toBe('original');
});

it('veto sees edited fields and can keep only the edited log', async () => {
  const seen: unknown[] = [];
  setup({ attachLogs: true, attachScreenshot: true, beforeAttachment(info) {
    seen.push(structuredClone(info));
    if (!info.lines) return false;
    info.lines[0] = 'edited';
    return true;
  } });
  startCapture({ client, environment: 'production', beforeSend: r => ({ ...r, $handled: false, $screen_name: 'Home' }) });
  client.captureError(new TypeError());
  await client.flush();
  const fields = { handled: false, fatal: false, screenName: 'Home', errorType: 'TypeError' };
  expect(seen).toEqual([{ ...fields, kind: 'screenshot', lines: null }, { ...fields, kind: 'log', lines: ['original'] }]);
  expect(source).not.toHaveBeenCalled();
  expect(events()[0].props.$attachments).toMatchObject([{ kind: 'log' }]);
  expect(gunzipSync([...client['held'].values()][0]!.body).toString()).toBe('edited');
});

it.each(['throw', 'async'])('drops and warns once for %s veto', async mode => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  setup({ attachLogs: true, beforeAttachment() {
    if (mode === 'throw') throw Error();
    return Promise.resolve(true) as unknown as boolean;
  } });
  capture();
  capture();
  await client.flush();
  expect(warn).toHaveBeenCalledTimes(1);
  expect(client['held'].size).toBe(0);
});

it('fails closed on an invalid screen list', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  setup({ attachScreenshot: true, noScreenshotOn: 'Checkout' as unknown as string[] });
  capture();
  expect(warn).toHaveBeenCalledTimes(1);
  expect(source).not.toHaveBeenCalled();
});

it('limits attempts and holds at most ten items', async () => {
  setup({ attachScreenshot: true });
  capture();
  capture();
  now = 999;
  capture();
  expect(source).toHaveBeenCalledTimes(1);
  for (now = 2000; now <= 20000; now += 2000) capture();
  await client.flush();
  expect(source).toHaveBeenCalledTimes(10);
  expect(events()[3].props.$attachments).toHaveLength(1);
  expect(events().at(-1).props.$attachments).toBeUndefined();
});

it.each([204800, 358400])('checks the second encoding at %i bytes', async bytes => {
  setup({ attachScreenshot: true });
  client.setScreenshotSource(() => ({ ...shot, encode: step => new Uint8Array(step ? bytes : 409600) }));
  capture();
  await client.flush();
  expect(events()[0].props.$attachments?.[0].bytes).toBe(bytes === 204800 ? bytes : undefined);
});

it('saves before capture settles, saves the listing, then batches within budget', async () => {
  const storage = memoryStorage();
  const spy = vi.spyOn(storage, 'set');
  setup({ storage, attachScreenshot: true, flushAt: 1 });
  client.setScreenshotSource(async () => shot);
  capture({ ...report, $trail: Array(64).fill('a'.repeat(1024)) });
  const saves = () => spy.mock.calls.filter(([k]) => k.endsWith('_queue')).map(([,v]) => JSON.parse(v)[0]?.props);
  expect(saves()[0].$attachments).toBeUndefined();
  await client.flush();
  const props = events()[0].props;
  expect(saves()[1].$attachments).toMatchObject([{ kind: 'screenshot', bytes: 20 }]);
  expect(props).toEqual(saves()[1]);
  expect(Buffer.byteLength(JSON.stringify(props))).toBeLessThanOrEqual(65536);
});

it.each(['timeout', 'pagehide'])('discards a pending capture on %s', async mode => {
  vi.useFakeTimers();
  setup({ attachScreenshot: true });
  client.setScreenshotSource(() => new Promise(() => {}));
  capture();
  const flushed = client.flush();
  if (mode === 'timeout') {
    await vi.advanceTimersByTimeAsync(1999);
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
  } else client['onPageHide']();
  await flushed;
  expect(events()[0].props.$attachments).toBeUndefined();
});

it.each(['reset', 'optOut', 'destroy'] as const)('clears logs and held bytes on %s', async action => {
  setup({ attachLogs: true });
  capture();
  await client.flush();
  expect(client['held'].size).toBe(1);
  client[action]();
  expect(client['held'].size).toBe(0);
  expect(client['logs'].lines()).toEqual([]);
});

it.each(['timeout', 'pagehide'])('keeps an already prepared log on %s', async mode => {
  vi.useFakeTimers();
  vi.stubGlobal('CompressionStream', undefined);
  setup({ attachLogs: true, attachScreenshot: true });
  client.setScreenshotSource(() => new Promise(() => {}));
  capture();
  const flushed = client.flush();
  if (mode === 'timeout') await vi.advanceTimersByTimeAsync(2000);
  else client['onPageHide']();
  await flushed;
  expect(events()[0].props.$attachments).toMatchObject([{ kind: 'log' }]);
});

it('counts pending items and ignores their results after reset', async () => {
  setup({ attachScreenshot: true });
  const pending = vi.fn(async () => shot);
  client.setScreenshotSource(pending);
  for (now = 0; now <= 20000; now += 2000) capture();
  expect(pending).toHaveBeenCalledTimes(10);
  const flushed = client.flush();
  client.reset();
  await flushed;
  expect(client['held'].size).toBe(0);
  for (const event of events()) expect(event.props.$attachments).toBeUndefined();
});

it('blocks matching screens and counts failed attempts on the monotonic clock', async () => {
  setup({ attachScreenshot: true, noScreenshotOn: ['Pay*'], mask: false });
  const failed = vi.fn(async () => { throw Error(); });
  client.setScreenshotSource(failed);
  capture({ ...report, $screen_name: 'Payment' });
  capture();
  expect(failed).not.toHaveBeenCalled();
  capture({ ...report, $screen_name: 'Home' });
  capture({ ...report, $screen_name: 'Home' });
  await client.flush();
  expect(failed).toHaveBeenCalledExactlyOnceWith({ mask: false });
  expect(client['held'].size).toBe(0);
});
