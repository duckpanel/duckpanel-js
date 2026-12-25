# @duckpanel/react-native

The duckpanel SDK for React Native and Expo captures errors and device properties and queues events offline.

The SDK shortens file paths in stack frames but sends the error message as your app wrote it, so edit `report.$error_message` in `beforeSend` to remove personal data from the message.

See the [React Native conformance report for contract 1.3](../../docs/conformance/contract-1.3-react-native.txt).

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

## Logs on error reports

When you enable logs, your app's own console text leaves the device as written, so use `beforeAttachment` to edit personal data before upload even though the server makes a best-effort attempt to remove secrets. Edit `info.lines` and return `true` synchronously to keep the edited log, or return `false` to drop it.

Both switches are off by default. Set `attachLogs: true` in `init` and enable **Accept device logs** in the project. Logs accompany unhandled non-fatal exceptions by default. Set `attachOn: 'all'` to include handled exceptions. Fatal reports (`$fatal: true`) carry no attachments.

The SDK wraps JavaScript's `console.log`, `info`, `warn`, `error` and `debug`, including SDK warnings. It skips `table`, `dir`, `trace`, `group` and native device logs. DevTools may show the SDK wrapper as the source line.

Each call produces one line with an ISO timestamp, level and space-separated arguments. Newlines become literal `\n`. The SDK keeps the latest 500 lines in memory, up to 2,048 UTF-8 bytes each, and drops the oldest lines to fit 256 KiB before gzip. Reset and opt-out clear the log.

## Screenshots

Screenshots require a native module that this version does not include. Setting `attachScreenshot: true` warns once and attaches no screenshot.

## Performance

Pass `performance` to `init`. Set any of `screenLoad`, `hangs` or `network` to `false` to disable it. The separate `performanceSampleRate` option selects a fraction of installations from 0 to 1 (default 1) for screen loads and network requests only.

- **Custom timings** use a monotonic clock. Call `time(name)` and then `timeEnd(name)` to send the elapsed time as `$timing`.
- **Screen names** come from `useDuckpanelScreens()` with Expo Router. For other navigators such as React Navigation, call `screen(routeName(path))`.
- **Screen load** measures from `screen(name)` to the next frame.
- **Hangs** occur when the JS thread does not run for at least `hangThresholdMs` (default 500 ms). `$hang` reports the duration.
- **Network summaries** count each call to global `fetch` (including Expo's `expo/fetch`) or `XMLHttpRequest` once.

### Hangs

The SDK ignores time in the background and the first tick after the app returns. In development builds it also ignores hangs while a debugger is attached. Detecting hangs on the UI (main) thread needs native code and will come in a later release.

### Network

The SDK never counts its own requests or requests with relative URLs. A fetch library that opens an XMLHttpRequest asynchronously after `fetch()` returns can cause the SDK to count a request twice.

Pass `networkName(url, method, name)` to `init`. Return a new name to rename the endpoint or `null` to drop the request.

When the app enters the background, the SDK closes the one-minute summary window and flushes queued events.

### What is unavailable

With the native module installed, `$app_start` measures cold starts from process start to the first native frame and warm starts from foreground entry to the next native frame. The native module measures the cold start from launch and sends it when `init()` runs, so a later `init()` does not miss it. A launch that starts in the background, for a push or a background fetch, and is then opened by the person within 60 s may report a long cold start. Set `performance: { appStart: false }` to disable both. Expo Go cannot load the native module.

In React Native the first native frame usually shows the splash screen or native root view. The first screen’s `$screen_load` runs from the `screen()` call to the next frame. Neither metric measures the time from launch to the first JavaScript screen.

Frame stats, UI-thread hang errors with a stack, native crashes, screenshots and native device logs are planned for a later release.
