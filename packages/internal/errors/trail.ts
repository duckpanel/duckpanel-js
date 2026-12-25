/** What a crumb is about: an event, a screen, a log line, a network call, or anything else. */
export type CrumbKind = 'event' | 'screen' | 'log' | 'network' | 'custom';

/** One step of what the app was doing before an error. */
export interface Crumb {
  /** When it happened, in epoch milliseconds. */
  t: number;
  kind: CrumbKind;
  message: string;
  data?: Record<string, unknown>;
}

/** The wire's cap: `$trail` holds at most 100 crumbs. */
export const MAX_CRUMBS = 100;

/** The wire's cap: one crumb's JSON is at most 2 KiB. */
export const MAX_CRUMB_BYTES = 2048;

/**
 * The last crumbs before an error, oldest first. A report carries a snapshot of it.
 *
 * A crumb is capped as it goes in: data that would push it past 2 KiB is dropped, and a
 * message that is still too long is cut. The whole report's own 64 KiB budget is enforced
 * later, by `buildReport`, which drops the oldest crumbs first.
 */
export class Trail {
  private readonly max: number;
  private crumbs: Crumb[] = [];

  constructor(max = MAX_CRUMBS, private readonly changed?: () => void) {
    this.max = max;
  }

  add(crumb: Crumb): void {
    this.crumbs.push(fit(crumb));
    if (this.crumbs.length > this.max) this.crumbs.splice(0, this.crumbs.length - this.max);
    this.changed?.();
  }

  /** A copy, oldest first, so a report never edits the trail it came from. */
  snapshot(): Crumb[] {
    return this.crumbs.slice();
  }

  /** Forgets every crumb, so a logout leaves a trail for the next user and nothing else. */
  clear(): void {
    this.crumbs = [];
  }
}

/** One crumb at the 2 KiB cap: every string in it made well-formed, the data goes first, then the message is cut. */
export function fit(crumb: Crumb): Crumb {
  const message = wellFormed(crumb.message);
  let fitted: Crumb;
  try {
    fitted = fitWithinCap({ t: crumb.t, kind: crumb.kind, message, data: crumb.data });
  } catch {
    // A data object JSON cannot encode (a cycle, a BigInt) must never throw into the app:
    // the crumb keeps what it can say, and the data that cannot travel is dropped.
    return { t: crumb.t, kind: crumb.kind, message };
  }
  return fitted;
}

function fitWithinCap(crumb: Crumb): Crumb {
  const whole: Crumb = { t: crumb.t, kind: crumb.kind, message: crumb.message };
  if (crumb.data !== undefined) whole.data = wellFormedValue(crumb.data);
  if (byteLength(JSON.stringify(whole)) <= MAX_CRUMB_BYTES) return whole;

  // No data: the message is what a reader needs to know what the app was doing.
  let message = crumb.message;
  while (message.length > 0 && byteLength(JSON.stringify({ ...whole, data: undefined, message })) > MAX_CRUMB_BYTES) {
    // In bytes, and never inside a character: a lone surrogate is not JSON the server takes.
    message = truncateBytes(message, Math.floor(byteLength(message) * 0.9));
  }
  return { t: crumb.t, kind: crumb.kind, message };
}

/** A string's size in bytes, which is what the wire caps count. */
export function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** `text` cut to at most `max` bytes, never in the middle of a character. */
export function truncateBytes(text: string, max: number): string {
  if (byteLength(text) <= max) return text;
  let bytes = 0;
  let end = 0;
  for (const character of text) {
    bytes += byteLength(character);
    if (bytes > max) break;
    end += character.length;
  }
  return text.slice(0, end);
}

/**
 * `text` with every lone surrogate replaced by U+FFFD. `serde_json` refuses an unpaired
 * surrogate escape, and one refusal drops the batch the report travelled in; the SDK's own
 * cuts no longer create one, but the app's strings can already hold one.
 */
export function wellFormed(text: string): string {
  let out = '';
  for (const character of text) {
    // Iteration yields whole code points, so the only one-unit characters left here are
    // halves of a pair: a well-formed pair comes back as two units.
    out += character.length === 1 && isSurrogate(character.charCodeAt(0)) ? '\ufffd' : character;
  }
  return out;
}

function isSurrogate(unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdfff;
}

/**
 * `value` with every string in it made well-formed, read back through the JSON it travels
 * as: a crumb's data and a report's context are free-form, so one lone surrogate anywhere
 * inside them costs the batch. A value JSON cannot encode comes back as it went in, and
 * whoever holds it drops it (`fit`, `holdToBudget`) — the SDK never throws into the app.
 *
 * shortcut: a lone surrogate in a *key* is not repaired, only in a value; upgrade if an app
 * is seen to send one.
 */
export function wellFormedValue<T>(value: T): T {
  try {
    const json = JSON.stringify(value, (_key, inner) => (typeof inner === 'string' ? wellFormed(inner) : inner));
    return JSON.parse(json) as T;
  } catch {
    return value;
  }
}
