// @vitest-environment node
import { render } from 'svelte/server';
import { expect, it, vi } from 'vitest';
import * as web from '@duckpanel/web';
import App from './App.svelte';

vi.mock('@duckpanel/web', { spy: true });

it('renders without window or initialization', () => {
  expect(render(App).body).toContain('<p>function</p>');
  expect(web.init).not.toHaveBeenCalled();
});
