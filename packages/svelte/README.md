# @duckpanel/svelte

The official Svelte SDK for [duckpanel](https://duckpanel.io), simple and affordable product analytics.

## Install

Requires Svelte 5+.

```sh
npm i @duckpanel/svelte @duckpanel/web
```

With just the project key, the SDK sends events to `https://ingest.duckpanel.io`.

## Set up the client

In your browser entry point, pass the web SDK's `InitOptions` unchanged.
Replace the key with your own.

```ts
import { initDuckpanel } from '@duckpanel/svelte';

const client = initDuckpanel({ key: 'YOUR_KEY' });
client.track('app_opened');
```

`initDuckpanel(options)` initializes the SDK once per browser page and returns
the shared client. If later calls change top-level settings, it warns once and
keeps the first settings.

## Track a click

```svelte
<script>
  import { getDuckpanel } from '@duckpanel/svelte';
</script>

<button onclick={() => getDuckpanel().track('save_clicked')}>Save</button>
```

For errors you catch yourself, call `getDuckpanel().captureError(error)`.

## SSR and SvelteKit errors

During server rendering, `initDuckpanel` skips initialization. Both functions
for accessing the client return the web SDK's module functions before startup.
Early tracking calls warn and do nothing.

In SvelteKit, put initialization and the client error hook in `src/hooks.client.ts`.

```ts
import { initDuckpanel, handleError } from '@duckpanel/svelte';

initDuckpanel({ key: 'YOUR_KEY' });
export { handleError };
```

The hook reports the original error to duckpanel and returns
`{ message: 'Internal Error' }` by default, even if reporting fails.

To choose what users see, replace the export above with a wrapper that passes
`toMessage(error, event)`. Only return text that is safe to display.

```ts
import type { HandleClientError } from '@sveltejs/kit';

const appHandleError: HandleClientError = event =>
  handleError(event, {
    toMessage: (_error, event) =>
      event.status === 404 ? 'Page not found' : 'Please try again later',
  });

export { appHandleError as handleError };
```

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
