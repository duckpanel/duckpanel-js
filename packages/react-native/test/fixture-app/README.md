# The fixture app

A minimal Expo Router app on **Expo SDK 58**: one screen, one "Throw" button. `test/metro.test.ts`
uses it to prove this package's Metro wrapper and config plugin against the real thing — a real
`expo export`, not a mock.

```sh
npm ci
# This package, as an installed `file:` tarball would give it to the app: a **copy**, not
# `npm i ../..`'s symlink, because Node resolves a module's own imports from its real path, and
# this package's directory has no Expo in it (so its `@expo/config-plugins` would not resolve).
mkdir -p node_modules/@duckpanel/react-native
cp ../../metro.js ../../app.plugin.js node_modules/@duckpanel/react-native/
echo '{"name":"@duckpanel/react-native","version":"0.0.2","type":"module"}' > node_modules/@duckpanel/react-native/package.json
npx expo export --platform android --no-bytecode --dump-sourcemap
```

`test/metro.test.ts` does the same three lines in its `beforeAll`, so a fresh checkout runs `npm
test` without this recipe. After the export, `dist/_expo/static/js/android/*.js` carries
`globalThis.__DUCKPANEL_DEBUG_ID__`, its `.map` carries the same id, and
`.duckpanel/debug-id-android.txt` holds it for the upload.

`--no-bytecode` because a real release build compiles the bundle to Hermes bytecode, and
`hermesc` ships x86-only binaries (this machine is ARM). The composed Hermes map is proven on a
`preview` EAS build instead — see `docs/errors.md`.
