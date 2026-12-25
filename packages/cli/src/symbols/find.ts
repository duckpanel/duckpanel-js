import { closeSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { Refused } from '../../../web/src/upload/flatten';

export type SymbolKind = 'dsym' | 'elf' | 'pdb' | 'portablepdb' | 'proguard';
export interface SymbolFile { path: string; kind: SymbolKind; bytes: number; buildId?: string }
export interface Found { il2cpp: { id: string; library: string }[]; ignored: { build: number; copies: number }; files: SymbolFile[]; skipped: { path: string; reason: string }[] }

const pdb = Buffer.from('Microsoft C/C++ MSF 7.00\r\n\x1aDS\0\0\0');
const thin = ['feedface', 'feedfacf', 'cefaedfe', 'cffaedfe'];
const mach = [...thin, 'cafebabe', 'bebafeca'];

function read(fd: number, offset: number, length: number) {
  const data = Buffer.alloc(length);
  return data.subarray(0, readSync(fd, data, 0, length, offset));
}

function machUuid(fd: number, header: Buffer, bytes: number, offset = 0) {
  const little = header[0] !== 0xfe;
  const uint = (b: Buffer, at: number) => little ? b.readUInt32LE(at) : b.readUInt32BE(at);
  let pos = uint(header, 0) === 0xfeedfacf ? 32 : 28;
  if (header.length < pos) return;
  const end = pos + uint(header, 20);
  if (end > bytes) return;
  const count = uint(header, 16);
  for (let i = 0; i < count && pos + 8 <= end; i++) {
    const cmd = read(fd, offset + pos, 8);
    if (cmd.length < 8) return;
    const size = uint(cmd, 4);
    if (size < 8 || pos + size > end) return;
    if (uint(cmd, 0) === 0x1b && size >= 24) {
      const id = read(fd, offset + pos + 8, 16).toString('hex');
      if (id.length === 32) return id.replace(/(.{8})(....)(....)(....)(.{12})/, '$1-$2-$3-$4-$5');
    }
    pos += size;
  }
}

function* machIds(fd: number, header: Buffer, bytes: number) {
  const magic = header.toString('hex', 0, 4);
  if (thin.includes(magic)) yield machUuid(fd, header, bytes);
  if (header.length < 8 || (magic !== 'cafebabe' && magic !== 'cafebabf')) return;
  const wide = magic === 'cafebabf';
  const stride = wide ? 32 : 20;
  const count = header.readUInt32BE(4);
  if (count > 64) return;
  const end = 8 + count * stride;
  if (end > bytes) return;
  for (let pos = 8; pos < end; pos += stride) {
    const arch = read(fd, pos, stride);
    if (arch.length < stride) return;
    const offset = wide ? Number(arch.readBigUInt64BE(8)) : arch.readUInt32BE(8);
    const size = wide ? Number(arch.readBigUInt64BE(16)) : arch.readUInt32BE(12);
    if (offset < end || offset + size > bytes) continue;
    const slice = read(fd, offset, Math.min(size, 32));
    if (thin.includes(slice.toString('hex', 0, 4))) yield machUuid(fd, slice, size, offset);
  }
}

const stripped = 'stripped: no symbols';
interface ElfInfo { id?: string; debug: boolean }

function elfReason(fd: number, header: Buffer, bytes: number, elf: ElfInfo): string | undefined {
  const invalid = 'not a readable ELF';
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

  function buildId(pos: number, size: number) {
    const end = pos + size;
    if (end > bytes) return;
    while (pos + 12 <= end) {
      const note = read(fd, pos, 12);
      if (note.length < 12) return;
      const names = uint(note, 0);
      const length = uint(note, 4);
      const desc = pos + 12 + Math.ceil(names / 4) * 4;
      if (desc + length > end) return;
      if (names === 4 && uint(note, 8) === 3 && length && length <= 4096 &&
          read(fd, pos + 12, 4).toString() === 'GNU\0') {
        const id = read(fd, desc, length);
        if (id.length === length) return id.toString('hex');
      }
      pos = desc + Math.ceil(length / 4) * 4;
    }
  }

  if (half(16) === 1) return 'object';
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
    const length = wide ? 40 : 24;
    const field = read(fd, table + i * stride, length);
    if (field.length !== length) return invalid;
    if (!elf.id && uint(field, 4) === 7) {
      const id = buildId(word(field, wide ? 24 : 16), word(field, wide ? 32 : 20));
      if (id) elf.id = id;
    }
    const offset = uint(field, 0);
    if (offset >= size) return invalid;
    const name = read(fd, names + offset, Math.min(13, size - offset)).toString('latin1');
    if (/^\.z?debug_info\0/.test(name)) elf.debug = true;
    if (name.startsWith('.symtab\0')) found = true;
  }
  return found || elf.debug ? undefined : stripped;
}

export function findSymbolFiles(paths: string[]): Found {
  const strippedIds = new Map<string, string>();
  const best = new Map<string, { file: SymbolFile; debug: boolean }>();
  const libraries = new Map<string, string>();
  function remember(id: string | undefined, path: string) {
    if (!id) return;
    const previous = libraries.get(id);
    if (!previous || path < previous) libraries.set(id, path);
  }
  const result: Found = { il2cpp: [], ignored: { build: 0, copies: 0 }, files: [], skipped: [] };
  const roots = new Set(paths.map(path => resolve(path)));
  const seen = new Set<string>();
  function visit(path: string, topLevel = false, build = false) {
    const key = resolve(path);
    if (seen.has(key)) return;
    seen.add(key);
    try {
      inspect(path, roots.has(key), build);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!code) throw error;
      if (topLevel && code === 'ENOENT') throw new Refused(`path does not exist: ${path}`);
      result.skipped.push({ path, reason: `not readable: ${code}` });
    }
  }

  function inspect(path: string, topLevel: boolean, build: boolean) {
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      const ignored = !topLevel && (build || ['CMakeFiles', '.cxx'].includes(basename(path)));
      for (const child of readdirSync(path)) visit(join(path, child), false, ignored);
      return;
    }
    if (!stat.isFile()) return;

    const fd = openSync(path, 'r');
    try {
      const name = basename(path);
      const apple = name === 'GameAssembly.dylib' || name === 'UnityFramework';
      const android = name.startsWith('libil2cpp.');
      const ignored = build && !topLevel;
      const header = read(fd, 0, ignored && !android && !apple ? 4 : 64);
      const magic = header.toString('latin1', 0, 4);
      if (apple) {
        for (const id of machIds(fd, header, stat.size)) remember(id, path);
      }
      if (ignored) {
        if (magic !== '\x7fELF') return;
        result.ignored.build++;
        if (!android) return;
      }
      let kind: SymbolKind;
      if (magic === '\x7fELF') {
        const file: SymbolFile = { path, kind: 'elf', bytes: stat.size };
        const elf: ElfInfo = { debug: false };
        const reason = elfReason(fd, header, stat.size, elf);
        if (android) remember(elf.id, path);
        if (ignored) return;
        if (reason === 'object') {
          result.ignored.build++;
          return;
        }
        if (reason) {
          if (reason === stripped && elf.id) strippedIds.set(path, elf.id);
          result.skipped.push({ path, reason });
          return;
        }
        const { id, debug } = elf;
        if (!id) {
          result.files.push(file);
          return;
        }
        if (path.endsWith('.symbols')) file.buildId = id;
        const previous = best.get(id);
        if (previous) {
          result.ignored.copies++;
          const old = previous.file;
          const rank = Number(!!file.buildId) - Number(!!old.buildId) ||
            Number(debug) - Number(previous.debug) || file.bytes - old.bytes;
          if (rank < 0 || (rank === 0 && path > old.path)) return;
        }
        best.set(id, { file, debug });
        return;
      } else if (magic === 'BSJB') kind = 'portablepdb';
      else if (header.subarray(0, pdb.length).equals(pdb)) kind = 'pdb';
      else if (path.endsWith('.symbols') && thin.includes(header.toString('hex', 0, 4))) {
        const buildId = machUuid(fd, header, stat.size);
        result.files.push({ path, kind: 'dsym', bytes: stat.size, ...(buildId && { buildId }) });
        return;
      } else if (mach.includes(header.toString('hex', 0, 4)) &&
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
  for (const { file } of best.values()) result.files.push(file);
  const byPath = (a: { path: string }, b: { path: string }) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  result.files.sort(byPath);
  result.skipped = result.skipped.filter(({ path }) => {
    const id = strippedIds.get(path);
    if (!id || !best.has(id)) return true;
    result.ignored.copies++;
    return false;
  });
  result.skipped.sort(byPath);
  result.il2cpp = [...libraries.keys()].sort().map(id => ({ id, library: basename(libraries.get(id)!) }));
  return result;
}
