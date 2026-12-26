import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as duckpanel from '../src/index';
import { init } from '../src/index';
import { kvStore } from './mocks/expo-sqlite-kv-store';
import { installModules, restoreModules } from './mocks/modules';

const KEY = 'test_key';
const ENDPOINT = 'https://dp.test';

interface Call {
  url: string;
  body: string;
}

const realFetch = globalThis.fetch;

/**
 * Stands in for the network. The batch body is a plain string because `CompressionStream`
 * is stubbed away in `beforeEach`: gzip is the transport's business, not this SDK's.
 */
function installFetch(answer: (url: string) => { ok: boolean; status: number }): Call[] {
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

interface ErrorUtilsBox {
  /** The installed handler: what React Native calls when an error escapes. */
  handler: (error: unknown, isFatal?: boolean) => void;
  /** What React Native had installed before the SDK chained onto it. */
  previous: ReturnType<typeof vi.fn>;
  /** What storage held at the moment the previous handler ran. */
  storedBefore: string;
}

function installErrorUtils(): ErrorUtilsBox {
  const box: ErrorUtilsBox = {
    handler: () => {},
    previous: vi.fn(),
    storedBefore: '',
  };
  box.previous.mockImplementation(() => {
    box.storedBefore = kvStore.dump();
  });
  box.handler = box.previous as unknown as ErrorUtilsBox['handler'];
  (globalThis as { ErrorUtils?: unknown }).ErrorUtils = {
    getGlobalHandler: () => box.handler,
    setGlobalHandler: (handler: ErrorUtilsBox['handler']) => {
      box.handler = handler;
    },
  };
  return box;
}

beforeEach(() => {
  kvStore.clear();
  kvStore.failWrites(false);
  vi.stubGlobal('CompressionStream', undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  restoreModules();
  globalThis.fetch = realFetch;
  delete (globalThis as { ErrorUtils?: unknown }).ErrorUtils;
  delete (globalThis as { HermesInternal?: unknown }).HermesInternal;
});

it('fatal_error_survives_restart_and_sends_once', async () => {
  const crashing = installFetch(() => ({ ok: true, status: 200 }));
  const utils = installErrorUtils();
  const first = init({ key: KEY, endpoint: ENDPOINT });

  utils.handler(new Error('boom'), true);

  // The requirement: on disk before the crash handler returns, without awaiting anything.
  const stored = kvStore.get(`dp_${KEY}_queue`) ?? '';
  expect(stored).toContain('"$fatal":true');
  expect(stored).toContain('"$error"');
  // Nothing is built or sent from the crashing process: the report waits on disk for the next launch.
  await first.flush();
  await new Promise((done) => setTimeout(done, 10));
  expect(crashing).toHaveLength(0);
  expect(JSON.parse(kvStore.get(`dp_${KEY}_outbox`) ?? '[]')).toHaveLength(0);
  first.destroy();

  // The next launch, with a network this time, sends what the crash left behind…
  const calls = installFetch(() => ({ ok: true, status: 200 }));
  const second = init({ key: KEY, endpoint: ENDPOINT });
  await second.flush();
  second.destroy();

  // …once.
  const sent = reports(calls);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.$fatal).toBe(true);
  expect(sent[0]!.$mechanism).toBe('exception');
  expect(sent[0]!.$error_message).toBe('boom');
});

it('previous handler still called', () => {
  installFetch(() => ({ ok: true, status: 200 }));
  const utils = installErrorUtils();
  const client = init({ key: KEY, endpoint: ENDPOINT });

  const boom = new Error('boom');
  utils.handler(boom, true);

  // Expo's own red screen and crash reporting must still happen, and only after the
  // report is safely on disk.
  expect(utils.previous).toHaveBeenCalledTimes(1);
  expect(utils.previous).toHaveBeenCalledWith(boom, true);
  expect(utils.storedBefore).toContain('$error');
  client.destroy();
});

it('captureError is handled and carries context', async () => {
  const calls = installFetch(() => ({ ok: true, status: 200 }));
  const client = init({ key: KEY, endpoint: ENDPOINT });

  client.captureError(new Error('boom'), { screen: 'vault' });
  await client.flush();
  client.destroy();

  const sent = reports(calls);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.$handled).toBe(true);
  expect(sent[0]!.$mechanism).toBe('exception');
  expect(sent[0]!.$fatal).toBe(false);
  // The report is a phone's too, not the web client's auto props.
  expect(sent[0]!.$platform).toBe('android');
  expect(sent[0]!.$os).toBe('android');
  expect(sent[0]!.$context).toEqual({ screen: 'vault' });
});

it('a plain-object cause reaches the report', async () => {
  const calls = installFetch(() => ({ ok: true, status: 200 }));
  const client = init({ key: KEY, endpoint: ENDPOINT });
  const e = new Error('journal: open-store failed');
  (e as any).cause = { name: 'SQLiteError', message: 'file is not a database' };

  client.captureError(e);
  await client.flush();
  client.destroy();

  const sent = reports(calls);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.$error_message).toBe('journal: open-store failed (cause: SQLiteError: file is not a database)');
});

it('an Error cause set after construction reaches the report', async () => {
  const calls = installFetch(() => ({ ok: true, status: 200 }));
  const client = init({ key: KEY, endpoint: ENDPOINT });
  const e = new Error('journal: open-store failed');
  (e as any).cause = new Error('file is not a database');

  client.captureError(e);
  await client.flush();
  client.destroy();

  const sent = reports(calls);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.$error_message).toBe('journal: open-store failed (cause: Error: file is not a database)');
});

it('beforeSend can drop and edit', async () => {
  const dropped = installFetch(() => ({ ok: true, status: 200 }));
  const drop = init({ key: 'drop_key', endpoint: ENDPOINT, beforeSend: () => null });
  drop.captureError(new Error('boom'));
  await drop.flush();
  drop.destroy();
  expect(reports(dropped)).toHaveLength(0);

  const edited = installFetch(() => ({ ok: true, status: 200 }));
  const edit = init({
    key: 'edit_key',
    endpoint: ENDPOINT,
    beforeSend: (report) => ({ ...report, $error_message: 'edited' }),
  });
  edit.captureError(new Error('boom'));
  await edit.flush();
  edit.destroy();

  const sent = reports(edited);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.$error_message).toBe('edited');
});

it('rejection becomes a report', async () => {
  let tracker: { onUnhandled: (id: number, error: unknown) => void } | undefined;
  (globalThis as { HermesInternal?: unknown }).HermesInternal = {
    enablePromiseRejectionTracker: (options: {
      onUnhandled: (id: number, error: unknown) => void;
    }) => {
      tracker = options;
    },
  };
  const calls = installFetch(() => ({ ok: true, status: 200 }));
  const client = init({ key: KEY, endpoint: ENDPOINT });

  expect(tracker).toBeDefined();
  tracker!.onUnhandled(1, new Error('rejected'));
  await client.flush();
  client.destroy();

  const sent = reports(calls);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.$error_message).toBe('rejected');
  expect(sent[0]!.$handled).toBe(false);
  expect(sent[0]!.$fatal).toBe(false);
});

it('the environment follows __DEV__', async () => {
  // A report from a dev build is a development report: the app's own dev client must not
  // look like a production crash just because nobody passed `environment`.
  vi.stubGlobal('__DEV__', true);
  const dev = installFetch(() => ({ ok: true, status: 200 }));
  const devClient = init({ key: 'dev_key', endpoint: ENDPOINT });
  devClient.captureError(new Error('boom'));
  await devClient.flush();
  devClient.destroy();
  expect(reports(dev)[0]!.$environment).toBe('development');

  // A release build has no `__DEV__` at all, which is the production answer.
  vi.unstubAllGlobals();
  vi.stubGlobal('CompressionStream', undefined);
  const release = installFetch(() => ({ ok: true, status: 200 }));
  const releaseClient = init({ key: 'release_key', endpoint: ENDPOINT });
  releaseClient.captureError(new Error('boom'));
  await releaseClient.flush();
  releaseClient.destroy();
  expect(reports(release)[0]!.$environment).toBe('production');
});

it('rejection becomes a report through the promise polyfill too', async () => {
  // No Hermes (another JS engine, or an app that polyfilled it away): React Native's own
  // tracker is the fallback, and it refuses to install without both callbacks.
  let tracker: { onUnhandled: (id: number, error: unknown) => void; onHandled: () => void } | undefined;
  installModules({
    'promise/setimmediate/rejection-tracking': {
      enable: (options: typeof tracker) => {
        tracker = options;
      },
    },
  });
  const calls = installFetch(() => ({ ok: true, status: 200 }));
  const client = init({ key: 'polyfill_key', endpoint: ENDPOINT });

  expect(tracker).toBeDefined();
  expect(typeof tracker!.onHandled).toBe('function');
  tracker!.onUnhandled(1, new Error('rejected by the polyfill'));
  await client.flush();
  client.destroy();

  const sent = reports(calls);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.$error_message).toBe('rejected by the polyfill');
  expect(sent[0]!.$handled).toBe(false);
  expect(sent[0]!.$fatal).toBe(false);
});

it('records only the file name for a failed file fetch', async () => {
  const calls = installFetch(() => ({ ok: false, status: 500 }));
  const client = init({ key: KEY, endpoint: ENDPOINT });
  await globalThis.fetch('file:///Users/x/app/data.json?q=1#part');
  client.captureError(new Error('boom'));
  await client.flush();
  client.destroy();

  const url = '/data.json';

  const trail = reports(calls)[0]!.$trail as Record<string, unknown>[];
  expect(trail.find((crumb) => crumb.kind === 'network')).toMatchObject({
    message: `GET ${url} 500`,
    data: { url },
  });
});

it('fetch failure is a crumb without the query string', async () => {
  const calls = installFetch(() => ({ ok: false, status: 500 }));
  const client = init({ key: KEY, endpoint: ENDPOINT });

  await globalThis.fetch('https://api.test/vault?secret=abc&user=42');
  client.captureError(new Error('boom'));
  await client.flush();
  client.destroy();

  const sent = reports(calls);
  expect(sent).toHaveLength(1);
  const trail = sent[0]!.$trail as Record<string, unknown>[];
  const network = trail.find((crumb) => crumb.kind === 'network');
  expect(network).toBeDefined();
  const crumb = JSON.stringify(network);
  expect(crumb).toContain('GET');
  expect(crumb).toContain('https://api.test/vault');
  expect(crumb).not.toContain('secret=abc');
  expect(crumb).not.toContain('user=42');
  expect((network!.data as Record<string, unknown>).status).toBe(500);
});

it('console not captured by default', async () => {
  const quiet = installFetch(() => ({ ok: true, status: 200 }));
  const off = init({ key: 'console_off', endpoint: ENDPOINT });
  console.error('a secret the app logged');
  off.captureError(new Error('boom'));
  await off.flush();
  off.destroy();

  const quietReport = reports(quiet);
  expect(quietReport).toHaveLength(1);
  expect(quietReport[0]!.$trail).toEqual([]);
  // And what it logged is nowhere near the report.
  expect(JSON.stringify(quietReport)).not.toContain('a secret the app logged');

  // Turned on, `error` and `warn` become `log` crumbs.
  const loud = installFetch(() => ({ ok: true, status: 200 }));
  const on = init({ key: 'console_on', endpoint: ENDPOINT, captureConsole: true });
  console.warn('careful');
  on.captureError(new Error('boom'));
  await on.flush();
  on.destroy();

  const loudReport = reports(loud);
  expect(loudReport).toHaveLength(1);
  const logs = (loudReport[0]!.$trail as Record<string, unknown>[]).filter(
    (crumb) => crumb.kind === 'log',
  );
  expect(logs).toHaveLength(1);
  expect(logs[0]!.message).toBe('careful');
});

it('reset clears the log crumbs the capture keeps, and capture keeps working', async () => {
  // A logout: a line the previous user's session logged must not travel with the next
  // report, which goes out under the new id — and the capture must still record after it.
  const calls = installFetch(() => ({ ok: true, status: 200 }));
  const client = init({ key: 'reset_log_key', endpoint: ENDPOINT, captureConsole: true });

  console.error('before the logout');
  client.reset();
  console.error('after the logout');
  client.captureError(new Error('boom'));
  await client.flush();
  client.destroy();

  const sent = reports(calls);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.$trail).toEqual([
    { t: expect.any(Number), kind: 'log', message: 'after the logout', data: { level: 'error' } },
  ]);
});

it('reset clears the network crumbs the capture keeps', async () => {
  const calls = installFetch(() => ({ ok: false, status: 500 }));
  const client = init({ key: 'reset_network_key', endpoint: ENDPOINT });

  await globalThis.fetch('https://api.test/vault');
  client.reset();
  client.captureError(new Error('boom'));
  await client.flush();
  client.destroy();

  const sent = reports(calls);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.$trail).toEqual([]);
});

it('error inside capture never throws', async () => {
  const calls = installFetch(() => ({ ok: true, status: 200 }));
  const utils = installErrorUtils();
  let seen = 0;
  const client = init({
    key: KEY,
    endpoint: ENDPOINT,
    beforeSend: (report) => {
      seen += 1;
      if (seen === 1) throw new Error('beforeSend is broken');
      return report;
    },
  });

  // The SDK's own failure is swallowed: the app does not see it, and it is not re-captured.
  expect(() => utils.handler(new Error('first'), true)).not.toThrow();
  expect(utils.previous).toHaveBeenCalledTimes(1);

  // The next report is still saved: the broken one cost only itself. It goes at the next launch.
  utils.handler(new Error('second'), true);
  client.destroy();
  const next = init({ key: KEY, endpoint: ENDPOINT });
  await next.flush();
  next.destroy();

  const sent = reports(calls);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.$error_message).toBe('second');
});

it('timings include release fields and performance device properties', async () => {
  const calls = installFetch(() => ({ ok: true, status: 200 }));
  let now = 10;
  vi.stubGlobal('__DUCKPANEL_RELEASE__', 'built');
  const client = init({ key: KEY, endpoint: ENDPOINT, updateId: 'ota', environment: 'staging', clock: () => now });
  client.register({ tier: 'gold', $os_version: 'override' });
  client.time('load');
  now += 27;
  client.timeEnd('load');
  await client.flush();
  client.destroy();

  expect(sentEvents(calls).find(event => event.event === '$timing')?.props).toEqual({
    $name: 'load', $duration_ms: 27, $session_id: expect.any(String), $session_start: true,
    $release: 'built', $update_id: 'ota', $environment: 'staging',
    $platform: 'android', $os: 'android', $os_version: '14',
    $device_model: 'Pixel 7', $app_version: '1.4.2',
  });
});

it('uses an explicit release on error reports', async () => {
  const calls = installFetch(() => ({ ok: true, status: 200 }));
  const client = init({ key: KEY, endpoint: ENDPOINT, updateId: 'ota', release: '1.2.3+4' });
  client.captureError(new Error('boom'));
  await client.flush();
  client.destroy();
  expect(reports(calls)[0]!.$update_id).toBe('ota');
  expect(reports(calls)[0]!.$release).toBe('1.2.3+4');
});

it('keeps an explicit app version on events and timings across reset and opt-in', async () => {
  const calls = installFetch(() => ({ ok: true, status: 200 }));
  const client = init({ key: KEY, endpoint: ENDPOINT, appVersion: '1.2.3' });
  for (const stage of ['initial', 'reset', 'opt-in']) {
    if (stage === 'reset') client.reset();
    if (stage === 'opt-in') {
      client.optOut();
      client.optIn();
    }
    client.track(stage);
    client.time(stage);
    client.timeEnd(stage);
    await client.flush();
  }
  client.destroy();

  const events = sentEvents(calls);
  expect(events.map(e => e.event)).toEqual(['initial', '$timing', 'reset', '$timing', 'opt-in', '$timing']);
  for (const event of events) expect(event.props).toMatchObject({ $app_version: '1.2.3' });
});

it('module calls warn once per method without a client and forward while active', async () => {
  const calls = installFetch(() => ({ ok: true, status: 200 }));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    duckpanel.track('early');
    duckpanel.track('early again');
    expect(warn).toHaveBeenCalledExactlyOnceWith('duckpanel: track before init is ignored');
    expect(duckpanel.hasOptedOut()).toBe(false);
    await expect(duckpanel.flush()).resolves.toBeUndefined();
    expect(calls).toHaveLength(0);

    const client = init({ key: KEY, endpoint: ENDPOINT });
    try {
      duckpanel.register({ tier: 'gold' });
      duckpanel.track('ready', { count: 2 });
      await duckpanel.flush();
      expect(sentEvents(calls)).toMatchObject([{ event: 'ready', props: { tier: 'gold', count: 2 } }]);
      duckpanel.optOut();
      expect(client.hasOptedOut()).toBe(true);
      duckpanel.optIn();
      expect(duckpanel.hasOptedOut()).toBe(false);
    } finally {
      client.destroy();
    }

    warn.mockClear();
    const sent = calls.length;
    duckpanel.track('late');
    duckpanel.screen('late');
    await duckpanel.flush();
    expect(warn).toHaveBeenCalledExactlyOnceWith('duckpanel: screen before init is ignored');
    expect(calls).toHaveLength(sent);
  } finally {
    warn.mockRestore();
  }
});

it.each([
  ['chosen', 'built', 'chosen'],
  [undefined, 'built', 'built'],
  [undefined, undefined, '1.4.2 (42)'],
] as const)('resolves release %s with stamp %s in production', async (release, stamp, expected) => {
  vi.stubGlobal('__DUCKPANEL_RELEASE__', stamp);
  const calls = installFetch(() => ({ ok: true, status: 200 }));
  const client = init({ key: KEY, endpoint: ENDPOINT, release, environment: 'production' });
  client.track('open');
  await client.flush();
  client.destroy();
  const props = sentEvents(calls).find(event => event.event === 'open')!.props;
  expect(props).toMatchObject({ $release: expected });
  expect(props).not.toHaveProperty('$environment');
});
