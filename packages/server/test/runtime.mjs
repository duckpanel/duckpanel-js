import { ServerClient } from '@duckpanel/server';

const [endpoint, mode] = globalThis.Deno?.args ?? process.argv.slice(2);
if (mode === 'app') {
  if (globalThis.Deno) Deno.addSignalListener('SIGTERM', () => Deno.exit(42));
  else process.on('SIGTERM', () => process.exit(42));
}
const client = new ServerClient('key', { endpoint, captureErrors: ['crash', 'caught', 'reject', 'cleanup'].includes(mode) });
client.track('id', 'done');
if (mode === 'reject') Promise.reject(Error('test crash'));
if (mode === 'cleanup') {
  await client.shutdown();
  for (const name of ['beforeExit', 'uncaughtException', 'unhandledRejection', 'SIGTERM', 'SIGINT']) {
    if (process.listenerCount(name)) throw Error(name);
  }
}
if (mode === 'worker') {
  let delivery;
  client.waitUntil({ waitUntil(promise) { delivery = promise; } });
  await delivery;
} else if (mode === 'crash' || mode === 'caught') {
  // Another listener keeps the process alive, so the report is not fatal.
  if (mode === 'caught') process.on('uncaughtException', () => setTimeout(() => process.exit(0), 500));
  setTimeout(() => { throw new Error('test crash'); }, 0);
} else if (!['normal', 'reject', 'cleanup'].includes(mode)) {
  setInterval(() => {}, 1000);
  console.log('ready');
}
