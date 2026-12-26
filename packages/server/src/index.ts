export { DEFAULT_ENDPOINT, resolveEndpoint } from '../../internal/endpoint';
import { resolveEndpoint } from '../../internal/endpoint';
import { Delivery, type DeliveryOptions } from './delivery';
import { eventTtlDays, validTtl, type Ttl } from '../../internal/ttl';
import { releaseProps } from '../../internal/release';
import { checkGroups, plainObject, validId, validType } from '../../internal/groups';
import { dropReserved, RESERVED_EVENTS, validateEvent } from '../../internal/validate';
import { Limiter, limitKey } from '../../internal/errors/limiter';
import { buildReport, holdToBudget, MAX_REPORT_BYTES, MAX_MESSAGE_BYTES, type BeforeSend } from '../../internal/errors/report';
import { byteLength, truncateBytes } from '../../internal/errors/trail';
import { MAX_FRAME_FIELD_BYTES, MAX_FRAMES, type Frame } from '../../internal/errors/stack';

export { ttlDays, type Ttl } from '../../internal/ttl';
type Props = Record<string, unknown>;
export interface ServerOptions extends Omit<DeliveryOptions, 'endpoint'> {
  endpoint?: string | null;
  defaultProps?: Props;
  ttl?: Ttl;
  captureErrors?: boolean;
  environment?: string;
  release?: string;
  debugId?: string;
  updateId?: string;
  beforeSend?: BeforeSend;
  /** @internal */
  clock?: () => number;
}
export interface Timer { end(props?: Props): void }
const inertTimer: Timer = { end() {} };
export interface TrackOptions { groups?: Record<string, string>; time?: number; ttl?: Ttl }
export interface ErrorOptions { distinctId?: string; context?: Props }
type Runtime = { name: 'unknown' | 'node' | 'bun' | 'deno' | 'workerd'; version?: string };

function warn(reason: string) {
  console.warn('duckpanel: ' + reason);
}

function clean(props: Props) {
  const result = dropReserved(props);
  if (result.dropped) warn('reserved properties ignored');
  return result.props;
}

function additions(name: string | Record<string, number>, by = 1) {
  return typeof name === 'string' ? { [name]: by } : name;
}

export class ServerClient {
  private delivery?: Delivery;
  private options!: ServerOptions;
  private readonly limiter = new Limiter();
  private ttl?: Ttl;
  private auto!: Props;
  private closing?: Promise<{ undelivered: number }>;

  protected get runtime(): Runtime { return { name: 'unknown' }; }

  private detach?: () => void;
  protected attach(_captureErrors: boolean): (() => void) | undefined { return undefined; }

  waitUntil(ctx: { waitUntil(work: Promise<void>): void }) {
    ctx.waitUntil(this.flush());
  }

  constructor();
  constructor(projectKey: string, options?: ServerOptions);
  constructor(projectKey?: string, options?: ServerOptions) {
    if (projectKey !== undefined) this.init(projectKey, options);
  }

  init(projectKey: string, options: ServerOptions = {}) {
    if (this.delivery) return warn('client already initialized');
    const endpoint = resolveEndpoint(options.endpoint);
    if (!endpoint) return;
    const fields = releaseProps(options);
    this.options = {
      ...options, defaultProps: clean(options.defaultProps ?? {}),
      release: fields.$release, environment: fields.$environment, updateId: fields.$update_id,
    };
    const { name, version } = this.runtime;
    this.delivery = new Delivery(projectKey, { ...options, endpoint });
    this.auto = { $platform: 'server', $runtime: name, ...fields };
    if (version) this.auto.$runtime_version = version;
    const ttl = validTtl(options.ttl, Date.now());
    if (ttl) this.ttl = { ...ttl };
    this.detach = this.attach(options.captureErrors === true);
  }

  track(distinctId: string, event: string, props: Props = {}, options: TrackOptions = {}) {
    this.record(distinctId, event, props, options);
  }

  group(distinctId: string, type: string, id: string, props?: Props) {
    this.setGroup(distinctId, type, id, props, {});
  }

  private setGroup(distinctId: string, type: string, id: string, props: Props | undefined, scope: Props) {
    if (!this.valid(distinctId)) return;
    if (!validType(type) || !validId(id) || (props !== undefined && !plainObject(props))) {
      return warn('invalid group type, id or properties');
    }
    if (!props || !Object.keys(props).length) return;
    this.queue(distinctId, '$group_set', { $group_type: type, $group_id: id, $set: props }, {}, scope);
  }

  time(name: string, distinctId: string): Timer {
    if (!this.valid(distinctId)) return inertTimer;
    if (validateEvent(name, {})) {
      warn('timer name must contain 1 to 255 characters');
      return inertTimer;
    }
    const clock = this.options.clock ?? (() => performance.now());
    const start = clock();
    let ended = false;
    return {
      end: (caller = {}) => {
        if (ended) return warn('timer already ended');
        ended = true;
        if (!this.valid(distinctId)) return;
        const duration = Math.round(clock() - start);
        if (!Number.isFinite(duration) || duration < 0 || duration > 86_400_000) {
          return warn('timer duration outside 0 to 24 hours');
        }
        try {
          if (Object.keys(caller ?? {}).some(key => key.startsWith('$'))) {
            return warn('timing properties cannot start with $');
          }
          const props = { ...this.auto, ...caller, $name: name, $duration_ms: duration };
          const reason = validateEvent('$timing', props);
          if (reason) return warn(reason);
          this.enqueue(distinctId, '$timing', JSON.parse(JSON.stringify(props)), Date.now());
        } catch {
          warn('invalid event properties');
        }
      },
    };
  }

  setUserProperties(distinctId: string, props: Props) {
    this.track(distinctId, '$set', { $set: props });
  }

  setOnce(distinctId: string, props: Props) {
    this.track(distinctId, '$set_once', { $set_once: props });
  }

  increment(distinctId: string, name: string | Record<string, number>, by = 1) {
    this.track(distinctId, '$add', { $add: additions(name, by) });
  }

  captureError(error: unknown, options: ErrorOptions = {}) {
    this.report(error, options, {});
  }

  /** An automatic report: `fatal` is true only when the runtime ends the process because of it. */
  protected captureFatal(error: unknown, fatal: boolean) {
    this.report(error, {}, {}, { fatal });
  }

  context(distinctId: string, props: Props = {}) {
    const scope = clean(props);
    const track = (event: string, values: Props = {}, opts: TrackOptions & { distinctId?: string } = {}) =>
      this.record('distinctId' in opts ? opts.distinctId : distinctId, event, values, opts, scope);
    return {
      track,
      group: (type: string, account: string, values?: Props, id = distinctId) =>
        this.setGroup(id, type, account, values, scope),
      time: (name: string, id = distinctId) => this.time(name, id),
      setUserProperties: (values: Props, id = distinctId) => track('$set', { $set: values }, { distinctId: id }),
      setOnce: (values: Props, id = distinctId) => track('$set_once', { $set_once: values }, { distinctId: id }),
      increment: (name: string | Record<string, number>, by = 1, id = distinctId) =>
        track('$add', { $add: additions(name, by) }, { distinctId: id }),
      captureError: (error: unknown, opts: ErrorOptions = {}) =>
        this.report(error, { distinctId, ...opts }, scope),
    };
  }

  private valid(id: unknown): id is string {
    if (!this.delivery) warn('client not initialized');
    else if (this.closing) warn('client has shut down');
    else if (typeof id !== 'string' || !id) warn('distinct_id must be a nonempty string');
    else return true;
    return false;
  }

  private merge(scope: Props, values: Props) {
    const props: Props = { ...this.options.defaultProps, ...this.auto, ...scope, ...values };
    for (const key of ['$screen_name', '$session_id', '$os', '$os_version', '$locale', '$screen', '$device_model', '$browser']) {
      delete props[key];
    }
    return props;
  }

  private record(id: string | undefined, event: string, values: Props, opts: TrackOptions, scope: Props = {}) {
    if (!this.valid(id)) return;
    if (RESERVED_EVENTS.includes(event)) {
      return warn(event === '$error' ? 'use captureError for $error' : `${event} is reserved, ignored`);
    }
    this.queue(id, event, values, opts, scope);
  }

  private queue(id: string, event: string, values: Props, opts: TrackOptions, scope: Props) {
    try {
      const merged = this.merge(scope, clean(values));
      if (opts.groups !== undefined) {
        if (checkGroups(opts.groups)) merged.$groups = opts.groups;
        else warn('invalid groups ignored');
      }
      const props = JSON.parse(JSON.stringify(merged));
      if (!props || typeof props !== 'object' || Array.isArray(props)) return warn('invalid event properties');
      const reason = validateEvent(event, props);
      if (reason) return warn(reason);
      const time = opts.time ?? Date.now();
      if (!Number.isSafeInteger(time) || !Number.isFinite(new Date(time).getTime())) return warn('invalid time');
      this.enqueue(id, event, props, time, event.startsWith('$') ? undefined : validTtl(opts.ttl, Date.now()));
    } catch {
      warn('invalid event properties');
    }
  }

  private enqueue(distinct_id: string, event: string, props: Props, time: number, ttl?: Ttl) {
    let ttl_days = this.ttl && eventTtlDays(this.ttl, time);
    if (ttl) ttl_days = Math.min(ttl_days ?? Infinity, eventTtlDays(ttl, time));
    this.delivery!.add({ distinct_id, event, time, props, ttl_days });
  }

  private report(error: unknown, options: ErrorOptions, scope: Props, crash?: { fatal: boolean }) {
    const id = 'distinctId' in options ? options.distinctId : '$server';
    if (!this.valid(id)) return;
    try {
      const { environment = 'production', release, debugId, updateId, beforeSend } = this.options;
      const original = buildReport(error, {
        keepFullPaths: true,
        handled: !crash, fatal: crash?.fatal ?? false, trail: [], context: options.context, environment, release, debugId, updateId,
      });
      const edited = beforeSend ? beforeSend(original) : original;
      if (!edited) return;
      const report: Props = { ...edited, $trail: [] };
      report.$error_message = truncateBytes(String(report.$error_message), MAX_MESSAGE_BYTES);
      const frames: Frame[] = Array.isArray(report.$frames) ? report.$frames.slice(0, MAX_FRAMES).map(frame => {
        const copy = { ...frame };
        for (const key of ['file', 'function']) {
          if (typeof copy[key] === 'string') copy[key] = truncateBytes(copy[key], MAX_FRAME_FIELD_BYTES);
        }
        return copy;
      }) : [];
      report.$frames = frames;
      const top = frames.find(frame => frame.in_app);
      const admission = this.limiter.admit(limitKey({ ...report, $frames: top ? [top] : [] }));
      if (!admission.send) return;
      report.$repeats = admission.repeats;
      let props = this.merge(scope, report);
      if (Object.keys(props).length > 255 || byteLength(JSON.stringify(props)) > MAX_REPORT_BYTES) {
        props = { ...this.auto, ...report };
        holdToBudget(props, MAX_REPORT_BYTES);
      }
      const json = JSON.stringify(props);
      if (byteLength(json) > MAX_REPORT_BYTES || Object.keys(props).length > 255) return warn('oversized report');
      this.enqueue(id, '$error', JSON.parse(json), Date.now());
    } catch {
      warn('invalid error report');
    }
  }

  async flush(): Promise<void> {
    if (!this.delivery) return warn('client not initialized');
    if (this.closing) return warn('client has shut down');
    await this.delivery.flush();
  }

  shutdown(): Promise<{ undelivered: number }> {
    if (!this.delivery) {
      warn('client not initialized');
      return Promise.resolve({ undelivered: 0 });
    }
    return this.closing ??= this.delivery.shutdown().finally(() => {
      this.detach?.();
      this.detach = undefined;
    });
  }
}
