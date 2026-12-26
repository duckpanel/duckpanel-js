import { watchClicks } from './clicks';
export { DEFAULT_ENDPOINT, resolveEndpoint } from '../../internal/endpoint';
import { pageEnvironment, webSource } from './auto';
import { Client, type DuckpanelClient, type InitOptions, type TrackOptions } from './client';
import { wrapConsole } from './console-log';
import { startCapture } from './errors/capture';

export type { DuckpanelClient, InitOptions, TrackOptions } from './client';
export type { Ttl } from './ttl';
export type { BeforeSend } from './errors/report';
export { Client } from './client';
export type { KeyValueStorage } from './storage';
export { defaultStorage, memoryStorage } from './storage';
export { send } from './transport';
export type { SendOptions, SendResult } from './transport';

let last: Client | null = null;

/** Starts the SDK and returns its client. The module-level helpers use this one. */
export function init(opts: InitOptions): DuckpanelClient {
  if (last && !last.isDestroyed) {
    console.warn('duckpanel: init was already called; the first settings stand');
    return last;
  }
  const client = new Client({ ...opts, webSource, defaultEnvironment: pageEnvironment() });
  if (client.isDestroyed) return client;
  // The page's own errors go through the same queue, outbox and `$error` report as analytics:
  // one flush sends both, and a report survives the page closing like any other event. The
  // capture registers itself against the client, which is how the client's `captureError`,
  // `reset` and `destroy` reach it.
  const capture = startCapture({
    client,
    environment: client.releaseFields.$environment ?? 'production',
    release: client.releaseFields.$release,
    captureErrors: opts.captureErrors,
    captureConsole: opts.captureConsole,
    beforeSend: opts.beforeSend,
  });
  if (opts.attachScreenshot === true) console.warn('duckpanel: a browser page cannot take screenshots');
  if (opts.attachLogs === true) {
    const restore = wrapConsole(line => client.recordLog(line));
    const stop = capture.stop;
    capture.stop = () => {
      restore();
      stop();
    };
  }
  client.watchClicks(() => watchClicks(client));
  last = client;
  return last;
}

const warned = new Set<string>();

function active(call: string): Client | undefined {
  if (last && !last.isDestroyed) return last;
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
