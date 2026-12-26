import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import * as sdk from '../dist/index.js';
import pkg from '../package.json' with { type: 'json' };

const send = message => process.stdout.write(JSON.stringify(message) + '\n');
send({
  hello: {
    sdk: 'web',
    version: pkg.version,
    contract: '1.3',
    capabilities: [
      'session_start', 'release_on_events', 'screen_on_events', 'groups', 'web_source', 'rage_click', 'dead_click', 'device_info', 'await_flush', 'instances', 'exceptions', 'storage', 'sync_storage',
      'lifecycle', 'beacon', 'gzip', 'auto_errors', 'console', 'dev_environment', 'network', 'screen_load', 'web_vitals', 'hangs', 'logs',
    ],
    skips: {
      'C-PLAT-5': 'Browser pages have no package version.',
      'C-PLAT-11': 'Automatic browser hooks require native tests.',
    },
  },
});

console.warn = (...args) => send({ warning: args.join(' ') });
globalThis.window = new EventTarget();
globalThis.location = { pathname: '/' };
globalThis.history = {
  pushState(_state, _title, path) { location.pathname = path.split(/[?#]/)[0]; },
  replaceState() {},
};
globalThis.document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
Object.defineProperty(globalThis, 'navigator', {
  value: { language: Intl.DateTimeFormat('en-US').resolvedOptions().locale, userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Firefox/130.0' },
});
// Node supplies Intl and fetch (the SDK's keepalive fallback for sendBeacon).

const file = join(process.env.DUCKPANEL_CONFORMANCE_STATE_DIR, 'storage.json');
const data = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
const storage = {
  get: key => data[key] ?? null,
  set(key, value) {
    data[key] = value;
    writeFileSync(file, JSON.stringify(data));
  },
  remove(key) {
    delete data[key];
    writeFileSync(file, JSON.stringify(data));
  },
};

function testNetworkName(url, method, name) {
  if (url.includes('/drop/')) return null;
  return url.includes('/rename/') ? 'renamed' : name;
}

function testAttachment({ kind, screenName, errorType, handled, fatal, lines }) {
  if (kind === 'screenshot') return false;
  lines.splice(0, lines.length, JSON.stringify({
    kind, screen_name: screenName, error_type: errorType, handled, fatal, count: lines.length,
  }));
  return true;
}

function webOptions(options = {}) {
  return Object.fromEntries(Object.entries(options).map(([key, value]) => [
    key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase()),
    key === 'performance' && value ? webOptions(value) : value,
  ]));
}

let now = 0;
let client;

async function execute(command) {
  const { cmd, props, options } = command;
  switch (cmd) {
    case 'endpoint': return sdk.resolveEndpoint(command.endpoint);
    case 'page':
      globalThis.location = new URL(command.url);
      document.referrer = command.referrer ?? '';
      return;
    case 'init':
      client = sdk.init({
        clock: () => now,
        ...webOptions(options),
        ...(options?.network_name === 'test' && { networkName: testNetworkName }),
        ...(options?.before_attachment === 'test' && { beforeAttachment: testAttachment }),
        key: command.key,
        storage,
      });
      return;
    case 'attachment_source':
      for (const line of command.log ?? []) client.recordLog(line);
      return;
    case 'clock':
      now += command.advance_ms;
      client.checkDue();
      return;
    case 'screen': return sdk.screen(command.name);
    case 'time':
      sdk.time(command.name);
      return;
    case 'time_end': return sdk.timeEnd(command.name, props);
    case 'route': return history.pushState(null, '', command.path);
    case 'track': return sdk.track(command.event, props, webOptions(options));
    case 'identify': return sdk.identify(command.user_id);
    case 'set': return sdk.setUserProperties(props);
    case 'set_once': return sdk.setUserPropertiesOnce(props);
    case 'add': {
      const entries = Object.entries(props);
      if (entries.length !== 1) throw new Error('Web increments one property per call');
      return sdk.incrementUserProperty(...entries[0]);
    }
    case 'group': return sdk.group(command.type, command.group_id, props);
    case 'register': return sdk.register(props);
    case 'reset': return sdk.reset();
    case 'opt_out': return sdk.optOut();
    case 'opt_in': return sdk.optIn();
    case 'has_opted_out': return sdk.hasOptedOut();
    case 'capture_error':
      if (!command.unhandled) return sdk.captureError(command.message, command.context);
      window.dispatchEvent(Object.assign(new Event('error'), { error: new Error(command.message) }));
      return;
    case 'flush': return sdk.flush();
    case 'background':
      document.visibilityState = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
      return;
    case 'close':
      window.dispatchEvent(new Event('pagehide'));
      return;
    case 'perf_vitals': {
      const values = {};
      for (const key of ['lcp_ms', 'inp_ms', 'cls', 'fcp_ms', 'ttfb_ms']) {
        if (key in command) values[key.replace('_ms', '')] = command[key];
      }
      return client.recordVitals(values);
    }
    case 'perf_hang': return client.recordHang(command.duration_ms);
    case 'perf_screen': return client.recordScreenLoad(command.duration_ms);
    case 'perf_calls':
      for (const { url, method, duration_ms, status } of command.calls) {
        client.recordRequest(url, method, duration_ms, status);
      }
      return;
    case 'click':
    case 'endpoint_name':
    case 'route_name':
    case 'ttl_days': {
      // The bundle keeps these helpers private. Expose it only in memory.
      const bundle = readFileSync(new URL('../dist/index.js', import.meta.url), 'utf8');
      const source = Buffer.from(bundle + '\nexport { ttlDays, routeName, endpointName, frustrationTarget };').toString('base64');
      const { ttlDays, routeName, endpointName, frustrationTarget } = await import('data:text/javascript;base64,' + source);
      if (cmd === 'click') {
        const { kind, id, test_id: testId } = command.target;
        if (command.no_frustration || kind === 'text_field') return;
        client.recordClick({
          x: command.x, y: command.y, width: 2000, height: 1000, dead: kind === 'button',
          target: frustrationTarget({ tag: kind === 'link' ? 'a' : kind, id, testId }),
        });
        if (command.then === 'change') client.recordActivity();
        return;
      }
      if (cmd === 'endpoint_name') return endpointName(command.url);
      if (cmd === 'route_name') return routeName(command.route);
      return ttlDays(command.ttl, command.time_ms);
    }
    default: throw new Error('Unknown command: ' + cmd);
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  const command = JSON.parse(line);
  const { id } = command;
  try {
    const value = await execute(command);
    send({ id, ok: true, value: value ?? null });
  } catch (error) {
    send({ id, ok: false, error: String(error) });
  }
  if (command.cmd === 'close') process.exit(0);
}
