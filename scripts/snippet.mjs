// node scripts/snippet.mjs > packages/web/snippet/snippet.min.html
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const web = new URL('../packages/web/', import.meta.url);
const { transformSync } = createRequire(new URL('package.json', web))('esbuild');
const html = readFileSync(new URL('snippet/snippet.html', web), 'utf8');
const [, source] = html.trim().match(/^<script>([\s\S]*)<\/script>$/);
const { code } = transformSync(source, { minify: true });
console.log(`<script>${code.trim()}</script>`);
