# @duckpanel/node

The official Node.js SDK for [duckpanel](https://duckpanel.io), simple and affordable product analytics.

```sh
npm i @duckpanel/node @duckpanel/server
```

With just the project key, the SDK sends events to `https://ingest.duckpanel.io`.

```js
import { ServerClient } from '@duckpanel/node'

const client = new ServerClient('PROJECT_KEY')
```

This package re-exports every value and type from [@duckpanel/server](https://www.npmjs.com/package/@duckpanel/server). Both imports use the same client class. See the server guide for request contexts and shutdown.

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
