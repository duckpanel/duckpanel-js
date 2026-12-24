import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { run } from './protocol.mjs';

process.stdout.on('error', () => {});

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
