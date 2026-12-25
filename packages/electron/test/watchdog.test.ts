import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';

const { session, write, parentPort } = vi.hoisted(() => ({
  session: { connectToMainThread: vi.fn(), post: vi.fn(), disconnect: vi.fn() },
  write: vi.fn(),
  parentPort: { listener: (_: unknown) => {}, on(_: string, listener: (value: unknown) => void) { this.listener = listener; } },
}));
vi.mock('node:inspector', () => ({ Session: class extends EventEmitter {
  constructor() { super(); Object.assign(this, session); }
} }));
vi.mock('node:fs', () => ({ writeFileSync: write }));
vi.mock('node:worker_threads', () => ({ parentPort, workerData: {
  counter: new Int32Array(new SharedArrayBuffer(4)), file: 'hang.json', hangErrorMs: 250,
} }));

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.resetModules();
});

async function pause() {
  vi.useFakeTimers();
  await import('../src/watchdog');
  vi.advanceTimersByTime(300);
  expect(session.post).toHaveBeenCalledWith('Debugger.pause');
  return session.post.mock.contexts[0] as EventEmitter;
}

it('keeps scoped filenames intact', async () => {
  const inspector = await pause();
  const url = 'node_modules/@scope/lib.js';
  inspector.emit('Debugger.paused', { params: { callFrames: [
    { functionName: 'load', url, location: { lineNumber: 0, columnNumber: 3 } },
  ] } });
  expect(JSON.parse(write.mock.calls[0]![1]).frames).toEqual([
    { function: 'load', file: url, line: 1, column: 3, in_app: false },
  ]);
});

it('omits unknown files and columns', async () => {
  const inspector = await pause();
  inspector.emit('Debugger.paused', { params: { callFrames: [
    { functionName: 'busy', url: '', location: { lineNumber: 4 } },
  ] } });
  expect(JSON.parse(write.mock.calls[0]![1]).frames).toEqual([{ function: 'busy', line: 5, in_app: false }]);
});

it('cancels a pending pause after one second and ignores late delivery', async () => {
  const inspector = await pause();
  vi.advanceTimersByTime(999);
  expect(session.disconnect).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(session.disconnect).toHaveBeenCalledOnce();
  inspector.emit('Debugger.paused', { params: { callFrames: [] } });
  expect(write).not.toHaveBeenCalled();
});

it('saves the last run context it was sent with the frames', async () => {
  vi.useFakeTimers();
  await import('../src/watchdog');
  parentPort.listener({ release: 'old' });
  parentPort.listener({ environment: 'development', release: 'r1', session_id: 's1', trail: [{ t: 1, kind: 'event', message: 'before' }] });
  vi.advanceTimersByTime(300);
  const inspector = session.post.mock.contexts[0] as EventEmitter;
  inspector.emit('Debugger.paused', { params: { callFrames: [
    { functionName: 'busy', url: '', location: { lineNumber: 0 } },
  ] } });
  expect(JSON.parse(write.mock.calls[0]![1])).toEqual({
    at: Date.now(), environment: 'development', release: 'r1', session_id: 's1', trail: [{ t: 1, kind: 'event', message: 'before' }],
    frames: [{ function: 'busy', line: 1, in_app: false }],
  });
});
