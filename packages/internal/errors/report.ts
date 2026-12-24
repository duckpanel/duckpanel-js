import { parseStack, type Frame } from './stack';
import { MAX_CRUMBS, type Crumb, byteLength, fit, truncateBytes, wellFormed, wellFormedValue } from './trail';

/** The event name a report travels under. Never tracked by an app: it is the SDK's own. */
export const ERROR_EVENT = '$error';

/** The wire's cap on `$error_message`. */
export const MAX_MESSAGE_BYTES = 8 << 10;

/**
 * The cap on the report's own free strings — `$error_type`, `$release`, `$debug_id`,
 * `$update_id`. The server reads them with `check_value`, which refuses a value over 8 KiB
 * and with it the whole batch, so they get the frame field's 1 KiB instead: an app's name for
 * its error, a build id and an update id are far shorter than that.
 */
export const MAX_REPORT_FIELD_BYTES = 1 << 10;

/** The wire's cap on a whole `$error` event's props. */
export const MAX_REPORT_BYTES = 64 << 10;

/**
 * Last look at a report before it is sent: return it, edit it, or `null` to drop it (§7.4).
 * Shared by both SDKs: the web page's capture and the React Native one take the same hook.
 */
export type BeforeSend = (report: Record<string, unknown>) => Record<string, unknown> | null;

/**
 * Held back from the budget for what the client puts around a report before the wire counts
 * it: the super props, the auto props and `$session_id` (`Client`'s `enqueue`). A report
 * trimmed to exactly the cap is one the server refuses — with the whole batch.
 */
export const CLIENT_PROPS_RESERVE_BYTES = 1 << 10;

export interface ReportOptions {
  keepFullPaths?: boolean;
  /** The app caught it, rather than the platform's crash handler. */
  handled: boolean;
  fatal: boolean;
  /** The crumbs before the error, oldest first: usually `client.trailSnapshot()`. */
  trail: Crumb[];
  context?: Record<string, unknown>;
  /** The debug id of the bundle the frames came from: how the map is found (§7.7). */
  debugId?: string;
  /** `<app version>+<build>`. */
  release?: string;
  screenName?: string;
  /** The Expo OTA update id. */
  updateId?: string;
  environment: 'production' | 'development';
  /** The limiter's `repeats`: this report stands for that many suppressed ones. */
  repeats?: number;
}

/**
 * The `$error` props of the wire (Plan 9 task 1), from a thrown value.
 *
 * The caps are the server's: the message is held to 8 KiB, and the whole report to 64 KiB.
 * The per-part caps are the smaller ceiling each part is held to — 100 crumbs at 2 KiB each
 * already exceed 64 KiB — so the budget is enforced here, oldest trail crumbs first and then
 * the deepest frames, because the top frames are what an issue is fingerprinted on.
 *
 * Every string that leaves is one the wire accepts: capped here, and well-formed, because
 * `serde_json` refuses a lone surrogate and a refused value costs the whole batch.
 */
export function buildReport(err: unknown, opts: ReportOptions): Record<string, unknown> {
  const isError = err instanceof Error;
  const report: Record<string, unknown> = {
    $error_type: field(isError ? err.name : 'NonError'),
    // A thrown string has no stack: `String(value)` is the whole of what is known about it.
    $error_message: isError ? messageOf(err) : truncateBytes(wellFormed(print(err)), MAX_MESSAGE_BYTES),
    $frames: isError ? parseStack(err.stack ?? '', opts.keepFullPaths) : [],
    $trail: opts.trail.slice(-MAX_CRUMBS).map(fit),
    $mechanism: 'exception',
    $handled: opts.handled,
    $fatal: opts.fatal,
    $repeats: opts.repeats ?? 0,
    $environment: opts.environment,
  };
  // An empty string is the same as nothing: the server defaults each of these.
  if (opts.debugId) report.$debug_id = field(opts.debugId);
  if (opts.screenName) report.$screen_name = opts.screenName;
  if (opts.release) report.$release = field(opts.release);
  if (opts.updateId) report.$update_id = field(opts.updateId);
  if (opts.context) report.$context = wellFormedValue(opts.context);

  holdToBudget(report, MAX_REPORT_BYTES - CLIENT_PROPS_RESERVE_BYTES);
  return report;
}

/** A report's own string field: well-formed, and inside `check_value`'s 8 KiB with room to spare. */
function field(text: string): string {
  return truncateBytes(wellFormed(text), MAX_REPORT_FIELD_BYTES);
}

/**
 * Fold one level of cause into the message, keeping the outer error's frames.
 * If reading the cause throws, only the clause is lost.
 *
 * The cause gives way to the cap: the outer message is the app's own words, so it keeps its
 * bytes, and the clause is cut from its end.
 */
function messageOf(err: Error): string {
  const message = truncateBytes(wellFormed(err.message), MAX_MESSAGE_BYTES);
  const cause = describeCause(err);
  if (cause === undefined) return message;
  const clause = ` (cause: ${wellFormed(cause)})`;
  return message + truncateBytes(clause, MAX_MESSAGE_BYTES - byteLength(message));
}

/**
 * For any object with a string message, read only its message and optional name.
 * Other fields may contain secrets.
 */
function describeCause(err: Error): string | undefined {
  try {
    const cause = err.cause;
    switch (typeof cause) {
      case 'string':
      case 'number':
      case 'boolean':
      case 'bigint':
        return String(cause);
      case 'object': {
        if (cause === null) return undefined;
        const { message, name } = cause as { message?: unknown; name?: unknown };
        if (typeof message !== 'string') return undefined;
        return typeof name === 'string' && name ? `${name}: ${message}` : message;
      }
    }
  } catch {
    return undefined;
  }
}

/**
 * `String(value)`, which no thrown value may refuse: `String(Object.create(null))` and a
 * `toString` that throws both throw, and "the SDK never throws into the app" cannot be
 * left to the caller's `try`. Exported for the two captures, which print console arguments.
 */
export function print(value: unknown): string {
  try {
    return String(value);
  } catch {
    return '<unprintable>';
  }
}

/**
 * Drops content until the report fits `budget` bytes: the trail first, oldest crumb first,
 * then the frames from the bottom up, and the context only as a last resort. `buildReport`
 * holds a report to its own budget; `Client.sendError` holds it again to what is left once
 * the props the client merges around it are counted. A report `beforeSend` reshaped may
 * lack either list, and the lists it has are copied, never cut in place.
 */
export function holdToBudget(report: Record<string, unknown>, budget: number): void {
  // A context JSON cannot encode (a cycle, a BigInt) costs only the context: without this
  // the trimming below would throw away the trail and the frames chasing a size it can
  // never read, and the app would lose the report entirely.
  if (sizeOf(report) === undefined) delete report.$context;
  const fits = (): boolean => {
    const size = sizeOf(report);
    return size !== undefined && size <= budget;
  };

  if (Array.isArray(report.$trail)) {
    const trail = [...(report.$trail as Crumb[])];
    report.$trail = trail;
    while (trail.length > 0 && !fits()) trail.shift();
  }

  if (Array.isArray(report.$frames)) {
    const frames = [...(report.$frames as Frame[])];
    report.$frames = frames;
    while (frames.length > 0 && !fits()) frames.pop();
  }

  if (!fits()) delete report.$context;
}

/** The report's size in bytes, or `undefined` when a prop JSON cannot encode it at all. */
function sizeOf(report: Record<string, unknown>): number | undefined {
  try {
    return byteLength(JSON.stringify(report));
  } catch {
    return undefined;
  }
}
