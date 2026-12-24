import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import type { Frame } from '../../internal/errors/stack';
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

  override sendError(props: Record<string, unknown>, attachments?: Parameters<Client['sendError']>[1]) {
    Object.assign(this.auto, displayProps());
    if (this.hasOptedOut()) return;
    super.sendError(props, attachments);
    this.queuedErrors++;
  }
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
        appStart: instance.measures('appStart'),
        screenLoad: instance.measures('screenLoad'),
        webVitals: instance.measures('webVitals'),
        hangs: instance.measures('hangs'),
        network: instance.measures('network'),
      };
    }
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

  let overrides: Record<string, unknown> | undefined;
  const capture = startCapture({
    ...options,
    client: instance,
    captureErrors: false,
    environment: options.environment ?? (app.isPackaged === false ? 'development' : 'production'),
    beforeSend(report) {
      if (overrides) Object.assign(report, overrides);
      return options.beforeSend ? options.beforeSend(report) : report;
    },
  });
  function report(error: unknown, fields: Record<string, unknown>) {
    overrides = fields;
    try {
      capture.captureError(error);
    } finally {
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
    instance.saveHang = frames => {
      try { writeFileSync(hangFile, JSON.stringify(frames)); } catch { /* Storage unavailable. */ }
    };
    function consume(fatal: boolean, ms: number) {
      try {
        const raw = readFileSync(hangFile, 'utf8');
        unlinkSync(hangFile);
        if (ms < hangErrorMs) return;
        const frames = JSON.parse(raw);
        if (Array.isArray(frames) && frames.length) {
          report(new Error('Main thread did not respond'), {
            $error_type: 'Hang', $mechanism: 'hang', $handled: false, $fatal: fatal, $frames: frames,
          });
        }
      } catch { /* Missing or incomplete stack. */ }
    }
    instance.hangEnded = ms => consume(false, ms);
    consume(true, Infinity);

    const counter = new Int32Array(new SharedArrayBuffer(4));
    let previous = performance.now();
    heartbeat = setInterval(() => {
      Atomics.add(counter, 0, 1);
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
