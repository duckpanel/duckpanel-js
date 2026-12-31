# @duckpanel/web

The official browser SDK for [duckpanel](https://duckpanel.io), simple and affordable product analytics.

Browser SDK for duckpanel contract 1.3.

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

## Accounts

Call `duckpanel.group('company', 'acme', { tier: 'pro' })` to remember an account and update its properties. With `group(type, id, properties?)`, omitting properties or passing `{}` only remembers the ID. Nonempty properties queue a `$group_set` with the updated `$groups` map. A refused update leaves saved accounts unchanged.

Use up to five account types matching `^[a-z0-9_]{1,40}$`. Each ID must be a nonempty string of at most 255 Unicode characters. Invalid `group` calls warn and send nothing. Pass `null` or `undefined` as the ID to forget a type silently. Accounts persist across sessions until replaced, removed or cleared by `reset()`. Opt-out keeps saved accounts and ignores new `group` calls.

## Event context

Tracked events, identity and profile updates, account updates and errors carry `$groups` and the current `$screen_name` when available. Use `screen(name)` to set the screen. Performance and frustration events omit `$groups`. Error capture has no separate groups option.

The first event queued in a session gets `$session_start: true`. Summary events are exempt. SDK fields count toward the size and 255-property limits. A rejected event leaves the marker for the next eligible event.

Only that first event includes `$referrer_host` when the referring hostname differs (lowercase, ignoring ports). The SDK copies nonempty `utm_source`, `utm_medium`, `utm_campaign`, `utm_term` and `utm_content` query values into the corresponding `$utm_*` fields, each limited to 100 Unicode characters. It reads the page again when a new session starts after 30 minutes of inactivity.

The SDK warns and drops app-supplied event properties named `$session_start`, `$groups`, `$referrer_host`, `$utm_source`, `$utm_medium`, `$utm_campaign`, `$utm_term` or `$utm_content`. It refuses `track("$group_set")` and `track("$frustration")`.

## Releases and environments

The `release` option takes precedence over `globalThis.__DUCKPANEL_RELEASE__` set before initialisation. Every event, including `$timing` and `$group_set`, carries `$release` and `$update_id` when known.

Set `environment` to any nonempty string, such as `staging`. The default is `development` on localhost and 127.0.0.1 and `production` otherwise. Production events omit `$environment`, though error reports retain the environment. The SDK warns and shortens release and environment values over 1 KiB of UTF-8.

## Frustration events

Automatic detection is on by default. Set `frustration: false` at initialisation to disable it. Opt-out stops detection and clears pending clicks. Performance sampling has no effect. The SDK limits `$frustration` to 10 events per session and one per `$target` every five seconds.

Three or more clicks within 30 pixels of the first and at most one second apart produce one `rage_click`. An eligible control that shows no response (such as a DOM change, navigation, request, focus change, scroll or selection change) can produce a `dead_click` instead. Links with an href, form inputs, labels, canvases and iframes are exempt from dead clicks.

Add `data-dp-no-frustration` to exclude an element and its descendants. The SDK skips text fields, editable content, modified clicks, multi-touch and clicks inside a selection.

The structural `$target` can look like `button[role=button]#pay[data-dp-name=checkout]`. The role must contain only lowercase letters. The optional `id`, `data-dp-name` and fallback `data-testid` must each match `^[A-Za-z][A-Za-z_-]{0,39}$`. Targets are limited to 120 characters and never include text, CSS classes, hrefs or input values.

## Screens

Call `duckpanel.screen('Checkout')` to add a screen breadcrumb and include the current
screen on error reports. Names passed to `screen()` are sent as given, so keep IDs out
of them. Browser navigation automatically replaces ID-like path segments with `*`.

The SDK shortens file paths in stack frames but sends the error message as your app wrote it, so edit `report.$error_message` in `beforeSend` to remove personal data from the message.

## Logs on error reports

When you enable logs, your app's console text can leave the device as written, including personal data. The server makes a best-effort attempt to remove secrets. Use `beforeAttachment` to edit `lines` or drop the log by returning `false`. Return `true` synchronously to keep it.

Both switches are off by default. Set `attachLogs: true` in `init` and enable **Accept device logs** in the project. Logs accompany unhandled exceptions by default. Set `attachOn: 'all'` to include handled exceptions too.

The SDK wraps the page's `console.log`, `info`, `warn`, `error` and `debug`, including SDK warnings. It skips `table`, `dir`, `trace`, `group` and device logs. DevTools may show the SDK wrapper as the source line. You can add the SDK file to the DevTools ignore list.

Each call produces one line with an ISO timestamp, level and space-separated string values. Newlines become literal `\n`. The SDK keeps the last 500 lines in memory, up to 2,048 UTF-8 bytes each, and drops the oldest lines to fit 256 KiB before compression. Reset and opt-out clear the log.

## Screenshots

A browser page cannot take screenshots. Setting `attachScreenshot: true` warns once and attaches no screenshot.

## Performance

### What each kind needs

React, Vue, Angular and Svelte get all supported measurements through `init`.
The [plain script tag](#plain-tag) uses the defaults. To customise them, pass
`performance` to `init` in the [paste-in snippet](#paste-in-snippet).

| Kind | Web support | What it needs |
| --- | --- | --- |
| Screen load | Yes | A visible page, a manual or automatic `screen()` call and `requestAnimationFrame`. |
| Web vitals | Yes | Browser performance entries for each metric. |
| Network | Yes | HTTP or HTTPS requests through `fetch` or `XMLHttpRequest`. |
| Hangs | Duration only | Long Tasks API support (Chromium only). |
| App start | N/A | On the web, TTFB, FCP and LCP measure page startup. |
| Frame stats | Cannot measure | Browsers lack consistent frame timings across engines. INP measures responsiveness. |

### Automatic measurements

On visible pages, `$screen_load` measures the time from `screen()` to just after the next
paint. Browser history changes trigger this automatically when the normalized route changes.
Set `performance: { screenLoad: false }` to disable screen load measurements.

The SDK sends one `$web_vitals` event per page load when the page first becomes hidden
or fires `pagehide`. It omits unavailable metrics and sends nothing if none are available.
`$page` is the path when the first value arrives, usually the landing page. ID-like
segments become `*`. If the location is unavailable, the path defaults to `/`.
Pages opened from disk (`file:`) are now named by file name (`/index.html`), where 0.1.0 sent the full path.

- **FCP** measures time to first contentful paint.
- **LCP** measures time to largest contentful paint.
- **TTFB** measures time to first byte of the navigation response.
- **CLS** measures cumulative layout shift in the highest-scoring window, excluding
  shifts after recent input. The SDK reports thousandths of a point.
- **INP** (interaction to next paint) records the worst interaction seen. This matches
  the usual calculation below 50 interactions. The SDK keeps the slowest interaction
  instead of excluding one per 50, so visits with 50 or more interactions can report
  a higher value.

All timings are in milliseconds. Web vitals ignore `performanceSampleRate`.
Set `performance: { webVitals: false }` to disable them.

Chromium browsers report a `$hang` when a long task blocks the main thread for at least
500 ms. Set `hangThresholdMs` to change the threshold (minimum 250 ms) or
`performance: { hangs: false }` to disable it. The SDK reports at most one hang every
10 seconds, regardless of sampling. Safari and Firefox send no hangs. Long tasks provide
no stack trace, so the web SDK sends no error report for a hang.

By default the SDK groups fetch and XMLHttpRequest calls by endpoint and HTTP method
in one-minute `$network_stats` summaries. Fetch timing ends when the promise settles.
XHR timing ends at `loadend`. Server errors (5xx) and calls without an answer count
as failures. The SDK's own calls are never counted. Measurement never reads bodies or headers.

Set individual switches in `performance` to `false` to disable a measurement, for example
`performance: { network: false }`. The `performanceSampleRate` option selects a fraction
of installations from 0 to 1 (default 1) for network and screen load measurements.

Endpoint names keep the host and path, replace ID-like segments with `*`, and omit
credentials, queries and fragments. For example, `https://example.org/api/orders/42?view=full`
becomes `example.org/api/orders/*`. To customise grouping, pass
`networkName(url, method, name)` to `init`. It receives the absolute URL, uppercase method
and default name. Return a non-empty name without sensitive data, or `null` to omit the call.

## Custom timings

Start a timer with `time(name)`. Call `timeEnd(name, props?)` to send a `$timing` event
with the elapsed milliseconds and any extra properties. Property names starting with
`$` are reserved. Starting the same timer again restarts it.

```js
duckpanel.time('checkout')
await checkout()
duckpanel.timeEnd('checkout', { cart: 3 })
```

## Script tag

Copy `node_modules/@duckpanel/web/dist/duckpanel.min.js` to your site's public directory so it loads at `/duckpanel.min.js`. Choose one of the following examples.

### Plain tag

Set the key on the tag to start the SDK automatically.
Use `push` for calls that might run before the file loads.

```html
<script async src="/duckpanel.min.js"
        data-key="PROJECT_KEY"
        data-app-version="1.4.0"></script>
<script>
  window.duckpanel = window.duckpanel || [];
  duckpanel.push(['track', 'signup', { plan: 'pro' }]);
</script>
```

Set `data-release` to override the `globalThis.__DUCKPANEL_RELEASE__` stamp. With the snippet, pass `release` to `init` instead.

Only `data-key` is required. Omit `data-endpoint` to use `https://ingest.duckpanel.io`.
Optional settings include `data-app-version`, `data-environment` (any nonempty string), `data-release`, `data-opt-out-by-default` (`"true"` opts
out until the user makes a choice) and `data-ttl-days` (a default event
lifetime of 1 to 3650 whole days).

### Paste-in snippet

For other settings or to call methods directly from the start, paste this
into `<head>`. Call `init` before tracking. The [readable loader](snippet/snippet.html)
shows how the snippet loads the same file asynchronously.

```html
<script>(function(n){const e=window.duckpanel=window.duckpanel||[];if(!Array.isArray(e))return;const s=["init","track","time","timeEnd","screen","identify","group","register","setUserProperties","setUserPropertiesOnce","incrementUserProperty","captureError","reset","flush","optIn","optOut"];for(const t of s)e[t]=function(...c){e.push([t,...c])};const r=document.createElement("script");r.async=!0,r.src=n,document.head.appendChild(r)})("/duckpanel.min.js");</script>
<script>
  duckpanel.init({ key: 'PROJECT_KEY' });
  duckpanel.track('signup', { plan: 'pro' });
</script>
```

### Before and after loading

Both installs queue early calls and replay them in order. Tag settings take
effect first, so a second `init` warns and keeps the original settings.
A failed or unknown call warns and replay continues.

After loading, `window.duckpanel` exposes the full API and `push` runs calls
immediately. Wait until the SDK loads to await the promise returned by
`flush()` or read `hasOptedOut()`. The snippet queues `flush()` without
returning a promise. Only the loaded SDK provides `hasOptedOut()`, which
cannot be queued. Loading the file twice warns once and skips the second load.

### CDN after the first release

After the first release, you can replace `/duckpanel.min.js` in either
example with `https://cdn.jsdelivr.net/npm/@duckpanel/web@<version>/dist/duckpanel.min.js`.
Replace `<version>` with a published version.

## Vite source maps

Import `{ duckpanel }` from `@duckpanel/web/vite` and add `duckpanel()` to your Vite
`plugins` array. The plugin sets `build.sourcemap` to `'hidden'` and stamps a debug id
into the entry chunk. It runs for every `vite build` mode, including `--mode development`
and custom modes. It never runs on the dev server (`vite` or `vite serve`).

Use `duckpanel({ release: "1.2.3" })` or set `DUCKPANEL_RELEASE` to stamp
`globalThis.__DUCKPANEL_RELEASE__` even without an upload token. The option wins.
Release names must be 1 to 200 characters long.

If you omit both, set `DUCKPANEL_UPLOAD_TOKEN` at build time to let the plugin work out
the release. It uses the version in `package.json` plus the first seven characters of the
commit hash, for example `1.2.3+abc1234`. Without a version it uses the first 12 characters
of the hash. Without a commit it skips the automatic release. With automatic releases,
each new commit changes the release and debug id, so the maps upload again.

The plugin keeps the maps in `dist-maps` by default. Its `web-build.json` records
`debugId` and a `files` list pairing each chunk's `file` with its `map`. When it stamps a
release it adds `release` and any available `commit`, `branch` and `repository`. It checks
Git only if the project folder is tracked at HEAD, then checks CI for missing values.

After the build, set `DUCKPANEL_UPLOAD_TOKEN` and run
`npx duckpanel-upload-sourcemaps --build dist-maps`. With the duckpanel CLI installed,
`npx duckpanel sourcemaps upload --build dist-maps` does the same thing. Before it uploads
the maps it registers the build's release: the one the plugin stamped, or the one you give
with `--release` or `DUCKPANEL_RELEASE`. For self-hosting, set `DUCKPANEL_URL`.

With an upload token set and the project tracked by Git, registering HEAD also sends the
commits since the last registered release on the branch. The list includes commit IDs,
author names and email addresses, times, messages (up to 4,000 characters each) and changed
file names. It never includes file contents or diffs. The server keeps only a hash of each
email address. Set `DUCKPANEL_UPLOAD_COMMITS=false` to skip the list. A failure to send
the list never fails the build.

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
