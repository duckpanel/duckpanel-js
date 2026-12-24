import { byteLength, truncateBytes as cutUtf8 } from '../errors/trail';

export { cutUtf8 };

const MAX_LINES = 500;
const LINE_BYTES = 2048;
const LOG_BYTES = 262144;

export class LogRing {
  private readonly entries: string[] = [];

  add(line: string): void {
    this.entries.push(cutUtf8(line, LINE_BYTES));
    if (this.entries.length > MAX_LINES) this.entries.shift();
  }

  lines(): string[] {
    return this.entries.slice();
  }

  clear(): void {
    this.entries.length = 0;
  }
}

export function capLog(lines: string[]): string[] {
  const capped = lines.slice(-MAX_LINES).map(line => cutUtf8(line, LINE_BYTES));
  let remaining = LOG_BYTES;
  for (let i = capped.length - 1; i >= 0; i--) {
    remaining -= byteLength(capped[i]!);
    if (remaining < 0) return capped.slice(i + 1);
    remaining--; // newline before this line
  }
  return capped;
}
