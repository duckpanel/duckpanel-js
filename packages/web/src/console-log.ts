import { print } from '../../internal/errors/report';

export function wrapConsole(record: (line: string) => void): () => void {
  const restores: (() => void)[] = [];
  let active = true;
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    const original = console[level];
    function wrapped(this: unknown, ...args: unknown[]) {
      if (active) {
        try {
          const text = args.map(print).join(' ').replace(/\r\n?|\n/g, '\\n');
          record(`${new Date().toISOString()} ${level} ${text}`);
        } catch { /* Recording must never interrupt the caller. */ }
      }
      return Reflect.apply(original, this, args);
    }
    console[level] = wrapped;
    restores.push(() => {
      if (console[level] === wrapped) console[level] = original;
    });
  }
  return () => {
    active = false;
    for (const restore of restores) restore();
  };
}
