import { defineConfig } from 'tsup';

/**
 * Four builds, because the upload command and the Vite plugin are Node only: each is bundled for
 * esm alone, so nothing of them (and none of their `node:` imports) can reach the iife build a page
 * loads. tsup runs the configs at once, so `dist` is cleared once, by `prebuild` in package.json,
 * before any of them runs.
 */
export default defineConfig([
  {
    entry: ['src/index.ts'],
    format: ['esm', 'iife'],
    globalName: 'duckpanel',
    dts: true,
  },
  {
    entry: { 'upload/index': 'src/upload/index.ts' },
    format: ['esm'],
    dts: true,
  },
  {
    entry: { vite: 'src/vite.ts' },
    format: ['esm'],
    dts: true,
  },
  {
    entry: { 'duckpanel.min': 'src/script.ts' },
    format: ['iife'],
    minify: true,
    dts: false,
    outExtension: () => ({ js: '.js' }),
  },
]);
