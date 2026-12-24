// @vitest-environment node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32, gunzipSync } from 'node:zlib';
import { expect, test, vi } from 'vitest';
import { capLog, cutUtf8, LogRing } from '../../internal/attachments/log';
import { gzip, storedGzip } from '../../internal/attachments/gzip';
import { screenBlocked } from '../../internal/attachments/match';

test('screen exclusions follow the contract', () => {
  const fixture = JSON.parse(readFileSync(join(process.env.DUCKPANEL_CONTRACT!, 'fixtures/no-screenshot-cases.json'), 'utf8'));
  for (const { screen, shot } of fixture.cases) {
    expect(screenBlocked(fixture.no_screenshot_on, screen ?? undefined)).toBe(!shot);
  }
  expect(screenBlocked([], undefined)).toBe(false);
  expect(screenBlocked(['*a.b**c'], 'xa.byc')).toBe(true);
  expect(screenBlocked(['*a.b**c'], 'xazbyc')).toBe(false);
});

test('ring and report keep the latest 500 lines and cut whole characters', () => {
  const lines = Array.from({ length: 600 }, (_, i) => String(i));
  lines[599] = 'é'.repeat(3000);
  const ring = new LogRing();
  for (const line of lines) ring.add(line);
  const expected = [...lines.slice(100, 599), 'é'.repeat(1024)];
  expect(ring.lines()).toEqual(expected);
  expect(capLog(lines)).toEqual(expected);
  ring.clear();
  expect(ring.lines()).toEqual([]);
  expect(cutUtf8('a😀b', 4)).toBe('a');
  expect(cutUtf8('a😀b', 5)).toBe('a😀');
});

test('joined log budget counts separators and drops oldest lines first', () => {
  const lines = Array.from({ length: 500 }, (_, i) => String(i).padEnd(2048, 'x'));
  const capped = capLog(lines);
  expect(capped).toEqual(lines.slice(-127));
  expect(Buffer.byteLength(capped.join('\n'))).toBeLessThanOrEqual(262144);
});

test.each([0, 1, 200 * 1024])('stored gzip round trips %i bytes with a valid trailer', size => {
  const input = Buffer.from(Uint8Array.from({ length: size }, (_, i) => i));
  const output = Buffer.from(storedGzip(input));
  expect(gunzipSync(output).equals(input)).toBe(true);
  expect(output.readUInt32LE(output.length - 8)).toBe(crc32(input));
  expect(output.readUInt32LE(output.length - 4)).toBe(size);
});

test('gzip compresses with the native stream', async () => {
  const input = Buffer.alloc(4096);
  const output = await gzip(input);
  expect(output.length).toBeLessThan(input.length);
  expect(gunzipSync(output).equals(input)).toBe(true);
});

test('gzip falls back to stored blocks without CompressionStream', () => {
  vi.stubGlobal('CompressionStream', undefined);
  try {
    const input = Buffer.from('line');
    expect(gzip(input)).toEqual(storedGzip(input));
  } finally {
    vi.unstubAllGlobals();
  }
});
