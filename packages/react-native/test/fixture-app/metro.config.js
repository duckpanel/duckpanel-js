// The app's Metro config, exactly as `docs/errors.md` will show it: this package's wrapper around
// Expo's own config. CJS, because an Expo app's metro.config.js is; the wrapper itself is ESM and
// Node loads it through `require(esm)` (Node 22.12+).
const { getDuckpanelExpoConfig } = require('@duckpanel/react-native/metro.js');

module.exports = getDuckpanelExpoConfig(__dirname);
