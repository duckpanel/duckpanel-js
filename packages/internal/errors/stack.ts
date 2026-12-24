import { deviceFile } from '../route';
import { truncateBytes } from './trail';

/**
 * A stack trace, parsed into frames.
 *
 * Three engines write a trace in three shapes, and every SDK (web now, React Native in
 * Plan 9 task 9) hands what it caught to this one parser:
 *
 * - V8 (Chrome, Node): `    at loadVault (https://app.test/x.js:1:48213)`
 * - JSC / Safari:      `loadVault@https://app.test/x.js:10:20`
 * - Hermes, release:   `    at loadVault (address at index.android.bundle:1:48213)`
 * - Hermes, no map:    `    at loadVault (index.android.bundle:1:40000)`
 *
 * **The column base.** The wire's `$frames[*].column` is 0-based for every SDK — decided by
 * the server's symbolication (`server/src/errors/symbolicate.rs`), which looks a frame's
 * generated column up in the map as it came. A V8 / JSC / Metro trace counts its column from
 * one, so it is moved down by one here. A Hermes `address at` column is a **bytecode offset**,
 * which is already 0-based — the composed map keys on it — so it travels as it is.
 */
export interface Frame {
  function?: string;
  file?: string;
  line?: number;
  column?: number;
  in_app?: boolean;
}

/** The wire's cap: `$frames` holds at most 100 frames. */
export const MAX_FRAMES = 100;

/** The wire's cap: each string field of a frame is at most 1 KiB. */
export const MAX_FRAME_FIELD_BYTES = 1024;

/** The frames of a trace, outermost first, at most `MAX_FRAMES` of them. */
export function parseStack(stack: string, keepFullPaths = false): Frame[] {
  const frames: Frame[] = [];
  for (const raw of stack.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    // A V8 or Hermes frame starts with `at `; a JSC one always names its file after an `@`.
    const frame = line.startsWith('at ')
      ? parseV8(line.slice('at '.length))
      : line.includes('@')
        ? parseJsc(line)
        : null;
    if (!frame) continue; // the `TypeError: boom` header, and anything else that is not a frame
    const file = keepFullPaths ? frame.file : deviceFile(frame.file!);
    if (file) frame.file = cut(file);
    else delete frame.file;
    frames.push(frame);
    if (frames.length === MAX_FRAMES) break;
  }
  return frames;
}

/** `fn (location)`, or a bare `location`, with a Hermes bytecode marker on the location. */
function parseV8(body: string): Frame | null {
  const named = /^(.+?) \((.+)\)$/.exec(body);
  const fn = named?.[1]?.trim();
  let location = (named?.[2] ?? body).trim();
  let bytecode = false;
  if (location.startsWith('address at ')) {
    bytecode = true;
    location = location.slice('address at '.length).trim();
  }
  return frameOf(fn, location, !bytecode);
}

/** `fn@location`, or `@location` for the anonymous one. */
function parseJsc(body: string): Frame | null {
  const at = body.lastIndexOf('@');
  const fn = body.slice(0, at).trim();
  const location = body.slice(at + 1).trim();
  return frameOf(fn || undefined, location, true);
}

/**
 * One frame, with the column moved to the wire's 0-based base when the trace counts from one.
 * A location that is not `file:line:col` (native code, `<anonymous>`) has no line to map.
 */
function frameOf(fn: string | undefined, location: string, oneBased: boolean): Frame | null {
  if (!location) return null;

  const frame: Frame = {};
  if (fn) frame.function = cut(fn);

  const withColumn = /^(.+):(\d+):(\d+)$/.exec(location);
  const withLine = withColumn ? null : /^(.+):(\d+)$/.exec(location);
  frame.file = withColumn?.[1] ?? withLine?.[1] ?? location;
  if (withColumn) {
    frame.line = Number(withColumn[2]);
    frame.column = oneBased ? Math.max(0, Number(withColumn[3]) - 1) : Number(withColumn[3]);
  } else if (withLine) {
    frame.line = Number(withLine[2]);
  }
  frame.in_app = isAppCode(frame.file);
  return frame;
}

/**
 * The app's own code, as opposed to a library or the engine. `<anonymous>` is a frame the
 * engine generated, so it is nobody's source either.
 */
function isAppCode(file: string | undefined): boolean {
  if (!file) return false;
  if (file.includes('node_modules')) return false;
  if (file === 'native' || file.includes('[native code]') || file.includes('<anonymous>')) return false;
  return true;
}

/**
 * A frame's string field, held to the wire's 1 KiB, which counts UTF-8 bytes rather than
 * code units. `truncateBytes` also never cuts a character in half: a lone surrogate is not
 * JSON the server accepts.
 */
function cut(text: string): string {
  return truncateBytes(text, MAX_FRAME_FIELD_BYTES);
}
