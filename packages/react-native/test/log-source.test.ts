import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Client } from '../../web/src/client';
import { memoryStorage } from '../../web/src/storage';
import type { AttachmentInfo, Held } from '../../internal/attachments/attachments';

// The web client's optional async log source, as React Native's native logs use it.
const report = { $mechanism: 'exception', $handled: false, $fatal: false, $error_type: 'Error' };
const clients: Client[] = [];

function client(opts: { attachLogs?: boolean; beforeAttachment?: (info: AttachmentInfo) => boolean } = {}) {
  const made = new Client({ key: 'test', storage: memoryStorage(), attachLogs: true, ...opts });
  clients.push(made);
  return made;
}

const text = (items: Held[] | undefined) =>
  (items ?? []).filter(item => item.kind === 'log').map(item => gunzipSync(Buffer.from(item.body)).toString());

beforeEach(() => {
  vi.stubGlobal('CompressionStream', undefined);
  vi.stubGlobal('fetch', async () => Response.json({}));
});

afterEach(() => {
  for (const made of clients.splice(0)) made.destroy();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('attaches the ring synchronously, as before, when no source is set', () => {
  const made = client();
  made.recordLog('2026-01-01T00:00:00.000Z log ring');
  const items = made.attachFor(report);
  expect(Array.isArray(items)).toBe(true);
  expect(text(items as Held[])).toEqual(['2026-01-01T00:00:00.000Z log ring']);
});

it('merges the source with the ring in time order, the source first on a tie', async () => {
  const made = client();
  made.recordLog('2026-01-01T00:00:01.000Z log js one');
  made.recordLog('2026-01-01T00:00:03.000Z log js two');
  made.setLogSource(async () => [
    '2026-01-01T00:00:00.500Z info native zero',
    '  continued',
    '2026-01-01T00:00:03.000Z info native tie',
    '2026-01-01T00:00:04.000Z info native last',
  ]);
  expect(text(await made.attachFor(report))).toEqual([[
    '2026-01-01T00:00:00.500Z info native zero',
    '  continued',
    '2026-01-01T00:00:01.000Z log js one',
    '2026-01-01T00:00:03.000Z info native tie',
    '2026-01-01T00:00:03.000Z log js two',
    '2026-01-01T00:00:04.000Z info native last',
  ].join('\n')]);
});

it('attaches the source alone when the ring is empty', async () => {
  const made = client();
  made.setLogSource(async () => ['2026-01-01T00:00:00.000Z info native']);
  expect(text(await made.attachFor(report))).toEqual(['2026-01-01T00:00:00.000Z info native']);
});

it.each([
  ['rejects', () => Promise.reject(new Error('no'))],
  ['throws', () => { throw new Error('no'); }],
  ['resolves to something else', () => Promise.resolve('line' as unknown as string[])],
  ['resolves to nothing', () => Promise.resolve([])],
])('keeps the ring when the source %s', async (_name, source) => {
  const made = client();
  made.recordLog('2026-01-01T00:00:00.000Z log ring');
  made.setLogSource(source);
  expect(text(await made.attachFor(report))).toEqual(['2026-01-01T00:00:00.000Z log ring']);
});

it('drops entries that are not strings', async () => {
  const made = client();
  made.setLogSource(async () => ['2026-01-01T00:00:00.000Z info a', 1, null, '2026-01-01T00:00:01.000Z info b'] as string[]);
  expect(text(await made.attachFor(report))).toEqual(['2026-01-01T00:00:00.000Z info a\n2026-01-01T00:00:01.000Z info b']);
});

it('keeps the ring when the source misses its deadline', async () => {
  vi.useFakeTimers();
  const made = client();
  made.recordLog('2026-01-01T00:00:00.000Z log ring');
  made.setLogSource(() => new Promise(() => {}));
  const items = made.attachFor(report);
  await vi.advanceTimersByTimeAsync(1500);
  expect(text(await items)).toEqual(['2026-01-01T00:00:00.000Z log ring']);
});

it('attaches nothing when neither has a line', async () => {
  const made = client();
  made.setLogSource(async () => []);
  expect(await made.attachFor(report)).toEqual([]);
});

it('does not read the source without attachLogs, for an ineligible report, or once cleared', async () => {
  const source = vi.fn(async () => ['2026-01-01T00:00:00.000Z info native']);
  const off = client({ attachLogs: false });
  off.setLogSource(source);
  expect(off.attachFor(report)).toBeUndefined();
  const on = client();
  on.setLogSource(source);
  expect(on.attachFor({ ...report, $handled: true })).toBeUndefined();
  expect(on.attachFor({ ...report, $mechanism: 'hang' })).toBeUndefined();
  on.setLogSource(undefined);
  expect(on.attachFor(report)).toBeUndefined();
  expect(source).not.toHaveBeenCalled();
});

it('gives the veto the merged lines and attaches its edit', async () => {
  const seen: (string[] | null)[] = [];
  const made = client({
    beforeAttachment: info => {
      seen.push(info.lines?.slice() ?? null);
      info.lines = info.lines!.filter(line => !line.includes('secret'));
      return true;
    },
  });
  made.recordLog('2026-01-01T00:00:01.000Z log js');
  made.setLogSource(async () => ['2026-01-01T00:00:00.000Z info secret', '2026-01-01T00:00:02.000Z info native']);
  expect(text(await made.attachFor(report))).toEqual(['2026-01-01T00:00:01.000Z log js\n2026-01-01T00:00:02.000Z info native']);
  expect(seen).toEqual([['2026-01-01T00:00:00.000Z info secret', '2026-01-01T00:00:01.000Z log js', '2026-01-01T00:00:02.000Z info native']]);
});

it('caps the merged log at 500 lines of at most 2 KiB, keeping the newest', async () => {
  const made = client();
  made.recordLog('2026-01-01T00:10:00.000Z log js last');
  const native = Array.from({ length: 600 }, (_, i) => `2026-01-01T00:00:00.000Z info n${i}`);
  native[599] = `2026-01-01T00:00:00.000Z info ${'x'.repeat(3000)}`;
  made.setLogSource(async () => native);
  const lines = text(await made.attachFor(report))[0]!.split('\n');
  expect(lines).toHaveLength(500);
  expect(lines[0]).toBe('2026-01-01T00:00:00.000Z info n101');
  expect(Buffer.byteLength(lines[498]!)).toBe(2048);
  expect(lines[499]).toBe('2026-01-01T00:10:00.000Z log js last');
});
