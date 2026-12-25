import type { Client } from '../../web/src/client';
import { measureXHR } from '../../web/src/perf';
import { Limiter, limitKey } from '../../web/src/errors/limiter';
import { networkCrumb } from '../../web/src/errors/network';
import { type BeforeSend, buildReport, print } from '../../web/src/errors/report';
import { type Crumb, MAX_CRUMBS, Trail } from '../../web/src/errors/trail';
import { deviceProps } from './device';
import { rejectionTrackerModule } from './optional';

export type { BeforeSend };

export interface CaptureOptions {
  /** The web SDK's client: the queue, the outbox and the trail are its own. */
  client: Client;
  release?: string;
  environment: 'production' | 'development';
  /** Log `console.error` / `console.warn` lines into the trail. Off by default (§7.4). */
  captureConsole?: boolean;
  beforeSend?: BeforeSend;
  changed?: () => void;
  /** A request the SDK must not make: its own, once an uncaught crash has started. */
  refuse?: (url: string) => boolean;
  /** A JS fatal has started: from now on nothing is sent from this process. */
  crashing?: () => void;
  /** The JS fatal's report is saved for the next launch: the run's other records of this death are dropped. */
  fatalSaved?: () => void;
}

export interface Capture {
  /** An error the app caught itself. */
  captureError(err: unknown, context?: Record<string, unknown>): void;
  /** Native reports return true only once queued. Fatal records describe an earlier run. */
  reportNative(fields: Record<string, unknown>, fatal: boolean, at?: number): boolean;
  snapshot(): Crumb[];
  /** A crumb from outside the client: a screen change, a log line, a failed request. */
  addCrumb(crumb: Crumb): void;
  /** Forgets the crumbs this capture keeps: a logout clears them along with the client's own. */
  reset(): void;
  /** Puts back the handler, `fetch` and `console` it wrapped, and stops capturing. */
  stop(): void;
}

interface GlobalHandler {
  (error: unknown, isFatal?: boolean): void;
}

interface ErrorUtils {
  getGlobalHandler(): GlobalHandler;
  setGlobalHandler(handler: GlobalHandler): void;
}

/** The crumbs the client does not keep itself: screens, log lines and network failures. */
const crumbs = { current: null as Trail | null };

/** Adds a crumb to the next report. A no-op before `init` and after `destroy`. */
export function addCrumb(crumb: Crumb): void {
  try {
    crumbs.current?.add(crumb);
  } catch {
    // A crumb is never worth a failure in the app's own navigation code.
  }
}

/**
 * Starts error capture around a web client: the global handler (chained to whatever React
 * Native and Expo already installed), unhandled rejections, `captureError`, and — when asked
 * for — console lines and failed requests as crumbs.
 *
 * Every failure of this SDK's own is swallowed here: it never throws into the app and is
 * never captured again (§7.4).
 */
export function startCapture(opts: CaptureOptions): Capture {
  const { client } = opts;
  const trail = new Trail(MAX_CRUMBS, opts.changed);
  const limiter = new Limiter(5, Date.now);
  crumbs.current = trail;

  let stopped = false;

  /**
   * The whole capture path, in the order that makes a fatal error survivable:
   * build, `beforeSend`, the limiter, then the synchronous write to the queue, then the
   * previous handler. Anything that goes wrong on the way is swallowed: a broken
   * `beforeSend` costs one report, never the app.
   */
  function capture(
    err: unknown, handled: boolean, fatal: boolean, context?: Record<string, unknown>, fields?: Record<string, unknown>, at?: number,
  ): boolean {
    if (stopped || client.hasOptedOut()) return false;
    const previous = !!fields && fatal;
    try {
      const device = deviceProps();
      const report = buildReport(err, {
        handled,
        fatal,
        screenName: previous ? undefined : client.currentScreen?.(),
        trail: previous ? [] : snapshot(),
        context,
        debugId: text(device.$debug_id),
        release: previous ? undefined : opts.release ?? text(device.$release),
        updateId: previous ? undefined : text(device.$update_id),
        environment: opts.environment,
      });
      if (fields) {
        // buildReport requires an environment. Only saved fields can supply it for a previous run.
        if (previous) delete report.$environment;
        Object.assign(report, fields);
        // Native frames are not the JS bundle's: its source map does not apply.
        delete report.$debug_id;
      }

      const edited = opts.beforeSend ? opts.beforeSend(report) : report;
      if (!edited) return false;

      const admit = limiter.admit(limitKey(edited));
      if (!admit.send) return false;

      // The queue is saved synchronously even when attachments are still being prepared.
      const attachments = fatal || fields || edited.$fatal === true ? undefined : client.attachFor(edited);
      const queued = client.sendError({ ...edited, $repeats: admit.repeats }, attachments, previous, at);
      void client.flush();
      return queued;
    } catch {
      return false; // The SDK's own failure: swallowed, and never fed back to the handlers below.
    }
  }

  /** What the app did before the error: the client's `event` crumbs plus this capture's. */
  function snapshot(): Crumb[] {
    const all = [...client.trailSnapshot(), ...trail.snapshot()].sort((a, b) => a.t - b.t);
    return all.slice(-MAX_CRUMBS);
  }

  // 1. The global JS error handler, chained: Expo's red screen and its own crash reporting
  //    still happen, and only after the report is on the disk.
  const errorUtils = (globalThis as { ErrorUtils?: ErrorUtils }).ErrorUtils;
  const previous =
    typeof errorUtils?.getGlobalHandler === 'function' ? errorUtils.getGlobalHandler() : undefined;
  const handler: GlobalHandler = (err, isFatal) => {
    const fatal = isFatal === true;
    if (fatal) safely(opts.crashing);
    if (capture(err, false, fatal) && fatal) safely(opts.fatalSaved);
    try {
      previous?.(err, isFatal);
    } catch {
      // Whatever the platform did before us is not our business to fix.
    }
  };
  try {
    errorUtils?.setGlobalHandler(handler);
  } catch {
    // A runtime without `ErrorUtils` (a web build of the same app) captures only what the
    // app reports itself.
  }

  // 2. Unhandled promise rejections. Hermes has its own tracker; the `promise` polyfill's
  //    is the fallback on engines that have none.
  const onUnhandled = (_id: number, err: unknown): void => {
    capture(err, false, false);
  };
  try {
    const hermes = (globalThis as {
      HermesInternal?: { enablePromiseRejectionTracker?: (options: unknown) => void };
    }).HermesInternal;
    const enable = hermes?.enablePromiseRejectionTracker;
    if (typeof enable === 'function') {
      enable.call(hermes, { allRejections: true, onUnhandled, onHandled: () => {} });
    } else {
      rejectionTrackerModule<{ enable(options: unknown): void }>()?.enable({
        allRejections: true,
        onUnhandled,
        // React Native's tracker refuses to install without both callbacks.
        onHandled: () => {},
      });
    }
  } catch {
    // Neither tracker is available: rejections are not captured on this runtime.
  }

  // RN fetch opens its XHR synchronously. Expo fetch may never use XHR.
  const network = client.measures('network');
  let depth = 0;
  const stopXHR = network && typeof XMLHttpRequest !== 'undefined'
    ? measureXHR(client, () => depth > 0) : undefined;
  const realFetch = globalThis.fetch;
  const wrapped = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    let refused = false;
    try {
      refused = !!opts.refuse?.(typeof input === 'object' && 'url' in input ? input.url : String(input));
    } catch { /* The app's request goes ahead. */ }
    if (refused) throw new TypeError('duckpanel: not sent, the app is crashing');
    let start: number | undefined;
    if (network) {
      try { start = performance.now(); } catch { /* No clock available. */ }
    }
    function record(status?: number) {
      if (start === undefined) return;
      try {
        const request = typeof input === 'object' && 'url' in input ? input : undefined;
        const url = request?.url ?? String(input);
        if (/^https?:\/\//i.test(url)) {
          client.recordRequest(url, init?.method ?? request?.method ?? 'GET', performance.now() - start, status);
        }
      } catch {
        // Recording must never change the app's result.
      }
    }
    let response: Response;
    try {
      let pending: Promise<Response>;
      depth++;
      try {
        pending = realFetch(input, init);
      } finally {
        depth--;
      }
      response = await pending;
    } catch (error) {
      record();
      networkCrumb(trail, input, init, 0);
      throw error;
    }
    record(response.status);
    if (!response.ok) networkCrumb(trail, input, init, response.status);
    return response;
  };
  if (typeof realFetch === 'function') globalThis.fetch = wrapped as typeof fetch;

  // 4. Console capture: off unless the app asked for it, because that is where secrets get
  //    logged.
  const restores: (() => void)[] = [];
  if (opts.captureConsole) {
    for (const level of ['error', 'warn'] as const) {
      const original = console[level];
      const replacement = (...args: unknown[]): void => {
        addCrumb({
          t: Date.now(),
          kind: 'log',
          message: args.map(print).join(' '),
          data: { level },
        });
        original.apply(console, args);
      };
      console[level] = replacement;
      restores.push(() => {
        // Only what is still ours: a newer client's capture may sit on top by now.
        if (console[level] === replacement) console[level] = original;
      });
    }
  }

  const captureHandle: Capture = {
    captureError: (err, context) => capture(err, true, false, context),
    snapshot,
    reportNative: (fields, fatal, at) => capture(undefined, false, fatal, undefined, fields, at),
    addCrumb,
    reset: () => trail.clear(),
    stop() {
      stopped = true;
      stopXHR?.();
      if (crumbs.current === trail) crumbs.current = null;
      try {
        // Only what is still ours: a newer capture may already have chained onto us, and
        // taking the handler back would unhook it too.
        if (errorUtils && previous && errorUtils.getGlobalHandler() === handler) {
          errorUtils.setGlobalHandler(previous);
        }
      } catch {
        // Nothing to restore.
      }
      if (typeof realFetch === 'function' && globalThis.fetch === (wrapped as unknown)) {
        globalThis.fetch = realFetch;
      }
      for (const restore of restores) restore();
    },
  };
  return captureHandle;
}

function safely(run?: () => void) {
  try { run?.(); } catch { /* The platform's handler still runs. */ }
}

/** A device prop the report can carry, or nothing. */
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
