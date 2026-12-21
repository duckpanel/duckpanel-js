import { render } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { init } from '@duckpanel/web';
import { DuckpanelProvider } from '../src';

vi.mock('@duckpanel/web', async (load) => ({ ...await load<typeof import('@duckpanel/web')>(), init: vi.fn() }));

it('initializes the web SDK with the project key', () => {
  const options = { key: 'test-key', endpoint: 'http://localhost/ingest' };
  render(<DuckpanelProvider options={options} />);
  expect(init).toHaveBeenCalledTimes(1);
  expect(vi.mocked(init).mock.calls[0]?.[0]).toBe(options);
});
