import { Frustration, type Click } from '../../internal/frustration';
import { checkGroups, plainObject, validType } from '../../internal/groups';
import { AttachmentCapture, type AttachmentOptions, type Attachments, type Held, type LogSource, type ScreenshotSource } from '../../internal/attachments/attachments';
import { batchAnswer, parseWanted, putAttachment } from '../../internal/attachments/upload';
import { LogRing } from '../../internal/attachments/log';
import { endpointName, locationPath, routeName } from '../../internal/route';
import { resolveEndpoint } from '../../internal/endpoint';
import { releaseProps } from '../../internal/release';
import { Summary } from '../../internal/summary';
import { backoff, clamp, encodeBatch } from '../../internal/wire';
import { autoProps } from './auto';
import { captureFor } from './errors/capture';
import { ERROR_EVENT, MAX_REPORT_BYTES, type BeforeSend, holdToBudget } from './errors/report';
import { type Crumb, Trail, byteLength } from './errors/trail';
import { type KeyValueStorage, defaultStorage, memoryStorage } from './storage';
import { send } from './transport';
import { type Ttl, eventTtlDays, validTtl } from './ttl';
import { callerProps, RESERVED_EVENTS, validateEvent } from './validate';
import { SDK_NAME, SDK_VERSION } from './version';

export interface InitOptions extends AttachmentOptions {
  /** The project's ingest key. */
  key: string;
  /** The server's base URL: batches go to `${endpoint}/v1/batch`. A trailing `/` is ignored. */
  endpoint?: string | null;
  /** @internal */
  requestTimeoutMs?: number;
  /** @internal */
  clock?: () => number;
  /** Set to false to disable automatic frustration signals. */
  frustration?: boolean;
  /**
   * How long everything this client sends is kept: any mix of `months`, `weeks` and `days`,
   * adding up to 1 to 3650 days, counted from each event's own time. A `track` call's own `ttl`
   * can only shorten it. Absent leaves every event without one. An invalid value warns and is
   * ignored.
   */
  ttl?: Ttl;
  /** Each performance measurement is enabled unless explicitly set to false. */
  performance?: {
    appStart?: boolean;
    screenLoad?: boolean;
    webVitals?: boolean;
    hangs?: boolean;
    frames?: boolean;
    network?: boolean;
  };
  /** Fraction of installs measuring screen load, frames and network. Defaults to 1 (range 0–1). */
  performanceSampleRate?: number;
  /** Chromium only. Long task threshold in ms (default 500, minimum 250). Set performance.hangs to false to stop it. */
  hangThresholdMs?: number;
  /** Override the default endpoint name or return null to omit the request. */
  networkName?: (url: string, method: string, name: string) => string | null;
  /** Starts opted out until `optIn()`, for apps that ask for consent first. A saved choice wins. */
  optOutByDefault?: boolean;
  /** Reported as `$app_version`; optional. */
  appVersion?: string;
  /** How many queued events trigger a batch. */
  flushAt?: number;
  /** How long queued events wait before a batch. */
  flushIntervalMs?: number;
  /** Queue plus outbox cap; the oldest events go once it is passed. */
  maxQueuedEvents?: number;
  /** Where to persist. Defaults to localStorage with an in-memory fallback. */
  storage?: KeyValueStorage;
  /**
   * The SDK's name in the batch (`sdk.name`). `web` unless a wrapper says otherwise: the
   * React Native SDK, which is this client on a phone (Plan 9), sends `react-native`.
   */
  sdkName?: string;
  /**
   * Props merged over the auto props, for a runtime that is not a browser: the React Native
   * SDK replaces `$platform` / `$os` here, because `auto.ts` can only answer "a web page".
   * They sit under the caller's own props, as the auto props always do.
   */
  autoProps?: Record<string, unknown>;
  /**
   * How a fresh id is minted: the distinct id, the anonymous id, the session id, `batch_id`.
   * Defaults to the browser's `crypto.randomUUID`, read at each call. The React Native SDK
   * passes its own source, because a phone's runtime may have no `crypto` at all — and its
   * `crypto` is the app's, not this SDK's to complete (Plan 9, decision 8a).
   */
  newId?: () => string;
  /** Report the page's uncaught errors and unhandled rejections. On by default (§7.1). */
  captureErrors?: boolean;
  /** `development` when the page is served from this machine, unless this says otherwise. */
  environment?: string;
  /** Log `console.error` / `console.warn` lines into the trail. Off by default (§7.4). */
  captureConsole?: boolean;
  /** Last look at a report: return it, edit it, or `null` to drop it. */
  beforeSend?: BeforeSend;
  /** Build identifier sent with every event as `$release`. */
  release?: string;
}

/** Options for one `track` call. */
export interface TrackOptions {
  /** How long this event is kept (`months`, `weeks`, `days`); with an init `ttl` the shorter wins. */
  ttl?: Ttl;
}

export interface DuckpanelClient {
  readonly isDestroyed?: boolean;
  screen(name: string): void;
  /** @internal */
  currentScreen?(): string | undefined;
  time(name: string): void;
  timeEnd(name: string, props?: Record<string, unknown>): void;
  track(event: string, props?: Record<string, unknown>, options?: TrackOptions): void;
  /**
   * @internal
   * Queues an `$error` report through the normal queue and outbox. Internal: the error
   * core builds the props (`errors/report.ts`); an app tracks events, never reports.
   */
  sendError(props: Record<string, unknown>, attachments?: Attachments): void;
  /**
   * Reports an error the app caught itself, as handled. `init` wires it to the page's capture
   * (Plan 10); reporting is never the app's job to build (§7.1).
   */
  captureError(err: unknown, context?: Record<string, unknown>): void;
  /** The recent crumbs, oldest first: what a report's `$trail` is built from. */
  trailSnapshot(): Crumb[];
  group(type: string, id?: string | null, props?: Record<string, unknown>): void;
  register(props: Record<string, unknown>): void;
  identify(userId: string): void;
  setUserProperties(props: Record<string, unknown>): void;
  setUserPropertiesOnce(props: Record<string, unknown>): void;
  incrementUserProperty(name: string, by?: number): void;
  optOut(): void;
  optIn(): void;
  hasOptedOut(): boolean;
  reset(): void;
  flush(): Promise<void>;
  distinctId(): string;
}

/** One event as it waits in the queue: already carrying every property it will send. */
interface QueuedEvent {
  event: string;
  time: number;
  distinct_id: string;
  props: Record<string, unknown>;
  /** Kept beside `props`, never inside it; absent when the event has no lifetime. */
  ttl_days?: number;
}

/** One built batch: the body is final, so a retry resends exactly the same bytes. */
interface OutboxEntry {
  batch_id: string;
  body: string;
  attempts: number;
  next_at: number;
  count: number;
}

const SESSION_TIMEOUT_MS = 30 * 60 * 1000;
export class Client implements DuckpanelClient {
  private readonly switches: NonNullable<InitOptions['performance']>;
  protected readonly sampled: boolean;
  private frustration?: Frustration;
  private startClicks?: () => () => void;
  private stopClicks?: () => void;
  private summary?: Summary;
  private summaryTimer?: ReturnType<typeof setTimeout>;
  private readonly timers = new Map<string, number>();
  private readonly clock: () => number;
  private readonly key: string;
  private readonly requestTimeoutMs?: number;
  private readonly networkName: InitOptions['networkName'];
  private readonly endpoint: string;
  private readonly flushAt: number;
  private readonly maxQueuedEvents: number;
  private readonly storage: KeyValueStorage;
  private readonly sdkName: string;
  private readonly prefix: string;
  protected readonly auto: Record<string, unknown>;
  private readonly newId: () => string;
  /** The init-level lifetime every event gets; `undefined` when none was set. */
  private readonly ttl: Ttl | undefined;

  private distinct: string;
  /** The install's anonymous id: the same as `distinct` until `identify` separates them. */
  private anon: string;

  private groups: Record<string, string>;
  private superProps: Record<string, unknown>;
  /** What the app did recently, for the next report's `$trail`. */
  private trail = new Trail();
  private screenName?: string;
  private vitals?: Record<string, unknown>;
  protected readonly hangThresholdMs: number;
  private lastHang = -Infinity;
  private vitalsSent = false;
  private screenLoads: number[] = [];
  /** @internal */
  onScreen?: () => void;
  private readonly capture: AttachmentCapture;
  private readonly logs = new LogRing();
  private readonly eventIds = new WeakMap<QueuedEvent, string[]>();
  private readonly batchIds = new Map<string, string[]>();
  private uploadTimer?: ReturnType<typeof setTimeout>;
  private uploading = false;
  private generation = 0;
  private readonly held = new Map<string, Held>();
  private readonly pending = new Map<QueuedEvent, { done: Promise<void>; slots: number; finish?: () => Held[] }>();
  private screenshotSource?: ScreenshotSource;
  private logSource?: LogSource;
  /** @internal */
  protected screenshotDefault?: ScreenshotSource;
  private queue: QueuedEvent[];
  private outbox: OutboxEntry[];
  private dropped: number;
  private optedOut: boolean;
  private destroyed = false;

  protected sessionId: string;
  private readonly webSource?: () => Record<string, string>;
  private marked = false;
  private lastTrackAt = Date.now();
  private sending: Promise<void> = Promise.resolve();
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private flushTimer?: ReturnType<typeof setInterval>;

  /** @internal */
  readonly releaseFields: ReturnType<typeof releaseProps>;

  constructor(opts: InitOptions & { defaultEnvironment?: string; fallbackRelease?: string; updateId?: string; webSource?: () => Record<string, string> }) {
    this.webSource = opts.webSource;
    this.releaseFields = releaseProps(opts);
    this.key = opts.key;
    this.networkName = opts.networkName;
    this.clock = opts.clock ?? (() => performance.now());
    this.requestTimeoutMs = opts.requestTimeoutMs;
    const endpoint = resolveEndpoint(opts.endpoint);
    this.endpoint = endpoint ?? '';
    // A refused instance must never read or drain a previous session's outbox.
    if (!endpoint) {
      this.destroyed = true;
      opts = { key: opts.key, storage: memoryStorage(), newId: () => '', optOutByDefault: true };
    }
    this.capture = new AttachmentCapture(opts);
    this.flushAt = clamp('flush_at', opts.flushAt ?? 50, 1, 500);
    this.maxQueuedEvents = clamp('max_queued_events', opts.maxQueuedEvents ?? 10_000, 100, 100_000);
    this.storage = opts.storage ?? defaultStorage();
    this.sdkName = opts.sdkName ?? SDK_NAME;
    this.prefix = `dp_${opts.key}_`;
    this.switches = { ...opts.performance };
    const { hangThresholdMs = 500 } = opts;
    if (!Number.isFinite(hangThresholdMs)) {
      console.warn('duckpanel: hangThresholdMs must be a finite number, using 500');
      this.hangThresholdMs = 500;
    } else {
      this.hangThresholdMs = clamp('hangThresholdMs', hangThresholdMs, 250, Infinity);
    }
    let { performanceSampleRate: rate = 1 } = opts;
    if (typeof rate !== 'number' || Number.isNaN(rate)) {
      console.warn('duckpanel: performanceSampleRate must be a number, using 1');
      rate = 1;
    }
    let draw = this.read<number | null>('sample', null);
    if (typeof draw !== 'number' || draw < 0 || draw >= 1) {
      draw = Math.random();
      this.write('sample', draw);
    }
    this.sampled = draw < clamp('performanceSampleRate', rate, 0, 1);
    this.auto = { ...autoProps(opts.appVersion), ...opts.autoProps };
    this.newId = opts.newId ?? browserId;
    this.ttl = validTtl(opts.ttl, Date.now());
    this.sessionId = this.newId();

    [this.distinct, this.anon] = this.loadIds();
    const groups = this.read('groups', {});
    this.groups = checkGroups(groups) ? groups : {};
    this.superProps = callerProps(this.read('super', {}));
    this.queue = this.read('queue', []);
    this.outbox = this.read<OutboxEntry[]>('outbox', []).map((entry) => ({ ...entry, next_at: 0 }));
    this.dropped = this.read('dropped', 0);
    const choice = this.read<'out' | 'in' | null>('opt', null);
    this.optedOut = choice === null ? opts.optOutByDefault ?? false : choice === 'out';
    if (this.optedOut) this.clearPending();

    if (this.destroyed) return;
    if (opts.frustration !== false) {
      this.frustration = new Frustration(this.clock, () => this.sessionProps(Date.now()).$session_id,
        fields => this.queuePerformance('$frustration', {
          ...fields, ...(this.screenName && { $screen_name: this.screenName }),
        }));
    }
    const interval = clamp('flush_interval', opts.flushIntervalMs ?? 10_000, 1_000, 600_000);
    this.flushTimer = setInterval(() => void this.flush(), interval);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibilityChange);
    }
    // `window` alone does not mean a browser: React Native's `window` is the global object
    // and has no DOM events, so the capability is what is checked.
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('pagehide', this.onPageHide);
    }
    // Batches left behind by the last page load are due immediately.
    if (this.outbox.length > 0) void this.enqueueSend(false);
  }

  /** @internal */
  measures(kind: keyof NonNullable<InitOptions['performance']>): boolean {
    if (this.switches[kind] === false) return false;
    return this.sampled || (kind !== 'screenLoad' && kind !== 'frames' && kind !== 'network');
  }

  track(event: string, props: Record<string, unknown> = {}, options?: TrackOptions): void {
    if (this.optedOut) return;
    if (RESERVED_EVENTS.includes(event)) {
      console.warn(`duckpanel: ${event} is the SDK's own report name, ignored`);
      return;
    }
    this.queueOrdinary(event, callerProps(props), this.groups, options);
  }

  group(type: string, id?: string | null, props?: Record<string, unknown>): void {
    if (this.optedOut) return;
    if (!validType(type)) {
      console.warn('duckpanel: invalid group type');
      return;
    }
    const groups = { ...this.groups, [type]: id ?? '' };
    if (id == null) {
      delete groups[type];
    } else {
      if (!checkGroups(groups) || (props !== undefined && !plainObject(props))) {
        console.warn('duckpanel: invalid group id, properties or more than five groups');
        return;
      }
      if (props && Object.keys(props).length) {
        const update = { $group_type: type, $group_id: id, $set: props };
        if (!this.queueOrdinary('$group_set', update, groups)) return;
      }
    }
    this.groups = groups;
    this.write('groups', groups);
  }

  private queueOrdinary(
    event: string, props: Record<string, unknown>, groups: Record<string, string>, options?: TrackOptions,
  ): boolean {
    const now = Date.now();
    const merged = {
      ...this.superProps, ...this.auto, ...this.releaseFields, ...this.sessionProps(now),
      ...(this.screenName && { $screen_name: this.screenName }),
      ...(Object.keys(groups).length && { $groups: groups }),
      ...props,
    };
    const reason = validateEvent(event, merged);
    if (reason) {
      this.dropped += 1;
      this.write('dropped', this.dropped);
      console.warn(`duckpanel: ${reason}; event dropped`);
      return false;
    }
    this.trail.add({ t: now, kind: 'event', message: event, data: props });
    return this.queueSessionEvent(event, merged, now, this.ttlFor(event, now, options));
  }

  /** @internal */
  currentGroups() {
    return Object.keys(this.groups).length ? this.groups : undefined;
  }

  currentScreen(): string | undefined {
    return this.screenName;
  }

  screen(name: string): void {
    if (this.destroyed) return;
    if (typeof name !== 'string' || !name) {
      console.warn('duckpanel: screen name must be a non-empty string');
      return;
    }
    const chars = [...name];
    if (chars.length > 200) {
      console.warn('duckpanel: screen name truncated to 200 characters');
      name = chars.slice(0, 200).join('');
    }
    this.screenName = name;
    // Opted out keeps the screen for later reports but measures and records nothing.
    if (this.optedOut) return;
    try { this.onScreen?.(); } catch { /* Browser timing is optional. */ }
    // Keep browser screens in order with network and log crumbs even in the same millisecond.
    const trail = captureFor(this)?.trail ?? this.trail;
    trail.add({ t: Date.now(), kind: 'screen', message: name });
  }

  /** @internal */
  recordAppStart(ms: number, kind: 'cold' | 'warm'): void {
    if (this.optedOut || this.destroyed || !this.measures('appStart')) return;
    const duration = Math.round(ms);
    if (!Number.isFinite(duration) || duration < 0) {
      console.warn('duckpanel: invalid performance duration');
      return;
    }
    if (duration > 60000) return;
    this.queuePerformance('$app_start', { $duration_ms: duration, $start_kind: kind });
  }

  /** @internal */
  recordScreenLoad(ms: number): void {
    if (this.optedOut || this.destroyed || !this.screenName || !this.measures('screenLoad')) return;
    const duration = Math.round(ms);
    if (!Number.isFinite(duration) || duration < 0) {
      console.warn('duckpanel: invalid performance duration');
      return;
    }
    if (duration > 60000) return;
    const now = this.clock();
    while (this.screenLoads.length && now - this.screenLoads[0]! >= 60000) this.screenLoads.shift();
    if (this.screenLoads.length >= 60) return;
    this.screenLoads.push(now);
    this.queuePerformance('$screen_load', { $screen_name: this.screenName, $duration_ms: duration });
  }

  /** @internal */
  recordHang(ms: number): void {
    if (this.optedOut || this.destroyed || !this.measures('hangs')) return;
    const duration = Math.round(ms);
    if (!Number.isFinite(duration) || duration < 0) {
      console.warn('duckpanel: invalid performance duration');
      return;
    }
    if (duration < this.hangThresholdMs) return;
    const now = this.clock();
    if (now - this.lastHang < 10000) return;
    this.lastHang = now;
    this.queuePerformance('$hang', {
      $duration_ms: duration,
      ...(this.screenName && { $screen_name: this.screenName }),
    });
  }

  /** @internal */
  recordVitals(values: Partial<Record<'lcp' | 'inp' | 'cls' | 'fcp' | 'ttfb', number>>): void {
    if (this.optedOut || this.destroyed || this.vitalsSent || !this.measures('webVitals')) return;
    for (const [key, value] of Object.entries(values)) {
      const rounded = Math.round(key === 'cls' ? value * 1000 : value);
      if (!Number.isFinite(rounded) || rounded < 0) {
        console.warn('duckpanel: invalid web vital', key);
        continue;
      }
      this.vitals ??= { $page: [...routeName(globalThis.location ? locationPath(globalThis.location) : '/')].slice(0, 200).join('') };
      this.vitals[key === 'cls' ? '$cls_milli' : `$${key}_ms`] = rounded;
    }
  }

  private sendVitals(): void {
    if (!this.vitals) return;
    this.vitalsSent = true;
    this.queuePerformance('$web_vitals', this.vitals);
    this.vitals = undefined;
  }

  time(name: string): void {
    if (this.optedOut || this.destroyed) return;
    if (validateEvent(name, {})) {
      console.warn('duckpanel: timer name must contain 1 to 255 characters');
      return;
    }
    if (this.timers.has(name)) {
      console.warn('duckpanel: timer already running, restarting');
    } else if (this.timers.size >= 100) {
      console.warn('duckpanel: already running 100 timers');
      return;
    }
    this.timers.set(name, this.clock());
  }

  timeEnd(name: string, props?: Record<string, unknown>): void {
    if (this.optedOut || this.destroyed) return;
    const start = this.timers.get(name);
    if (start === undefined) {
      console.warn('duckpanel: timer is not running');
      return;
    }
    this.timers.delete(name);
    const duration = Math.round(this.clock() - start);
    if (!Number.isFinite(duration) || duration < 0 || duration > 86_400_000) {
      console.warn('duckpanel: timer duration outside 0 to 24 hours');
      return;
    }
    this.queuePerformance('$timing', { $name: name, $duration_ms: duration }, props);
  }

  /** @internal */
  recordFrame(ms: number): void {
    ms = Math.round(ms);
    this.windowFor('frames', ms)?.frame(this.screenName ?? 'unknown', ms);
  }

  /** @internal */
  recordRequest(url: string, method: string, ms: number, status?: number): void {
    if (this.optedOut || this.destroyed || !this.measures('network')) return;
    if (url === this.endpoint || url.startsWith(this.endpoint + '/')) return;
    let name = endpointName(url);
    if (!name) return;
    method = method.toUpperCase();
    if (this.networkName) {
      let override;
      try {
        override = this.networkName(url, method, name);
      } catch {
        // Treat a thrown callback like an invalid return value.
      }
      if (override === null) return;
      if (typeof override === 'string' && override) name = override;
      else console.warn('duckpanel: networkName failed, using the default name');
    }
    this.recordCall(name, method, ms, status === undefined || status >= 500);
  }

  /** @internal */
  recordCall(endpoint: string, method: string, ms: number, failed: boolean): void {
    ms = Math.round(ms);
    this.windowFor('network', ms)?.call(endpoint, method, ms, failed);
  }

  private windowFor(kind: 'frames' | 'network', ms: number): Summary | undefined {
    if (this.optedOut || this.destroyed || !this.measures(kind)) return;
    if (!Number.isFinite(ms) || ms < 0) {
      console.warn('duckpanel: invalid performance duration');
      return;
    }
    this.checkDue();
    if (!this.summary) {
      this.summary = new Summary(this.clock() + 60000);
      this.armSummary();
    }
    return this.summary;
  }

  private armSummary(): void {
    if (!this.summary) return;
    this.summaryTimer = setTimeout(() => {
      this.checkDue();
      this.armSummary();
    }, Math.max(0, this.summary.due - this.clock()));
  }

  /** @internal */
  watchClicks(start: () => () => void): void {
    if (!this.frustration) return;
    this.startClicks = start;
    if (!this.optedOut) this.stopClicks = start();
  }

  /** @internal */
  recordClick(click: Click): void {
    if (!this.optedOut && !this.destroyed) this.frustration?.click(click);
  }

  /** @internal */
  recordActivity(): void {
    this.frustration?.activity();
  }

  /** @internal */
  checkDue(): void {
    this.frustration?.checkDue();
    if (this.summary && this.clock() >= this.summary.due) this.endSummary();
  }

  private clearSummary(): void {
    clearTimeout(this.summaryTimer);
    this.summary = undefined;
    this.summaryTimer = undefined;
  }

  protected endSummary(): void {
    const summary = this.summary;
    if (!summary) return;
    this.clearSummary();
    for (const stats of summary.frames.values()) this.queuePerformance('$frame_stats', stats);
    for (const stats of summary.calls.values()) this.queuePerformance('$network_stats', stats);
  }

  protected queuePerformance(
    event: string,
    fields: Record<string, unknown>,
    caller: Record<string, unknown> = {},
  ): void {
    if (this.optedOut || this.destroyed) return;
    if (Object.keys(caller ?? {}).some(key => key.startsWith('$'))) {
      console.warn('duckpanel: timing properties cannot start with $');
      return;
    }
    const props: Record<string, unknown> = {};
    for (const key of ['$platform', '$os', '$os_version', '$app_version', '$device_model']) {
      if (key in this.auto) props[key] = this.auto[key];
    }
    const now = Date.now();
    const summary = event === '$frame_stats' || event === '$network_stats';
    if (!summary) Object.assign(props, this.sessionProps(now));
    const merged = { ...props, ...this.releaseFields, ...caller, ...fields };
    const reason = validateEvent(event, merged);
    if (reason) {
      console.warn(`duckpanel: ${reason}; event dropped`);
      return;
    }
    const ttl = this.ttlFor(event, now);
    if (summary) this.queueEvent(event, merged, now, ttl);
    else this.queueSessionEvent(event, merged, now, ttl);
  }

  /** @internal */
  sendError(props: Record<string, unknown>, attachments?: Attachments, previousRun = false, at?: number): boolean {
    if (this.optedOut || this.destroyed) return false;
    const report = { ...props };
    const now = Date.now();
    const defaults = previousRun ? { ...this.auto } : {
      ...this.auto, ...this.releaseFields, ...this.sessionProps(now),
      ...(Object.keys(this.groups).length && { $groups: this.groups }),
    };
    const around = { ...this.superProps, ...defaults };
    // Reserve the listing before trimming the trail, frames and context. If the
    // merged props still exceed the budget, omit super properties for this event.
    const budget = MAX_REPORT_BYTES - (this.capture.logs || this.capture.screenshots ? 1024 : 0);
    holdToBudget(report, budget - sizeOf(around));
    const merged = { ...around, ...report };
    const eventProps: Record<string, unknown> = sizeOf(merged) <= budget ? merged : { ...defaults, ...report };
    if (previousRun) {
      // Only saved values may supply the previous run's context.
      delete eventProps.$session_start;
      for (const key of ['$groups', '$release', '$environment', '$app_version', '$session_id', '$screen_name', '$trail', '$update_id', '$debug_id']) {
        if (!(key in report)) delete eventProps[key];
      }
      const time = at !== undefined && Number.isFinite(at) && at <= now ? at : now;
      return this.queueEvent(ERROR_EVENT, eventProps, time, this.ttlFor(ERROR_EVENT, time), undefined, true);
    }
    return this.queueSessionEvent(ERROR_EVENT, eventProps, now, this.ttlFor(ERROR_EVENT, now), attachments);
  }

  /** @internal */
  recordLog(line: string): void {
    if (this.capture.logs && !this.optedOut && !this.destroyed) this.logs.add(line);
  }

  /** @internal */
  setScreenshotSource(source: ScreenshotSource | undefined): void {
    this.screenshotSource = source;
  }

  /** @internal More lines for a report's log, read only when it takes one, and merged with the console lines. */
  setLogSource(source: LogSource | undefined): void {
    this.logSource = source;
  }

  /** @internal */
  attachFor(report: Record<string, unknown>): Attachments | undefined {
    if (this.optedOut || this.destroyed || (!this.capture.logs && !this.capture.screenshots)) return;
    let slots = 10 - this.held.size;
    for (const entry of this.pending.values()) slots -= entry.slots;
    if (slots <= 0) return;
    // Ten capped items (at most 300 KiB each) always fit within 5 MiB.
    return this.capture.prepare(report, this.screenshotSource ?? this.screenshotDefault,
      this.logs.lines(), this.clock, this.newId, slots, this.logSource);
  }

  private listAttachments(event: QueuedEvent, items: Held[]): void {
    if (!items.length) return;
    this.eventIds.set(event, items.map(item => item.id));
    event.props.$attachments = items.map(item => {
      this.held.set(item.id, item);
      return { id: item.id, kind: item.kind, bytes: item.body.length };
    });
    this.write('queue', this.queue);
    this.uploadNext();
  }

  private finishPending(keepReady: boolean): void {
    for (const [event, entry] of this.pending) {
      const ready = entry.finish?.();
      if (keepReady && ready) this.listAttachments(event, ready);
    }
    this.pending.clear();
  }

  private clearAttachments(): void {
    this.finishPending(false);
    this.logs.clear();
    this.held.clear();
    this.batchIds.clear();
    this.generation++;
    clearTimeout(this.uploadTimer);
  }

  private answerBatch(entry: OutboxEntry, text?: string): void {
    const ids = this.batchIds.get(entry.batch_id);
    if (!ids) return;
    this.batchIds.delete(entry.batch_id);
    const wanted = text && parseWanted(text);
    for (const id of ids) {
      const item = this.held.get(id);
      if (!item) continue;
      const request = wanted && wanted.find(value => value.id === id);
      if (request) item.token = request.token;
      else this.held.delete(id);
    }
    this.uploadNext();
  }

  private uploadNext(): void {
    clearTimeout(this.uploadTimer);
    const now = Date.now();
    let wake = Infinity;
    let next: Held | undefined;
    for (const item of this.held.values()) {
      const expires = item.capturedAt + 86400000;
      if (expires <= now) {
        this.held.delete(item.id);
        continue;
      }
      wake = Math.min(wake, expires);
      if (!item.token || this.uploading) continue;
      if (item.dueAt <= now) next ??= item;
      else wake = Math.min(wake, item.dueAt);
    }
    if (wake < Infinity) this.uploadTimer = setTimeout(() => this.uploadNext(), wake - now);
    if (!next) return;
    const item = next;
    const generation = this.generation;
    this.uploading = true;
    void putAttachment(this.endpoint, this.key, item).then(result => {
      this.uploading = false;
      if (generation === this.generation) {
        if (result === 'retry' && item.attempts < 4) {
          item.dueAt = Date.now() + backoff(item.attempts++);
        } else this.held.delete(item.id);
      }
      this.uploadNext();
    });
  }

  private sendEntry(entry: OutboxEntry, beacon: boolean) {
    const opts = {
      beacon, requestTimeoutMs: this.requestTimeoutMs,
      [batchAnswer]: this.batchIds.has(entry.batch_id) ? (text?: string) => this.answerBatch(entry, text) : undefined,
    };
    return send(this.endpoint, this.key, entry.body, opts);
  }

  trailSnapshot(): Crumb[] {
    return this.trail.snapshot();
  }

  captureError(err: unknown, context?: Record<string, unknown>): void {
    captureFor(this)?.captureError(err, context);
  }

  /**
   * The days an event at `time` carries: the SDK's own `$` events (and `$error`) have no
   * per-call option and keep the init value; any other event sends the shorter of the two, when
   * both are given. An invalid value has already warned and counts as absent.
   */
  private ttlFor(event: string, time: number, options?: TrackOptions): number | undefined {
    const init = this.ttl === undefined ? undefined : eventTtlDays(this.ttl, time);
    if (event.startsWith('$')) return init;
    const ttl = validTtl(options?.ttl, time);
    const own = ttl === undefined ? undefined : eventTtlDays(ttl, time);
    if (own === undefined) return init;
    if (init === undefined) return own;
    return Math.min(own, init);
  }

  private sessionProps(now: number) {
    if (this.marked && now - this.lastTrackAt > SESSION_TIMEOUT_MS) {
      this.sessionId = this.newId();
      this.marked = false;
    }
    return { $session_id: this.sessionId, ...(!this.marked && { $session_start: true, ...this.webSource?.() }) };
  }

  private queueSessionEvent(
    event: string,
    props: Record<string, unknown>,
    now: number,
    ttlDays?: number,
    attachments?: Attachments,
  ): boolean {
    if (!this.queueEvent(event, props, now, ttlDays, attachments)) return false;
    this.marked = true;
    this.lastTrackAt = now;
    return true;
  }

  private queueEvent(event: string, props: Record<string, unknown>, now: number, ttlDays?: number, attachments?: Attachments, requireStorage = false): boolean {
    const queued = {
      event,
      time: now,
      distinct_id: this.distinct,
      props,
      ...(ttlDays === undefined ? {} : { ttl_days: ttlDays }),
    };
    this.queue.push(queued);

    const before = this.dropped;
    this.trim();
    if (this.dropped !== before) this.write('dropped', this.dropped);
    const saved = this.write('queue', this.queue);
    if (requireStorage && !saved) {
      // The original record is still on disk. Don't also send a volatile copy.
      this.queue.pop();
      return false;
    }

    if (Array.isArray(attachments)) this.listAttachments(queued, attachments);
    else if (attachments) {
      const capture = this.capture.preparing.get(attachments);
      const done = attachments.then(items => {
        if (this.pending.delete(queued)) this.listAttachments(queued, items);
      }, () => { this.pending.delete(queued); });
      this.pending.set(queued, { done, slots: capture?.slots ?? 1, finish: capture?.finish });
    }
    if (this.queue.length >= this.flushAt) void this.flush();
    return true;
  }

  register(props: Record<string, unknown>): void {
    if (this.optedOut) return;
    this.superProps = { ...this.superProps, ...callerProps(props) };
    this.write('super', this.superProps);
  }

  /**
   * Names the person behind this install: an `$identify` event linking the anonymous id
   * to `userId`, which every later event carries. The same id twice sends nothing.
   */
  identify(userId: string): void {
    if (this.optedOut) return;
    if (!userId) {
      console.warn('duckpanel: identify() needs a user id, ignored');
      return;
    }
    if (userId === this.distinct) return;
    this.distinct = userId;
    this.write('distinct_id', this.distinct);
    this.track('$identify', { $anon_distinct_id: this.anon });
  }

  /** Nested under `$set` so a user property can never collide with an auto prop. */
  setUserProperties(props: Record<string, unknown>): void {
    this.track('$set', { $set: props });
  }

  setUserPropertiesOnce(props: Record<string, unknown>): void {
    this.track('$set_once', { $set_once: props });
  }

  incrementUserProperty(name: string, by = 1): void {
    this.track('$add', { $add: { [name]: by } });
  }

  /**
   * A logout: a new anonymous id, no super properties, a new session, and an empty trail.
   * The queue and the outbox stay, because they belong to the id that is going away and are
   * still sent — but a crumb from before the logout must not travel with a report under the
   * new id.
   */
  reset(): void {
    this.anon = this.newId();
    this.clearAttachments();
    this.distinct = this.anon;
    this.groups = {};
    this.write('groups', this.groups);
    this.superProps = {};
    this.clearTrail();
    this.frustration?.stop();
    this.sessionId = this.newId();
    this.marked = false;
    this.write('distinct_id', this.distinct);
    this.write('anon_id', this.anon);
    this.write('super', this.superProps);
  }

  optOut(): void {
    this.optedOut = true;
    this.frustration?.stop();
    this.stopClicks?.();
    this.stopClicks = undefined;
    this.clearAttachments();
    this.vitals = undefined;
    this.timers.clear();
    this.clearSummary();
    this.clearPending();
    this.write('opt', 'out');
    this.clearTrail();
    if (this.retryTimer !== undefined) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  optIn(): void {
    if (this.destroyed) return;
    this.optedOut = false;
    this.stopClicks ??= this.startClicks?.();
    this.write('opt', 'in');
    this.clearTrail();
  }

  hasOptedOut(): boolean {
    return this.optedOut;
  }

  private clearPending(): void {
    this.queue = [];
    this.outbox = [];
    this.dropped = 0;
    this.write('queue', this.queue);
    this.write('outbox', this.outbox);
    this.write('dropped', this.dropped);
  }

  private clearTrail(): void {
    this.trail = new Trail();
    // The capture's own crumbs (screens, failed requests, log lines) go with it.
    captureFor(this)?.reset();
  }

  flush(): Promise<void> {
    if (this.pending.size) {
      return Promise.all([...this.pending.values()].map(entry => entry.done))
        .then(() => this.enqueueSend(this.buildBatch()));
    }
    return this.enqueueSend(this.buildBatch());
  }

  distinctId(): string {
    return this.distinct;
  }

  get isDestroyed(): boolean {
    return this.destroyed;
  }

  /** Stops the timers and the page listeners, and the capture's. Nothing is sent after this. */
  destroy(): void {
    this.destroyed = true;
    this.frustration?.stop();
    this.stopClicks?.();
    captureFor(this)?.stop();
    this.clearAttachments();
    this.timers.clear();
    this.clearSummary();
    clearInterval(this.flushTimer);
    if (this.retryTimer !== undefined) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibilityChange);
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('pagehide', this.onPageHide);
    }
  }

  /** Moves a batch off the queue and into the outbox, which is persisted before sending. */
  private buildBatch(): boolean {
    if (this.optedOut || this.queue.length === 0) return false;
    const blocked = this.pending.size ? this.queue.findIndex(event => this.pending.has(event)) : -1;
    if (blocked === 0) return false;
    const events = this.queue.splice(0, blocked < 0 ? this.flushAt : Math.min(blocked, this.flushAt));
    const ids = events.flatMap(event => this.eventIds.get(event) ?? []);
    const batch_id = this.newId();
    let body: string;
    try {
      body = encodeBatch(batch_id, this.sdkName, SDK_VERSION, this.dropped, events);
    } catch {
      // A prop JSON cannot encode (a cycle, a BigInt) must never throw into the app:
      // the batch goes unsent, and the events it held are counted as lost.
      for (const id of ids) this.held.delete(id);
      this.dropped += events.length;
      this.write('dropped', this.dropped);
      this.write('queue', this.queue);
      return false;
    }

    if (this.dropped > 0) {
      this.dropped = 0;
      this.write('dropped', 0);
    }
    if (ids.length) this.batchIds.set(batch_id, ids);
    this.outbox.push({ batch_id, body, attempts: 0, next_at: 0, count: events.length });
    this.write('queue', this.queue);
    this.write('outbox', this.outbox);
    return true;
  }

  /** Serializes sends, so two flushes can never race the same batch to the server. */
  private enqueueSend(built: boolean): Promise<void> {
    if (built || this.outbox.length > 0) {
      this.sending = this.sending.then(() => this.sendOutbox()).catch(() => {});
    }
    return this.sending;
  }

  private async sendOutbox(): Promise<void> {
    for (const entry of [...this.outbox]) {
      // An opt-out followed by opt-in during the previous send invalidates this snapshot.
      if (this.destroyed || this.optedOut || !this.outbox.includes(entry)) continue;
      if (Date.now() < entry.next_at) continue;
      const result = await this.sendEntry(entry, false);
      if (result !== 'retry') {
        this.remove(entry);
      } else {
        // `attempts` counts the retries already made, so the first wait is 1s.
        entry.next_at = Date.now() + backoff(entry.attempts);
        entry.attempts += 1;
      }
      this.write('outbox', this.outbox);
    }
    this.scheduleRetry();
  }

  private remove(entry: OutboxEntry): void {
    this.outbox = this.outbox.filter((candidate) => candidate !== entry);
  }

  private scheduleRetry(): void {
    if (this.destroyed) return;
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    const now = Date.now();
    const due = this.outbox.reduce<number | undefined>(
      (earliest, entry) => (entry.next_at > now && (earliest === undefined || entry.next_at < earliest)
        ? entry.next_at
        : earliest),
      undefined,
    );
    if (due === undefined) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.enqueueSend(false);
    }, due - now);
  }

  /** The tab is going away: one more batch, then beacon everything that is still pending. */
  private readonly onVisibilityChange = (): void => {
    if (document.visibilityState === 'hidden') this.beaconOutbox();
  };

  private readonly onPageHide = (): void => {
    this.beaconOutbox();
  };

  private beaconOutbox(): void {
    if (this.optedOut) return;
    this.finishPending(true);
    this.endSummary();
    this.sendVitals();
    this.buildBatch();
    // Native sendBeacon only confirms queueing. The keepalive fetch fallback
    // gets a server response, so a following flush must wait for its acknowledgement.
    const native = typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function';
    for (const entry of [...this.outbox]) {
      const pending = this.sendEntry(entry, true);
      if (!native) {
        this.sending = Promise.all([this.sending, pending]).then(([, result]) => {
          if (result === 'retry' || !this.outbox.includes(entry)) return;
          this.remove(entry);
          this.write('outbox', this.outbox);
        }).catch(() => {});
      }
    }
  }

  /**
   * Drops the oldest data once the cap is passed, counting what went: the oldest
   * built batches first, then the oldest queued events. A batch goes whole, so an
   * eviction can land below the cap.
   */
  private trim(): void {
    let total = this.queue.length + this.outbox.reduce((sum, entry) => sum + entry.count, 0);
    const batches = this.outbox.length;
    while (total > this.maxQueuedEvents && this.outbox.length > 0) {
      const oldest = this.outbox.shift();
      if (!oldest) break;
      this.answerBatch(oldest);
      this.dropped += oldest.count;
      total -= oldest.count;
    }
    while (total > this.maxQueuedEvents && this.queue.length > 0) {
      const oldest = this.queue.shift()!;
      for (const id of this.eventIds.get(oldest) ?? []) this.held.delete(id);
      this.pending.get(oldest)?.finish?.();
      this.pending.delete(oldest);
      this.dropped += 1;
      total -= 1;
    }
    // An eviction has to reach storage too, or a closed tab resurrects the batch.
    if (this.outbox.length !== batches) this.write('outbox', this.outbox);
  }

  /**
   * `[distinct, anon]`, each under its own key: a reload after `identify` keeps the user
   * id and still knows the install's anonymous id, which a later identify and `reset`
   * both need. An install from before `identify` existed is its own anonymous id.
   */
  private loadIds(): [string, string] {
    const stored = this.read<string | null>('distinct_id', null);
    const distinct = stored || this.newId();
    if (!stored) this.write('distinct_id', distinct);

    const storedAnon = this.read<string | null>('anon_id', null);
    const anon = storedAnon || distinct;
    if (!storedAnon) this.write('anon_id', anon);
    return [distinct, anon];
  }

  private read<T>(name: string, fallback: T): T {
    try {
      const raw = this.storage.get(this.prefix + name);
      return raw === null ? fallback : (JSON.parse(raw) as T);
    } catch {
      return fallback;
    }
  }

  private write(name: string, value: unknown): boolean {
    try {
      this.storage.set(this.prefix + name, JSON.stringify(value));
      return true;
    } catch {
      // A full or blocked storage must not break the app: the in-memory state goes on.
      return false;
    }
  }
}

/** The browser's own source, read at each call: a global may be gone or replaced later. */
function browserId(): string {
  return globalThis.crypto.randomUUID();
}

/** Props' size on the wire, in bytes; one that cannot encode counts as too big to send. */
function sizeOf(props: Record<string, unknown>): number {
  try {
    return byteLength(JSON.stringify(props));
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}
