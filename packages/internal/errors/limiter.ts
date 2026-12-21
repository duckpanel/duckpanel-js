/** Whether this report goes, and how many repeats it carries. */
export interface Admit {
  /** `false` means the report was held back; the count rides on the next one sent. */
  send: boolean;
  /** Reports suppressed since the last one admitted for this key. */
  repeats: number;
}

const WINDOW_MS = 60_000;

/**
 * The most keys tracked (C-ERR-4). Past it, the keys whose window has closed are dropped first,
 * then the least recently seen one, so a new error type is never silenced.
 */
const MAX_KEYS = 1000;

/**
 * The limiter's key: an issue is a type, a message and a top frame, which is what the server
 * fingerprints on. Two reports of the same crash share this key, so a storm of it spends one
 * allowance (§7.3). Both SDKs' captures key their limiter with this, so a phone and a page
 * group a crash the same way.
 */
export function limitKey(report: Record<string, unknown>): string {
  const frames = Array.isArray(report.$frames) ? (report.$frames as Record<string, unknown>[]) : [];
  const top = frames[0] ?? {};
  return [report.$error_type, report.$error_message, top.function, top.file, top.line].join('\n');
}

/**
 * The device's error rate limit: at most `perMinute` reports per minute for one key (a
 * fingerprint: type, message and top frame). A storm — an error thrown on every render —
 * is what this exists for, so a suppressed report is only counted, never queued.
 *
 * The key is the caller's: this class never parses a frame. `now` is injectable so a test
 * can drive a fake clock instead of waiting a minute.
 */
export class Limiter {
  private readonly perMinute: number;
  private readonly now: () => number;
  private readonly keys = new Map<string, { admitted: number[]; suppressed: number }>();

  constructor(perMinute = 5, now: () => number = Date.now) {
    this.perMinute = perMinute;
    this.now = now;
  }

  admit(key: string): Admit {
    const at = this.now();
    let state = this.keys.get(key);
    if (state) {
      // A Map keeps insertion order: re-inserting makes its first key the least recently seen.
      this.keys.delete(key);
    } else {
      if (this.keys.size >= MAX_KEYS) this.evict(at);
      state = { admitted: [], suppressed: 0 };
    }
    this.keys.set(key, state);

    // A sliding window, so a burst never gets a second allowance by crossing a minute.
    state.admitted = state.admitted.filter((when) => at - when < WINDOW_MS);
    if (state.admitted.length >= this.perMinute) {
      state.suppressed += 1;
      return { send: false, repeats: 0 };
    }

    state.admitted.push(at);
    const repeats = state.suppressed;
    state.suppressed = 0;
    return { send: true, repeats };
  }

  /**
   * A storm with varying messages is one key per message, so the keys are forgotten once
   * their window has closed. shortcut: a key dropped while it still held suppressed
   * repeats loses that count — the alternative is a map that grows for the process's life.
   */
  private evict(at: number): void {
    for (const [key, state] of this.keys) {
      const newest = state.admitted[state.admitted.length - 1] ?? -Infinity;
      if (at - newest >= WINDOW_MS) this.keys.delete(key);
    }
    if (this.keys.size >= MAX_KEYS) {
      const oldest = this.keys.keys().next().value;
      if (oldest !== undefined) this.keys.delete(oldest);
    }
  }
}
