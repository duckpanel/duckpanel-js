# @duckpanel/react-native

The duckpanel SDK for React Native and Expo captures errors and device properties and queues events offline.

## Quick start

```sh
npm i @duckpanel/react-native
```

Replace `PROJECT_KEY` with your project key.

```js
import * as duckpanel from '@duckpanel/react-native'

duckpanel.init({ key: 'PROJECT_KEY' })
duckpanel.track('App opened')
```

With just the project key, the SDK sends events to `https://ingest.duckpanel.io`.

## Expo source maps

In `metro.config.js`, use `getDuckpanelExpoConfig(__dirname)` from `@duckpanel/react-native/metro.js` to match bundles with their source maps. Add `@duckpanel/react-native` to the Expo `plugins` list. Run `npx duckpanel-upload-sourcemaps --eas` in the EAS success hook with `DUCKPANEL_URL` and `DUCKPANEL_UPLOAD_TOKEN` set.

## Self-hosting

Pass `endpoint` explicitly. The SDK never reads `DUCKPANEL_ENDPOINT` implicitly.
This example assumes your runtime or build tool provides `process.env`.

```js
duckpanel.init({ key: 'PROJECT_KEY', endpoint: process.env.DUCKPANEL_ENDPOINT })
```

Use an absolute HTTP or HTTPS URL without a query or fragment. The SDK strips
trailing slashes and keeps the path. For `https://x.example/duckpanel/`, events
go to `/duckpanel/v1/batch?key=…` and source maps to `/duckpanel/v1/sourcemaps`.

A missing, null, empty or whitespace-only endpoint selects the hosted default.
Any other invalid value leaves the client uninitialised. It ignores calls and
never falls back to the hosted service. Initialise again with a valid URL
after this warning.

```text
duckpanel: invalid endpoint; expected an http(s) base URL without query or fragment
```
