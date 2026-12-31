# @duckpanel/electron

The official Electron SDK for [duckpanel](https://duckpanel.io), simple and affordable product analytics.

Requires Electron 30 or later. All windows share one identity, consent setting and event queue.

See the [Electron conformance report for contract 1.3](../../docs/conformance/contract-1.3-electron.txt).

## Install

```sh
npm i @duckpanel/electron
```

With just the project key, the SDK sends events to `https://ingest.duckpanel.io`.

## Main process

Call `init` once after Electron is ready and before opening any windows. It returns the web SDK's `DuckpanelClient`. Set the project key (`DUCKPANEL_KEY`) in your environment.

```js
const { app, BrowserWindow } = require('electron')
const path = require('node:path')
const { init } = require('@duckpanel/electron/main')

app.whenReady().then(() => {
  const client = init({
    key: process.env.DUCKPANEL_KEY,
  })
  client.track('App opened')
  const win = new BrowserWindow({
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  win.loadFile('index.html')
})
```

If you bundle the main process, keep `@duckpanel/electron` external. The hang watchdog runs from its own file. If it cannot load, the SDK still measures hang durations but cannot report hang errors.

## Preload

Bundle this entry into `preload.cjs` for each window. Include the SDK in the bundle and leave `electron` external so the sandboxed preload can load it. Keep context isolation on and Node integration off.

```js
const { exposeDuckpanel } = require('@duckpanel/electron/preload')
exposeDuckpanel()
```

## Renderer

Use the bridge directly. Identifying a user in one window affects subsequent events in every window.

```js
window.duckpanel.identify('user-42')
window.duckpanel.track('Document opened', { format: 'pdf' })
```

Pass values Electron can clone. Only `flush()` and `hasOptedOut()` return promises. For TypeScript, include this declaration in your renderer's `duckpanel.d.ts`. It takes the method signatures from the main client and accounts for the asynchronous consent check, which can return `undefined` if IPC fails.

```ts
import type { init } from '@duckpanel/electron/main'

type RendererClient = Pick<ReturnType<typeof init>,
  | 'screen' | 'time' | 'timeEnd'
  | 'track' | 'identify' | 'group' | 'register' | 'setUserProperties'
  | 'setUserPropertiesOnce' | 'incrementUserProperty' | 'reset'
  | 'optIn' | 'optOut' | 'flush' | 'captureError'
> & {
  routeName(path: string): string
  hasOptedOut(): Promise<boolean | undefined>
}

declare global {
  interface Window {
    duckpanel: RendererClient
  }
}
```

## Accounts

Call `window.duckpanel.group('company', 'acme', { tier: 'pro' })` to remember an account and update its properties. With `group(type, id, properties?)`, omitting properties or passing `{}` only remembers the ID. Nonempty properties queue a `$group_set` with the updated `$groups` map. A refused update leaves saved accounts unchanged.

Use up to five account types matching `^[a-z0-9_]{1,40}$`. Each ID must be a nonempty string of at most 255 Unicode characters. Invalid `group` calls warn and send nothing. Pass `null` or `undefined` as the ID to forget a type silently. Accounts persist across sessions until replaced, removed or cleared by `reset()`. Opt-out keeps saved accounts and ignores new `group` calls.

## Event context

Tracked events, identity and profile updates, account updates and errors carry `$groups` and the current `$screen_name` when available. Use `screen(name)` to set the screen. Performance and frustration events omit `$groups`. Error capture has no separate groups option.

The first event queued in a session gets `$session_start: true`. Summary events are exempt. SDK fields count toward the size and 255-property limits. A rejected event leaves the marker for the next eligible event.

Recovered reports use the previous run’s saved accounts and release. They never mark the new session.

The SDK warns and drops app-supplied event properties named `$session_start`, `$groups`, `$referrer_host`, `$utm_source`, `$utm_medium`, `$utm_campaign`, `$utm_term` or `$utm_content`. It refuses `track("$group_set")` and `track("$frustration")`.

## Releases and environments

The `release` option takes precedence over `globalThis.__DUCKPANEL_RELEASE__` set before initialisation in the main process. Every event, including `$timing` and `$group_set`, carries `$release` and `$update_id` when known.

Set `environment` to any nonempty string, such as `staging`. The default is `development` in unpackaged apps and `production` otherwise. Production events omit `$environment`, though error reports retain the environment. The SDK warns and shortens release and environment values over 1 KiB of UTF-8.

### Registering a release

By default, the app sends `app.getVersion()` as `$app_version` and no `$release`, and the server
uses the app version as the release. Register that version at packaging time to tell the server
which commit, branch and repository it came from.

For **electron-builder**, add this setting to your JSON or YAML configuration.

```json
{ "afterPack": "@duckpanel/electron/build" }
```

In JavaScript, import `afterPack` from `@duckpanel/electron/build`. It runs after each platform
and architecture is packaged and registers each release once per process. If you already have
an `afterPack` hook, call ours from it.

```js
const { afterPack: registerDuckpanelRelease } = require('@duckpanel/electron/build');
exports.afterPack = async function (context) {
  await registerDuckpanelRelease(context);
};
```

For **Electron Forge**, add the hook to `forge.config.js`.

```js
const { postPackage } = require('@duckpanel/electron/build');
module.exports = { hooks: { postPackage } };
```

An ES module configuration imports it instead: `import { postPackage } from '@duckpanel/electron/build'`.
Run Forge from the project folder. The hook reads `packagerConfig.appVersion` when set,
otherwise it reads the version from `package.json`.

For other packagers or your own script, call `registerRelease({ projectDir, release?, version? })`
from `@duckpanel/electron/build` or run [`npx duckpanel releases new "<version>"`](../cli/README.md).

Set these variables when packaging.

- `DUCKPANEL_UPLOAD_TOKEN` is the project's upload token. Without it the hook prints one line and sends nothing.
- `DUCKPANEL_URL` is the project's address. It defaults to `https://ingest.duckpanel.io`.
- `DUCKPANEL_RELEASE` registers a name in place of the version.

The `release` argument to `registerRelease` takes precedence over `DUCKPANEL_RELEASE`.
Without either, the hook uses the version being packaged, then falls back to `version` in
`package.json`. If you pass `release` to `init`, set `DUCKPANEL_RELEASE` to the same text when
packaging. The hook cannot read it from the app.

If you build the main process with `@duckpanel/web/vite`, an upload token and a known commit
let the plugin stamp a release such as `1.2.0+abc1234`. The plugin can also stamp its `release`
option directly. The app sends the stamp, but packaging would register the app version.
Set `DUCKPANEL_RELEASE` to the same name for both steps and omit the plugin's `release` option.
The SDK reads the release only in the main process. It ignores stamps in renderer bundles.

The hooks read the commit, branch and repository from git when it tracks the project folder.
They use CI variables for missing values and leave out anything still unknown.

With an upload token set and the project tracked by Git, registering HEAD also sends the
commits since the last registered release on the branch. The list includes commit IDs,
author names and email addresses, times, messages (up to 4,000 characters each) and changed
file names. It never includes file contents or diffs. The server keeps only a hash of each
email address. Set `DUCKPANEL_UPLOAD_COMMITS=false` to skip the list. A failure to send
the list never fails the build.

The hooks run only during packaging. Starting the app or running it in development registers
nothing. If the commit list cannot be sent, registration continues without it. A failed
registration prints a warning and leaves packaging unchanged. The hooks never print the upload token.

Release registration is the only Electron build step. The Electron SDK uploads neither
source maps nor native crash symbols.

## Frustration events

Automatic detection is on by default. Set `frustration: false` at initialisation to disable it. Opt-out stops detection and clears pending clicks. Performance sampling has no effect. The SDK limits `$frustration` to 10 events per session and one per `$target` every five seconds.

Three or more clicks within 30 pixels of the first and at most one second apart produce one `rage_click`. An eligible control that shows no response (such as a DOM change, navigation, request, focus change, scroll or selection change) can produce a `dead_click` instead. Links with an href, form inputs, labels, canvases and iframes are exempt from dead clicks.

Add `data-dp-no-frustration` to exclude an element and its descendants. The SDK skips text fields, editable content, modified clicks, multi-touch and clicks inside a selection.

The structural `$target` can look like `button[role=button]#pay[data-dp-name=checkout]`. The role must contain only lowercase letters. The optional `id`, `data-dp-name` and fallback `data-testid` must each match `^[A-Za-z][A-Za-z_-]{0,39}$`. Targets are limited to 120 characters and never include text, CSS classes, hrefs or input values.

## Screens

Electron has no automatic route source. Call `screen(name)` when the screen changes. All windows share the current screen, so the last `screen()` call from any window or the main process sets the screen name for `$screen_load`, `$hang` and errors. The SDK sends the name as given. For paths, use `routeName(path)` to remove queries and fragments and replace ID-like segments with `*`.

```js
const { screen, routeName } = window.duckpanel
screen(routeName('/orders/77?tab=items')) // /orders/*
```

In the main process, import `routeName` from `@duckpanel/electron/main` and call `client.screen(name)`.

## Custom timings

Call `time(name)` and `timeEnd(name, props?)` on the main client or the renderer bridge to send a `$timing` event with the elapsed milliseconds. Starting the same timer again restarts it.

```js
window.duckpanel.time('export')
await exportDocument()
window.duckpanel.timeEnd('export', { format: 'pdf' })
```

## Performance

Pass `performance` to `init` in the main process. Set any of `appStart`, `screenLoad`, `webVitals`, `hangs` or `network` to `false` to disable it, for example `performance: { hangs: false }`. The separate `performanceSampleRate` option selects a fraction of installations from 0 to 1 (default 1) for screen loads and network requests only.

- **Cold app start** measures from main process startup to the first renderer's first paint. Call `init` before opening any windows.
- **Screen load** measures from a renderer's `screen()` call to just after the next paint on a visible page.
- **Web vitals** come from the preload. It sends available metrics once per page load when the page first becomes hidden or the user leaves it. Pages opened from disk (`file:`) are now named by file name (`/index.html`), where 0.1.0 sent the full path.

### Hangs

The SDK measures delays in the main process heartbeat and long tasks in renderers. Set `hangThresholdMs` to change the minimum duration for a `$hang` event (default 500 ms, minimum 250 ms).

After `hangErrorMs` (default 2,000 ms), a watchdog tries to save the main thread's stack. The SDK raises lower values to `hangThresholdMs`. With a saved stack, the SDK reports a `Hang` error on recovery or a fatal error on the next launch if the app exited during the hang. Renderer long tasks give durations only.

### Network

The main process measures Node's `fetch`, `http` and `https` automatically. To measure renderer `fetch` and `XMLHttpRequest` calls, run this once per page in the renderer before making requests:

```js
import { measureNetwork } from '@duckpanel/electron/renderer'

await measureNetwork()
```

The SDK excludes its own requests and Electron's `net` module. It never reads bodies. The only header it reads is `Host` when needed to build the request address.

Network summaries group requests by endpoint and HTTP method. To customise grouping, pass `networkName(url, method, name)` to `init`. It receives the absolute URL, uppercase method and default endpoint name. Return a non-empty name without sensitive data or `null` to omit the request.

### What is unavailable

| Measurement | Why |
| --- | --- |
| Frame stats | Web views lack consistent frame timings across engines. |
| Warm app start | Desktop apps have no standard background state to return from. |
| Native crash dumps | The SDK uses Electron's process exit notifications, which provide no dump. |

## Process gone

The SDK reports abnormal renderer and child process exits as fatal errors with Electron's reason and no stack unless you set `captureErrors: false`. An `oom` reason becomes `OutOfMemory`. The SDK skips clean exits and stops sending these reports once it has saved the main process's own crash report in the same run.

## Errors, storage and quit

The preload forwards renderer `error` and `unhandledrejection` events as `$error` reports. Automatic capture of isolated page errors depends on Electron's `contextBridge.executeInMainWorld`. Older versions listen in the preload world only. Call `window.duckpanel.captureError(error)` for caught errors.

The SDK shortens file paths in stack frames but sends the error message as your app wrote it, so edit `report.$error_message` in `beforeSend` to remove personal data from the message.

By default, the main process uses `uncaughtExceptionMonitor` to save fatal, unhandled `$error` reports synchronously for delivery on the next launch. This leaves normal crash behaviour unchanged.

The client stores data under `app.getPath('userData')/duckpanel`, with one file per key named by its SHA-256 hash. If disk access fails, the client falls back to memory and unsent reports can be lost on exit.

On `before-quit`, the client waits up to three seconds for a flush, then calls `app.quit()` again.

## Screenshots on error reports

Both switches are off by default. Set `attachScreenshot: true` in the main process's `init` and enable **Accept screenshots** in the project. Screenshots and logs accompany unhandled or fatal exceptions by default. Set `attachOn: 'all'` to include handled exceptions too. Hangs and process exits get neither attachment.

A renderer error captures the window that sent the report. A main-process error uses only the focused window. If no window has focus, there is no screenshot. The SDK never captures content-protected windows, DevTools, or crashed or destroyed pages.

Masking is on by default. The SDK checks the top page's layout before and after capture. It blacks out boxes from both layouts with a one-pixel margin, including text in closed shadow roots, inputs, text areas, selects, editable elements, images, pictures, SVG, canvas, video and elements with background images. It covers frames (including cross-origin frames), webviews, embeds and objects in full.

- Add `data-duckpanel-mask` to cover an entire element.
- Use `data-duckpanel-unmask` only for safe content. Boxes wholly inside that element stay visible.
- Add `data-duckpanel-no-capture` to a rendered element on the top page to skip the whole screenshot. The SDK checks before capturing, even with masking off.

**Warning:** `mask: false` can expose passwords, personal data and everything else visible on the page. To exclude screens instead, pass `noScreenshotOn: ['Checkout', '/settings/*']`. Patterns match the whole shared screen name, case sensitively. A nonempty list also blocks unknown screens.

Capture briefly uses the window's debugger. The SDK skips the screenshot if DevTools is open, another client holds the debugger, or the SDK cannot attach or run a command. It releases its debugger even if the layout checks and capture exceed their combined one-second limit.

The report also goes ahead without a screenshot on timeout, an empty or unreadable layout, more than 20,000 layout nodes, an empty image, a change in window width or zoom during masking, or any capture or masking error. The SDK scales the longest side to at most 1,280 pixels and tries JPEG quality 70, then 40 if needed. It discards images still over 307,200 bytes.

## Logs on error reports

With logs enabled, your app's own console text leaves the device as written (the server makes a best-effort attempt to remove secrets) unless you edit it in `beforeAttachment`. Console messages can include personal data. Edit `info.lines` for `info.kind === 'log'` and return `true` synchronously to keep the edited log, or return `false` to drop it.

Both switches are off by default. Set `attachLogs: true` in the main process's `init` and enable **Accept device logs** in the project.

The SDK wraps the main process's `console.log`, `info`, `warn`, `error` and `debug`. It skips `table`, `dir`, `trace` and `group`. DevTools may show the SDK wrapper as the source line. The SDK also collects `console-message` events from all windows, browser views and webviews, excluding DevTools.

The shared buffer holds the last 500 lines, up to 2,048 UTF-8 bytes each. The SDK drops the oldest lines until the log fits in 256 KiB before compression. Both `optOut()` and `reset()` empty the buffer. Opting back in starts fresh.

## Self-hosting

Pass `endpoint` explicitly. The SDK never reads `DUCKPANEL_ENDPOINT` implicitly.
This example assumes your runtime or build tool provides `process.env`.

```js
const options = { key: 'PROJECT_KEY', endpoint: process.env.DUCKPANEL_ENDPOINT }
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
