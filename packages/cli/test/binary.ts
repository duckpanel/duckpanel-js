import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const bin = process.env.DUCKPANEL_BIN;
export const standalone = bin !== undefined;
const file = bin !== undefined ? resolve(bin) : process.execPath;
if (standalone && (!bin || !existsSync(file))) {
  throw new Error(`DUCKPANEL_BIN does not point to an existing file: ${bin}`);
}

const built = fileURLToPath(new URL('../dist/duckpanel.js', import.meta.url));

export function command(args: string[]): [string, string[]] {
  return [file, standalone ? args : [built, ...args]];
}
