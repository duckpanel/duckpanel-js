# @duckpanel/react-native

The official React Native SDK for [duckpanel](https://duckpanel.io), simple and affordable product analytics.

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

## Accounts

Call `duckpanel.group('company', 'acme', { tier: 'pro' })` to remember an account and update its properties. With `group(type, id, properties?)`, omitting properties or passing `{}` only remembers the ID. Nonempty properties queue a `$group_set` with the updated `$groups` map. A refused update leaves saved accounts unchanged.

Use up to five account types matching `^[a-z0-9_]{1,40}$`. Each ID must be a nonempty string of at most 255 Unicode characters. Invalid `group` calls warn and send nothing. Pass `null` or `undefined` as the ID to forget a type silently. Accounts persist across sessions until replaced, removed or cleared by `reset()`. Opt-out keeps saved accounts and ignores new `group` calls.

## Event context

Tracked events, identity and profile updates, account updates and errors carry `$groups` and the current `$screen_name` when available. Use `screen(name)` to set the screen. Performance and frustration events omit `$groups`. Error capture has no separate groups option.

The first event queued in a session gets `$session_start: true`. Summary events are exempt. SDK fields count toward the size and 255-property limits. A rejected event leaves the marker for the next eligible event.

Recovered reports use the previous run’s saved accounts and release. They never mark the new session.

The SDK warns and drops app-supplied event properties named `$session_start`, `$groups`, `$referrer_host`, `$utm_source`, `$utm_medium`, `$utm_campaign`, `$utm_term` or `$utm_content`. It refuses `track("$group_set")` and `track("$frustration")`.

## Releases and environments

The `release` option takes precedence over `globalThis.__DUCKPANEL_RELEASE__` set before initialisation. Without either, the default changed from `1.2.3+45` to `1.2.3 (45)` (`<version> (<build>)`). The SDK sends the Expo update ID unless `expo-updates` reports that the app is running its built-in bundle. Set `updateId` to override it. Every event, including `$timing` and `$group_set`, carries `$release` and `$update_id` when known.

Set `environment` to any nonempty string, such as `staging`. The default is `development` when `__DEV__` is true and `production` otherwise. Production events omit `$environment`, though error reports retain the environment. The SDK warns and shortens release and environment values over 1 KiB of UTF-8.

## Registering releases

Register a release when you ship it so the server can record when it went out and which commit, branch and repository it came from.

Install the CLI in your app with `npm install --save-dev duckpanel`. Add `@duckpanel/react-native` to your Expo `plugins` list and run `npx expo prebuild`.

Set `DUCKPANEL_UPLOAD_TOKEN` in the build environment. On EAS Build, store it as a secret environment variable. Never commit it. If you self-host, set `DUCKPANEL_URL`. Release registration and native symbol upload read the address only from `DUCKPANEL_URL`. They ignore `app.json` and default to `https://ingest.duckpanel.io`.

The plugin runs `duckpanel releases new` on release builds. It never registers debug builds.

- **Android** — Each variant with build type `release` registers its release name once per `assemble…` or `bundle…` build. If outputs differ in version name or version code, the variant registers each version once.
- **iOS** — Each build with the `Release` configuration registers once before uploading symbols. It reads `CFBundleShortVersionString` and `CFBundleVersion` from the built `Info.plist`. If the file is missing or invalid, it uses `MARKETING_VERSION` and `CURRENT_PROJECT_VERSION`.

The name matches the SDK’s default `$release`, `<version> (<build>)`, for example `1.4.2 (42)`. Without a build number, the plugin registers the version alone. The SDK then sends only `$app_version`, and the server matches the release by it.

Set `DUCKPANEL_RELEASE` at build time to register a different name. Pass the same value to `init({ release })`. The variable alone doesn’t change what the app sends.

The CLI gets the commit, branch and repository from Git if the app’s folder is tracked at `HEAD`. It fills in missing values from CI variables, including `EAS_BUILD_GIT_COMMIT_HASH` on EAS Build.

With an upload token set and the project tracked by Git, registering HEAD also sends the
commits since the last registered release on the branch. The list includes commit IDs,
author names and email addresses, times, messages (up to 4,000 characters each) and changed
file names. It never includes file contents or diffs. The server keeps only a hash of each
email address. Set `DUCKPANEL_UPLOAD_COMMITS=false` to skip the list. A failure to send
the list never fails the build.

Without a token, the build prints `duckpanel: skipping release and symbols (no upload token)` and skips both steps. A failed registration or missing CLI prints one line and never fails the build. `DUCKPANEL_UPLOAD_SYMBOLS=false` turns off only the symbol upload.

### Updates

The SDK omits `$update_id` when `expo-updates` reports that the app is running its built-in bundle, so events match the registered store release. A downloaded update sends its own ID while it runs. The `updateId` option overrides either behaviour.

An update appears in the dashboard when its events arrive, even without registration. No build step registers updates or wraps `eas update`. To attach a commit, run this after publishing with `DUCKPANEL_UPLOAD_TOKEN` set. Replace `<update id>` with the published ID.

```sh
npx duckpanel releases new "1.4.2 (42)" --update-id "<update id>"
```

This matches the update only on the named build.

## Frustration events

Automatic detection is on by default. Set `frustration: false` at initialisation to disable it. Opt-out stops detection and clears pending clicks. Performance sampling has no effect. The SDK limits `$frustration` to 10 events per session and one per `$target` every five seconds.

Native iOS and Android builds report `rage_click` for three or more nearby taps at most one second apart. Expo Go has no native tap observer. There is no dead-click detection.

Text inputs are excluded. Wrap a region in `DuckpanelNoFrustration` or set `nativeID="duckpanel-no-frustration"` on its enclosing view to skip it. The `$target` contains the native view class and optionally `#testID` from the nearest view with a `testID` matching `^[A-Za-z][A-Za-z_-]{0,39}$`. It never includes displayed text or input values.

## Expo source maps

In `metro.config.js`, use `getDuckpanelExpoConfig(__dirname)` from `@duckpanel/react-native/metro.js` to match bundles with their source maps. Add `@duckpanel/react-native` to the Expo `plugins` list. Run `npx duckpanel-upload-sourcemaps --eas` in the EAS success hook with `DUCKPANEL_UPLOAD_TOKEN` set. For self-hosting, set `DUCKPANEL_URL` or configure the address in `app.json`.

After each `eas update` (or `npx expo export`), run `npx duckpanel-upload-sourcemaps dist` from your app’s root with `DUCKPANEL_UPLOAD_TOKEN` set. It uploads every map under `dist` that carries a debug id. If `DUCKPANEL_RELEASE` is set in that shell, the command also registers that release. The update’s error reports stay unmapped until you run this command for that update. Nothing warns you if you forget.

## Crash reports

Call `init()` early in your app entry file. With error capture enabled, the SDK saves fatal JavaScript errors for the next launch. In builds that include `DuckpanelNative`, it also catches fatal signals on both platforms. Expo Go has no native module, so native crash and exit capture silently do nothing there. JavaScript error capture still works.

- **Android** also catches uncaught JVM exceptions. On Android 11 and later, the SDK reads system exit records for application not responding (ANR) errors, low-memory kills and other abnormal exits. On Android 12 and later it prefers the stack and modules from the system’s native crash record when the process, thread and signal match.
- **iOS** also catches uncaught `NSException` exceptions. On a device, the SDK can infer a probable out-of-memory kill when a foreground run ends unexpectedly. It marks the report with `$probable: true`.

On the next launch, the SDK sends one report per death. A saved fatal JavaScript error takes precedence over a native crash caused by that error. A crash or Android exit record replaces a saved UI-thread hang from the same run. Otherwise, a hang still in progress when the app died is reported as fatal.

## Native symbols

Follow [Registering releases](#registering-releases) to set up native symbol uploads. The plugin runs `duckpanel symbols upload` by default. iOS Release builds upload dSYMs. Android’s `assembleRelease` and `bundleRelease` upload merged native libraries for all built ABIs and, when minified, the R8 mapping file.

R8 includes the map ID in each obfuscated JVM frame’s file name (`r8-map-id-…`). The server uses that ID to find the uploaded `mapping.txt` and retrace the stack.

A busy server can make a release build wait up to 10 minutes in the upload step. Set `DUCKPANEL_UPLOAD_SYMBOLS=false` to turn the step off. Upload failures never fail the build.

The Xcode phase runs the CLI through `npx --no-install` using `npx` and `node` from the build’s `PATH`. If the dSYM directory is missing, it skips the upload silently after registration. If Xcode cannot find Node, npx or the CLI, the upload is skipped with the same warning as a failed upload (`duckpanel: symbol upload failed or CLI unavailable`).

For bare React Native without prebuild, add a final Run Script phase to the Xcode app target, disable “Based on dependency analysis”, and use this script with the Release debug information format set to DWARF with dSYM File.

```sh
/bin/sh "$SRCROOT/../node_modules/@duckpanel/react-native/ios/upload-symbols.sh" || true
```

Add this line at the end of `android/app/build.gradle` for `assembleRelease` and `bundleRelease`.

```groovy
apply from: "../../node_modules/@duckpanel/react-native/android/upload-symbols.gradle"
```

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

## Error attachments

Screenshots and logs are off by default. Enable either in `init`. By default only unhandled, non-fatal JavaScript exceptions get attachments. Set `attachOn: 'all'` to include handled exceptions. Native crashes, hangs, exits, out-of-memory reports and fatal JavaScript errors never carry screenshots or logs.

The SDK lists available items in `$attachments` with their ID, kind and byte count. It uploads only the items the server requests in its batch response and deletes the rest. It holds up to ten attachments and 5 MiB, skipping new items beyond those limits. Reset and opt-out delete held items.

Use `beforeAttachment(info)` to review each item before capture. Return `true` synchronously to keep it. Returning `false`, throwing or returning anything other than a boolean drops that item.

### Screenshots

Set `attachScreenshot: true` to capture screenshots. This requires `DuckpanelNative`. Without it, including in Expo Go, the SDK warns once and takes no screenshot.

Masking is on by default. The SDK covers text, text fields, images and web views with solid black blocks before encoding. Set `mask: false` to disable masking, which can expose sensitive content.

- **iOS** covers layers with contents, `CATextLayer`, `UITextField`, `UITextView`, `UISearchBar`, `WKWebView` and unknown leaf layers.
- **Android** covers `TextView`, `ImageView`, `WebView`, `SurfaceView`, `TextureView` and every leaf view except known plain containers.

Masking errs on the side of covering unknown leaves. Even small invisible views can appear as extra black blocks.

For screenshots, the package exports three components that simply set a reserved `nativeID` on a React Native `View`. You can also set these IDs directly.

| Component | Reserved `nativeID` | Effect |
| --- | --- | --- |
| `<DuckpanelNoCapture>` | `duckpanel-no-capture` | Skip the entire screenshot while this view is shown, even with masking off. |
| `<DuckpanelMask>` | `duckpanel-mask` | Cover this region when masking is on. |
| `<DuckpanelUnmask>` | `duckpanel-unmask` | Leave this region visible. Use only for content you know is safe. |

The SDK also skips screenshots in these cases. Logs are unaffected.

- The current screen matches `noScreenshotOn`, for example `['Checkout', '/settings/*']`. Matching is case-sensitive over the whole name. `*` matches any number of characters, including slashes and the empty string. A nonempty list blocks capture until the screen is known. An invalid list disables screenshots.
- There is no window, Android sets `FLAG_SECURE`, the device runs below Android 8.0 (API 26), or capture fails or misses its deadline.
- Masking is on and the SDK cannot verify coverage, for example because it cannot safely cover an unknown view, an animation is in progress, a rectangle is invalid, or there are more than 20,000 layers on iOS or 20,000 views on Android.

The SDK takes at most one screenshot every two seconds. It encodes a JPEG up to 1,280 pixels on the longest side. Above 300 KiB it tries once more at lower quality and drops the image if it still exceeds the limit.

### Logs on error reports

Set `attachLogs: true` and enable **Accept device logs** in the project. Your app's recent output can leave the device as written. Edit `info.lines` in `beforeAttachment` to remove personal data before upload, even though the server also tries to remove secrets.

The SDK wraps JavaScript's `console.log`, `info`, `warn`, `error` and `debug`, including SDK warnings. It skips `table`, `dir`, `trace` and `group`. Each call produces one line with an ISO timestamp, level and space-separated arguments. Newlines become literal `\n`. DevTools may show the wrapper as the source line.

With the native module, the SDK also reads the app's own recent output. It excludes React Native's console echoes so JavaScript lines appear only once.

- **iOS** reads this process's unified log from the last ten minutes, keeping the newest 500 lines and excluding `com.apple.*` and `com.facebook.react.log` subsystems. The SDK runs one warm-up query at initialization only when `attachLogs: true` and the client is opted in. Reading entries has a one-second limit and the whole read can take up to 1.5 seconds. The SDK keeps those lines in memory and reads from the newest cached timestamp for each report. Native lines are attached when the system log answers within 1.5 seconds. The first read after launch is the slowest. On a device under heavy CPU pressure a report can carry console lines only, and if the read runs out of time partway through, the newest native lines may be missing. Console lines are always included, and the SDK never delays a report to wait longer for the system log.
- **Android** reads the newest 500 lines from `logcat` for this process ID, excluding the `ReactNativeJS` tag. The deadline is one second.

If the native read is late, empty or fails, the report still goes with the JavaScript console lines alone. Reset and opt-out clear the console buffer. Native lines from before the last `reset()` or return to tracking with `optIn()` are excluded.

The SDK merges both sources in time order and keeps the last 500 lines. It cuts each line to 2 KiB of valid UTF-8 and drops the oldest lines to fit 256 KiB before sending the log as gzip-compressed `text/plain`.

## Performance

Pass `performance` to `init`. Set any of `appStart`, `frames`, `screenLoad`, `hangs` or `network` to `false` to disable it. The separate `performanceSampleRate` option selects a fraction of installations from 0 to 1 (default 1) for screen loads, frame stats and network requests only.

- **Custom timings** use a monotonic clock. Call `time(name)` and then `timeEnd(name)` to send the elapsed time as `$timing`.
- **Screen names** come from `useDuckpanelScreens()` with Expo Router. For other navigators such as React Navigation, call `screen(routeName(path))`.
- **Screen load** measures from `screen(name)` to the next frame.
- **Hangs** occur when the JS or UI thread does not run for at least `hangThresholdMs` (default 500 ms). `$hang` reports the duration.
- **Network summaries** count each call to global `fetch` (including Expo's `expo/fetch`) or `XMLHttpRequest` once.

### Network

The SDK never counts its own requests or requests with relative URLs. A fetch library that opens an XMLHttpRequest asynchronously after `fetch()` returns can cause the SDK to count a request twice.

Pass `networkName(url, method, name)` to `init`. Return a new name to rename the endpoint or `null` to drop the request.

When the app enters the background, the SDK closes the one-minute summary window and flushes queued events.

## Native measurements

The package ships its own Expo module, `DuckpanelNative`. Screenshots, native logs, app starts, frame stats and UI-thread hang detection require a build that includes it. Expo Go cannot load the module. JavaScript features keep working without it, with no exception or repeated warning. You can use the package without enabling any native features.

- **Expo** — Rebuild your development client with Expo prebuild (`npx expo prebuild` followed by a native build) or EAS Build. Expo autolinking includes the module. Keep the existing Expo plugin entry unchanged.
- **Bare React Native** — With Expo modules set up, run `pod install` in the iOS directory after updating and rebuild. Android autolinks the module. The Android NDK must be installed at build time, as already required by React Native 0.76 and later.

Neither platform needs new permissions, entitlements or manifest changes. Call `init()` at the top of your app entry file so the watchdog starts as early as possible.

### App starts

With the native module installed, `$app_start` measures cold starts from process start to the first native frame and warm starts from foreground entry to the next native frame. The native module measures the cold start from launch and sends it when `init()` runs, so a later `init()` does not miss it. A launch that starts in the background, for a push or a background fetch, and is then opened by the person within 60 s may report a long cold start. Set `performance: { appStart: false }` to disable both.

In React Native the first native frame usually shows the splash screen or native root view. The first screen’s `$screen_load` runs from the `screen()` call to the next frame. Neither metric measures the time from launch to the first JavaScript screen.

### Frame stats

On installations selected by `performanceSampleRate` with `frames` enabled, the module batches UI-thread frame durations once a second while the app is active. It stops in the background and drops the first frame after each return.

### Hangs

The JavaScript heartbeat and the native UI-thread watchdog share a limit of one `$hang` event every 10 seconds. The heartbeat ignores background time and the first tick after the app returns. In development builds it also ignores hangs while a debugger is attached. The native watchdog is off under a debugger.

Only the UI thread produces hang errors. When a stall reaches the `init` option `hangErrorMs` (default 2,000 ms, never below `hangThresholdMs`), the watchdog saves the main thread’s stack. Android reports Java text frames. iOS reports sampled native frames with `$modules`. The SDK sends the saved report as non-fatal on recovery or as fatal on the next launch if the process was killed during the hang.

Set `performance: { hangs: false }` to stop both sources of `$hang` events and disable hang errors.
