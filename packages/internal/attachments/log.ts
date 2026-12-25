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

const STAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/;

/** Each line's time from its leading ISO stamp; a line without one takes the time of the line before it. */
function times(lines: string[]): number[] {
  let last = -Infinity;
  return lines.map(line => {
    const stamp = STAMP.exec(line);
    const time = stamp ? Date.parse(stamp[0]) : NaN;
    if (!Number.isNaN(time)) last = time;
    return last;
  });
}

/** Two logs in one, in time order: the order within each log is kept, and `first`'s line goes first on a tie. */
export function mergeLogs(first: string[], second: string[]): string[] {
  const a = times(first);
  const b = times(second);
  const merged: string[] = [];
  let i = 0;
  let j = 0;
  while (i < first.length && j < second.length) merged.push(a[i]! <= b[j]! ? first[i++]! : second[j++]!);
  return merged.concat(first.slice(i), second.slice(j));
}
