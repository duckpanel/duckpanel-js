# Changelog

## 0.2.0 (2026-12-31)

All ten packages move to 0.2.0 and to contract 1.3. In short:

- **Performance.** Custom timings with `time` and `timeEnd`, the current screen with `screen`, and automatic app start, screen load, web vitals, hang, frame and network measurements, each with a switch and a sample rate.
- **Better error reports.** Native crashes, hangs and exit records on React Native and Electron, reports about an earlier run that describe that run, and optional screenshots and logs on React Native.
- **Releases.** Every event carries its release. The Vite plugin, the Expo plugin, the Electron packaging hooks and the `duckpanel` command line register releases and upload source maps and native symbols.
- **Accounts and sessions.** `group` remembers accounts, sessions mark their first event, and the web SDK records where a session came from.
- **Frustration signals.** Rage clicks and dead clicks are reported automatically.
- **Command line.** `duckpanel` gains `releases new` and `symbols upload`, and can be built as one self-contained file per platform.

Things to check when you upgrade: the React Native default release format is now `1.2.3 (45)`, device stack frames and `file:` pages send a file name where 0.1.0 sent the full path, and app-supplied `$session_start`, `$groups`, `$referrer_host` and `$utm_*` properties are dropped with a warning. The details follow.

- Release registration now sends Git commit details and changed file names when registering HEAD. Set `DUCKPANEL_UPLOAD_COMMITS=false` to skip the commit list.
- `@duckpanel/electron/build` registers your app's version as its release when you package it. Use `afterPack` for electron-builder, `postPackage` for Electron Forge or `registerRelease` for other packagers. Set `DUCKPANEL_UPLOAD_TOKEN` to enable registration.
- The `duckpanel` command line can now be built as one self-contained file per platform (macOS and Linux on arm64 and x64, Windows x64) that runs with no Node installed. It honours `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY`; the npm package does not. The Windows file has been run on Windows 11 ARM under x64 emulation, not on an x64 processor.
- With `DUCKPANEL_UPLOAD_TOKEN` set, the React Native Expo plugin now registers `<version> (<build>)` with `duckpanel releases new` on release builds. `DUCKPANEL_UPLOAD_SYMBOLS=false` leaves registration on.
- **Notable React Native change** — Apps with `expo-updates` no longer send `$update_id` by default while running the built-in bundle. Store builds used to send the built-in bundle’s ID, which changed with every build. Their events now appear under the release without an update ID.
- Use `duckpanel releases new` with `DUCKPANEL_UPLOAD_TOKEN` to register a release from your deploy script.
- With `DUCKPANEL_UPLOAD_TOKEN` set at build time, the Vite plugin can work out a release from the commit and package version when you omit the release name.
- With an upload token, `duckpanel sourcemaps upload` now registers the release from `--release`, `DUCKPANEL_RELEASE` or the Vite build file before uploading maps.
- **Source map behaviour change** — Without a project address, the upload command now uses `https://ingest.duckpanel.io` instead of stopping with "no project address".
- **Vite behaviour change** — When the plugin works out the release, each new commit gets a new debug id and the maps upload again.

- **Notable React Native change** — The default release format changed from `1.2.3+45` to `1.2.3 (45)`. Use `release` to override it and `updateId` to specify an over-the-air update.
- Web, React Native, Electron and server now declare `release_on_events`. Every event includes `$release` and `$update_id` when known. The `environment` option accepts any nonempty string. Events include `$environment` outside production, and error reports also include it in production.
- The Vite plugin’s `release` option stamps the build with a release identifier. The SDK’s `release` option takes precedence.
- Localhost pages and unpackaged Electron apps now send `$environment: development` on every event by default.
- Device SDKs mark the first queued event of each session with `$session_start: true` and include the current `$screen_name` on tracked events. Web adds the external `$referrer_host` and campaign tags on that first event only.
- Use `group(type, id, properties?)` to remember accounts in `$groups` on devices. The server SDK adds the `groups` capability with `group(distinctId, type, id, properties)` and per-event `track(..., { groups })`.
- The SDKs now warn and drop app-supplied `$session_start`, `$groups`, `$referrer_host` and the five standard `$utm_*` campaign properties. Rename custom properties such as `$utm_source` to keep your own values. All SDKs refuse `track("$group_set")`. Device SDKs also refuse `track("$frustration")`.
- Automatic `$frustration` events report rage clicks on web, Electron and native React Native builds, plus dead clicks on web and Electron. Targets describe structure only. Set `frustration: false` to disable collection or exclude regions with `data-dp-no-frustration` or `DuckpanelNoFrustration`.

- React Native can now attach screenshots with `attachScreenshot: true`. Masking is on by default. Use `DuckpanelMask`, `DuckpanelUnmask` and `DuckpanelNoCapture` to control what appears. The new conformance capabilities are `screenshot` and `masking`.
- React Native now merges the app’s native logs with JavaScript console lines when `attachLogs: true`. If the native read fails or times out, the report still includes available console lines.
- React Native on iOS now reuses recent system logs in memory so early reports are more likely to include native lines.

- React Native reports about an earlier run now carry that run’s environment when it was saved.
- React Native now catches native signals, uncaught JVM exceptions and iOS `NSException` crashes. It reads Android exit records including ANRs and reports probable out-of-memory kills on iOS. The new conformance capabilities are `native_frames` and `exit_reasons`.
- React Native now reports each death once, even when a fatal JavaScript error also triggers a native crash. Recovered crashes, exits and saved hangs use the previous run’s release, app version, session, screen, breadcrumbs and recorded time when available. Missing context stays empty.
- The React Native Expo plugin now uploads dSYMs, Android native libraries and R8 mappings after release builds. Set `DUCKPANEL_UPLOAD_SYMBOLS=false` to disable uploads.

- React Native now ships the Expo module `DuckpanelNative` for cold and warm `$app_start` events and UI-thread frame stats. Native measurements are off in Expo Go.
- React Native now adds a UI-thread watchdog alongside the JavaScript heartbeat for `$hang`. The `hangErrorMs` option sets how long a UI stall must last to produce a hang error (default 2,000 ms, at least `hangThresholdMs`). Hang errors include the UI thread’s stack as Java text frames on Android and sampled native frames with `$modules` on iOS. The new conformance capabilities are `app_start`, `frames` and `hang_errors`.
- Electron: a hang reported as fatal on the next launch now carries the release, app version, session, screen and breadcrumbs of the run that hung, where it sent the new run's; values a saved hang did not keep, including one saved by an earlier version, are left out and its breadcrumbs sent empty.
- Electron: a hang reported as fatal on the next launch now also carries the time it happened and the environment of the run that hung.
- Electron: renderer page errors (uncaught errors and unhandled rejections) now report as unhandled (`$handled: false`); they were reported as handled before.

- The CLI now uploads native symbol files with `duckpanel symbols upload`.
- `duckpanel symbols upload` now uploads R8/ProGuard mappings identified by their `pg_map_id` header and, with `--dart-obfuscation-map`, a Dart obfuscation map for each distinct Dart `.symbols` build ID.
- `duckpanel symbols upload` now skips object files, CMake build folders and extra copies of a library, and waits up to 10 minutes for a busy server instead of stopping.
- `duckpanel symbols upload --il2cpp-line-map` uploads a Unity IL2CPP line map for each libil2cpp.so, GameAssembly.dylib or UnityFramework found, for exported Android Gradle and Xcode projects.

- Device stack frames and failed `file:` request crumbs now send only the file name with a leading slash where 0.1.0 sent the full local path.
- With `captureErrors: false`, the Electron SDK no longer reports renderer or child processes that exit abnormally.
- Pages opened from disk (`file:`) are now named by file name (`/index.html`), where 0.1.0 sent the full path.

- React Native now exports `screen`, `time`, `timeEnd`, `track`, `captureError`, `register`, `identify`, `setUserProperties`, `setUserPropertiesOnce`, `incrementUserProperty`, `reset`, `flush`, `optOut`, `optIn` and `hasOptedOut` as module-level functions. It also exports the `TrackOptions` type.
- React Native now accepts `release` in `init` to override the device's release on error reports.
- In React Native, an explicit `appVersion` now takes precedence over the device's version.
- In React Native, `useDuckpanelScreens()` now sets the current screen using a normalised route name.
- React Native now exports `routeName` to normalise route names.
- React Native now reports custom timings, screen loads, JS-thread hangs and network summaries.
- React Native now closes the one-minute network summary window and flushes queued events when the app enters the background.

- Electron renderers now expose `screen`, `time`, `timeEnd` and `routeName` on `window.duckpanel`.
- Electron now measures cold app starts, screen loads, web vitals and hangs. Set `hangErrorMs` to control when the watchdog captures the main thread's stack for a hang error.
- Electron now measures network requests in the main process. In renderers, call `measureNetwork()` from `@duckpanel/electron/renderer` once per page.
- Electron now reports abnormal renderer and child process exits as errors, including `OutOfMemory` for `oom`.
- Electron display properties no longer appear in event breadcrumbs.

- Server crash reports from `captureErrors` now send `$fatal: false` when another `uncaughtException` or `unhandledRejection` listener keeps the process alive, and always on Deno, where another listener may cancel the event.
- Added `time(name, distinctId)` to the server SDK for custom timings. Call `timer.end(props?)` to send the result.
- The web SDK now reports `$screen_load`, `$web_vitals`, `$network_stats` and `$hang` (Chromium only). Use `networkName` to group or omit requests and `hangThresholdMs` to set the hang threshold.
- `reset()` and `optOut()` now keep the current screen, and `screen(name)` while opted out sets it without a breadcrumb or screen load. Web history changes that resolve to the current screen name no longer add duplicate breadcrumbs or screen loads.
- Added `time(name)` and `timeEnd(name, props?)` for custom timings, and `screen(name)` to set the current screen.
- Error reports now include `$mechanism` and, when known, `$screen_name`. Web route breadcrumbs use normalised paths.
- `track()` now refuses the reserved performance event names `$timing`, `$app_start`, `$screen_load`, `$web_vitals`, `$hang`, `$frame_stats` and `$network_stats`.
- Added the `performance` and `performanceSampleRate` options to control automatic performance measurements and sampling.

## 0.1.0 (2026-12-21)

- Adopted contract 1.2. An omitted or blank endpoint now uses `https://ingest.duckpanel.io`. Invalid explicit endpoints warn and leave the client uninitialised. Web, React Native and server export `DEFAULT_ENDPOINT`.
- Aligned all ten packages at 0.1.0 and updated peer ranges to `^0.1.0`. Packages include the MIT licence and changelog alongside the README and runtime files. Electron now builds and runs tests in the local checks.

## @duckpanel/node 0.0.1 (unreleased)

- Added an alias for all exports of `@duckpanel/server`.

## @duckpanel/server 0.0.1 (unreleased)

- Added in-memory server analytics, request contexts, error reports and bounded shutdown.
- Added runtime entry points and verified conformance on Node, Deno, Bun and workerd.

## @duckpanel/angular 0.0.1 (unreleased)

- Added browser-only initialization, client injection and error reporting with Angular’s default handler.

## @duckpanel/svelte 0.0.1 (unreleased)

- Added browser-only initialization, safe client access and a SvelteKit client error hook.

## @duckpanel/vue 0.0.1 (unreleased)

- Added a Vue plugin, the `useDuckpanel()` composable and component error reporting.

## @duckpanel/electron 0.0.1 (unreleased)

- Added a preload bridge so all windows share the main process’s identity and event queue.
- Capture renderer errors and save fatal main-process reports for the next launch.
- Flush pending events for up to three seconds on quit.

## @duckpanel/react 0.0.2 (unreleased)

- Import `DuckpanelProvider` directly in a Next.js server layout without a client wrapper.

## @duckpanel/react 0.0.1 (unreleased)

- Added a React provider that starts the web SDK with the project key.

## @duckpanel/web 0.0.3 (unreleased)

- Load the web SDK with a script tag or paste-in snippet. Early calls replay in order.
- The error rate limiter tracks at most 1,000 error types. When all are recent, it forgets the least recently seen one, so a new error type is still reported.
- Set `ttl` at startup or on a single event to shorten its lifetime.
- The SDK rejects invalid events before sending and keeps the project key out of the request body.
- The first startup settings stand. The SDK warns about early calls and adjusts out-of-range settings to the nearest limit.
- Requests time out after 30 seconds. Retries keep the same batch ID, and each dropped event is reported once.
- Meets contract 1.0.

## @duckpanel/react-native 0.0.3

- Set `ttl` at startup or on a single event to shorten its lifetime.
- Events report the operating system and version separately, use `ios` for iPads and format locales like `en-GB`.
- Meets contract 1.0.
