import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { init, routeName, useDuckpanelScreens } from '../src/index';
import { usePathname } from './mocks/expo-router';
import { runEffect } from './mocks/react';
import { kvStore } from './mocks/expo-sqlite-kv-store';
import { installModules, restoreModules } from './mocks/modules';

const realFetch = globalThis.fetch;

function installFetch(): { url: string; body: string }[] {
  const calls: { url: string; body: string }[] = [];
  globalThis.fetch = (async (input: unknown, options?: { body?: unknown }): Promise<unknown> => {
    calls.push({ url: String(input), body: typeof options?.body === 'string' ? options.body : '' });
    return { ok: true, status: 200 };
  }) as typeof fetch;
  return calls;
}

/** The props of the one `$error` this SDK sent. */
function report(calls: { url: string; body: string }[]) {
  const reports = calls
    .filter((call) => call.url.includes('/v1/batch'))
    .flatMap((call) => JSON.parse(call.body).events as Record<string, unknown>[])
    .filter((event) => event.event === '$error');
  expect(reports).toHaveLength(1);
  return reports[0]!.props as { $screen_name?: string; $trail: Record<string, unknown>[] };
}

beforeEach(() => {
  kvStore.clear();
  vi.stubGlobal('CompressionStream', undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  restoreModules();
  globalThis.fetch = realFetch;
});

it('useDuckpanelScreens is a no-op without expo-router', async () => {
  // Nothing is installed under `expo-router`, as in an app that routes some other way: the
  // lookup must come back empty rather than throw, and no crumb may be added.
  const calls = installFetch();
  const client = init({ key: 'no_router_key', endpoint: 'https://dp.test' });

  useDuckpanelScreens();
  runEffect();
  client.captureError(new Error('boom'));
  await client.flush();
  client.destroy();

  expect(report(calls).$trail.filter((crumb) => crumb.kind === 'screen')).toEqual([]);
});

it('a screen change becomes a crumb when expo-router is there', async () => {
  installModules({ 'expo-router': { usePathname: () => '/orders/77?x=1' } });
  const calls = installFetch();
  const client = init({ key: 'router_key', endpoint: 'https://dp.test' });

  useDuckpanelScreens();
  runEffect();
  client.captureError(new Error('boom'));
  await client.flush();
  client.destroy();

  const props = report(calls);
  expect(props.$screen_name).toBe('/orders/*');
  expect(routeName('/orders/77?x=1')).toBe('/orders/*');
  const screens = props.$trail.filter((crumb) => crumb.kind === 'screen');
  expect(screens).toHaveLength(1);
  expect(screens[0]!.message).toBe('/orders/*');
});

it('a reset clears the screen crumbs', async () => {
  // A logout: the next report must not carry the screens the previous user was on. The web
  // client resets its own trail, and the capture's second trail has to go with it.
  installModules({ 'expo-router': { usePathname } });
  const calls = installFetch();
  const client = init({ key: 'reset_key', endpoint: 'https://dp.test' });

  useDuckpanelScreens();
  runEffect();
  client.reset();
  client.captureError(new Error('boom'));
  await client.flush();
  client.destroy();

  const trail = report(calls).$trail;
  expect(trail.filter((crumb) => crumb.kind === 'screen')).toEqual([]);
  // Nothing at all from before the reset, so no crumb's `t` can predate it either.
  expect(trail).toEqual([]);
});

it('an empty pathname is a screen like any other', async () => {
  // `''` is a route the app really is on; only a missing pathname means "no router".
  installModules({ 'expo-router': { usePathname: () => '' } });
  const calls = installFetch();
  const client = init({ key: 'empty_path_key', endpoint: 'https://dp.test' });

  useDuckpanelScreens();
  runEffect();
  client.captureError(new Error('boom'));
  await client.flush();
  client.destroy();

  const screens = report(calls).$trail.filter((crumb) => crumb.kind === 'screen');
  expect(screens).toHaveLength(1);
  expect(screens[0]!.message).toBe('/');
});

it('ignores navigation before init and after destroy', () => {
  installModules({ 'expo-router': { usePathname } });
  useDuckpanelScreens();
  runEffect();

  const client = init({ key: 'inactive_key', endpoint: 'https://dp.test' });
  const screen = vi.spyOn(client, 'screen');
  client.destroy();
  useDuckpanelScreens();
  runEffect();
  expect(screen).not.toHaveBeenCalled();
});
