import { gzip } from './gzip';
import { capLog, mergeLogs } from './log';
import { screenBlocked } from './match';

export interface Shot {
  type: 'image/jpeg' | 'image/png' | 'image/webp';
  encode(step: 0 | 1): Uint8Array | null;
}
export type ScreenshotSource = (request: { mask: boolean }) => Promise<Shot | null> | Shot | null;
/** More recent lines the platform holds (a phone's own log), read when a report takes a log. */
export type LogSource = () => Promise<string[]>;
export type AttachOn = 'unhandled' | 'all';
export interface AttachmentInfo {
  kind: 'screenshot' | 'log';
  screenName: string | null;
  errorType: string;
  handled: boolean;
  fatal: boolean;
  lines: string[] | null;
}
export interface Held {
  id: string;
  kind: 'screenshot' | 'log';
  type: string;
  body: Uint8Array;
  capturedAt: number;
  attempts: number;
  dueAt: number;
  token?: string;
}
export interface AttachmentOptions {
  attachScreenshot?: boolean;
  attachLogs?: boolean;
  attachOn?: AttachOn;
  noScreenshotOn?: string[];
  mask?: boolean;
  beforeAttachment?: (info: AttachmentInfo) => boolean;
}

export type Attachments = Held[] | Promise<Held[]>;

export class AttachmentCapture {
  readonly screenshots: boolean;
  readonly logs: boolean;
  private readonly patterns: string[];
  private readonly all: boolean;
  private readonly mask: boolean;
  private readonly veto?: AttachmentOptions['beforeAttachment'];
  readonly preparing = new WeakMap<Promise<Held[]>, { slots: number; finish: () => Held[] }>();
  private warned = false;
  private last = -Infinity;

  constructor(opts: AttachmentOptions) {
    const patterns = opts.noScreenshotOn;
    const valid = patterns === undefined || (Array.isArray(patterns) && Array.from(patterns).every(p => typeof p === 'string'));
    if (!valid) console.warn('duckpanel: noScreenshotOn must be an array of strings');
    this.patterns = valid && patterns ? [...patterns] : [];
    this.screenshots = valid && opts.attachScreenshot === true;
    this.logs = opts.attachLogs === true;
    this.all = opts.attachOn === 'all';
    if (!this.all && opts.attachOn !== undefined && opts.attachOn !== 'unhandled') {
      console.warn('duckpanel: invalid attachOn, using unhandled');
    }
    this.mask = opts.mask !== false;
    this.veto = opts.beforeAttachment;
  }

  private allows(info: AttachmentInfo): boolean {
    if (!this.veto) return true;
    try {
      const result = this.veto(info);
      if (typeof result === 'boolean') return result;
      void Promise.resolve(result).catch(() => {});
    } catch { /* A failed veto drops only this item. */ }
    if (!this.warned) {
      this.warned = true;
      console.warn('duckpanel: beforeAttachment must return true or false');
    }
    return false;
  }

  prepare(report: Record<string, unknown>, source: ScreenshotSource | undefined, lines: string[],
    clock: () => number, newId: () => string, slots: number, more?: LogSource): Attachments | undefined {
    const handled = report.$handled === true;
    const fatal = report.$fatal === true;
    if (report.$mechanism !== 'exception' || (!this.all && report.$handled !== false && !fatal)) return;
    const screenName = typeof report.$screen_name === 'string' ? report.$screen_name : null;
    const errorType = typeof report.$error_type === 'string' ? report.$error_type : '';
    const fields = { handled, fatal, screenName, errorType };
    const capturedAt = Date.now();
    const ready: Held[] = [];
    const pending: Promise<void>[] = [];
    let closed = false;
    function keep(kind: Held['kind'], type: string, body: Uint8Array | null) {
      if (closed || !body?.length) return;
      const item = { id: newId(), kind, type, body, capturedAt, attempts: 0, dueAt: 0 };
      if (kind === 'screenshot') ready.unshift(item);
      else ready.push(item);
    }
    function encode(shot: Shot | null) {
      if (closed || !shot) return;
      let bytes = shot.encode(0);
      if (bytes && bytes.length > 307200) bytes = shot.encode(1);
      if (bytes && bytes.length <= 307200) keep('screenshot', shot.type, bytes);
    }
    if (slots && this.screenshots && source && !screenBlocked(this.patterns, screenName ?? undefined)
      && clock() - this.last >= 2000 && this.allows({ ...fields, kind: 'screenshot', lines: null })) {
      this.last = clock();
      try {
        const shot = source({ mask: this.mask });
        if (shot instanceof Promise) pending.push(shot.then(encode));
        else encode(shot);
      } catch { /* Still try the log. */ }
    }
    const log = (all: string[]): Promise<void> | void => {
      if (closed || !all.length) return;
      const info: AttachmentInfo = { ...fields, kind: 'log', lines: capLog(all) };
      if (this.allows(info) && info.lines?.length) {
        try {
          const body = gzip(new TextEncoder().encode(capLog(info.lines).join('\n')));
          if (body instanceof Promise) return body.then(bytes => keep('log', 'text/plain', bytes));
          keep('log', 'text/plain', body);
        } catch { /* A missing log must not cost the report. */ }
      }
    };
    if (this.logs && (lines.length || more) && ready.length + pending.length < slots) {
      if (more) {
        // The source's lines join the ring's; a source that fails or misses its deadline leaves the ring alone.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<string[]>(resolve => { timer = setTimeout(resolve, 1500, []); });
        const read = new Promise<unknown>(resolve => resolve(more()));
        pending.push(Promise.race([read, late])
          .then(extra => Array.isArray(extra) ? extra.filter(line => typeof line === 'string') : [], () => [])
          .then(extra => { clearTimeout(timer); return log(mergeLogs(extra, lines)); }));
      } else {
        const body = log(lines);
        if (body) pending.push(body);
      }
    }
    if (!pending.length) return ready.length ? ready : undefined;
    let finish!: () => Held[];
    const result = new Promise<Held[]>(resolve => {
      finish = () => {
        closed = true;
        clearTimeout(timer);
        resolve(ready);
        return ready;
      };
      const timer = setTimeout(finish, 2000);
      void Promise.allSettled(pending).then(finish);
    });
    this.preparing.set(result, { slots: pending.length + ready.length, finish });
    return result;
  }
}
