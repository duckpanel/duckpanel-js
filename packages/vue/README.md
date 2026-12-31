# @duckpanel/vue

The official Vue SDK for [duckpanel](https://duckpanel.io), simple and affordable product analytics.

## Install

Requires Vue 3.4+.

```sh
npm i @duckpanel/vue @duckpanel/web
```

With just the project key, the SDK sends events to `https://ingest.duckpanel.io`.

## Install the plugin

Pass the web SDK's `InitOptions` unchanged. Replace the key with your own.

```ts
import { createApp } from 'vue';
import { duckpanel } from '@duckpanel/vue';
import App from './App.vue';

const app = createApp(App);
const options = { key: 'YOUR_KEY' };
app.use(duckpanel, options);
app.mount('#app');
```

The plugin initializes the web SDK once per browser page. Other Vue apps on the
page share the client. If their top-level settings differ, the plugin warns once
and keeps the first settings.

## Track a click

```vue
<script setup>
import { useDuckpanel } from '@duckpanel/vue';

const client = useDuckpanel();
</script>

<template>
  <button @click="client.track('save_clicked')">Save</button>
</template>
```

Without an injected client, `useDuckpanel()` falls back to the web SDK's module
functions. Before initialization, tracking warns and does nothing.

## Component errors

Set your own `app.config.errorHandler` before installing the plugin. The plugin
calls `captureError(error, { info, component })` with Vue's error details and the
component name when available. It then calls the previous handler with Vue's
original arguments, even if reporting fails. Without a previous handler it
rethrows the original error.

## SSR and Nuxt

On the server the plugin skips initialization and leaves the error handler
alone. In Nuxt, install it in a client plugin such as `plugins/duckpanel.client.ts`.

```ts
import { duckpanel } from '@duckpanel/vue';

export default defineNuxtPlugin(({ vueApp }) => {
  vueApp.use(duckpanel, { key: 'YOUR_KEY' });
});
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
