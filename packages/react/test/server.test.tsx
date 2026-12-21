// @vitest-environment node
import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import * as web from '@duckpanel/web';
import { DuckpanelProvider, useDuckpanel } from '../src';

it('renders without window or initialization', () => {
  const init = vi.spyOn(web, 'init');
  function Child() {
    useDuckpanel().track('server');
    return <span>ready</span>;
  }
  expect(typeof window).toBe('undefined');
  expect(renderToString(
    <DuckpanelProvider options={{ key: 'test', endpoint: 'http://localhost/ingest' }}><Child /></DuckpanelProvider>
  )).toContain('ready');
  expect(init).not.toHaveBeenCalled();
});
