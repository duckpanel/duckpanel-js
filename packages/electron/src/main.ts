import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { checkGroups } from '../../internal/groups';
import { MAX_REPORT_FIELD_BYTES } from '../../internal/errors/report';
import type { Frame } from '../../internal/errors/stack';
import type { Click } from '../../internal/frustration';
import { type Crumb, fit, MAX_CRUMBS, truncateBytes, wellFormed } from '../../internal/errors/trail';
import { release } from 'node:os';
import { join } from 'node:path';
import { app, BrowserWindow, ipcMain, screen } from 'electron';
import { Client, type InitOptions as WebOptions, type TrackOptions } from '../../web/src/client';
import { wrapConsole } from '../../web/src/console-log';
import { electronScreenshot } from './screenshot';
import { captureWindowLogs } from './logs';
import { startCapture } from '../../web/src/errors/capture';
import { captureUnhandled, channel, methods, vitalsChannel } from './bridge';
import { measureMainNetwork } from './network';
import { fileStorage } from './storage';

export { routeName } from '../../internal/route';

export interface InitOptions extends Omit<WebOptions, 'storage' | 'sdkName'> {
  storageDir?: string;
  hangErrorMs?: number;
}

// Web snapshots autoProps at construction. Read locale and screen size at event time
// so they survive reset without persisting the previous launch's display.
function displayProps() {
  const props: Record<string, string> = {};
  if (app.isReady()) {
    const { width, height } = screen.getPrimaryDisplay().size;
    props.$screen = `${width}x${height}`;
  }
  try {
    const [locale] = Intl.getCanonicalLocales(app.getLocale().replaceAll('_', '-'));
    if (locale) props.$locale = locale;
  } catch {
    // Keep the runtime locale if Electron has no valid language tag.
  }
  return props;
}

class ElectronClient extends Client {
  queuedErrors = 0;
  reportingContents?: Electron.WebContents;
  protected override screenshotDefault = electronScreenshot(() =>
    this.reportingContents ?? BrowserWindow.getFocusedWindow()?.webContents);

  saveHang: (frames: Frame[]) => void = () => {};
  hangEnded: (ms: number) => void = () => {};

  recordPageVitals(page: string, values: Parameters<Client['recordVitals']>[0]) {
    if (this.isDestroyed || this.hasOptedOut() || !this.measures('webVitals')) return;
    const fields: Record<string, number> = {};
    for (const key of ['lcp', 'inp', 'cls', 'fcp', 'ttfb'] as const) {
      const value = values[key];
      if (value === undefined) continue;
      const rounded = Math.round(key === 'cls' ? value * 1000 : value);
      if (!Number.isFinite(value) || value < 0 || !Number.isFinite(rounded)) {
        console.warn('duckpanel: invalid web vital', key);
        continue;
      }
      fields[key === 'cls' ? '$cls_milli' : `$${key}_ms`] = rounded;
    }
    if (Object.keys(fields).length) this.queuePerformance('$web_vitals', { $page: page, ...fields });
  }

  finishSummary() {
    this.endSummary();
  }

  override track(event: string, props?: Record<string, unknown>, options?: TrackOptions) {
    Object.assign(this.auto, displayProps());
    super.track(event, props, options);
  }

  recovering?: { at?: number };

  override sendError(...args: Parameters<Client['sendError']>) {
    Object.assign(this.auto, displayProps());
    const queued = this.recovering
      ? super.sendError(args[0], args[1], true, this.recovering.at)
      : super.sendError(...args);
    if (queued) this.queuedErrors++;
    return queued;
  }
}

// A saved hang reported at the next start describes the run it came from (C-ERR-6): what the
// file did not keep, an older file included, is left out, never filled from the new run.
function previousRun(run: Record<string, unknown>) {
  const text = (value: unknown) =>
    typeof value === 'string' && value ? truncateBytes(wellFormed(value), MAX_REPORT_FIELD_BYTES) : undefined;
  return {
    ...(checkGroups(run.groups) && Object.keys(run.groups).length && { $groups: run.groups }),
    $environment: text(run.environment),
    $release: text(run.release),
    $app_version: text(run.app_version),
    $session_id: text(run.session_id),
    $screen_name: text(run.screen_name),
    $trail: Array.isArray(run.trail) ? run.trail.filter(isCrumb).slice(-MAX_CRUMBS).map(fit) : [],
  };
}

function isCrumb(value: unknown): value is Crumb {
  const crumb = value as Partial<Crumb> | null;
  return typeof crumb?.t === 'number' && typeof crumb.message === 'string'
    && ['event', 'screen', 'log', 'network', 'custom'].includes(crumb.kind as string);
}

function validClick(click: unknown): click is Click {
  const c = click as Partial<Click> | null;
  return typeof c === 'object' && c !== null
    && [c.x, c.y, c.width, c.height].every(Number.isFinite)
    && typeof c.target === 'string' && c.target.length > 0 && [...c.target].length <= 120
    && typeof c.dead === 'boolean';
}

let started = false;
let client: Client | undefined;

export function init(options: InitOptions): Client {
  if (client) {
    console.warn('duckpanel: init was already called; the first settings stand');
    return client;
  }
  const platform = process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux';
  const dir = options.storageDir ?? join(app.getPath('userData'), 'duckpanel');
  const instance = new ElectronClient({
    ...options,
    defaultEnvironment: app.isPackaged === false ? 'development' : 'production',
    storage: fileStorage(dir),
    appVersion: options.appVersion ?? app.getVersion(),
    autoProps: {
      ...options.autoProps,
      $platform: platform,
      $os: platform,
      // Darwin kernel versions are not macOS versions.
      $os_version: platform === 'macos' ? process.getSystemVersion?.() : release(),
    },
    sdkName: 'electron',
  });
  if (instance.isDestroyed) return instance;
  const record = (line: string) => instance.recordLog(line);
  const restoreConsole = options.attachLogs === true ? wrapConsole(record) : undefined;
  const stopWindows = options.attachLogs === true ? captureWindowLogs(record) : undefined;
  let warned = false;
  const onVitals = (_: Electron.IpcMainEvent, payload: { page: string; values: Parameters<Client['recordVitals']>[0] }) => {
    try {
      if (typeof payload?.page === 'string' && payload.values) instance.recordPageVitals(payload.page, payload.values);
    } catch { /* Recording must not interrupt the main process. */ }
  };
  ipcMain.on(vitalsChannel, onVitals);
  ipcMain.handle(channel, (event, payload) => {
    if (payload?.method === 'measuring') {
      return {
        frustration: options.frustration !== false,
        appStart: instance.measures('appStart'),
        screenLoad: instance.measures('screenLoad'),
        webVitals: instance.measures('webVitals'),
        hangs: instance.measures('hangs'),
        network: instance.measures('network'),
      };
    }
    if (payload?.method === 'click') {
      const click = payload.args?.[0];
      // The renderer is not trusted: only a well-formed click reaches the detector.
      if (validClick(click)) instance.recordClick(click);
      return;
    }
    if (payload?.method === 'activity') return instance.recordActivity();
    if (payload?.method === 'recordRequest') {
      const [url, method, ms, status] = payload.args;
      return instance.recordRequest(url, method, ms, status);
    }
    if (payload?.method === 'recordHang') return instance.recordHang(payload.args?.[0]);
    if (payload?.method === 'recordScreenLoad') return instance.recordScreenLoad(payload.args?.[0]);
    if (payload?.method === 'appStarted') {
      const wall = payload.args?.[0];
      if (started || !instance.measures('appStart') || typeof wall !== 'number') return;
      started = true;
      const created = process.getCreationTime?.();
      if (created != null) instance.recordAppStart(wall - created, 'cold');
      return;
    }
    const method = payload?.method === captureUnhandled ? captureUnhandled : methods.find(name => name === payload?.method);
    if (!method) {
      if (!warned) console.warn('duckpanel: unknown renderer method');
      warned = true;
      return;
    }
    const { args } = payload;
    if (!Array.isArray(args)) return;
    if (method === 'captureError' || method === captureUnhandled) {
      const { name, message, stack } = args[0] ?? {};
      const error = new Error(message);
      error.name = name ?? 'Error';
      error.stack = stack;
      // The source resolves the sender synchronously before capture starts.
      instance.reportingContents = event.sender;
      try {
        if (method === captureUnhandled) return report(error, { $handled: false, $fatal: false });
        return instance.captureError(error, args[1]);
      } finally {
        instance.reportingContents = undefined;
      }
    }
    return Reflect.apply(instance[method], instance, args);
  });
  client = instance;

  const environment = instance.releaseFields.$environment ?? 'production';
  let overrides: Record<string, unknown> | undefined;
  const capture = startCapture({
    ...options,
    client: instance,
    captureErrors: false,
    release: instance.releaseFields.$release,
    environment,
    beforeSend(report) {
      if (overrides) Object.assign(report, overrides);
      return options.beforeSend ? options.beforeSend(report) : report;
    },
  });
  function report(error: unknown, fields: Record<string, unknown>, recovering?: { at?: number }) {
    instance.recovering = recovering;
    overrides = fields;
    try {
      capture.captureError(error);
    } finally {
      instance.recovering = undefined;
      overrides = undefined;
    }
  }
  const hangFile = join(dir, 'hang.json');
  let mainCrashSaved = false;
  function monitor(error: unknown) {
    const before = instance.queuedErrors;
    report(error, { $handled: false, $fatal: true });
    if (instance.queuedErrors > before) {
      mainCrashSaved = true;
      try { unlinkSync(hangFile); } catch { /* No saved hang or storage unavailable. */ }
    }
  }
  function processGone(details: { reason: string; type?: string }, type?: string) {
    try {
      if (mainCrashSaved || details.reason === 'clean-exit') return;
      const { reason } = details;
      const oom = reason === 'oom';
      report(new Error(`${type ?? details.type} process gone: ${reason}`), {
        $handled: false, $fatal: true, $frames: [],
        $mechanism: oom ? 'oom' : 'exit', $error_type: oom ? 'OutOfMemory' : reason,
      });
    } catch {
      // Never interrupt the app's exit handling.
    }
  }
  const rendererGone = (_event: unknown, _contents: unknown, details: Electron.RenderProcessGoneDetails) =>
    processGone(details, 'renderer');
  const childGone = (_event: unknown, details: Electron.Details) => processGone(details);
  if (options.captureErrors !== false) {
    app.on('render-process-gone', rendererGone);
    app.on('child-process-gone', childGone);
    process.on('uncaughtExceptionMonitor', monitor);
  }

  let heartbeat: NodeJS.Timeout | undefined;
  let worker: Worker | undefined;
  if (instance.measures('hangs')) {
    const threshold = instance['hangThresholdMs'];
    let { hangErrorMs = 2000 } = options;
    if (!Number.isFinite(hangErrorMs)) {
      console.warn('duckpanel: hangErrorMs must be finite, using 2000');
      hangErrorMs = 2000;
    }
    if (hangErrorMs < threshold) {
      console.warn('duckpanel: raising hangErrorMs to hangThresholdMs');
      hangErrorMs = threshold;
    }
    // What a report's trail is built from: the client's crumbs and the capture's, oldest first.
    const runContext = (own = instance.trailSnapshot(), caught = capture.trail.snapshot()) => ({
      environment,
      release: instance.releaseFields.$release,
      app_version: instance['auto'].$app_version,
      session_id: instance['sessionId'],
      screen_name: instance.currentScreen(),
      groups: instance.currentGroups(),
      trail: [...own, ...caught].sort((a, b) => a.t - b.t).slice(-MAX_CRUMBS),
    });
    instance.saveHang = frames => {
      try { writeFileSync(hangFile, JSON.stringify({ at: Date.now(), ...runContext(), frames })); } catch { /* Storage unavailable. */ }
    };
    // The watchdog writes while this thread is blocked, so it is told the context beforehand,
    // and only when it changed: nothing is written to disk until a hang is found. A change in the
    // last tick (under 100 ms) before the hang is not seen.
    let sentKey: unknown[] = [];
    const sendContext = () => {
      if (!worker) return;
      const own = instance.trailSnapshot();
      const caught = capture.trail.snapshot();
      const key = [instance['sessionId'], instance.currentScreen(), instance.currentGroups(), own.length, own.at(-1), caught.length, caught.at(-1)];
      if (key.every((value, index) => value === sentKey[index])) return;
      sentKey = key;
      worker.postMessage(runContext(own, caught));
    };
    function consume(fatal: boolean, ms: number) {
      try {
        const raw = readFileSync(hangFile, 'utf8');
        unlinkSync(hangFile);
        if (ms < hangErrorMs) return;
        const saved = JSON.parse(raw);
        // An older SDK saved the frames alone.
        const { frames, ...run } = Array.isArray(saved) ? { frames: saved } : saved;
        if (Array.isArray(frames) && frames.length) {
          // A hang ended in this run is about this run; one saved by the last run is about that run.
          report(new Error('Main thread did not respond'), {
            $error_type: 'Hang', $mechanism: 'hang', $handled: false, $fatal: fatal, $frames: frames,
            ...(fatal && previousRun(run)),
          }, fatal ? { at: run.at } : undefined);
        }
      } catch { /* Missing or incomplete stack. */ }
    }
    instance.hangEnded = ms => consume(false, ms);
    consume(true, Infinity);

    const counter = new Int32Array(new SharedArrayBuffer(4));
    let previous = performance.now();
    heartbeat = setInterval(() => {
      Atomics.add(counter, 0, 1);
      try { sendContext(); } catch { /* Keep the heartbeat alive. */ }
      const now = performance.now();
      const late = now - previous - 100;
      previous = now;
      // The watchdog can save during the full gap, including the scheduled 100 ms.
      if (late < threshold - 100) return;
      try { instance.recordHang(late); } catch { /* Keep the heartbeat alive. */ }
      instance.hangEnded(late);
    }, 100);
    heartbeat.unref();
    try {
      worker = new Worker(new URL('../dist/watchdog.cjs', import.meta.url), {
        workerData: { counter, file: hangFile, hangErrorMs },
      });
      worker.on('error', () => console.warn('duckpanel: hang watchdog unavailable'));
      worker.unref();
      sendContext();
    } catch {
      console.warn('duckpanel: hang watchdog unavailable');
    }
  }

  async function beforeQuit(event: Electron.Event) {
    event.preventDefault();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>(resolve => { timer = setTimeout(resolve, 3000); });
    try {
      instance.finishSummary();
      await Promise.race([instance.flush(), deadline]);
    } catch {
      // A failed flush must still let the app quit.
    } finally {
      clearTimeout(timer);
      app.quit();
    }
  }
  app.once('before-quit', beforeQuit);
  const stopNetwork = instance.measures('network') ? measureMainNetwork(instance) : undefined;
  const destroy = instance.destroy.bind(instance);
  instance.destroy = () => {
    restoreConsole?.();
    stopWindows?.();
    stopNetwork?.();
    clearInterval(heartbeat);
    void worker?.terminate();
    worker = undefined;
    app.off('before-quit', beforeQuit);
    app.off('render-process-gone', rendererGone);
    app.off('child-process-gone', childGone);
    process.off('uncaughtExceptionMonitor', monitor);
    if (client === instance) {
      ipcMain.off(vitalsChannel, onVitals);
      ipcMain.removeHandler(channel);
      client = undefined;
    }
    destroy();
  };
  return instance;
}
