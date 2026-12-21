import '@angular/compiler';
import { Component, inject, PLATFORM_ID, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { BrowserTestingModule, platformBrowserTesting } from '@angular/platform-browser/testing';
import { afterEach, expect, it, vi } from 'vitest';
import * as web from '@duckpanel/web';

const options = { key: 'test', endpoint: 'http://localhost/ingest' };
const client = { track: vi.fn(), captureError: vi.fn() };
vi.mock('@duckpanel/web', () => ({ init: vi.fn(() => client), track: vi.fn(), name: undefined, ngOnDestroy: undefined }));

TestBed.initTestEnvironment(BrowserTestingModule, platformBrowserTesting());
afterEach(() => {
  TestBed.resetTestingModule();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.resetModules();
});

async function setup(platform = 'browser', settings = options) {
  const { provideDuckpanel, DUCKPANEL } = await import('../src');
  TestBed.configureTestingModule({
    rethrowApplicationErrors: false,
    providers: [
      provideZonelessChangeDetection(),
      { provide: PLATFORM_ID, useValue: platform },
      provideDuckpanel(settings),
    ],
  });
  return TestBed.runInInjectionContext(() => inject(DUCKPANEL));
}

it('initializes once across browser apps without Zone and warns once on changes', async () => {
  expect('Zone' in globalThis).toBe(false);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  for (const key of ['test', 'test', 'other', 'third']) {
    await setup('browser', { ...options, key });
    if (key === 'test') expect(warn).not.toHaveBeenCalled();
    TestBed.resetTestingModule();
  }
  expect(web.init).toHaveBeenCalledExactlyOnceWith(options);
  expect(warn).toHaveBeenCalledTimes(1);
});

it('skips initialization on the server even with a DOM', async () => {
  (await setup('server')).track('render');
  expect(web.init).not.toHaveBeenCalled();
  expect(web.track).toHaveBeenCalledWith('render');
});

it('tracks through the injected client', async () => {
  (await setup()).track('checkout');
  expect(client.track).toHaveBeenCalledWith('checkout');
});

it.each([false, true])('preserves component errors when reporting fails: %s', async fails => {
  const error = new Error('click');
  class App {
    fail() { throw error; }
  }
  Component({ template: '<button (click)="fail()">Click</button>' })(App);
  await setup();
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  if (fails) client.captureError.mockImplementationOnce(() => { throw new Error('report'); });
  const fixture = TestBed.createComponent(App);
  fixture.detectChanges();
  fixture.nativeElement.querySelector('button').click();
  expect(client.captureError).toHaveBeenCalledExactlyOnceWith(error);
  expect(log).toHaveBeenCalledExactlyOnceWith('ERROR', error);
});
