import { mount } from '@vue/test-utils';
import { createApp } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import * as web from '@duckpanel/web';

const options = { key: 'test', endpoint: 'http://localhost/ingest' };
const client = { track: vi.fn(), captureError: vi.fn() };
vi.mock('@duckpanel/web', () => ({ init: vi.fn(() => client), track: vi.fn() }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.resetModules();
});

it('starts once per page and warns once about changed settings', async () => {
  const { duckpanel } = await import('../src');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  createApp({}).use(duckpanel, options);
  createApp({}).use(duckpanel, { ...options });
  expect(warn).not.toHaveBeenCalled();
  createApp({}).use(duckpanel, { ...options, key: 'changed' });
  createApp({}).use(duckpanel, { ...options, key: 'again' });
  expect(warn).toHaveBeenCalledTimes(1);
  expect(web.init).toHaveBeenCalledTimes(1);
  expect(vi.mocked(web.init).mock.calls[0]?.[0]).toBe(options);
});

it('warns once on duplicate installation on the same app', async () => {
  const { duckpanel } = await import('../src');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  createApp({}).use(duckpanel, options).use(duckpanel, options);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(web.init).toHaveBeenCalledTimes(1);
});

it('tracks through web before installation and the injected client afterwards', async () => {
  const { duckpanel, useDuckpanel } = await import('../src');
  useDuckpanel().track('before');
  expect(web.track).toHaveBeenCalledWith('before');
  mount({ setup() {
    useDuckpanel().track('after');
    return () => null;
  } }, { global: { plugins: [[duckpanel, options]] } }).unmount();
  expect(client.track).toHaveBeenCalledWith('after');
});

it('reports a component error once and preserves the app handler', async () => {
  const { duckpanel } = await import('../src');
  const previous = vi.fn();
  const error = new Error('broken');
  const app = createApp({ name: 'Cart', render() { throw error; } });
  app.config.errorHandler = previous;
  app.use(duckpanel, options).mount(document.createElement('div'));
  expect(client.captureError).toHaveBeenCalledExactlyOnceWith(error, {
    info: 'render function', component: 'Cart',
  });
  expect(previous).toHaveBeenCalledExactlyOnceWith(error, expect.anything(), 'render function');
  app.unmount();
});

it('rethrows when there is no previous handler', async () => {
  const { duckpanel } = await import('../src');
  const app = createApp({}).use(duckpanel, options);
  const error = new Error('broken');
  expect(() => app.config.errorHandler!(error, null, 'setup')).toThrow(error);
});

it('preserves the original error even if reporting fails', async () => {
  const { duckpanel } = await import('../src');
  const app = createApp({});
  const previous = vi.fn();
  app.config.errorHandler = previous;
  app.use(duckpanel, options);
  client.captureError.mockImplementationOnce(() => { throw new Error('report failed'); });
  const error = new Error('broken');
  app.config.errorHandler!(error, null, 'setup');
  expect(previous).toHaveBeenCalledExactlyOnceWith(error, null, 'setup');
});
