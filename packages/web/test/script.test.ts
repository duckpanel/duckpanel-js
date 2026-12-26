import { execFileSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { readFileSync, writeSync } from 'node:fs';
import { beforeEach, expect, it, vi } from 'vitest';

const tag = { key: 'dp_test', endpoint: 'http://localhost/ingest' };
const queued = ['init', { key: 'dp_queue', endpoint: 'http://localhost/queued' }];
type Api = typeof import('../src/index') & { push(entry: unknown[]): unknown };

function fixture() {
  const frame = document.createElement('iframe');
  document.body.append(frame);
  const page = frame.contentWindow! as Window & { duckpanel: Api };
  const fetch = vi.fn(async (_url: string, _options: RequestInit) => ({ status: 200 }));
  const warn = vi.fn();
  Object.assign(page, { fetch, TextEncoder, CompressionStream: undefined, console: { ...console, warn } });
  function load(settings: Record<string, string> = tag) {
    const script = page.document.createElement('script');
    script.async = true;
    script.textContent = readFileSync('dist/duckpanel.min.js', 'utf8');
    Object.assign(script.dataset, settings);
    page.document.head.append(script);
    return page.duckpanel;
  }
  const events = () => fetch.mock.calls.flatMap(([, options]) => JSON.parse(String(options.body)).events);
  return { frame, page, load, fetch, events, warn };
}

let f: ReturnType<typeof fixture>;
beforeEach(() => {
  f = fixture();
  return () => f.frame.remove();
});

it('passes tag settings to analytics and error reports', async () => {
  const api = f.load({ ...tag, key: 'dp_settings', appVersion: '2', environment: 'staging',
    release: '2+3', optOutByDefault: 'true', ttlDays: '7' });
  expect(api.hasOptedOut()).toBe(true);
  api.optIn();
  api.track('x');
  api.captureError('example');
  await api.flush();
  expect(f.fetch.mock.calls[0]![0]).toBe('http://localhost/ingest/v1/batch?key=dp_settings');
  expect(f.events()).toMatchObject([
    { event: 'x', ttl_days: 7, props: { $app_version: '2', $environment: 'staging', $release: '2+3' } },
    { event: '$error', props: { $environment: 'staging', $release: '2+3' } },
  ]);
});

it('warns for an incomplete tag and leaves init available', async () => {
  const api = f.load({});
  expect(f.warn.mock.calls).toEqual([['duckpanel: the script tag needs data-key, or call duckpanel.init']]);
  api.init(tag);
  expect(f.warn).toHaveBeenCalledTimes(1);
});

it('replays identity and properties in order', async () => {
  Object.assign(f.page, { duckpanel: [['identify', 'u'], ['register', { plan: 'pro' }], ['track', 'signup']] });
  await f.load().flush();
  expect(f.events()).toMatchObject([
    { event: '$identify', distinct_id: 'u' },
    { event: 'signup', distinct_id: 'u', props: { plan: 'pro' } },
  ]);
  expect(f.events()[0].props).not.toHaveProperty('plan');
});

it.each([false, true])('handles queued init with complete tag = %s', async complete => {
  Object.assign(f.page, { duckpanel: [queued, ['track', 'x']] });
  await f.load(complete ? tag : {}).flush();
  expect(f.fetch.mock.calls[0]?.[0]).toBe(complete ? 'http://localhost/ingest/v1/batch?key=dp_test' : 'http://localhost/queued/v1/batch?key=dp_queue');
  expect(f.warn.mock.calls).toEqual(complete ? [['duckpanel: init was already called; the first settings stand']] : []);
});

it('isolates unknown, throwing and nonqueueable entries', async () => {
  const bad = ['track'];
  Object.defineProperty(bad, 1, { get() { throw Error('broken'); } });
  Object.assign(f.page, { duckpanel: [['constructor'], bad, ['hasOptedOut'], ['track', 'ok']] });
  await f.load().flush();
  expect(f.warn).toHaveBeenCalledTimes(3);
  expect(f.warn.mock.calls[0]).toEqual(['duckpanel: unknown method constructor in the queue']);
  expect(f.warn.mock.calls[2]).toEqual(['duckpanel: unknown method hasOptedOut in the queue']);
  expect(f.events()).toMatchObject([{ event: 'ok' }]);
});

it('keeps the live API and sends once on double load', async () => {
  Object.assign(f.page, { duckpanel: [['track', 'once']] });
  const api = f.load();
  expect(f.load()).toBe(api);
  await api.flush();
  expect(f.warn.mock.calls).toEqual([['duckpanel: the script was loaded twice']]);
  expect(f.events()).toMatchObject([{ event: 'once' }]);
});

it.each([false, true])('supports push and direct calls after DOMContentLoaded = %s', async after => {
  const doc = f.page.document;
  doc.open();
  doc.write('<html><head></head><body></body></html>');
  const ready = vi.fn();
  doc.addEventListener('DOMContentLoaded', ready);
  const loaded = new Promise(resolve => doc.addEventListener('DOMContentLoaded', resolve));
  if (after) {
    doc.close();
    await loaded;
  }
  expect(ready).toHaveBeenCalledTimes(after ? 1 : 0);
  const api = f.load();
  if (!after) {
    doc.close();
    await loaded;
  }
  api.push(['track', 'late']);
  api.track('late2');
  const promise = api.push(['flush']);
  expect(promise).toHaveProperty('then');
  await promise;
  expect(f.events()).toMatchObject([{ event: 'late' }, { event: 'late2' }]);
});

const snippet = () => readFileSync('snippet/snippet.min.html', 'utf8');

function pasteSnippet() {
  const doc = f.page.document;
  doc.open();
  doc.write('<!doctype html><head>' + snippet() + '</head><body></body>');
  doc.close();
  return f.page.duckpanel;
}

it('queues calls while one async script loads', () => {
  const stub = pasteSnippet();
  for (const name of [
    'init', 'track', 'time', 'timeEnd', 'screen', 'identify', 'group', 'register', 'setUserProperties', 'setUserPropertiesOnce',
    'incrementUserProperty', 'captureError', 'reset', 'flush', 'optIn', 'optOut',
  ] as const) expect(typeof stub[name]).toBe('function');
  expect(stub.hasOptedOut).toBeUndefined();
  const scripts = f.page.document.querySelectorAll<HTMLScriptElement>('script[src]');
  expect(scripts).toHaveLength(1);
  expect(scripts[0]!.async).toBe(true);
  expect(scripts[0]!.getAttribute('src')).toBe('/duckpanel.min.js');
  stub.track('signup', { plan: 'pro' });
  expect(Array.isArray(stub) && [...stub]).toEqual([['track', 'signup', { plan: 'pro' }]]);
});

it('matches the generated one-line snippet', () => {
  const generated = execFileSync(process.execPath, ['../../scripts/snippet.mjs'], { encoding: 'utf8' });
  expect(generated.trim()).not.toContain('\n');
  expect(snippet()).toBe(generated);
  expect(readFileSync('README.md', 'utf8').split('\n')).toContain(snippet().trimEnd());
});

it('delivers snippet calls once in order when the bundle arrives', async () => {
  const stub = pasteSnippet();
  stub.init(tag);
  stub.track('first');
  stub.track('second');
  await f.load({}).flush();
  expect(f.events().map(event => event.event)).toEqual(['first', 'second']);
});

it('keeps the gzipped script below 20 KB', () => {
  const bytes = gzipSync(readFileSync('dist/duckpanel.min.js')).length;
  writeSync(1, `duckpanel.min.js gzip: ${bytes} bytes\n`);
  expect(bytes).toBeLessThan(20_000);
});

it('treats an empty data-environment as absent', () => {
  f.load({ ...tag, environment: '' });
  expect(f.warn).not.toHaveBeenCalled();
});
