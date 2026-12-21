import { defineConfig, type Options } from 'tsup';

/**
 * Metro records a `require("id")` call as a dependency, and swaps the id for a module id at
 * bundle time, **only when the id is a string literal**. esbuild, bundling for ESM, rewrites
 * such a call into its own `__require` shim, which Metro does not see as a require at all: the
 * optional modules then never reach the bundle, and `expo-router`, `expo-updates` and RN's
 * rejection tracker are missing from a phone without a word. So the shim is dropped and the
 * calls put back the way Metro needs them. Nothing else calls `require`; if that ever changes,
 * the check below fails the build instead of shipping a dead lookup.
 */
const literalRequire: NonNullable<Options['esbuildPlugins']>[number] = {
  name: 'literal-require',
  setup(build) {
    build.onEnd((result) => {
      for (const file of result.outputFiles ?? []) {
        if (!file.path.endsWith('.js')) continue;
        const text = file.text.replace(/var __require = [\s\S]*?\n\}\);\n/, '').replaceAll('__require(', 'require(');
        if (text.includes('__require')) {
          throw new Error(`${file.path} still calls esbuild's __require shim: update literalRequire`);
        }
        file.contents = new TextEncoder().encode(text);
      }
    });
  },
};

export default defineConfig([
  {
    entry: { index: 'src/index.ts' },
    format: ['esm'],
    dts: true,
    // The shared error core is packages/web's source, imported by path. Bundling it keeps the
    // packed tarball self-contained: an app installs this one tarball and nothing else.
    // The Expo modules and React Native stay external, because they are the app's own copies.
    noExternal: [/\.\.\/web\//],
    esbuildPlugins: [literalRequire],
  },
  // The second entry is the upload bin: the web SDK's command, bundled in — beside the error
  // core, and for the same reason — so an app that installs this one tarball gets a working
  // `duckpanel-upload-sourcemaps` and nothing else to install. It has no types of its own.
  {
    entry: { 'duckpanel-upload-sourcemaps': 'bin/duckpanel-upload-sourcemaps.mjs' },
    format: ['esm'],
    noExternal: [/\.\.\/web\//],
  },
]);
