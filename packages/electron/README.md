# @duckpanel/electron

Requires Electron 30 or later. All windows share one identity, consent setting and event queue.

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
  | 'track' | 'identify' | 'register' | 'setUserProperties'
  | 'setUserPropertiesOnce' | 'incrementUserProperty' | 'reset'
  | 'optIn' | 'optOut' | 'flush' | 'captureError'
> & {
  hasOptedOut(): Promise<boolean | undefined>
}

declare global {
  interface Window {
    duckpanel: RendererClient
  }
}
```

## Errors, storage and quit

The preload forwards renderer `error` and `unhandledrejection` events as `$error` reports. Automatic capture of isolated page errors depends on Electron's `contextBridge.executeInMainWorld`. Older versions listen in the preload world only. Call `window.duckpanel.captureError(error)` for caught errors.

By default, the main process uses `uncaughtExceptionMonitor` to save fatal, unhandled `$error` reports synchronously for delivery on the next launch. This leaves normal crash behaviour unchanged.

The client stores data under `app.getPath('userData')/duckpanel`, with one file per key named by its SHA-256 hash. If disk access fails, the client falls back to memory and unsent reports can be lost on exit.

On `before-quit`, the client waits up to three seconds for a flush, then calls `app.quit()` again.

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
