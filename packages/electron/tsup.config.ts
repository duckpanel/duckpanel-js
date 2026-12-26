import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/main.ts', 'src/preload.ts', 'src/watchdog.ts', 'src/renderer.ts', 'src/build.ts'],
  format: ['esm', 'cjs'],
  clean: true,
  shims: true,
  dts: true,
  external: ['electron'],
  noExternal: [/\.\.\/web\//],
});
