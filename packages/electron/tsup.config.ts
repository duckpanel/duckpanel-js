import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/main.ts', 'src/preload.ts'],
  format: ['esm', 'cjs'],
  clean: true,
  dts: true,
  external: ['electron'],
  noExternal: [/\.\.\/web\//],
});
