import { client, execute } from './commands.mjs';

// The runner splits one logical request across HTTP commands. Keep their
// I/O contexts alive for SDK timers and in-flight fetches until its boundary.
const pending = new Set();
const warnings = [];
console.warn = (...args) => warnings.push(args.join(' '));

export default {
  async fetch(request, env, ctx) {
    const command = await request.json();
    try {
      const value = command.cmd === 'request_end' ? null : await execute(command);
      if (['request_end', 'shutdown', 'close'].includes(command.cmd)) {
        if (command.cmd === 'request_end') ctx.waitUntil(client.flush());
        for (const finish of pending) finish();
        pending.clear();
      } else {
        ctx.waitUntil(new Promise(resolve => {
          const timer = setTimeout(resolve, 60000);
          pending.add(() => { clearTimeout(timer); resolve(); });
        }));
      }
      return Response.json({ value, warnings: warnings.splice(0) });
    } catch (error) {
      return Response.json({ error: String(error), warnings: warnings.splice(0) });
    }
  },
};
