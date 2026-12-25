import { closeSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { Refused } from '../../../web/src/upload/flatten';

export type SymbolKind = 'dsym' | 'elf' | 'pdb' | 'portablepdb' | 'proguard';
export interface SymbolFile { path: string; kind: SymbolKind; bytes: number }
export interface Found { files: SymbolFile[]; skipped: { path: string; reason: string }[] }

const pdb = Buffer.from('Microsoft C/C++ MSF 7.00\r\n\x1aDS\0\0\0');
const mach = ['feedface', 'feedfacf', 'cefaedfe', 'cffaedfe', 'cafebabe', 'bebafeca'];

function read(fd: number, offset: number, length: number) {
  const data = Buffer.alloc(length);
  return data.subarray(0, readSync(fd, data, 0, length, offset));
}

function elfReason(fd: number, header: Buffer, bytes: number): string | undefined {
  const invalid = 'not a readable ELF';
  const stripped = 'stripped: no symbols';
  const wide = header[4] === 2;
  const little = header[5] === 1;
  if ((!wide && header[4] !== 1) || (!little && header[5] !== 2) ||
      header.length < (wide ? 64 : 52)) return invalid;

  const half = (at: number) => little ? header.readUInt16LE(at) : header.readUInt16BE(at);
  const uint = (b: Buffer, at: number) => little ? b.readUInt32LE(at) : b.readUInt32BE(at);
  function word(b: Buffer, at: number) {
    if (!wide) return uint(b, at);
    return Number(little ? b.readBigUInt64LE(at) : b.readBigUInt64BE(at));
  }

  const table = word(header, wide ? 40 : 32);
  const stride = half(wide ? 58 : 46);
  const count = half(wide ? 60 : 48);
  const index = half(wide ? 62 : 50);
  if (!table && !count && !index) return stripped;
  if (!table || stride < (wide ? 64 : 40) || table + stride * count > bytes || index >= count) return invalid;
  if (!index) return stripped;

  // Read only the fields we need, even if a header claims a huge string table.
  const entry = read(fd, table + index * stride, wide ? 40 : 24);
  if (entry.length < (wide ? 40 : 24)) return invalid;
  const names = word(entry, wide ? 24 : 16);
  const size = word(entry, wide ? 32 : 20);
  if (names + size > bytes) return invalid;
  let found = false;
  for (let i = 0; i < count; i++) {
    const field = read(fd, table + i * stride, 4);
    if (field.length !== 4) return invalid;
    const offset = uint(field, 0);
    if (offset >= size) return invalid;
    const name = read(fd, names + offset, Math.min(13, size - offset)).toString('latin1');
    if (/^\.(?:z?debug_info|symtab)\0/.test(name)) found = true;
  }
  return found ? undefined : stripped;
}

export function findSymbolFiles(paths: string[]): Found {
  const result: Found = { files: [], skipped: [] };
  const seen = new Set<string>();
  function visit(path: string, topLevel = false) {
    const key = resolve(path);
    if (seen.has(key)) return;
    seen.add(key);
    try {
      inspect(path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!code) throw error;
      if (topLevel && code === 'ENOENT') throw new Refused(`path does not exist: ${path}`);
      result.skipped.push({ path, reason: `not readable: ${code}` });
    }
  }

  function inspect(path: string) {
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      for (const child of readdirSync(path)) visit(join(path, child));
      return;
    }
    if (!stat.isFile()) return;

    const fd = openSync(path, 'r');
    try {
      const header = read(fd, 0, 64);
      const magic = header.toString('latin1', 0, 4);
      let kind: SymbolKind;
      if (magic === '\x7fELF') {
        const reason = elfReason(fd, header, stat.size);
        if (reason) {
          result.skipped.push({ path, reason });
          return;
        }
        kind = 'elf';
      } else if (magic === 'BSJB') kind = 'portablepdb';
      else if (header.subarray(0, pdb.length).equals(pdb)) kind = 'pdb';
      else if (mach.includes(header.toString('hex', 0, 4)) &&
        resolve(path).includes(['.dSYM', 'Contents', 'Resources', 'DWARF', ''].join(sep))) kind = 'dsym';
      else if (/^[#A-Za-z]/.test(magic)) {
        const rest = read(fd, header.length, 8192 - header.length);
        for (const raw of Buffer.concat([header, rest]).toString().split('\n')) {
          const line = raw.trim();
          const hasId = line.startsWith('# pg_map_id:');
          if (!line || (!hasId && line.startsWith('#'))) continue;
          if (/^# pg_map_id:\s*[a-f0-9]{1,64}$/.test(line)) {
            result.files.push({ path, kind: 'proguard', bytes: stat.size });
          } else if (hasId || /^[\w.$-]+ -> [\w.$-]+:$/.test(line)) {
            result.skipped.push({
              path,
              reason: 'an R8 or ProGuard mapping without a pg_map_id: plain ProGuard and very old R8 do not write one, so the server could not match it to reports; build with R8 from Android Gradle Plugin 8 or later',
            });
          }
          break;
        }
        return;
      } else return;
      result.files.push({ path, kind, bytes: stat.size });
    } finally {
      closeSync(fd);
    }
  }

  for (const path of paths) visit(path, true);
  const byPath = (a: { path: string }, b: { path: string }) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  result.files.sort(byPath);
  result.skipped.sort(byPath);
  return result;
}
