import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { Refused } from '../../web/src/upload/flatten';
import { findSymbolFiles } from '../src/symbols/find';
import { elf, fatMach, mach } from './fake-symbols';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'symbols-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function file(name: string, data: Buffer | string) {
  const path = join(dir, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
  return path;
}

test.each(['feedface','feedfacf','cefaedfe','cffaedfe','cafebabe','bebafeca'])(
  'finds the DWARF file inside a dSYM bundle (%s)', magic => {
    const path = file('App.dSYM/Contents/Resources/DWARF/App', Buffer.from(magic, 'hex'));
    expect(findSymbolFiles([dir]).files).toEqual([{ path, kind: 'dsym', bytes: 4 }]);
  });

test('ignores a Mach-O outside a dSYM and a Java class', () => {
  file('App', Buffer.from('feedface', 'hex'));
  file('App.class', Buffer.from('cafebabe', 'hex'));
  file('fake.pdb', 'Microsoft C/C++ MSF 7.00');
  file('other.so', '');
  expect(findSymbolFiles([dir])).toMatchObject({ files: [], skipped: [] });
});

test.each([
  ['.symtab', true, true], ['.debug_info', false, false],
  ['.zdebug_info', true, false], ['.symtab', false, true],
] as const)('finds ELF %s (64-bit %s, little endian %s)', (name, wide, little) => {
  const data = elf(name, wide, little);
  const path = file('lib.so', data);
  expect(findSymbolFiles([path]).files).toEqual([{ path, kind: 'elf', bytes: data.length }]);
});

test('skips stripped and malformed ELF files in path order', () => {
  const bad = elf('.symtab');
  bad.writeBigUInt64LE(2n ** 60n, 40);
  const z = file('z', bad);
  const a = file('a', elf('.symtab.extra'));
  expect(findSymbolFiles([z, a])).toMatchObject({ files: [], skipped: [
    { path: a, reason: 'stripped: no symbols' },
    { path: z, reason: 'not a readable ELF' },
  ] });
});

test('finds both PDB formats by magic and sorts paths', () => {
  const z = file('z.bin', 'BSJB');
  const a = file('a', 'Microsoft C/C++ MSF 7.00\r\n\x1aDS\0\0\0');
  expect(findSymbolFiles([z, a]).files).toEqual([
    { path: a, kind: 'pdb', bytes: 32 }, { path: z, kind: 'portablepdb', bytes: 4 },
  ]);
});

test('does not follow symbolic links', () => {
  const target = file('target/file', 'BSJB');
  const link = join(dir, 'link');
  symlinkSync(target, link);
  symlinkSync(dirname(target), join(dir, 'folder'));
  expect(findSymbolFiles([link, dir]).files.map(f => f.path)).toEqual([target]);
});

test('refuses a missing path', () => {
  const missing = join(dir, 'missing');
  expect(() => findSymbolFiles([missing])).toThrow(Refused);
  expect(() => findSymbolFiles([missing])).toThrow(missing);
});

test('reads only the header and section metadata', ctx => {
  const path = file('large', elf('.debug_info'));
  const bytes = 3 * 1024 ** 3;
  try {
    try { truncateSync(path, bytes); } catch { return ctx.skip(); }
    if (statSync(path).blocks * 512 >= bytes) return ctx.skip();
    const start = performance.now();
    expect(findSymbolFiles([path]).files).toEqual([{ path, kind: 'elf', bytes }]);
    expect(performance.now() - start).toBeLessThan(2000);
  } finally {
    rmSync(path);
  }
});

test.skipIf(process.getuid?.() === 0)('skips unreadable files and folders and keeps searching', () => {
  const locked = file('a', 'BSJB');
  const folder = dirname(file('b/hidden', 'BSJB'));
  const path = file('c', 'BSJB');
  const modes = [locked, folder].map(p => statSync(p).mode);
  try {
    chmodSync(locked, 0);
    chmodSync(folder, 0);
    expect(findSymbolFiles([dir])).toMatchObject({
      files: [{ path, kind: 'portablepdb', bytes: 4 }],
      skipped: [locked, folder].map(path => ({ path, reason: 'not readable: EACCES' })),
    });
  } finally {
    chmodSync(locked, modes[0]!);
    chmodSync(folder, modes[1]!);
  }
});

test('reports a file only once across overlapping paths', () => {
  const path = file('app', 'BSJB');
  expect(findSymbolFiles([dir, dir + '/./app']).files).toEqual([
    { path, kind: 'portablepdb', bytes: 4 },
  ]);
});

test('finds an R8 mapping under any name', () => {
  const hash = 'ab12'.repeat(16);
  const data = [
    '# compiler: R8', '# compiler_version: 9.5.29', '# min_api: 24', '# common_typos_disable',
    '# {"id":"com.android.tools.r8.mapping","version":"2.2"}',
    '# pg_map_id: ' + hash, '# pg_map_hash: SHA-256 ' + hash, 'com.example.Foo -> a:',
  ].join('\n');
  const path = file('renamed', data);
  expect(findSymbolFiles([dir]).files).toEqual([{ path, kind: 'proguard', bytes: data.length }]);
});

test('accepts a short pg_map_id in trimmed leading comments', () => {
  const path = file('short', '# R8\n\n  # pg_map_id: 0abc299  \r\na.B -> c:');
  expect(findSymbolFiles([path]).files[0]?.kind).toBe('proguard');
});

test.each([
  'a.B -> c:', '# compiler: R8\ncom.x.Foo$1 -> a_b-2:  \r\n',
  'a.B -> c:\n# pg_map_id: abc', '# pg_map_id: ABC\na.B -> c:',
  '# pg_map_id: ABC\n# pg_map_id: abc\na.B -> c:',
  '# pg_map_id: ' + 'a'.repeat(65) + '\na.B -> c:',
])('skips a mapping without a valid leading pg_map_id: %s', data => {
  const path = file('mapping.txt', data);
  const reason = 'an R8 or ProGuard mapping without a pg_map_id: plain ProGuard and very old R8 do not write one, so the server could not match it to reports; build with R8 from Android Gradle Plugin 8 or later';
  expect(findSymbolFiles([dir])).toMatchObject({ files: [], skipped: [{ path, reason }] });
});

test('ignores other text and mapping headers beyond 8 KiB', () => {
  file('README', '# Project\nRead me');
  file('seeds.txt', 'com.x.Y\ncom.x.Z');
  file('usage.txt', 'com.x.Y:\n    int value');
  file('rules.pro', '# Rules\n-keep class com.x.Y');
  file('late', '#\n'.repeat(4096) + '# pg_map_id: abc\na.B -> c:');
  expect(findSymbolFiles([dir])).toMatchObject({ files: [], skipped: [] });
});

test.each([true, false])('Dart build ids (64-bit little endian: %s)', wide => {
  const id = 'abcdef0123456789abcdef0123456789';
  const header = wide ? 32 : 28;
  const mach = Buffer.alloc(header + 24);
  const view = new DataView(mach.buffer);
  view.setUint32(0, wide ? 0xfeedfacf : 0xfeedface, wide);
  view.setUint32(16, 1, wide);
  view.setUint32(20, 24, wide);
  view.setUint32(header, 27, wide);
  view.setUint32(header + 4, 24, wide);
  mach.write(id, header + 8, 'hex');
  const linux = elf('.symtab', wide, wide, id);
  file('app.symbols', mach);
  file('app', mach);
  file('fat.symbols', Buffer.from('cafebabe', 'hex'));
  file('linux.symbols', linux);
  expect(findSymbolFiles([dir]).files).toMatchObject([
    { kind: 'dsym', buildId: 'abcdef01-2345-6789-abcd-ef0123456789' },
    { kind: 'elf', buildId: id },
  ]);
  file('app.symbols', mach.subarray(0, -1));
  file('linux.symbols', linux.subarray(0, -1));
  file('plain.symbols', elf('.symtab'));
  expect(findSymbolFiles([dir]).files.map(f => f.buildId)).toEqual([undefined, undefined, undefined]);
});

test('counts objects and build folders below the search root', () => {
  file('x.o', elf('.symtab', false, false, '', 1));
  for (const folder of ['CMakeFiles', '.cxx']) {
    file('x/' + folder + '/lib.so', elf('.symtab'));
    file('x/' + folder + '/probe.bin', 'BSJB');
  }
  expect(findSymbolFiles([dir])).toEqual({ il2cpp: [], files: [], skipped: [], ignored: { build: 3, copies: 0 } });
  expect(findSymbolFiles([join(dir, 'x/CMakeFiles')]).files.map(f => f.kind)).toEqual(['elf', 'portablepdb']);
  expect(findSymbolFiles([dir, join(dir, 'x/CMakeFiles')]).files).toHaveLength(2);
});

test.each(['', 'ab'])('keeps libraries with missing or distinct ids (%s)', id => {
  const a = file('libx.so', elf('.symtab', true, true, id));
  const b = file('libx.so.dbg', elf('.debug_info', true, true, id && 'cd'));
  const found = findSymbolFiles([dir]);
  expect(found.files.map(f => [f.path, f.buildId])).toEqual([[a, undefined], [b, undefined]]);
  expect(found.ignored.copies).toBe(0);
});

test.each([
  ['.symtab', 100, 'b'], ['.debug_info', 100, 'a'], ['.debug_info', 0, 'a'],
] as const)('chooses the best copy against %s with %i extra bytes', (section, padding, winner) => {
  const a = file('a', Buffer.concat([elf(section, true, true, 'ab'), Buffer.alloc(padding)]));
  const b = file('b', elf('.debug_info', true, true, 'ab'));
  const found = findSymbolFiles([b, a]);
  expect(found.files.map(f => f.path)).toEqual([join(dir, winner)]);
  expect(found.ignored.copies).toBe(1);
});

test('keeps Dart symbols ahead of larger debug files', () => {
  file('libapp.so.dbg', elf('.debug_info', true, true, 'ab'));
  const path = file('x.symbols', elf('.symtab', true, true, 'ab'));
  const found = findSymbolFiles([dir]);
  expect(found.files).toMatchObject([{ path, buildId: 'ab' }]);
  expect(found.ignored.copies).toBe(1);
});

test('counts only ELF files in CMake build folders', () => {
  file('CMakeFiles/probe.bin', elf('.symtab'));
  file('CMakeFiles/CMakeCache.txt', 'cache');
  expect(findSymbolFiles([dir]).ignored.build).toBe(1);
});

test('counts a stripped copy only when a matching library has symbols', () => {
  const path = file('stripped.so', elf('.text', true, true, 'ab'));
  expect(findSymbolFiles([dir])).toEqual({
    il2cpp: [], files: [], skipped: [{ path, reason: 'stripped: no symbols' }], ignored: { build: 0, copies: 0 },
  });
  const kept = file('merged.so', elf('.symtab', true, true, 'ab'));
  expect(findSymbolFiles([path, kept])).toMatchObject({
    files: [{ path: kept }], skipped: [], ignored: { copies: 1 },
  });
});

test('collects IL2CPP ids across ABIs independently of upload selection', () => {
  const so = file('arm/libil2cpp.so', elf('.symtab', true, true, 'ff'));
  file('arm/libil2cpp.so.dbg', elf('.debug_info', true, true, 'ff'));
  const path = file('x86/libil2cpp.so', elf('.text', true, true, 'aa'));
  file('.cxx/libil2cpp.sym.so', elf('.symtab', true, true, 'bb'));
  expect(findSymbolFiles([join(dir, 'arm/libil2cpp.so.dbg'), dir])).toMatchObject({
    il2cpp: [
      { id: 'aa', library: 'libil2cpp.so' },
      { id: 'bb', library: 'libil2cpp.sym.so' },
      { id: 'ff', library: 'libil2cpp.so' },
    ],
    files: [{ path: so + '.dbg' }], skipped: [{ path, reason: 'stripped: no symbols' }],
    ignored: { build: 1, copies: 1 },
  });
});

test('ignores unrelated libraries and non-Mach-O UnityFramework', () => {
  for (const name of ['libfoo.so', 'libmain.so', 'UnityFramework']) file(name, elf('.symtab', true, true, 'ab'));
  expect(findSymbolFiles([dir]).il2cpp).toEqual([]);
});

const first = 'abcdef01-2345-6789-abcd-ef0123456789';
const second = 'fedcba98-7654-3210-fedc-ba9876543210';

test('reads a thin GameAssembly without uploading it', () => {
  file('GameAssembly.dylib', mach(first));
  expect(findSymbolFiles([dir])).toMatchObject({ files: [], il2cpp: [{ id: first, library: 'GameAssembly.dylib' }] });
});

test.each([false, true])('reads both GameAssembly slices (fat64: %s)', wide => {
  const library = 'GameAssembly.dylib';
  file(library, fatMach(second, first, wide));
  expect(findSymbolFiles([dir])).toMatchObject({ files: [], il2cpp: [{ id: first, library }, { id: second, library }] });
});

test('reads both UnityFramework slices and keeps the dSYM', () => {
  const library = 'UnityFramework';
  const path = file('UnityFramework.framework.dSYM/Contents/Resources/DWARF/UnityFramework', fatMach(first, second));
  expect(findSymbolFiles([dir])).toMatchObject({
    files: [{ path, kind: 'dsym' }], il2cpp: [{ id: first, library }, { id: second, library }],
  });
});

test.each([0xffffffff, 65])('ignores a fat GameAssembly declaring %i slices', count => {
  const header = Buffer.alloc(8 + 65 * 20);
  header.writeUInt32BE(0xcafebabe);
  header.writeUInt32BE(count, 4);
  const slice = mach(first);
  for (let pos = 8; pos < header.length; pos += 20) {
    header.writeUInt32BE(header.length, pos + 8);
    header.writeUInt32BE(slice.length, pos + 12);
  }
  file('GameAssembly.dylib', Buffer.concat([header, slice]));
  expect(findSymbolFiles([dir]).il2cpp).toEqual([]);
});
