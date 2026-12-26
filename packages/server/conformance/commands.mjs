import { ServerClient, resolveEndpoint, ttlDays } from '@duckpanel/server';

export const client = new ServerClient();
const handles = new Map();
const timers = new Map();
let now = 0;

function camel(options = {}) {
  return Object.fromEntries(Object.entries(options).map(([key, value]) => [
    key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase()), value,
  ]));
}

export function execute(command) {
  const { cmd, distinct_id: id, context, props, event, message } = command;
  const options = camel(command.options);
  const handle = typeof context === 'string' ? handles.get(context) : undefined;
  if (typeof context === 'string' && !handle) throw Error('Unknown context');
  switch (cmd) {
    case 'endpoint': return resolveEndpoint(command.endpoint);
    case 'init': return client.init(command.key, { ...options, clock: () => now });
    case 'clock':
      now += command.advance_ms;
      return;
    case 'time': {
      const key = String(command.id);
      timers.set(key, (handle ?? client).time(command.name, id));
      return key;
    }
    case 'time_end': {
      const timer = timers.get(command.timer);
      if (!timer) throw Error('Unknown timer');
      return timer.end(props);
    }
    case 'context': {
      const key = String(command.id);
      handles.set(key, client.context(id, props));
      return key;
    }
    case 'group': return handle
      ? handle.group(command.type, command.group_id, props, id)
      : client.group(id, command.type, command.group_id, props);
    case 'track': return handle
      ? handle.track(event, props, id === undefined ? options : { ...options, distinctId: id })
      : client.track(id, event, props, options);
    case 'set': return handle ? handle.setUserProperties(props, id) : client.setUserProperties(id, props);
    case 'set_once': return handle ? handle.setOnce(props, id) : client.setOnce(id, props);
    case 'add': return handle ? handle.increment(props, undefined, id) : client.increment(id, props);
    case 'capture_error': return (handle ?? client).captureError(message, {
      ...(id === undefined ? {} : { distinctId: id }), context: handle ? undefined : context,
    });
    case 'ttl_days': return ttlDays(command.ttl, command.time_ms);
    case 'flush': return client.flush();
    case 'shutdown':
    case 'close': return client.shutdown();
    default: throw Error('Unsupported command ' + cmd);
  }
}
