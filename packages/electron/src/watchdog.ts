import { writeFileSync } from 'node:fs';
import { Session } from 'node:inspector';
import { workerData } from 'node:worker_threads';
import { MAX_FRAMES, parseStack } from '../../internal/errors/stack';

const { counter, file, hangErrorMs }: { counter: Int32Array; file: string; hangErrorMs: number } = workerData;
let last = Atomics.load(counter, 0);
let changed = performance.now();

setInterval(() => {
  const tick = Atomics.load(counter, 0);
  const now = performance.now();
  if (tick !== last) {
    last = tick;
    changed = now;
  } else if (now - changed >= hangErrorMs) {
    changed = Infinity; // One attempt until the heartbeat moves again.
    snapshot(tick);
  }
}, 100);

function snapshot(tick: number) {
  const session = new Session();
  session.connectToMainThread();
  const timeout = setTimeout(() => session.disconnect(), 1000);
  session.post('Debugger.enable');
  session.once('Debugger.paused', ({ params }) => {
    clearTimeout(timeout);
    try {
      if (Atomics.load(counter, 0) !== tick) return;
      const frames = params.callFrames.slice(0, MAX_FRAMES).map(({ functionName, url, location }) => {
        // Feed the core parser one-based positions for its field limits and in_app rule.
        const line = location.lineNumber + 1;
        const column = location.columnNumber ?? 0;
        const [frame] = parseStack(`${functionName}@${url || '<anonymous>'}:${line}:${column + 1}`);
        return url ? frame : { ...frame, file: '' };
      });
      writeFileSync(file, JSON.stringify(frames));
    } catch {
      // A failed snapshot must still release the main thread.
    } finally {
      try { session.post('Debugger.resume'); } finally { session.disconnect(); }
    }
  });
  session.post('Debugger.pause');
}
