import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { autoProps, pageEnvironment } from '../../src/auto';
import type { Client, InitOptions } from '../../src/client';
import { init } from '../../src/index';
import { memoryStorage } from '../../src/storage';

const KEY = 'test_key';
const ENDPOINT = 'http://ingest.test';

interface Call {
  url: string;
  body: string;
}

const realFetch = globalThis.fetch;

let client: Client | undefined;

/**
 * Stands in for the network. The batch body is a plain string because `CompressionStream` is
 * stubbed away in `beforeEach`: gzip is the transport's business, not the capture's.
 */
function installFetch(answer: (url: string) => { ok: boolean; status: number } = () => ({ ok: true, status: 200 })): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: unknown, options?: { body?: unknown }): Promise<unknown> => {
    calls.push({ url: String(input), body: typeof options?.body === 'string' ? options.body : '' });
    return answer(String(input));
  }) as typeof fetch;
  return calls;
}

/** Every event in every batch that was POSTed, parsed. */
function sentEvents(calls: Call[]): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  for (const call of calls) {
    if (!call.url.includes('/v1/batch')) continue;
    try {
      events.push(...(JSON.parse(call.body).events as Record<string, unknown>[]));
    } catch {
      // not a batch body: not our business here
    }
  }
  return events;
}

/** The `$error` reports' props, which is where everything the SDK sets lives. */
function reports(calls: Call[]): Record<string, unknown>[] {
  return sentEvents(calls)
    .filter((event) => event.event === '$error')
    .map((event) => event.props as Record<string, unknown>);
}

/** What the browser does for an error a script did not catch. */
function dispatchError(error: unknown, message: string): void {
  window.dispatchEvent(new ErrorEvent('error', { error, message }));
}

/** What the page gets for a rejected promise nobody handled; jsdom has no `PromiseRejectionEvent`. */
function dispatchRejection(reason: unknown): void {
  const event = new Event('unhandledrejection') as Event & { reason?: unknown };
  event.reason = reason;
  window.dispatchEvent(event);
}

function makeClient(opts: Partial<InitOptions> = {}): Client {
  client = init({ key: KEY, endpoint: ENDPOINT, storage: memoryStorage(), ...opts }) as Client;
  return client;
}

beforeEach(() => {
  vi.stubGlobal('CompressionStream', undefined);
  history.replaceState({}, '', '/');
});

afterEach(() => {
  client?.destroy();
  client = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  globalThis.fetch = realFetch;
  history.replaceState({}, '', '/');
});

test('window_error_becomes_one_report', async () => {
  const calls = installFetch();
  const app = makeClient();

  dispatchError(new Error('boom'), 'Uncaught Error: boom');
  await app.flush();

  const sent = reports(calls);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({
    $error_type: 'Error',
    $error_message: 'boom',
    $mechanism: 'exception',
    $handled: false,
    $fatal: false,
    // jsdom's page is on localhost, and a report from a dev server is a development one.
    $environment: 'development',
    $platform: 'web',
  });
  // The frames are the page's own stack, which the server maps back to source (Task 1).
  expect((sent[0]!.$frames as unknown[]).length).toBeGreaterThan(0);
});

test('unhandled_rejection_becomes_report', async () => {
  const calls = installFetch();
  const app = makeClient();

  dispatchRejection(new Error('rejected'));
  await app.flush();

  const sent = reports(calls);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ $error_message: 'rejected', $handled: false, $fatal: false });
});

test('captureError_is_handled_with_context', async () => {
  const calls = installFetch();
  const app = makeClient();

  app.captureError(new Error('boom'), { screen: 'vault' });
  await app.flush();

  const sent = reports(calls);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ $mechanism: 'exception', $handled: true, $fatal: false, $context: { screen: 'vault' } });
});

test('cross_origin_script_error_groups_once', async () => {
  // A script from another origin throws: the browser hands the page "Script error." and
  // nothing else — no error object, no stack, no file. Every occurrence has to group as the
  // same issue, and none of them may throw.
  const calls = installFetch();
  const app = makeClient();

  for (let i = 0; i < 20; i++) dispatchError(null, 'Script error.');
  await app.flush();

  const sent = reports(calls);
  expect(sent.length).toBeGreaterThan(0);
  expect(sent.length).toBeLessThanOrEqual(5);
  for (const report of sent) {
    expect(report.$error_message).toBe('Script error.');
    // A trace taken in this SDK's own handler would name this file: the report carries none.
    expect(report.$frames).toEqual([]);
  }
});

test('raf_storm_is_rate_limited', async () => {
  // A throw inside `requestAnimationFrame`, 60 times a second: one issue, so one allowance.
  vi.useFakeTimers();
  const calls = installFetch();
  const app = makeClient();
  const storm = (): void => {
    for (let i = 0; i < 60; i++) dispatchError(new Error('raf boom'), 'Uncaught Error: raf boom');
  };

  storm();
  await app.flush();
  expect(reports(calls)).toHaveLength(5);

  // The next minute: the suppressed repeats ride on the next report sent for this key.
  vi.setSystemTime(Date.now() + 61_000);
  storm();
  await app.flush();

  const sent = reports(calls);
  expect(sent).toHaveLength(10);
  expect(sent.slice(5).map((report) => report.$repeats)).toEqual([55, 0, 0, 0, 0]);
});

test('a_storm_never_grows_the_outbox_past_its_cap', async () => {
  // Review Focus 5, third clause: a throw on every frame must not turn into unbounded storage.
  // The cap counts the queue and the outbox together, and it is persisted, so a page that dies
  // mid-storm does not come back with all of it.
  const storage = memoryStorage();
  installFetch();
  const app = makeClient({ maxQueuedEvents: 100, storage });

  for (let i = 0; i < 110; i++) dispatchError(new Error(`storm ${i}`), `Uncaught Error: storm ${i}`);

  // Before the sends resolve: what the disk holds is what a dead tab would reload.
  const outbox = JSON.parse(storage.get(`dp_${KEY}_outbox`) ?? '[]') as { count: number; body: string }[];
  expect(outbox.reduce((sum, entry) => sum + entry.count, 0)).toBeLessThanOrEqual(100);
  // Bounded by dropping, not by refusing to queue: what went is counted for the server.
  expect(outbox.reduce((sum, entry) => sum + (JSON.parse(entry.body).sdk.dropped ?? 0), 0)).toBe(10);

  // The sends finish here, so nothing dangles into the next test.
  await app.flush();
});

test('beforeSend_can_drop_and_edit', async () => {
  const dropped = installFetch();
  const drop = makeClient({ beforeSend: () => null });
  drop.captureError(new Error('boom'));
  await drop.flush();
  drop.destroy();
  expect(reports(dropped)).toHaveLength(0);

  const edited = installFetch();
  const edit = makeClient({ beforeSend: (report) => ({ ...report, $error_message: 'edited' }) });
  edit.captureError(new Error('boom'));
  await edit.flush();
  edit.destroy();

  const sent = reports(edited);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.$error_message).toBe('edited');
});

test('history_navigation_is_a_screen_crumb_without_query', async () => {
  const calls = installFetch();
  const app = makeClient();

  history.pushState({}, '', '/orders/77?token=abc#frag');
  history.replaceState({}, '', '/settings?secret=1');
  window.dispatchEvent(new PopStateEvent('popstate'));

  app.captureError(new Error('boom'));
  await app.flush();

  const sent = reports(calls);
  const trail = sent[0]!.$trail as Record<string, unknown>[];
  const screens = trail.filter((crumb) => crumb.kind === 'screen').map((crumb) => crumb.message);
  expect(sent[0]!.$screen_name).toBe('/settings');
  expect(screens).toEqual(['/orders/*', '/settings']);
  // A token or a session id in a URL never reaches a report (§7.4).
  expect(JSON.stringify(trail)).not.toContain('token=abc');
  expect(JSON.stringify(trail)).not.toContain('secret=1');
});

test.each([
  ['file:///Users/x/app/data.json?q=1#part', '/data.json'],
  [new URL('file:///Users/x/app/icon.png?q=1#part'), '/icon.png'],
  ['file:///Users/x/app/', '/'],
  ['/api/x?q=1', '/api/x'],
] as const)('failed fetch of %s records %s', async (input, url) => {
  const calls = installFetch(() => ({ ok: false, status: 500 }));
  const client = makeClient();
  await globalThis.fetch(input);
  client.captureError(new Error('boom'));
  await client.flush();

  const trail = reports(calls)[0]!.$trail as Record<string, unknown>[];
  expect(trail.find((crumb) => crumb.kind === 'network')).toMatchObject({
    message: `GET ${url} 500`,
    data: { url },
  });
});

test('failed_fetch_is_a_crumb_without_query', async () => {
  const calls = installFetch(() => ({ ok: false, status: 500 }));
  const app = makeClient();

  await globalThis.fetch('https://api.test/vault?secret=abc&user=42');
  app.captureError(new Error('boom'));
  await app.flush();

  const trail = reports(calls)[0]!.$trail as Record<string, unknown>[];
  const network = trail.find((crumb) => crumb.kind === 'network');
  expect(network).toBeDefined();
  const crumb = JSON.stringify(network);
  expect(crumb).toContain('GET');
  expect(crumb).toContain('https://api.test/vault');
  expect(crumb).not.toContain('secret=abc');
  expect(crumb).not.toContain('user=42');
  expect((network!.data as Record<string, unknown>).status).toBe(500);
});

test('captureErrors_false_captures_nothing_automatic', async () => {
  // `captureErrors: false` switches off the page's own error listeners, and nothing else: a
  // report the app makes itself still says where the user was and what failed.
  const calls = installFetch(() => ({ ok: false, status: 500 }));
  const app = makeClient({ captureErrors: false });

  // jsdom reports an `error` event nobody handles; this test handles it, not the SDK.
  window.addEventListener('error', (event) => event.preventDefault(), { once: true });
  dispatchError(new Error('boom'), 'Uncaught Error: boom');
  await globalThis.fetch('https://api.test/vault');
  history.pushState({}, '', '/vault');
  app.captureError(new Error('handled'));
  await app.flush();

  const sent = reports(calls);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.$error_message).toBe('handled');
  const trail = sent[0]!.$trail as Record<string, unknown>[];
  expect(trail.map((crumb) => crumb.kind)).toEqual(['network', 'screen']);
});

test('capture_never_throws_and_never_captures_itself', async () => {
  const calls = installFetch();
  let seen = 0;
  const app = makeClient({
    beforeSend: (report) => {
      seen += 1;
      if (seen === 1) throw new Error('beforeSend is broken');
      return report;
    },
  });

  // The SDK's own failure is swallowed: the app does not see it, and it is not re-captured.
  expect(() => dispatchError(new Error('first'), 'Uncaught Error: first')).not.toThrow();

  // The next report still goes: the broken one cost only itself.
  dispatchError(new Error('second'), 'Uncaught Error: second');
  await app.flush();

  const sent = reports(calls);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.$error_message).toBe('second');
});

test('destroy_restores_globals', async () => {
  const calls = installFetch();
  const pushState = history.pushState;
  const replaceState = history.replaceState;
  const fetchBefore = globalThis.fetch;
  const app = makeClient();

  // While it runs, the page's own navigation and network pass through the SDK.
  expect(history.pushState).not.toBe(pushState);
  expect(globalThis.fetch).not.toBe(fetchBefore);

  app.destroy();
  expect(history.pushState).toBe(pushState);
  expect(history.replaceState).toBe(replaceState);
  expect(globalThis.fetch).toBe(fetchBefore);

  // And nothing is captured after it. jsdom reports an `error` event nobody handles, so this
  // test handles it itself, after the SDK's listener is gone.
  window.addEventListener('error', (event) => event.preventDefault(), { once: true });
  dispatchError(new Error('after destroy'), 'Uncaught Error: after destroy');
  expect(reports(calls)).toHaveLength(0);
});

test('localhost_is_development', async () => {
  // jsdom's page is `http://localhost:3000/`: a dev server, so a report from it is a
  // development one without the app saying anything.
  expect(pageEnvironment()).toBe('development');
  expect(pageEnvironment('127.0.0.1')).toBe('development');
  expect(pageEnvironment('app.test')).toBe('production');

  const calls = installFetch();
  const app = makeClient({ environment: 'production' });
  app.captureError(new Error('boom'));
  await app.flush();
  expect(reports(calls)[0]!.$environment).toBe('production');
});

test('cause_is_folded_into_message_one_level', async () => {
  const calls = installFetch();
  const app = makeClient();

  // One level: the deepest cause stays out, and the frames stay the outer error's.
  app.captureError(new Error('outer', { cause: new Error('inner', { cause: new Error('deepest') }) }));
  app.captureError(new Error('second', { cause: 'a string cause' }));
  // A cause longer than the message cap gives way: the outer message is what a reader needs.
  app.captureError(new Error('big', { cause: new Error('c'.repeat(9 << 10)) }));
  await app.flush();

  const sent = reports(calls);
  expect(sent[0]!.$error_message).toBe('outer (cause: Error: inner)');
  expect(JSON.stringify(sent[0])).not.toContain('deepest');
  expect(sent[1]!.$error_message).toBe('second (cause: a string cause)');

  const big = sent[2]!.$error_message as string;
  expect(new TextEncoder().encode(big).length).toBeLessThanOrEqual(8 << 10);
  expect(big.startsWith('big (cause: Error: cccc')).toBe(true);
});

test('console_not_captured_by_default', async () => {
  // Console capture is off unless asked for: that is where secrets get logged (§7.4).
  const quiet = installFetch();
  const off = makeClient();
  console.error('a secret the app logged');
  off.captureError(new Error('boom'));
  await off.flush();
  off.destroy();

  const quietReport = reports(quiet);
  expect(quietReport).toHaveLength(1);
  expect(quietReport[0]!.$trail).toEqual([]);
  expect(JSON.stringify(quietReport)).not.toContain('a secret the app logged');

  // Turned on, `error` and `warn` become `log` crumbs.
  const loud = installFetch();
  const on = makeClient({ captureConsole: true });
  console.warn('careful');
  on.captureError(new Error('boom'));
  await on.flush();
  on.destroy();

  const logs = (reports(loud)[0]!.$trail as Record<string, unknown>[]).filter(
    (crumb) => crumb.kind === 'log',
  );
  expect(logs).toHaveLength(1);
  expect(logs[0]!.message).toBe('careful');
});

test('debug_id_and_release_reach_the_report', async () => {
  const calls = installFetch();
  // The bundler stamps the build's debug id into the page (Plan 10 task 4).
  vi.stubGlobal('__DUCKPANEL_DEBUG_ID__', 'dbg-build-1');
  const app = makeClient({ release: '1.4.0+7' });

  app.captureError(new Error('boom'));
  await app.flush();

  expect(reports(calls)[0]).toMatchObject({ $debug_id: 'dbg-build-1', $release: '1.4.0+7' });
});

test('auto_props_from_the_user_agent', () => {
  vi.spyOn(Navigator.prototype, 'userAgent', 'get').mockReturnValue(
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
  );
  expect(autoProps()).toMatchObject({ $platform: 'web', $os: 'macos', $os_version: '10.15.7', $browser: 'safari' });

  vi.spyOn(Navigator.prototype, 'userAgent', 'get').mockReturnValue(
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
  );
  expect(autoProps()).toMatchObject({ $os: 'android', $os_version: '14', $browser: 'chrome' });
});

test('screen names reach beforeSend and error reports', async () => {
  const calls = installFetch();
  const seen: unknown[] = [];
  const app = makeClient({ beforeSend(report) {
    seen.push(report.$screen_name);
    return report;
  } });
  app.captureError(new Error('first'));
  app.screen('Order 8841');
  app.captureError(new Error('second'));
  await app.flush();
  const sent = reports(calls);
  expect(seen).toEqual([undefined, 'Order 8841']);
  expect(sent[0]).not.toHaveProperty('$screen_name');
  expect(sent[1]).toMatchObject({
    $screen_name: 'Order 8841',
    $trail: [{ kind: 'screen', message: 'Order 8841' }],
  });
});
