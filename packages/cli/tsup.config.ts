import { defineConfig } from 'tsup';

/**
 * One entry, one file: the bin `package.json` points at. `noExternal` keeps the shared upload code
 * (which lives in `packages/web`) inside this bundle, so the packed tarball imports nothing but `node:`
 * built-ins and `npx duckpanel` works on a machine with no other package installed.
 * `removeNodeProtocol: false` keeps those imports spelled `node:fs`, not `fs`: tsup strips the
 * prefix by default, and the test that guards the tarball reads the bundle's import specifiers.
 */
export default defineConfig({
  entry: { duckpanel: 'src/bin.ts' },
  format: ['esm'],
  banner: { js: '#!/usr/bin/env node' },
  noExternal: [/\.\.\/web\//],
  removeNodeProtocol: false,
});
