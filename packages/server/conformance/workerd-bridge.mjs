import { execFileSync, spawn } from 'node:child_process';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { run } from './protocol.mjs';

const bundle = await build({
  entryPoints: [import.meta.dirname + '/worker.mjs'],
  bundle: true, write: false, format: 'esm', conditions: ['workerd'],
});
const mf = new Miniflare(convertV4MiniflareOptions({
  port: 0,
  cf: false,
  modules: true,
  script: bundle.outputFiles[0].text,
  compatibilityDate: '2026-01-01',
}));
try {
  await mf.ready;
  // The suite SIGKILLs the bridge. Its pipe still closes even when finally can't run.
  const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,command='], {
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  }).split('\n');
  const pids = rows.filter(row => row.includes('workerd'))
    .map(row => row.trim().split(/\s+/, 2).map(Number))
    .filter(([, parent]) => parent === process.pid)
    .map(([pid]) => pid);
  const guard = spawn(process.execPath, ['--input-type=module', '-e', `
    let input = '';
    for await (const chunk of process.stdin) input += chunk;
    for (const pid of JSON.parse(input)) {
      try { process.kill(pid, 'SIGKILL'); } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
  `], { stdio: ['pipe', 'ignore', 'inherit'] });
  guard.stdin.write(JSON.stringify(pids));
  guard.stdin.unref();
  guard.unref();

  await run('per_request', async command => {
    const response = await mf.dispatchFetch('http://localhost/', {
      method: 'POST', body: JSON.stringify(command),
    });
    const { warnings, value, error } = await response.json();
    for (const warning of warnings) console.warn(warning);
    if (error) throw Error(error);
    return value;
  });
} finally {
  await mf.dispose();
}
