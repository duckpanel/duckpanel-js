import { StrictMode, useLayoutEffect } from 'react';
import { cleanup, render, renderHook } from '@testing-library/react';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import type { Client } from '@duckpanel/web';

async function setup() {
  vi.resetModules();
  const web = await import('@duckpanel/web');
  const start = web.init;
  const init = vi.spyOn(web, 'init').mockImplementation(options => {
    const instance = start(options);
    vi.spyOn(instance, 'captureError');
    vi.spyOn(instance, 'track');
    return instance;
  });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const options = { key: 'test', endpoint: 'http://localhost/ingest', storage: web.memoryStorage() };
  const client = () => init.mock.results[0]!.value as Client;
  onTestFinished(() => { vi.restoreAllMocks(); });
  onTestFinished(() => { if (init.mock.results.length) client().destroy(); });
  return { ...await import('../src'), init, warn, options, client };
}

afterEach(() => {
  cleanup();
});

it('initializes once under StrictMode without a second-init warning', async () => {
  const { DuckpanelProvider, options, init, warn } = await setup();
  render(<StrictMode><DuckpanelProvider options={options} /></StrictMode>);
  expect(init).toHaveBeenCalledTimes(1);
  expect(warn).not.toHaveBeenCalled();
});

it('captures a first-render crash through the initialized client', async () => {
  const { DuckpanelProvider, DuckpanelErrorBoundary, options, client, init, warn } = await setup();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const failure = new Error('first render');
  function Broken(): never { throw failure; }
  render(
    <StrictMode>
      <DuckpanelProvider options={options}>
        <DuckpanelErrorBoundary fallback="Unavailable"><Broken /></DuckpanelErrorBoundary>
      </DuckpanelProvider>
    </StrictMode>
  );
  expect(init).toHaveBeenCalledTimes(1);
  expect(client().captureError).toHaveBeenCalledTimes(1);
  expect(client().captureError).toHaveBeenCalledWith(failure, { componentStack: expect.stringContaining('Broken') });
  expect(warn).not.toHaveBeenCalled();
});

it('ignores tracking outside a provider before init', async () => {
  const { useDuckpanel, warn } = await setup();
  renderHook(useDuckpanel).result.current.track('early');
  expect(warn.mock.calls).toEqual([['duckpanel: track before init is ignored']]);
});

it('uses the live client by the first layout effect', async () => {
  const { DuckpanelProvider, useDuckpanel, options, warn, client } = await setup();
  const hook = renderHook(() => {
    const current = useDuckpanel();
    useLayoutEffect(() => { current.track('early'); }, []);
    return current;
  }, { wrapper: ({ children }) => <DuckpanelProvider options={options}>{children}</DuckpanelProvider> });
  expect(warn).not.toHaveBeenCalled();
  expect(client().track).toHaveBeenCalledWith('early');
  expect(hook.result.current).toBe(client());
  const track = vi.spyOn(client(), 'track');
  hook.result.current.track('ready');
  expect(track).toHaveBeenCalledWith('ready');
});

it('warns once for changed settings and keeps the original client', async () => {
  const { DuckpanelProvider, options, init, warn } = await setup();
  const view = render(<DuckpanelProvider options={options} />);
  view.rerender(<DuckpanelProvider options={{ ...options }} />);
  expect(warn).not.toHaveBeenCalled();
  view.rerender(<DuckpanelProvider options={{ ...options, key: 'changed' }} />);
  view.rerender(<DuckpanelProvider options={{ ...options, key: 'again' }} />);
  expect(warn.mock.calls).toEqual([
    ["duckpanel: the provider's settings are read once; later changes are ignored"],
  ]);
  expect(init).toHaveBeenCalledTimes(1);
});

it('leaves the client live for other trees and reuses it on remount', async () => {
  const { DuckpanelProvider, useDuckpanel, options, init, client } = await setup();
  const outside = renderHook(useDuckpanel).result.current;
  expect(outside).not.toHaveProperty('init');
  const view = render(<DuckpanelProvider options={options} />);
  const track = vi.spyOn(client(), 'track');
  view.unmount();
  expect(client().isDestroyed).toBe(false);
  outside.track('still live');
  expect(track.mock.calls.at(-1)?.[0]).toBe('still live');
  const fresh = renderHook(useDuckpanel, {
    wrapper: ({ children }) => <DuckpanelProvider options={options}>{children}</DuckpanelProvider>,
  });
  expect(fresh.result.current).toBe(client());
  expect(init).toHaveBeenCalledTimes(1);
});

it('retries after a refused endpoint', async () => {
  const { DuckpanelProvider, options, init } = await setup();
  const view = render(<DuckpanelProvider options={{ ...options, endpoint: 'ftp://x' }} />);
  view.unmount();
  render(<DuckpanelProvider options={options} />);
  expect(init).toHaveBeenCalledTimes(2);
  (init.mock.results[1]!.value as Client).destroy();
});
