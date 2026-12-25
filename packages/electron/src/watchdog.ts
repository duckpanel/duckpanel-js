import { writeFileSync } from 'node:fs';
import { Session } from 'node:inspector';
import { parentPort, workerData } from 'node:worker_threads';
import { MAX_FRAMES, parseStack } from '../../internal/errors/stack';

const { counter, file, hangErrorMs }: { counter: Int32Array; file: string; hangErrorMs: number } = workerData;
let last = Atomics.load(counter, 0);
let changed = performance.now();
// The run's identity and trail, sent by the main thread whenever they change: it cannot be read once blocked.
let context: Record<string, unknown> = {};
parentPort?.on('message', value => { context = value; });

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
  const at = Date.now();
  const session = new Session();
  session.connectToMainThread();
  const scripts = new Map<string, string>();
  session.on('Debugger.scriptParsed', ({ params }) => scripts.set(params.scriptId, params.url));
  const timeout = setTimeout(() => {
    session.removeAllListeners('Debugger.paused');
    session.disconnect();
  }, 1000);
  session.post('Debugger.enable');
  session.once('Debugger.paused', ({ params }) => {
    clearTimeout(timeout);
    try {
      if (Atomics.load(counter, 0) !== tick) return;
      const frames = params.callFrames.slice(0, MAX_FRAMES).map(({ functionName, url, location }) => {
        // Feed the core parser one-based positions for its field limits and in_app rule.
        const scriptUrl = scripts.get(location.scriptId) || url;
        const { lineNumber, columnNumber } = location;
        const column = columnNumber === undefined ? '' : `:${columnNumber + 1}`;
        const source = `${scriptUrl || '<anonymous>'}:${lineNumber + 1}${column}`;
        const [frame] = parseStack(functionName ? `at ${functionName} (${source})` : `at ${source}`);
        if (!scriptUrl && frame) delete frame.file;
        return frame;
      });
      writeFileSync(file, JSON.stringify({ ...context, at, frames }));
    } catch {
      // A failed snapshot must still release the main thread.
    } finally {
      try { session.post('Debugger.resume'); } finally { session.disconnect(); }
    }
  });
  session.post('Debugger.pause');
}
