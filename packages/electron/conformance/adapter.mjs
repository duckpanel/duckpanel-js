import { register } from 'node:module';
import { createInterface } from 'node:readline';
import { app, contextBridge, ipcMain } from './electron.mjs';

register('./loader.mjs', import.meta.url);
const sdk = await import('../dist/main.js');

const send = message => process.stdout.write(JSON.stringify(message) + '\n');
send({
  hello: {
    sdk: 'electron',
    version: app.getVersion(),
    contract: '1.3',
    capabilities: [
      'session_start', 'release_on_events', 'screen_on_events', 'groups', 'rage_click', 'dead_click', 'device_info', 'await_flush', 'exceptions', 'storage', 'sync_storage',
      'gzip', 'auto_errors', 'console', 'dev_environment', 'app_version', 'app_start', 'screen_load', 'web_vitals', 'hangs', 'hang_errors', 'previous_run', 'network', 'logs', 'screenshot', 'masking',
    ],
    skips: {
      'C-PLAT-11': 'Automatic hooks require native tests.',
    },
  },
});

console.warn = (...args) => send({ warning: args.join(' ') });

function camelOptions(options = {}) {
  return Object.fromEntries(Object.entries(options).map(([key, value]) => [
    key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase()),
    key === 'performance' && value ? camelOptions(value) : value,
  ]));
}

function testAttachment({ kind, screenName, errorType, handled, fatal, lines }) {
  if (kind === 'screenshot') return false;
  lines.splice(0, lines.length, JSON.stringify({
    kind, screen_name: screenName, error_type: errorType, handled, fatal, count: lines.length,
  }));
  return true;
}

let page = '/';
let now = 0;
let noCapture = false;
let masking = 'ok';
const { exposeDuckpanel, frustrationTarget } = await import('../dist/preload.js');
exposeDuckpanel();
let client = contextBridge.duckpanel;

async function execute(command) {
  const { cmd, props, options } = command;
  switch (cmd) {
    case 'endpoint': return sdk.resolveEndpoint(command.endpoint);
    case 'page': throw new Error('unsupported');
    case 'init':
      client = sdk.init({
        clock: () => now,
        ...camelOptions(options),
        ...(options?.network_name === 'test' && {
          networkName(url, method, name) {
            if (url.includes('/drop/')) return null;
            return url.includes('/rename/') ? 'renamed' : name;
          },
        }),
        ...(options?.before_attachment === 'test' && { beforeAttachment: testAttachment }),
        key: command.key,
        storageDir: process.env.DUCKPANEL_CONFORMANCE_STATE_DIR,
      });
      return;
    case 'mark_no_capture':
      noCapture = command.on;
      return;
    case 'attachment_source':
      masking = command.masking ?? masking;
      if ('screenshot' in command) {
        const shot = command.screenshot;
        client.setScreenshotSource(({ mask }) => {
          if (!shot || noCapture || (mask && masking === 'unavailable')) return null;
          return {
            type: `image/${shot.format}`,
            encode: step => new Uint8Array(step ? shot.reencoded_bytes ?? shot.bytes : shot.bytes),
          };
        });
      }
      for (const line of command.log ?? []) client.recordLog(line);
      return;
    case 'clock':
      now += command.advance_ms;
      client.checkDue();
      return;
    case 'click': {
      const { kind, id, test_id: testId } = command.target;
      if (command.no_frustration || kind === 'text_field') return;
      const click = {
        x: command.x, y: command.y, width: 2000, height: 1000, dead: kind === 'button',
        target: frustrationTarget({ tag: kind === 'link' ? 'a' : kind, id, testId }),
      };
      ipcMain.handler({}, { method: 'click', args: [click] });
      if (command.then === 'change') ipcMain.handler({}, { method: 'activity', args: [] });
      return;
    }
    case 'perf_calls':
      for (const call of command.calls) client.recordRequest(call.url, call.method, call.duration_ms, call.status);
      return;
    case 'perf_start': return client.recordAppStart(command.duration_ms, command.kind);
    case 'perf_screen': return ipcMain.handler({}, { method: 'recordScreenLoad', args: [command.duration_ms] });
    case 'perf_hang':
      client.saveHang([{ function: 'busy', file: 'app.js', line: 1, column: 0, in_app: true }]);
      if (command.recovers !== false) {
        client.recordHang(command.duration_ms);
        client.hangEnded(command.duration_ms);
      }
      return;
    case 'perf_vitals': {
      const values = {};
      for (const key of ['lcp_ms', 'inp_ms', 'cls', 'fcp_ms', 'ttfb_ms']) {
        if (key in command) values[key.replace('_ms', '')] = command[key];
      }
      ipcMain.emit('duckpanel:vitals', {}, { page: [...page].slice(0, 200).join(''), values });
      return;
    }
    case 'screen': return client.screen(command.name);
    case 'time':
      client.time(command.name);
      return;
    case 'time_end': return client.timeEnd(command.name, props);
    case 'route':
      page = sdk.routeName(command.path);
      return client.screen(page);
    case 'track': return client.track(command.event, props, camelOptions(options));
    case 'identify': return client.identify(command.user_id);
    case 'set': return client.setUserProperties(props);
    case 'set_once': return client.setUserPropertiesOnce(props);
    case 'add': {
      const entries = Object.entries(props);
      if (entries.length !== 1) throw new Error('Electron increments one property per call');
      return client.incrementUserProperty(...entries[0]);
    }
    case 'group': return client.group(command.type, command.group_id, props);
    case 'register': return client.register(props);
    case 'reset': return client.reset();
    case 'opt_out': return client.optOut();
    case 'opt_in': return client.optIn();
    case 'has_opted_out': return client.hasOptedOut();
    case 'capture_error':
      if (!command.unhandled) return client.captureError(command.message, command.context);
      process.emit('uncaughtExceptionMonitor', new Error(command.message));
      return;
    case 'flush': return client.flush();
    case 'close':
      if (!app.listenerCount('before-quit')) return;
      return new Promise(resolve => {
        app.once('quit', resolve);
        app.emit('before-quit', { preventDefault() {} });
      });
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
  if (command.cmd === 'close') process.exit(0);
}
