import { locationPath, routeName } from '../../../internal/route';
import { startMeasuring } from '../perf';
import type { Client, DuckpanelClient } from '../client';
import { Limiter, limitKey } from './limiter';
import { networkCrumb } from './network';
import { type BeforeSend, buildReport, print } from './report';
import { type Crumb, MAX_CRUMBS, Trail } from './trail';

export interface CaptureOptions {
  /** The web SDK's client: the queue, the outbox and the trail are its own. */
  client: Client;
  environment: 'production' | 'development';
  /** `$release`: the app's version and build, from `init({release})`. */
  release?: string;
  /**
   * Install the page's own `error` and `unhandledrejection` listeners. On by default; off means
   * only `captureError` reports (§7.1). The crumbs below are recorded either way.
   */
  captureErrors?: boolean;
  /** Log `console.error` / `console.warn` lines into the trail. Off by default (§7.4). */
  captureConsole?: boolean;
  beforeSend?: BeforeSend;
}

export interface Capture {
  readonly trail: Trail;
  /** An error the app caught itself. */
  captureError(err: unknown, context?: Record<string, unknown>): void;
  /** Forgets the crumbs this capture keeps: a logout clears them along with the client's own. */
  reset(): void;
  /** Puts back the listeners, `fetch` and `history` it wrapped, and stops capturing. */
  stop(): void;
}

/**
 * The capture each client's reports go through. `startCapture` puts itself here, and only the
 * client's `captureError`, `reset` and `destroy` read it: a `WeakMap` keeps the link out of the
 * client's public shape, which the plan holds still apart from `captureError`.
 */
const captures = new WeakMap<DuckpanelClient, Capture>();

/** The capture a client reports through, if `init` started one. */
export function captureFor(client: DuckpanelClient): Capture | undefined {
  return captures.get(client);
}

/**
 * The debug id a bundler build stamped into the page: `globalThis.__DUCKPANEL_DEBUG_ID__`,
 * written by the Vite plugin into the entry chunk (Plan 10 task 4, §7.7). It is absent in a
 * development server, where no map was uploaded: the report then carries no `$debug_id` and
 * its frames stay as they came.
 */
function debugId(): string | undefined {
  const id = (globalThis as { __DUCKPANEL_DEBUG_ID__?: unknown }).__DUCKPANEL_DEBUG_ID__;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

/**
 * Starts error capture around a web client: the page's own `error` and `unhandledrejection`
 * events, `captureError`, screen changes from `history`, and failed `fetch` calls as crumbs.
 *
 * Every failure of this SDK's own is swallowed here: it never throws into the app and is never
 * captured again — a report does not become a report (§7.4).
 */
export function startCapture(opts: CaptureOptions): Capture {
  const { client } = opts;
  const trail = new Trail(MAX_CRUMBS);
  const limiter = new Limiter(5, Date.now);
  const restores: (() => void)[] = [];
  /** Set while a report is being built: the SDK's own failure is not fed back as another one. */
  let capturing = false;
  let stopped = false;

  /**
   * The whole capture path: build, `beforeSend`, the limiter, then the synchronous write to the
   * queue, then the flush. Anything that goes wrong on the way is swallowed — a broken
   * `beforeSend` costs one report, never the app.
   */
  function capture(err: unknown, handled: boolean, fatal: boolean, context?: Record<string, unknown>): void {
    if (stopped || capturing || client.hasOptedOut()) return;
    capturing = true;
    try {
      const report = buildReport(err, {
        handled,
        fatal,
        screenName: client.currentScreen?.(),
        trail: snapshot(),
        context,
        debugId: debugId(),
        release: opts.release,
        environment: opts.environment,
      });

      const edited = opts.beforeSend ? opts.beforeSend(report) : report;
      if (!edited) return;

      const admit = limiter.admit(limitKey(edited));
      if (!admit.send) return;

      // `sendError` writes the queue synchronously, and `flush` moves it into the outbox (also
      // synchronously) before it starts the POST: after this line the report is on the disk even
      // if the page dies during the send.
      client.sendError({ ...edited, $repeats: admit.repeats });
      void client.flush();
    } catch {
      // The SDK's own failure: swallowed, and never fed back to the listeners below.
    } finally {
      capturing = false;
    }
  }

  /** What the app did before the error: the client's `event` crumbs plus this capture's. */
  function snapshot(): Crumb[] {
    const all = [...client.trailSnapshot(), ...trail.snapshot()].sort((a, b) => a.t - b.t);
    return all.slice(-MAX_CRUMBS);
  }

  /** Adds a crumb to the next report. */
  function addCrumb(crumb: Crumb): void {
    try {
      trail.add(crumb);
    } catch {
      // A crumb is never worth a failure in the app's own code.
    }
  }

  /** The path only: a token or a session id in a query string never reaches a report (§7.4). */
  function screenCrumb(): void {
    if (!globalThis.location) return;
    const name = routeName(locationPath(location));
    if (name !== client.currentScreen?.()) client.screen(name);
  }

  // `window` alone does not mean a browser: React Native's `window` is the global object and
  // has no DOM events, so the capability is what is checked, as the client does for `pagehide`.
  const page = typeof window !== 'undefined' && typeof window.addEventListener === 'function';

  if (page) {
    restores.push(startMeasuring(client));
    // 1. The page's own errors. `captureErrors: false` switches off these two listeners and
    //    nothing else: the crumbs below are what a report the app makes itself travels with.
    if (opts.captureErrors !== false) {
      const onError = (event: ErrorEvent): void => {
        const error = event.error ?? messageError(event.message);
        // A resource that failed to load carries neither an error nor a message: it is the
        // network's problem, not an error the app threw.
        if (error === undefined) return;
        capture(error, false, false);
      };
      // 2. Unhandled promise rejections: a rejection nobody caught is an error nobody saw.
      const onRejection = (event: PromiseRejectionEvent): void => {
        capture(event.reason, false, false);
      };
      window.addEventListener('error', onError);
      window.addEventListener('unhandledrejection', onRejection);
      restores.push(() => {
        window.removeEventListener('error', onError);
        window.removeEventListener('unhandledrejection', onRejection);
      });
    }

    // 3. Screen changes as crumbs: the app's own routing goes through `history`, whether it is
    //    hand-written or a router's, so wrapping it covers every router without knowing one.
    const history = globalThis.history;
    if (history) {
      const push = history.pushState;
      const replace = history.replaceState;
      const onPush = function (this: History, data: unknown, unused: string, url?: string | URL | null): void {
        push.call(this, data, unused, url);
        screenCrumb();
      };
      const onReplace = function (this: History, data: unknown, unused: string, url?: string | URL | null): void {
        replace.call(this, data, unused, url);
        screenCrumb();
      };
      history.pushState = onPush;
      history.replaceState = onReplace;
      window.addEventListener('popstate', screenCrumb);
      restores.push(() => {
        // Only what is still ours: a newer client's capture may sit on top by now.
        if (history.pushState === onPush) history.pushState = push;
        if (history.replaceState === onReplace) history.replaceState = replace;
        window.removeEventListener('popstate', screenCrumb);
      });
    }

    // 4. Failed requests as crumbs: a rejection or a status of 400 and over.
    const realFetch = globalThis.fetch;
    if (typeof realFetch === 'function') {
      const measure = client.measures('network') && typeof globalThis.performance?.now === 'function';
      const wrapped = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        let timing: { url: string; method: string; start: number } | undefined;
        if (measure && !stopped) {
          try {
            const request = typeof input === 'object' && 'url' in input ? input : undefined;
            const url = new URL(request?.url ?? String(input), location.href).href;
            const method = init?.method ?? request?.method ?? 'GET';
            timing = { url, method, start: performance.now() };
          } catch {
            // An unnameable request still goes through.
          }
        }
        let response: Response | undefined;
        try {
          response = await realFetch(input, init);
        } catch (error) {
          networkCrumb(trail, input, init, 0);
          throw error;
        } finally {
          try {
            if (timing) client.recordRequest(timing.url, timing.method, performance.now() - timing.start, response?.status);
          } catch {
            // Preserve the page's response or rejection.
          }
        }
        if (!response.ok) networkCrumb(trail, input, init, response.status);
        return response;
      };
      globalThis.fetch = wrapped as typeof fetch;
      restores.push(() => {
        if (globalThis.fetch === (wrapped as unknown)) globalThis.fetch = realFetch;
      });
    }
  }

  // 5. Console capture: off unless the app asked for it, because that is where secrets get
  //    logged.
  if (opts.captureConsole) {
    for (const level of ['error', 'warn'] as const) {
      const original = console[level];
      const replacement = (...args: unknown[]): void => {
        addCrumb({ t: Date.now(), kind: 'log', message: args.map(print).join(' '), data: { level } });
        original.apply(console, args);
      };
      console[level] = replacement;
      restores.push(() => {
        // Only what is still ours, as above.
        if (console[level] === replacement) console[level] = original;
      });
    }
  }

  const handle: Capture = {
    trail,
    captureError: (err, context) => capture(err, true, false, context),
    reset: () => trail.clear(),
    stop() {
      // A second `destroy` is a no-op: the restores have run, and the globals they put back may
      // be gone from the runtime by then (React Native's `window` has no events).
      if (stopped) return;
      stopped = true;
      for (const restore of restores) restore();
    },
  };
  captures.set(client, handle);
  return handle;
}

/**
 * What the browser gives a page for a script error it may not read: `"Script error."`, no error
 * object, no stack, no file. The message is all there is, so it becomes one with **no** trace —
 * a trace taken here would name this file, and every occurrence has to group as one issue.
 */
function messageError(message: string): Error | undefined {
  if (!message) return undefined;
  const error = new Error(message);
  error.stack = '';
  return error;
}
