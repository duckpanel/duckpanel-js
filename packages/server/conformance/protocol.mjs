import { createInterface } from 'node:readline';
import process from 'node:process';
import pkg from '../package.json' with { type: 'json' };

const send = message => console.log(JSON.stringify(message));

export async function run(capability, execute) {
  send({ hello: {
    sdk: 'server', version: pkg.version, contract: '1.3',
    capabilities: ['server', 'context', 'exceptions', 'gzip', 'instances', 'await_flush', 'release_on_events', 'groups', capability],
    skips: {},
  } });
  console.warn = (...args) => send({ warning: args.join(' ') });
  for await (const line of createInterface({ input: process.stdin })) {
    const command = JSON.parse(line);
    const { id } = command;
    try {
      const value = await execute(command);
      send({ id, ok: true, value: value ?? null });
    } catch (error) {
      send({ id, ok: false, error: String(error) });
    }
    if (command.cmd === 'close') break;
  }
}
