# @duckpanel/angular

The official Angular SDK for [duckpanel](https://duckpanel.io), simple and affordable product analytics.

## Install

Requires Angular 19+.

```sh
npm i @duckpanel/angular @duckpanel/web
```

With just the project key, the SDK sends events to `https://ingest.duckpanel.io`.

## Set up the provider

Pass the web SDK's `InitOptions` unchanged to `provideDuckpanel(options)`.
Replace the key with your own.

```ts
import { bootstrapApplication } from '@angular/platform-browser';
import { provideDuckpanel } from '@duckpanel/angular';
import { AppComponent } from './app/app.component';

const options = { key: 'YOUR_KEY' };
bootstrapApplication(AppComponent, {
  providers: [provideDuckpanel(options)],
});
```

The initializer starts the SDK once per browser page. Later apps share the
client. If top-level settings change, the initializer warns once and keeps
the first settings.

## Track a click

Use `inject(DUCKPANEL)` in a component or service field initializer.

```ts
import { Component, inject } from '@angular/core';
import { DUCKPANEL } from '@duckpanel/angular';

@Component({
  selector: 'app-save-button',
  template: `<button (click)="client.track('save_clicked')">Save</button>`,
})
export class SaveButton {
  readonly client = inject(DUCKPANEL);
}
```

## Component errors

The provider registers an `ErrorHandler` that calls `captureError(error)` and
then passes the original error to Angular's default handler for console logging,
even if reporting fails. For errors you catch, call `this.client.captureError(error)`.

## Angular SSR

You can share the provider configuration between browser and server.
The initializer checks Angular's platform and skips initialization on the
server, even when a DOM is available. Before startup, `inject(DUCKPANEL)`
returns the web SDK's module functions. Early tracking calls warn and do nothing.

## Tests

The package uses Angular 21's official `TestBed` with Vitest and jsdom.
The tests run without `@analogjs/vitest-angular` or `zone.js`.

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
