// @vitest-environment node
import { createSSRApp } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { expect, it, vi } from 'vitest';
import * as web from '@duckpanel/web';
import { duckpanel, useDuckpanel } from '../src';

vi.mock('@duckpanel/web', { spy: true });

it('renders without window or initialization', async () => {
  const app = createSSRApp({ setup() {
    const client = useDuckpanel();
    return () => typeof client.track;
  } });
  app.use(duckpanel, { key: 'test', endpoint: 'http://localhost/ingest' });
  expect(await renderToString(app)).toBe('function');
  expect(web.init).not.toHaveBeenCalled();
});
