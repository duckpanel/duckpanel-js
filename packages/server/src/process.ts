import { ServerClient } from './index';

const clients = new Set<ProcessClient>();
const reporters = new Set<ProcessClient>();
const signals = ['SIGTERM', 'SIGINT'] as const;
const errors = ['uncaughtException', 'unhandledRejection'] as const;

// Bun needs another event-loop turn to start asynchronous compression.
function beforeExit() { setImmediate(closeAll); }

function closeAll() {
  return Promise.all(Array.from(clients, client => client.shutdown()));
}

function terminate(signal: typeof signals[number]) {
  if (process.listenerCount(signal) > 1) return;
  void closeAll().finally(() => process.kill(process.pid, signal));
}

function crash(event: typeof errors[number], error: unknown) {
  // Another listener may keep the process alive, so the report is fatal only when this one is alone.
  const alone = process.listenerCount(event) <= 1;
  for (const client of reporters) client.reportCrash(error, alone);
  if (!alone) {
    for (const client of reporters) void client.flush();
    return;
  }
  console.error(error);
  setTimeout(() => process.exit(1), 1000).unref();
  void closeAll().finally(() => process.exit(1));
}

const handlers = {
  uncaughtException: (error: unknown) => crash('uncaughtException', error),
  unhandledRejection: (error: unknown) => crash('unhandledRejection', error),
};

export class ProcessClient extends ServerClient {
  reportCrash(error: unknown, fatal: boolean) { this.captureFatal(error, fatal); }

  protected override attach(capture: boolean) {
    if (!clients.size) {
      process.once('beforeExit', beforeExit);
      for (const signal of signals) {
        if (!process.listenerCount(signal)) process.on(signal, terminate);
      }
    }
    clients.add(this);
    if (capture) {
      if (!reporters.size) for (const event of errors) process.prependListener(event, handlers[event]);
      reporters.add(this);
    }
    return () => {
      if (reporters.delete(this) && !reporters.size) {
        for (const event of errors) process.off(event, handlers[event]);
      }
      clients.delete(this);
      if (!clients.size) {
        process.off('beforeExit', beforeExit);
        for (const signal of signals) process.off(signal, terminate);
      }
    };
  }
}
