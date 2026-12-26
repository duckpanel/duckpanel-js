import type { frustrationTarget, Click } from '../../internal/frustration';
export { DuckpanelNoFrustration, DuckpanelNoCapture, DuckpanelMask, DuckpanelUnmask } from './markers';
export { routeName } from '../../internal/route';
export { DEFAULT_ENDPOINT } from '../../internal/endpoint';
import { wrapConsole } from '../../web/src/console-log';
import { resolveEndpoint } from '../../internal/endpoint';
import { NativeClient, startMeasuring } from './measure';
import { type DuckpanelClient, type InitOptions as WebInitOptions, type TrackOptions } from '../../web/src/client';
import { type BeforeSend, startCapture } from './capture';
import { current } from './current';
import { deviceProps } from './device';
import { nativeHooks, nativeLogs, nativeScreenshots } from './native';
import { newId } from './ids';
import { installWebGlobals } from './shim';
import { expoStorage } from './storage';

declare const __DEV__: boolean | undefined;

export interface InitOptions extends Omit<WebInitOptions, 'captureErrors'> {
  /** `development` in a dev build (`__DEV__`) and `production` otherwise, unless set here. */
  environment?: string;
  updateId?: string;
  /** Log `console.error` / `console.warn` lines into the trail. Off by default (§7.4). */
  captureConsole?: boolean;
  /** Last look at a report: return it, edit it, or `null` to drop it. */
  beforeSend?: BeforeSend;
  /** A UI-thread stall this long saves the main thread's stack for a hang error (default 2000 ms, never below `hangThresholdMs`). */
  hangErrorMs?: number;
}

/** The web SDK's client, plus what only a phone can do. */
export interface DuckpanelReactNativeClient extends DuckpanelClient {
  /** @internal */
  recordTap(point: Omit<Click, 'target' | 'dead'>, target: Parameters<typeof frustrationTarget>[0]): void;
  /** @internal */
  checkDue(): void;
  /** @internal */
  recordAppStart(ms: number, kind: 'cold' | 'warm'): void;
  /** @internal */
  recordLog(line: string): void;
  /** Reports an error the app caught itself, as handled. */
  captureError(err: unknown, context?: Record<string, unknown>): void;
  /** Stops the timers and puts back the handler, `fetch` and `console` the SDK wrapped. */
  destroy(): void;
}

/**
 * Starts the SDK on the phone and returns its client.
 *
 * It is the web client underneath — same queue, same outbox, same `$error` report — with
 * `expo-sqlite`'s synchronous storage so a fatal report reaches the disk before the crash
 * handler returns, the device's own properties, and error capture on top.
 */
export function init(opts: InitOptions): DuckpanelReactNativeClient {
  if (current.client) {
    console.warn('duckpanel: init was already called; the first settings stand');
    return current.client;
  }
  installWebGlobals();

  const { $release, $update_id, ...device } = deviceProps();
  if (opts.appVersion) device.$app_version = opts.appVersion;
  const storage = opts.storage ?? expoStorage();
  const client = new NativeClient({
    ...opts,
    defaultEnvironment: typeof __DEV__ !== 'undefined' && __DEV__ ? 'development' : 'production',
    fallbackRelease: typeof $release === 'string' ? $release : undefined,
    updateId: opts.updateId ?? (typeof $update_id === 'string' ? $update_id : undefined),
    // Every id on a phone comes from the SDK's own source, so no path ever reaches for the
    // app's global `crypto` (`ids.ts`).
    newId,
    // The server records this in `sdk.name`, so a phone's report does not claim to be a web page.
    sdkName: opts.sdkName ?? 'react-native',
    storage,
    // The web client's auto props say `$platform: "web"`, `$os: detectOs()`, for every
    // event including the ones it builds itself (`$identify`, `$set`): the phone's answer
    // replaces them here, so no path can send a phone's report as a web page's.
    autoProps: {
      ...opts.autoProps,
      $platform: device.$platform,
      $os: device.$os,
      ...(device.$os_version ? { $os_version: device.$os_version } : {}),
      ...(device.$device_model ? { $device_model: device.$device_model } : {}),
      ...(device.$app_version ? { $app_version: device.$app_version } : {}),
      ...(device.$locale ? { $locale: device.$locale } : {}),
    },
  });
  if (client.isDestroyed) return client;
  // Valid by now: the client destroys itself over an invalid endpoint.
  const endpoint = resolveEndpoint(opts.endpoint)!;
  // Everything the app can read about its own phone, as super properties.
  client.register(device);

  // Taken only for reports the attachment rules admit, never for a fatal or native one (capture.ts).
  const screenshots = nativeScreenshots();
  if (screenshots) client.setScreenshotSource(screenshots);
  else if (opts.attachScreenshot === true) {
    console.warn('duckpanel: screenshots need the native module, which this version does not include');
  }
  // The phone's own log joins the console lines in a report's log attachment, from the last reset or opt-in on.
  let logsSince = -Infinity;
  // An opted-out start reads nothing, not even the one-time query that makes the first read quick.
  const logs = nativeLogs(() => logsSince, opts.attachLogs === true && !client.hasOptedOut());
  if (logs) client.setLogSource(logs);
  const restoreConsole = opts.attachLogs === true ? wrapConsole(line => client.recordLog(line)) : undefined;
  let changed: (() => void) | undefined;
  let fatalSaved: (() => void) | undefined;
  const runEnvironment = client.releaseFields.$environment ?? 'production';
  const capture = startCapture({
    changed: () => changed?.(),
    client,
    release: client.releaseFields.$release,
    updateId: client.releaseFields.$update_id,
    environment: runEnvironment,
    captureConsole: opts.captureConsole,
    beforeSend: opts.beforeSend,
    refuse: url => (url === endpoint || url.startsWith(endpoint + '/')) && client.crashed(),
    crashing: () => { client.fatalStarted = true; },
    fatalSaved: () => fatalSaved?.(),
  });
  const native = nativeHooks(client, capture, storage, opts.key, client.releaseFields.$release, device.$app_version, runEnvironment);
  changed = native.changed;
  fatalSaved = native.fatalSaved;
  if (!client.hasOptedOut()) native.start();
  const stopMeasuring = startMeasuring(client);

  // Whatever a previous launch left queued — a crash before its first flush — goes now.
  void client.flush();

  const active: DuckpanelReactNativeClient = {
    recordTap: (point, target) => client.recordTap(point, target),
    checkDue: () => client.checkDue(),
    recordAppStart: (ms, kind) => client.recordAppStart(ms, kind),
    recordLog: (line) => client.recordLog(line),
    time: (name) => client.time(name),
    screen: (name) => { client.screen(name); native.changed(); },
    timeEnd: (name, props) => client.timeEnd(name, props),
    track: (event, props, options) => { client.track(event, props, options); native.changed(); },
    sendError: (props, attachments) => client.sendError(props, attachments),
    captureError: (err, context) => capture.captureError(err, context),
    trailSnapshot: () => client.trailSnapshot(),
    group: (type, id, props) => { client.group(type, id, props); native.refresh(); },
    register: (props) => client.register(props),
    identify: (userId) => client.identify(userId),
    setUserProperties: (props) => client.setUserProperties(props),
    setUserPropertiesOnce: (props) => client.setUserPropertiesOnce(props),
    incrementUserProperty: (name, by) => client.incrementUserProperty(name, by),
    // A logout clears both trails: the client's own and the capture's (console
    // lines, failed requests), so a report under the new id never carries the old user's.
    // The client's reset also drops every super property, the phone's own among them: they
    // describe the device, not the user, so they go straight back.
    reset: () => {
      client.reset();
      logsSince = Date.now();
      client.register(device);
      capture.reset();
      native.refresh();
    },
    // The phone capture keeps its own crumbs, so clear them on both transitions.
    optOut: () => {
      if (current.client === active && !client.hasOptedOut()) native.stop(true);
      client.optOut();
      capture.reset();
    },
    optIn: () => {
      const restart = current.client === active && client.hasOptedOut();
      if (client.hasOptedOut()) logsSince = Date.now();
      client.optIn();
      if (restart) native.start();
      // An opted-out start dropped the device properties registered at init.
      client.register(device);
      capture.reset();
    },
    hasOptedOut: () => client.hasOptedOut(),
    flush: () => client.flush(),
    distinctId: () => client.distinctId(),
    destroy: () => {
      if (current.client !== active) return;
      delete current.client;
      if (!client.hasOptedOut()) native.stop();
      stopMeasuring();
      capture.stop();
      restoreConsole?.();
      client.destroy();
    },
  };
  current.client = active;
  return active;
}

export { addCrumb } from './capture';
export type { BeforeSend } from './capture';
export { deviceProps, debugId } from './device';
export { expoStorage } from './storage';
export { useDuckpanelScreens } from './screens';
export type { KeyValueStorage } from '../../web/src/storage';
export type { DuckpanelClient, TrackOptions } from '../../web/src/client';

const warned = new Set<string>();

function active(call: string): DuckpanelReactNativeClient | undefined {
  if (current.client) return current.client;
  if (!warned.has(call)) {
    warned.add(call);
    console.warn(`duckpanel: ${call} before init is ignored`);
  }
}

export function screen(name: string): void {
  active('screen')?.screen(name);
}

export function time(name: string): void {
  active('time')?.time(name);
}

export function timeEnd(name: string, props?: Record<string, unknown>): void {
  active('timeEnd')?.timeEnd(name, props);
}

export function track(
  event: string,
  props?: Record<string, unknown>,
  options?: TrackOptions,
): void {
  active('track')?.track(event, props, options);
}

/** Reports an error the app caught itself, as handled. */
export function captureError(err: unknown, context?: Record<string, unknown>): void {
  active('captureError')?.captureError(err, context);
}

export function group(type: string, id?: string | null, props?: Record<string, unknown>): void {
  active('group')?.group(type, id, props);
}

export function register(props: Record<string, unknown>): void {
  active('register')?.register(props);
}

export function identify(userId: string): void {
  active('identify')?.identify(userId);
}

export function setUserProperties(props: Record<string, unknown>): void {
  active('setUserProperties')?.setUserProperties(props);
}

export function setUserPropertiesOnce(props: Record<string, unknown>): void {
  active('setUserPropertiesOnce')?.setUserPropertiesOnce(props);
}

export function incrementUserProperty(name: string, by = 1): void {
  active('incrementUserProperty')?.incrementUserProperty(name, by);
}

export function reset(): void {
  active('reset')?.reset();
}

export function flush(): Promise<void> {
  return active('flush')?.flush() ?? Promise.resolve();
}

export function optOut(): void {
  active('optOut')?.optOut();
}

export function optIn(): void {
  active('optIn')?.optIn();
}

export function hasOptedOut(): boolean {
  return active('hasOptedOut')?.hasOptedOut() ?? false;
}
