import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { register } from 'node:module';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import pkg from '../package.json' with { type: 'json' };
import { AppState } from './native.mjs';

let handler = () => {};
globalThis.ErrorUtils = {
  getGlobalHandler: () => handler,
  setGlobalHandler(next) { handler = next; },
};
globalThis.__DEV__ = true;

let frameTime = 0;
// Drive the summary timeout with the same clock as the client.
const { setTimeout, clearTimeout, fetch: transport } = globalThis;
let summary;
globalThis.setTimeout = (callback, delay, ...args) => {
  if (delay !== 60000) return setTimeout(callback, delay, ...args);
  summary = { callback, due: now + delay };
  return summary;
};
globalThis.clearTimeout = id => {
  if (id === summary) summary = undefined;
  else clearTimeout(id);
};

let call;
globalThis.fetch = async (input, init) => {
  if (!call) return transport(input, init);
  frameTime += call.duration_ms;
  if (call.status == null) throw Error('offline');
  return { status: call.status, ok: call.status >= 200 && call.status < 300 };
};

// Drive the heartbeat manually. The client still owns its real flush timer.
const { setInterval, clearInterval } = globalThis;
let heartbeat;
globalThis.setInterval = (callback, delay, ...args) => {
  if (delay !== 100) return setInterval(callback, delay, ...args);
  heartbeat = callback;
  return callback;
};
globalThis.clearInterval = id => {
  if (id === heartbeat) heartbeat = undefined;
  else clearInterval(id);
};

let frameId = 0;
const frames = new Map();
performance.now = () => frameTime;
globalThis.requestAnimationFrame = callback => {
  frames.set(++frameId, callback);
  return frameId;
};
globalThis.cancelAnimationFrame = id => frames.delete(id);

// Frame batches and UI-thread hangs enter through the optional native module, just as on device.
// Like the native watchdog, it holds a hang's stack on disk once it reaches `hangErrorMs`, hands
// it over on recovery and keeps it for the next launch if the process is killed first.
const listeners = {};
const hangFile = join(process.env.DUCKPANEL_CONFORMANCE_STATE_DIR, 'hang');
const recordFile = join(process.env.DUCKPANEL_CONFORMANCE_STATE_DIR, 'record');
let context = {};
let nativeOptions;
let source = {};
let marker;
const native = {
  async logs() { return source.log ?? []; },
  async screenshot(mask) {
    const shot = source.screenshot;
    if (!shot || marker?.props.nativeID === 'duckpanel-no-capture') return null;
    if (mask && source.masking !== 'ok') return null;
    const images = [new Uint8Array(shot.bytes)];
    if (shot.reencoded_bytes != null) images.push(new Uint8Array(shot.reencoded_bytes));
    return images;
  },
  addListener(name, receive) {
    listeners[name] = receive;
    return { remove() { if (listeners[name] === receive) delete listeners[name]; } };
  },
  start(options) {
    nativeOptions = options;
    if (!options.captureErrors || !existsSync(recordFile)) return [];
    return [JSON.parse(readFileSync(recordFile, 'utf8'))];
  },
  setContext(json) { context = JSON.parse(json); },
  clearRecord() { unlinkSync(recordFile); },
  clearRecords() { if (existsSync(recordFile)) unlinkSync(recordFile); },
  save(fields) {
    if (!nativeOptions?.captureErrors) return;
    this.clearHang();
    writeFileSync(recordFile, JSON.stringify({ id: 'record', time: Date.now(), fields: { ...context, ...fields } }));
  },
  stop() { nativeOptions = undefined; },
  savedHang: () => existsSync(hangFile) ? readFileSync(hangFile, 'utf8') : null,
  clearHang() { if (existsSync(hangFile)) unlinkSync(hangFile); },
  hang(ms, recovers) {
    if (!nativeOptions?.hangs) return;
    const error = ms >= nativeOptions.hangErrorMs
      ? JSON.stringify({ ...context, time: Date.now(), $frames: [{ kind: 'text', function: 'main', file: '/app.js', in_app: true }] })
      : undefined;
    if (!recovers) return error && writeFileSync(hangFile, error);
    listeners.hang?.({ ms, ...(error && { error }) });
  },
};
globalThis.require = id => {
  if (id === 'expo-modules-core') return { requireOptionalNativeModule: () => native };
  throw new Error('Unavailable module: ' + id);
};

register('./loader.mjs', import.meta.url);
const sdk = await import('../dist/index.js');

// Phones always encode JPEG. Let the fake encoder supply the fixture's format
// alongside the bytes, keeping the native bridge's mask and encoding steps.
const { setScreenshotSource } = sdk.NativeClient.prototype;
sdk.NativeClient.prototype.setScreenshotSource = function (capture) {
  setScreenshotSource.call(this, async request => {
    const shot = await capture(request);
    return shot && { ...shot, type: 'image/' + source.screenshot.format };
  });
};

const send = message => process.stdout.write(JSON.stringify(message) + '\n');
send({
  hello: {
    sdk: 'react-native',
    version: pkg.version,
    contract: '1.3',
    capabilities: [
      'session_start', 'release_on_events', 'screen_on_events', 'groups', 'device_info', 'await_flush', 'exceptions', 'storage', 'sync_storage',
      'gzip', 'auto_errors', 'console', 'dev_environment', 'app_version',
      'hangs', 'screen_load', 'lifecycle', 'network', 'logs', 'app_start', 'frames',
      'hang_errors', 'previous_run', 'native_frames', 'exit_reasons', 'screenshot', 'masking', 'rage_click'
    ],
    skips: {
      'C-PLAT-11': 'Automatic hooks require native tests.',
      'C-NAT-4': 'Native crash handlers require device tests.'
    },
  },
});

console.warn = (...args) => send({ warning: args.join(' ') });

function testAttachment({ kind, screenName, errorType, handled, fatal, lines }) {
  if (kind === 'screenshot') return false;
  lines.splice(0, lines.length, JSON.stringify({
    kind, screen_name: screenName, error_type: errorType, handled, fatal, count: lines.length,
  }));
  return true;
}

function camelOptions(options = {}) {
  return Object.fromEntries(Object.entries(options).map(([key, value]) => [
    key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase()),
    key === 'performance' && value ? camelOptions(value) : value,
  ]));
}

let now = 0;
let client;
let screenName;

async function execute(command) {
  const { cmd, props, options } = command;
  switch (cmd) {
    case 'endpoint': return sdk.resolveEndpoint(command.endpoint);
    case 'page': throw new Error('unsupported');
    case 'init':
      client = sdk.init({
        clock: () => now,
        ...camelOptions(options),
        ...(options?.before_attachment === 'test' && { beforeAttachment: testAttachment }),
        ...(options?.network_name === 'test' && {
          networkName(url, method, name) {
            if (url.includes('/drop/')) return null;
            return url.includes('/rename/') ? 'renamed' : name;
          },
        }),
        key: command.key,
      });
      return;
    case 'crash':
      native.save({
        $error_type: 'SIGABRT', $error_message: 'Aborted', $mechanism: 'signal',
        $frames: [{ kind: 'native', addr: '0x100010', module: 0, in_app: true }],
        $modules: [{ name: 'libapp.so', base: '0x100000', debug_id: 'b'.repeat(40), arch: 'arm64' }],
      });
      return;
    case 'last_exit': {
      const reason = command.reason;
      const oom = reason === 'oom' || reason === 'oom_probable';
      native.save({
        $error_type: oom ? 'OutOfMemory' : reason === 'anr' ? 'ANR' : reason,
        $mechanism: oom ? 'oom' : reason, $frames: [], $error_message: reason,
        ...(reason === 'oom_probable' && { $probable: true }),
      });
      return;
    }
    case 'attachment_source':
      source = command;
      return;
    case 'mark_no_capture':
      marker = command.on ? sdk.DuckpanelNoCapture({}) : undefined;
      return;
    case 'click': {
      const { kind, id, test_id: testId } = command.target;
      if (command.no_frustration || kind === 'text_field') return;
      return client.recordTap({ x: command.x, y: command.y, width: 2000, height: 1000 }, { tag: kind, id, testId });
    }
    case 'clock':
      now += command.advance_ms;
      client?.checkDue();
      if (summary && now >= summary.due) summary.callback();
      return;
    case 'perf_calls':
      for (call of command.calls) {
        await fetch(call.url, { method: call.method }).catch(() => {});
      }
      call = undefined;
      return;
    case 'background':
      AppState.emit('change', 'background');
      return;
    case 'screen':
      screenName = command.name;
      return sdk.screen(screenName);
    case 'perf_start':
      return client.recordAppStart(command.duration_ms, command.kind);
    case 'perf_frames':
      listeners.frames?.({ durations: command.durations_ms });
      return;
    case 'perf_hang': {
      // A hang that never recovers stops both threads until the process is killed.
      const recovers = command.recovers !== false;
      native.hang(command.duration_ms, recovers);
      if (!recovers) return;
      frameTime += command.duration_ms + 100;
      heartbeat?.();
      return;
    }
    case 'perf_screen': {
      // Repeated loads can target the same screen without another screen command.
      if (!frames.size && screenName) sdk.screen(screenName);
      frameTime += command.duration_ms;
      const callbacks = [...frames.values()];
      frames.clear();
      for (const callback of callbacks) callback(frameTime);
      await new Promise(resolve => setTimeout(resolve, 0));
      return;
    }
    case 'time':
      sdk.time(command.name);
      return;
    case 'time_end': return sdk.timeEnd(command.name, props);
    case 'route': return sdk.screen(sdk.routeName(command.path));
    case 'track': return sdk.track(command.event, props, camelOptions(options));
    case 'identify': return sdk.identify(command.user_id);
    case 'set': return sdk.setUserProperties(props);
    case 'set_once': return sdk.setUserPropertiesOnce(props);
    case 'add': {
      const entries = Object.entries(props);
      if (entries.length !== 1) throw new Error('React Native increments one property per call');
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
      globalThis.ErrorUtils.getGlobalHandler()(new Error(command.message), false);
      return;
    case 'flush': return sdk.flush();
    case 'close': return client?.destroy();
    case 'endpoint_name': return sdk.endpointName(command.url);
    case 'route_name': return sdk.routeName(command.route);
    case 'ttl_days': return sdk.ttlDays(command.ttl, command.time_ms);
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
  if (command.cmd === 'crash') process.exit(1);
  if (command.cmd === 'close') process.exit(0);
}
