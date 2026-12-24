// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { wrapConsole } from '../src/console-log';
import { Client, init, memoryStorage, type InitOptions } from '../src';

let client: Client;
function start(options: Partial<InitOptions> = {}) {
  client = init({ key: 'test', storage: memoryStorage(), ...options }) as Client;
}
afterEach(() => {
  client?.destroy();
  vi.restoreAllMocks();
});

it.each(['log', 'info', 'warn', 'error', 'debug'] as const)('forwards %s intact', level => {
  const receiver = {};
  const arg = {};
  const original = vi.spyOn(console, level).mockReturnValue(arg as never);
  const lines: string[] = [];
  const restore = wrapConsole(line => lines.push(line));
  try {
    expect(console[level].call(receiver, arg, 'a\nb')).toBe(arg);
    expect(original.mock.contexts).toEqual([receiver]);
    expect(original.mock.calls[0]![0]).toBe(arg);
    expect(original).toHaveBeenCalledWith(arg, 'a\nb');
    expect(lines).toEqual([expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z /)]);
    expect(lines[0]!.slice(25)).toBe(level + ' [object Object] a\\nb');
  } finally {
    restore();
  }
  expect(console[level]).toBe(original);
});

it('still calls the original when recording fails', () => {
  const original = vi.spyOn(console, 'info').mockImplementation(() => {});
  const restore = wrapConsole(() => { throw Error(); });
  try {
    console.info('message');
    expect(original).toHaveBeenCalledWith('message');
  } finally {
    restore();
  }
});

it('records only while enabled and opted in, and leaves a later wrapper installed', () => {
  const original = vi.spyOn(console, 'log').mockImplementation(() => {});
  console.log('before');
  start();
  console.log('off');
  expect(console.log).toBe(original);
  client.destroy();
  start({ attachLogs: true });
  client.optOut();
  console.log('private');
  client.optIn();
  const later = console.log = vi.fn(console.log);
  const circular: unknown[] = [];
  circular.push(circular);
  console.log({ toString() { throw Error(); } }, Object.create(null), circular, 'x'.repeat(1024 ** 2));
  const lines = client['logs'].lines();
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain(' log <unprintable> <unprintable>  xxx');
  expect(lines[0]).toHaveLength(2048);
  client.destroy();
  expect(console.log).toBe(later);
  console.log = original;
});

it('warns once and attaches no screenshot', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  start({ attachScreenshot: true });
  for (let i = 0; i < 2; i++) {
    expect(client.attachFor({ $mechanism: 'exception', $handled: false })).toBeUndefined();
  }
  expect(warn.mock.calls).toEqual([['duckpanel: a browser page cannot take screenshots']]);
});
