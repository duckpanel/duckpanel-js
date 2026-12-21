import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  banner: { js: "'use client';" },
  dts: true,
  clean: true,
  external: ['react', '@duckpanel/web'],
});
