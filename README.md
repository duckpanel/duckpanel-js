# duckpanel-js

The official JavaScript SDKs for [duckpanel](https://duckpanel.io), simple and affordable product analytics.

## Quick start

```sh
npm i @duckpanel/web
```

Replace `PROJECT_KEY` with your project key.

```js
import * as duckpanel from '@duckpanel/web'

duckpanel.init({ key: 'PROJECT_KEY' })
```

With just the project key, the SDK sends events to `https://ingest.duckpanel.io`.

The web SDK automatically measures [screen loads, web vitals, network requests and Chromium hangs](packages/web/README.md#what-each-kind-needs).

**Without a bundler**

Copy `node_modules/@duckpanel/web/dist/duckpanel.min.js` to your site's public directory so it loads at `/duckpanel.min.js`.

```html
<script async src="/duckpanel.min.js" data-key="PROJECT_KEY"></script>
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
For the script tag, set `data-endpoint="https://x.example/duckpanel/"`.

A missing, null, empty or whitespace-only endpoint selects the hosted default.
Any other invalid value leaves the client uninitialised. It ignores calls and
never falls back to the hosted service. Initialise again with a valid URL
after this warning.

```text
duckpanel: invalid endpoint; expected an http(s) base URL without query or fragment
```

## Packages

Meets duckpanel contract 1.3. See the [web report](docs/conformance/contract-1.3.txt).

The [server SDK](packages/server/README.md) (`npm i @duckpanel/server`) supports Node, Deno, Bun and Cloudflare Workers. [The Node package](packages/node/README.md) (`npm i @duckpanel/node @duckpanel/server`) is an alias with the same exports.

Web, Electron and React Native send only the file name (such as `/main.js`) for local stack frames and failed `file:` request crumbs, while server SDKs keep full paths.

The web SDK (`@duckpanel/web`) tracks browser events and errors and includes a Vite plugin for source maps. For sites without a bundler, use the [script tag or paste-in snippet](packages/web/README.md#script-tag).

The [React package](packages/react/README.md) (`npm i @duckpanel/react @duckpanel/web`) includes `DuckpanelProvider`, the `useDuckpanel` hook and an error boundary.

The [Vue package](packages/vue/README.md) (`npm i @duckpanel/vue @duckpanel/web`) provides the `duckpanel` plugin, `useDuckpanel()` and component error reporting.

The [Svelte package](packages/svelte/README.md) (`npm i @duckpanel/svelte @duckpanel/web`) provides `initDuckpanel()`, `getDuckpanel()` and a SvelteKit client error hook.

The [Angular package](packages/angular/README.md) (`npm i @duckpanel/angular @duckpanel/web`) provides `provideDuckpanel()`, `inject(DUCKPANEL)` and component error reporting.

The [React Native SDK](packages/react-native/README.md) (`npm i @duckpanel/react-native`) tracks events and errors in React Native and Expo apps. It measures [screen loads, JS-thread hangs and network requests](packages/react-native/README.md#performance). See the [React Native report](docs/conformance/contract-1.3-react-native.txt).

The [Electron SDK](packages/electron/README.md) (`npm i @duckpanel/electron`) shares one identity and event queue across the main process and all windows. It measures [cold starts, screen loads, web vitals, hangs and network requests](packages/electron/README.md#performance). You can [register a release when packaging your app](packages/electron/README.md#registering-a-release). See the [Electron report](docs/conformance/contract-1.3-electron.txt).

Call `init` once on web and React Native. A second `init` is ignored with a warning. The first settings stand.

The CLI (`duckpanel`) uploads source maps without requiring an SDK.

## The web SDK

`@duckpanel/web` is the TypeScript SDK, and its identity calls send exactly what the Godot SDK
sends. What each one puts on the wire:

- `identify(userId)` sends `$identify` with `distinct_id = userId` and
  `{"$anon_distinct_id": "<the install's anonymous id>"}`. An empty id is ignored with a
  `console.warn`; the same id twice sends nothing; the id is persisted, so a reload keeps it.
- `setUserProperties(p)` sends `$set` with `{"$set": p}`; `setUserPropertiesOnce(p)` sends
  `$set_once` with `{"$set_once": p}`; `incrementUserProperty(name, by = 1)` sends `$add`
  with `{"$add": {name: by}}`.
- `reset()` makes a new anonymous id the `distinct_id`, clears super properties and starts a
  new session and a fresh trail. It sends nothing itself, and it leaves the queue alone: events
  queued before it still go out under the id they happened with. On the React Native client it
  also clears the crumbs the capture keeps — the screens `useDuckpanelScreens()` recorded, the
  failed requests, and the console lines when `captureConsole: true` — so a report after a
  logout never carries the previous user's screens.
- `optOut()` stops tracking and error reporting and immediately clears the queue, offline
  buffer and error breadcrumbs. Even `flush()` sends nothing. A request already underway
  can still arrive. `hasOptedOut()` tells you whether tracking is off. `optIn()` resumes
  with the same id (use `reset()` for a new one). The SDK silently drops events and profile
  updates while opted out. Call `identify()` and `register()` again after `optIn()` if you
  tried them while tracking was off. The React Native client has the same three opt-out calls.

  For consent first, use `init({key, optOutByDefault: true})`. The SDK still creates
  an anonymous id on the device. A saved choice (`"out"` or `"in"` under `dp_<key>_opt` in
  localStorage) survives reloads and overrides the default. Another open tab keeps collecting
  until it reloads. With storage blocked, the choice lasts only for this page load, so
  `optOutByDefault: true` makes each new page wait for consent.

The ids live in storage under `dp_<key>_distinct_id` and `dp_<key>_anon_id`. The anonymous
one is the **install**'s, so a later `identify` links the install, not a previous user.

### Lifetime of an event

The web and React Native SDKs accept a `ttl` on `init` (everything the install sends) and on
`track`'s third argument (one event). It is any mix of `months`, `weeks` and `days`:

```js
// everything this install sends, including $ events and errors
duckpanel.init({ key: '…', ttl: { months: 3 } })

// one event
duckpanel.track('location_ping', { lat, lon }, { ttl: { weeks: 2, days: 3 } })
```

- **A `ttl` deletes data on its own, even when the project has no retention setting.** A
  shorter lifetime set on the project, an event name or the event still wins: the shortest
  lifetime is the one that applies.
- **A `ttl` can only shorten.** When both `init` and `track` give one, the shorter is sent, so
  nothing an install sends outlives its init value.
- **It cannot be changed after sending.** The lifetime is fixed in the event when the server
  stores it.
- **Months are calendar months**, counted from the event's own time in UTC: an event on
  15 January with `{ months: 1 }` expires on 15 February, and one on 31 January on the last
  day of February. The months come first, then the weeks and days. The SDK sends the result as
  whole days (`ttl_days` on the wire).
- Each part is a whole number from 0, at least one is given, and they must add up to 1 to 3650
  days. Anything else is ignored with one `console.warn` —
  `duckpanel: ttl must be { months, weeks, days } in whole numbers, adding up to 1 to 3650 days; ignored`
  — and the event is sent without one.
- `$identify` gets the `init` value only, never a `track` option. Every other `$` event and
  `$error` report gets the `init` value (they have no per-call option).

## Error tracking

An app's crashes and caught errors are `$error` reports: grouped into **issues**, listed on a
project's **Errors** page, readable and resolvable by a coding agent over MCP, and — once the
build's source map is uploaded — readable as the app's own `.ts` file and line. Reports are
stored in their own `errors` table and never in `events`, so analytics never sees them.

On the web, call `duckpanel.captureError(error)` to report a caught exception.
The SDK captures uncaught errors and unhandled rejections by default. Set
`beforeSend` in your initial options to edit a report or return `null` to
drop it. Console warnings and errors stay out of the trail unless you enable
`captureConsole`. Keep the upload token in your build environment.

The [Expo and React Native SDK](packages/react-native/README.md) includes a Metro wrapper,
an Expo config plugin and the `duckpanel-upload-sourcemaps` command. The web SDK's
[Vite plugin](packages/web/README.md#vite-source-maps) gives a build one debug ID and one map per chunk. To upload maps
without an SDK, install the [CLI](packages/cli/README.md) with `npm i duckpanel --save-dev`.

What the SDK's setup produces, end to end: a `preview` build's crash → one report → one issue →
`culprit: "syncInbox (src/sync.ts:41)"` instead of `index.android.bundle:1:204117`; a
minified Vite chunk that throws → one issue whose culprit is `boom (src/lazy.ts:9)`.

## Development

To check all packages, run `./scripts/check.sh`.
Before merging changes to the Electron build entry, also run `./scripts/electron-packaging-check.sh`, a separate check outside `check.sh` that packages a small Electron app with electron-builder and Electron Forge to test the release hooks.

To try the [opt-out demo](packages/web/demo/opt-out.html) with the local stack running, run
these commands from the repo root in the same shell.

```sh
cd packages/web && npm ci && npm run build
python3 -m http.server 8077
```

Open https://localhost once to accept the local certificate, then open
[the demo](http://localhost:8077/demo/opt-out.html). Enter your project's ingest key and
press **Start**. **Track an event** sends a `demo_click`. After **Opt out**, tracking and
flushing leave the request count unchanged. Reload to see **Tracking: off**, then **Opt in**
and track again to see the count rise.
