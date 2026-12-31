# @duckpanel/server

The official server-side JavaScript SDK for [duckpanel](https://duckpanel.io), simple and affordable product analytics.

Track events and report errors from Node, Deno, Bun and Cloudflare Workers. Create one client per process or Worker isolate. Set `DUCKPANEL_KEY` to your project key.

## Install

```sh
npm i @duckpanel/server
```

For Bun, use `bun add @duckpanel/server`. With just the project key, the SDK sends events to `https://ingest.duckpanel.io`.

Set `release` when you initialise the client, for example `client.init(projectKey, { release: '1.2.3' })`. In your deploy script, set `DUCKPANEL_UPLOAD_TOKEN` and run `npx duckpanel releases new 1.2.3` to register the same release.

## Node

```js
import { createServer } from 'node:http'
import { ServerClient } from '@duckpanel/server'

const client = new ServerClient(process.env.DUCKPANEL_KEY)
createServer((req, res) => {
  client.track('health-probe', 'Health checked', { method: req.method })
  res.end('OK')
}).listen(0)
```

## Deno

Run with network and environment access (`deno run --allow-net --allow-env app.ts`).

```ts
import { ServerClient } from 'npm:@duckpanel/server'

const client = new ServerClient(Deno.env.get('DUCKPANEL_KEY')!)
Deno.serve({ port: 0 }, req => {
  client.track('health-probe', 'Health checked', { method: req.method })
  return new Response('OK')
})
```

## Bun

```js
import { ServerClient } from '@duckpanel/server'

const client = new ServerClient(Bun.env.DUCKPANEL_KEY)
Bun.serve({
  port: 0,
  fetch(req) {
    client.track('health-probe', 'Health checked', { method: req.method })
    return new Response('OK')
  }
})
```

## Cloudflare Workers

Keep one client at module scope per isolate. Initialize it on the first request using the Worker bindings.

```js
import { ServerClient } from '@duckpanel/server'

let client
export default {
  fetch(req, env, ctx) {
    client ??= new ServerClient(env.DUCKPANEL_KEY)
    try {
      client.track('health-probe', 'Health checked', { method: req.method })
      return new Response('OK')
    } finally {
      ctx.waitUntil(client.flush())
    }
  }
}
```

Delivery is reliable only through `ctx.waitUntil(client.flush())` at the end of each request. The shorthand `client.waitUntil(ctx)` does the same thing without delaying the response. Workers install no global hooks. Timers between requests are not guaranteed on Workers. The workerd conformance run uses Miniflare, whose isolate stays alive between requests.

## Request context and errors

Replace the sample probe ID with the ID of the actor making the request. Pass a nonempty string first to `track`, `setUserProperties`, `setOnce` and `increment`, or bind it once per request. Concurrent handles keep their IDs and properties separate. Event properties override context properties.

```js
const request = client.context(userId, { route: '/checkout' })
request.track('Checkout started', { items: 2 })
request.increment('checkouts')
```

For `captureError(error, { distinctId, context })`, the report's `distinct_id` comes from an explicit valid `distinctId` on the call, then the context handle's ID, then the fixed literal `$server`. For example, `request.captureError(error)` uses `userId` and `client.captureError(error)` uses `$server`. An explicitly empty or non-string ID warns and drops the report, even on a handle. The optional `context` object adds details to the report.

## Accounts

The server remembers no accounts. Pass `{ groups }` to each `track` call that needs `$groups`. Use `client.group(distinctId, type, id, properties)` to update an account. A context handle supplies the distinct ID for both methods.

```js
client.group(userId, 'company', 'acme', { tier: 'pro' })
client.track(userId, 'Order placed', {}, { groups: { company: 'acme' } })

// Alternatively, use the request handle above.
request.group('company', 'acme', { tier: 'pro' })
request.track('Order placed', {}, { groups: { company: 'acme' } })
```

Use up to five account types matching `^[a-z0-9_]{1,40}$`. Each ID must be a nonempty string of at most 255 Unicode characters. Invalid `group` calls warn and send nothing. Invalid `groups` options warn and the event goes through without the map. Error capture has no `groups` option.

Without properties or with `{}`, `group` sends nothing. Otherwise it queues `$group_set` with default, context and release properties, without `$groups`.

The SDK warns and drops app-supplied event properties named `$session_start`, `$groups`, `$referrer_host`, `$utm_source`, `$utm_medium`, `$utm_campaign`, `$utm_term` or `$utm_content`. The SDK refuses `$group_set` as a custom event.

## Releases and environments

The `release` option takes precedence over `globalThis.__DUCKPANEL_RELEASE__` set before initialisation. Set `updateId` to identify an update. Every event, including `$timing` and `$group_set`, carries `$release` and `$update_id` when known.

Set `environment` to any nonempty string, such as `staging`. The default is `production`. Production events omit `$environment`, though error reports retain the environment. The SDK warns and shortens release and environment values over 1 KiB of UTF-8.

## Timings

Start a timer with `client.time(name, distinctId)`. On a request handle, `request.time(name)` uses the bound ID.

```js
const timer = client.time('import', userId)
const rows = await importRows()
timer.end({ rows })
```

`timer.end(props?)` sends a `$timing` event with `$name` and `$duration_ms`. The timer uses a monotonic clock and rounds to the nearest whole millisecond. The event includes automatic properties and the properties you pass to `end`. It omits `defaultProps` and context properties.

Use a nonempty string ID and a name of 1–255 characters. Invalid inputs or calls before initialisation or after shutdown warn and return a timer that does nothing. The SDK warns and drops timings over 24 hours or with caller property names starting with `$`. A second `end` warns and sends nothing.

## Shutdown and limits

Use `await client.flush()` to send pending work and keep using the client. At process shutdown, stop accepting requests, finish active work and call `const { undelivered } = await client.shutdown()`. This stops timers and waits up to `shutdownTimeoutMs` (default 5000, range 0–60000). Later calls warn and are ignored. The queue lives in memory, so unsent events cannot survive a restart or isolate eviction.

Node and Bun flush on normal exit and handle SIGTERM and SIGINT when the application has no listener. If your app handles termination, await shutdown in that handler. Deno starts flushing before unload and handles signals when it has permission to re-send them. Set `captureErrors: true` to report uncaught errors and unhandled rejections on these runtimes. Delivery during a fatal crash is best effort. The default export condition installs no runtime hooks.

A server handles many users concurrently. It never remembers a current user, tracks device sessions or collects a shared error trail. There is no `identify`, `reset`, `register`, `optIn` or `optOut`. Check consent in your application before tracking. Use the request handle directly in any framework. No framework middleware is included.

## Conformance

SDK contract v1.3.0, server profile (untagged suite). The suite automatically skips C-SRV-8 on the three process runtimes because they lack the per-request capability.

| Runtime | Passed | Failed | Skipped |
| --- | ---: | ---: | ---: |
| Node | 46 | 0 | 1 |
| Deno | 46 | 0 | 1 |
| Bun | 46 | 0 | 1 |
| workerd | 47 | 0 | 0 |

## Self-hosting

Pass `endpoint` explicitly. The SDK never reads `DUCKPANEL_ENDPOINT` implicitly.
This example assumes your runtime or build tool provides `process.env`.

```js
const client = new ServerClient(process.env.DUCKPANEL_KEY, {
  endpoint: process.env.DUCKPANEL_ENDPOINT
})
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
