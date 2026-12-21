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
  const { initDuckpanel, getDuckpanel } = await import('../src');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect(initDuckpanel(options)).toBe(client);
  initDuckpanel({ ...options });
  expect(warn).not.toHaveBeenCalled();
  initDuckpanel({ ...options, key: 'changed' });
  initDuckpanel({ ...options, key: 'again' });
  expect(warn).toHaveBeenCalledTimes(1);
  expect(web.init).toHaveBeenCalledExactlyOnceWith(options);
  expect(getDuckpanel()).toBe(client);
});

it('uses safe web operations before init', async () => {
  const { getDuckpanel } = await import('../src');
  getDuckpanel().track('before');
  expect(web.track).toHaveBeenCalledWith('before');
  expect(web.init).not.toHaveBeenCalled();
});

it('reports the original error once and hides its message by default', async () => {
  const { initDuckpanel, handleError } = await import('../src');
  initDuckpanel(options);
  const error = new Error('private detail');
  expect(handleError({ error, status: 500, message: 'Unavailable' })).toEqual({ message: 'Internal Error' });
  expect(client.captureError).toHaveBeenCalledExactlyOnceWith(error);
  expect(client.captureError.mock.calls[0]?.[0].message).toBe('private detail');
});

it('uses the app message even if reporting fails', async () => {
  const { initDuckpanel, handleError } = await import('../src');
  initDuckpanel(options);
  client.captureError.mockImplementationOnce(() => { throw new Error('report failed'); });
  const event = { error: null, status: 503, message: 'Unavailable' };
  const toMessage = vi.fn(() => 'Try again later');
  expect(handleError(event, { toMessage })).toEqual({ message: 'Try again later' });
  expect(toMessage).toHaveBeenCalledExactlyOnceWith(event.error, event);
});
