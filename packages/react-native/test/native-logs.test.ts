import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { current } from '../src/current';
import { init } from '../src/index';
import { kvStore } from './mocks/expo-sqlite-kv-store';
import { installModules, restoreModules } from './mocks/modules';

const options = { key: 'test', attachLogs: true, performance: { hangs: true, frames: false } };

let handler: (error: Error, fatal: boolean) => void;
let reports: Record<string, unknown>[];
let uploads: Uint8Array[];
let warn: ReturnType<typeof vi.fn>;

function install(native: object | null) {
  installModules({ 'expo-modules-core': { requireOptionalNativeModule: () => native } });
}

function nativeWith(logs?: () => unknown) {
  return { start: vi.fn(() => []), stop: vi.fn(), clearHang: vi.fn(), clearRecord: vi.fn(),
    addListener: vi.fn(() => ({ remove() {} })), ...(logs && { logs: vi.fn(logs) }) };
}

const stamp = (offset: number) => new Date(Date.now() + offset).toISOString();

async function logLines(index = 0) {
  await vi.waitFor(() => expect(uploads.length).toBeGreaterThan(index));
  return gunzipSync(Buffer.from(uploads[index]!)).toString().split('\n');
}

beforeEach(() => {
  kvStore.clear();
  handler = () => {};
  vi.stubGlobal('ErrorUtils', {
    getGlobalHandler: () => handler,
    setGlobalHandler(next: typeof handler) { handler = next; },
  });
  vi.stubGlobal('CompressionStream', undefined);
  // The console wrapper replaces these, so the spy is kept here.
  warn = vi.fn();
  vi.stubGlobal('console', { ...console, log: vi.fn(), warn });
  reports = [];
  uploads = [];
  vi.stubGlobal('fetch', async (_url: string, request: RequestInit) => {
    if (request.method === 'PUT') {
      uploads.push(request.body as Uint8Array);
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

it("merges the phone's own log with the console lines, each line once", async () => {
  const early = `${stamp(-60_000)} notice io.example[app] native before`;
  install(nativeWith(async () => [early, `${stamp(60_000)} info io.example[app] native after`]));
  const client = init(options);
  console.log('js line');
  handler(new Error('failure'), false);
  await client.flush();
  expect(reports[0]).toMatchObject({ $attachments: [{ kind: 'log' }] });
  const lines = await logLines();
  expect(lines).toEqual([early, expect.stringMatching(/Z log js line$/), expect.stringMatching(/native after$/)]);
  expect(warn).not.toHaveBeenCalled();
});

it.each([
  ['rejects', () => Promise.reject(new Error('no'))],
  ['throws', () => { throw new Error('no'); }],
  ['returns null', () => Promise.resolve(null)],
  ['returns nothing', () => Promise.resolve([])],
])('keeps the console lines when native %s', async (_name, logs) => {
  install(nativeWith(logs));
  const client = init(options);
  console.log('js line');
  handler(new Error('failure'), false);
  await client.flush();
  expect(await logLines()).toEqual([expect.stringMatching(/Z log js line$/)]);
});

it.each([
  ['the module is absent', null],
  ['the module has no logs function', nativeWith()],
])('sends only the console lines, without a warning, when %s', async (_name, native) => {
  install(native);
  const client = init(options);
  console.log('js line');
  handler(new Error('failure'), false);
  await client.flush();
  expect(await logLines()).toEqual([expect.stringMatching(/Z log js line$/)]);
  expect(warn).not.toHaveBeenCalled();
});

it('reads no native log without attachLogs or for a handled error', async () => {
  const native = nativeWith(async () => [`${stamp(0)} info native`]);
  install(native);
  const client = init({ ...options, attachLogs: false });
  handler(new Error('failure'), false);
  await client.flush();
  client.destroy();
  const other = init(options);
  other.captureError(new Error('handled'));
  await other.flush();
  await vi.waitFor(() => expect(reports).toHaveLength(2));
  for (const report of reports) expect(report).not.toHaveProperty('$attachments');
  expect(native.logs).not.toHaveBeenCalled();
});

it('reads no native log for a JS fatal, a native crash record or a hang', async () => {
  const native = nativeWith(async () => [`${stamp(0)} info native`]);
  let hang: ((event: { ms: number; error?: string }) => void) | undefined;
  native.addListener.mockImplementation(((name: string, receive: typeof hang) => {
    if (name === 'hang') hang = receive;
    return { remove() {} };
  }) as never);
  native.start.mockReturnValue([{ id: 'r1', fields: {
    $error_type: 'SIGSEGV', $error_message: 'Invalid memory access', $mechanism: 'signal', $handled: false, $fatal: true,
  } }] as never);
  install(native);
  const client = init({ ...options, attachOn: 'all' });
  hang!({ ms: 2500, error: JSON.stringify({ $frames: [{ addr: '0x1' }] }) });
  handler(new Error('fatal'), true);
  await client.flush();
  client.destroy();
  const restarted = nativeWith(async () => [`${stamp(0)} info native`]);
  install(restarted);
  await init({ ...options, attachOn: 'all' }).flush();
  await vi.waitFor(() => expect(new Set(reports.map(r => r.$error_type))).toEqual(new Set(['Error', 'Hang', 'SIGSEGV'])));
  for (const report of reports) expect(report).not.toHaveProperty('$attachments');
  expect(native.logs).not.toHaveBeenCalled();
  expect(restarted.logs).not.toHaveBeenCalled();
});

it('leaves out native lines from before a reset or an opt-in, and lines that are not text', async () => {
  let lines: unknown[] = [];
  install(nativeWith(async () => lines));
  const client = init(options);
  lines = [`${stamp(-1000)} info old user`, '  old continuation', 7];
  client.reset();
  handler(new Error('after reset'), false);
  await client.flush();
  expect(reports[0]).not.toHaveProperty('$attachments');
  client.optOut();
  lines.push(`${stamp(0)} info while opted out`);
  await new Promise(resolve => setTimeout(resolve, 5));
  client.optIn();
  lines.push(`${stamp(1000)} info new`, '  new continuation');
  handler(new Error('after opt-in'), false);
  await client.flush();
  expect(await logLines()).toEqual([expect.stringMatching(/info new$/), '  new continuation']);
});

it('asks native once, at init, to get its log ready, only with attachLogs', () => {
  const native = { ...nativeWith(async () => []), prepareLogs: vi.fn() };
  install(native);
  init({ ...options, attachLogs: false }).destroy();
  expect(native.prepareLogs).not.toHaveBeenCalled();
  const client = init(options);
  client.optOut();
  client.optIn();
  expect(native.prepareLogs).toHaveBeenCalledOnce();
  client.destroy();
  install({ ...native, prepareLogs: () => { throw new Error('no'); } });
  expect(() => init(options)).not.toThrow();
});

it('does not get the log ready when init starts opted out', () => {
  const native = { ...nativeWith(async () => []), prepareLogs: vi.fn() };
  install(native);
  const client = init({ ...options, optOutByDefault: true });
  expect(client.hasOptedOut()).toBe(true);
  expect(native.prepareLogs).not.toHaveBeenCalled();
  client.destroy();
  install(null);
  expect(() => init(options)).not.toThrow();
});
