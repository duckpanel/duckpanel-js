# @duckpanel/react

The official React SDK for [duckpanel](https://duckpanel.io), simple and affordable product analytics.

## Install

Requires React 18+.

```sh
npm i @duckpanel/react @duckpanel/web
```

With just the project key, the SDK sends events to `https://ingest.duckpanel.io`.

## Set up the provider and track a click

Pass the web SDK's `InitOptions` unchanged as `options`. Replace the key with your own.

```tsx
import { DuckpanelProvider, DuckpanelErrorBoundary, useDuckpanel } from '@duckpanel/react';

function SaveButton() {
  const client = useDuckpanel();
  return <button onClick={() => client.track('save_clicked')}>Save</button>;
}

export default function App() {
  return (
    <DuckpanelProvider options={{ key: 'YOUR_KEY' }}>
      <DuckpanelErrorBoundary fallback={<p>Unable to load the form.</p>}>
        <SaveButton />
      </DuckpanelErrorBoundary>
    </DuckpanelProvider>
  );
}
```

The provider calls `init` on the first client render, once per page, even under
React StrictMode or with multiple providers.
Unmounting leaves the shared client running. The first settings stay in effect.
The provider compares options one level deep, so it checks top-level values and
object references only. A change triggers one warning per mount:

> duckpanel: the provider's settings are read once; later changes are ignored

After initialization, `useDuckpanel()` returns the web client inside the provider.
During server rendering, before initialization, or outside a provider, it returns
a safe client that forwards calls like `track` and `identify` to the web SDK's
module-level functions. Before initialization, these calls warn and are ignored
without throwing. Once initialized, the SDK handles subsequent calls.

## Recover from render errors

The boundary accepts a React node as above or a function that receives the error
and a `reset` callback. Calling `reset()` retries rendering the children.

```tsx
<DuckpanelErrorBoundary fallback={(error, reset) => (
  <button onClick={reset}>Try again ({error.name})</button>
)}>
  <SaveButton />
</DuckpanelErrorBoundary>
```

The boundary reports caught errors with the React component stack, including
errors thrown on the very first client render inside the provider. Outside a
provider it uses the web SDK's module-level `captureError`, which requires
an initialized SDK to report the error.

## SSR and Next.js

Importing the package and rendering the provider on the server are safe.
The provider never initializes the SDK on the server.
The package includes `'use client'`, so you can import the provider directly
in a Next.js App Router server layout without a wrapper file.

```tsx
// app/layout.tsx
import { DuckpanelProvider } from '@duckpanel/react';

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <DuckpanelProvider options={{ key: 'YOUR_KEY' }}>
          {children}
        </DuckpanelProvider>
      </body>
    </html>
  );
}
```

Pass serializable options from the server layout. Use `useDuckpanel()` in client components.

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
