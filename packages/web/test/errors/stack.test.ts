import { expect, test } from 'vitest';

import { MAX_FRAME_FIELD_BYTES, parseStack } from '../../src/errors/stack';
import { byteLength } from '../../src/errors/trail';
import { jsonHasLoneSurrogate } from './surrogates';

// Synthetic traces only: no real app, message, key material or prekey id in this file.

/** What Chrome and Node write: `at fn (file:line:col)`, a 1-based column. */
const V8 = [
  'TypeError: boom',
  '    at loadVault (https://app.test/assets/index-abc.js:1:48213)',
  '    at save (https://app.test/assets/index-abc.js:2:7)',
  '    at Array.map (<anonymous>)',
  '    at render (https://app.test/node_modules/some-lib/index.js:3:9)',
].join('\n');

/** What JavaScriptCore and Safari write: `fn@file:line:col`, also 1-based. */
const JSC = [
  'boom@https://app.test/assets/app.js:10:20',
  'global code@https://app.test/assets/app.js:30:5',
  '@[native code]',
].join('\n');

/** What Hermes writes in a release build: the column is a bytecode offset (0-based). */
const HERMES = [
  'Error: boom',
  '    at loadVault (address at index.android.bundle:1:48213)',
  '    at anonymous (index.android.bundle:1:40000)',
].join('\n');

test('parses_v8_jsc_and_hermes_traces', () => {
  const v8 = parseStack(V8);
  expect(v8).toHaveLength(4);
  expect(v8[0]).toEqual({
    function: 'loadVault',
    file: 'https://app.test/assets/index-abc.js',
    line: 1,
    // 1-based in the trace, 0-based on the wire: the server maps generated columns as they are.
    column: 48212,
    in_app: true,
  });
  expect(v8[1]).toEqual({
    function: 'save',
    file: 'https://app.test/assets/index-abc.js',
    line: 2,
    column: 6,
    in_app: true,
  });

  const jsc = parseStack(JSC);
  expect(jsc[0]).toEqual({
    function: 'boom',
    file: 'https://app.test/assets/app.js',
    line: 10,
    column: 19,
    in_app: true,
  });
  expect(jsc[1]).toEqual({
    function: 'global code',
    file: 'https://app.test/assets/app.js',
    line: 30,
    column: 4,
    in_app: true,
  });

  const hermes = parseStack(HERMES);
  expect(hermes).toHaveLength(2);
  // `address at` is a bytecode offset, which the composed map keys on: it travels as it is.
  expect(hermes[0]).toEqual({
    function: 'loadVault',
    file: 'index.android.bundle',
    line: 1,
    column: 48213,
    in_app: true,
  });
  // A Hermes frame without `address at` is a character column like every other trace's.
  expect(hermes[1]).toEqual({
    function: 'anonymous',
    file: 'index.android.bundle',
    line: 1,
    column: 39999,
    in_app: true,
  });

  // The header line is not a frame.
  expect(v8.map((frame) => frame.function)).not.toContain(undefined);
});

test('marks_node_modules_frames_not_in_app', () => {
  const [anonymous, library] = parseStack(V8).slice(2);

  // `<anonymous>` is the engine's own frame, not the app's code.
  expect(anonymous).toMatchObject({ function: 'Array.map', in_app: false });
  // A minified library frame is not the app's code either.
  expect(library).toMatchObject({ file: expect.stringContaining('node_modules'), in_app: false });
  expect(parseStack(JSC)[2]).toMatchObject({ file: '[native code]', in_app: false });

  // At most 100 frames, each string field held to the wire's 1 KiB.
  const many = Array.from({ length: 150 }, (_, i) => `    at fn${i} (file.js:${i + 1}:2)`).join('\n');
  const frames = parseStack(many);
  expect(frames).toHaveLength(100);
  expect(frames[99]!.function).toBe('fn99');

  const long = `    at ${'f'.repeat(5000)} (file.js:1:2)`;
  expect(parseStack(long)[0]!.function).toHaveLength(1024);
});

test('a_frame_field_is_capped_in_bytes_not_code_units', () => {
  // The wire (server/src/ingest/wire.rs) compares the field's UTF-8 length to 1 KiB, so a
  // field of 1,000 two-byte characters is 2,000 bytes: it would pass a code-unit cap and
  // be refused, dropping the batch the report was in.
  const wide = `    at ${'é'.repeat(1000)} (file.js:1:2)`;
  const [frame] = parseStack(wide);
  expect(byteLength(frame!.function!)).toBeLessThanOrEqual(MAX_FRAME_FIELD_BYTES);
  expect(frame!.function).toBe('é'.repeat(512));
});

test('a_cut_never_splits_a_surrogate_pair', () => {
  // An emoji straddles the 1 KiB cut: a code-unit slice would keep half of it, and JSON
  // cannot carry a lone surrogate, so the server would refuse the whole batch.
  const straddle = `    at ${'a'.repeat(1023)}👋 (file.js:1:2)`;
  const [frame] = parseStack(straddle);

  expect(frame!.function).toBe('a'.repeat(1023));
  // The frame as it travels, not a round trip of it: `parse(stringify(x))` returns `x` even
  // with half an emoji in it, while the server refuses the escape and drops the batch.
  expect(jsonHasLoneSurrogate(JSON.stringify(frame))).toBe(false);
});

test('a_hermes_release_stack_that_starts_at_the_caller_parses', () => {
  // What Error.captureStackTrace(wrapper, helperFn) leaves: the header, then the caller first.
  // Hand-written: this pins the parser, not Hermes's real output.
  const frames = parseStack([
    'Error: journal: open-store failed',
    '    at openJournal (address at index.android.bundle:1:48213)',
    '    at anonymous (address at index.android.bundle:1:9001)',
  ].join('\n'));
  expect(frames[0]).toEqual({ function: 'openJournal', file: 'index.android.bundle', line: 1, column: 48213, in_app: true });
  expect(frames).toHaveLength(2);
});

test('a_header_only_stack_has_no_frames', () => {
  expect(parseStack('Error: journal: open-store failed')).toEqual([]);
});

test('classifies device frames before shortening and omits a missing filename', () => {
  const frames = parseStack('at /app/node_modules/lib/index.js:1:2\nat file:///app/dist/:2:3');
  expect(frames[0]).toMatchObject({ file: '/index.js', in_app: false });
  expect(frames[1]).not.toHaveProperty('file');
});

test('keeps Metro URLs and shortens absolute release bundle paths', () => {
  const url = 'http://localhost:8081/index.bundle?platform=ios&dev=true';
  expect(parseStack('at ' + url + ':1:2')[0]?.file).toBe(url);
  expect(parseStack('at address at /data/app/dist/index.android.bundle:1:42')[0])
    .toMatchObject({ file: '/index.android.bundle', column: 42 });
});
