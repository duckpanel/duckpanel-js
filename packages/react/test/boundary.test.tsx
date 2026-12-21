import { StrictMode } from 'react';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as web from '@duckpanel/web';
import { DuckpanelErrorBoundary, DuckpanelProvider } from '../src';

vi.mock('@duckpanel/web', async load => ({
  ...await load<typeof import('@duckpanel/web')>(),
  captureError: vi.fn(),
  init: () => ({ captureError: capture }),
}));

const capture = vi.fn();
const failure = new Error('child failed');
function Broken(): never {
  throw failure;
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it('reports once with the component stack under StrictMode', () => {
  const tree = (broken: boolean) => (
    <StrictMode>
      <DuckpanelProvider options={{ key: 'test', endpoint: 'http://localhost/ingest' }}>
        <DuckpanelErrorBoundary fallback={<p>Something went wrong</p>}>
          {broken && <Broken />}
        </DuckpanelErrorBoundary>
      </DuckpanelProvider>
    </StrictMode>
  );
  const view = render(tree(false));
  view.rerender(tree(true));
  expect(view.getByText('Something went wrong')).toBeTruthy();
  expect(capture).toHaveBeenCalledTimes(1);
  expect(capture).toHaveBeenCalledWith(failure, { componentStack: expect.stringContaining('Broken') });
  expect(web.captureError).not.toHaveBeenCalled();
});

it('lets the function fallback retry the children', () => {
  let ready = false;
  function Child() {
    if (!ready) throw failure;
    return <p>Recovered</p>;
  }
  const view = render(
    <DuckpanelErrorBoundary fallback={(error, reset) => <button onClick={reset}>{error.message}</button>}>
      <Child />
    </DuckpanelErrorBoundary>
  );
  ready = true;
  fireEvent.click(view.getByRole('button', { name: failure.message }));
  expect(view.getByText('Recovered')).toBeTruthy();
});

it('uses module capture outside a provider', () => {
  const view = render(<DuckpanelErrorBoundary fallback="Unavailable"><Broken /></DuckpanelErrorBoundary>);
  expect(view.getByText('Unavailable')).toBeTruthy();
  expect(web.captureError).toHaveBeenCalledTimes(1);
  expect(web.captureError).toHaveBeenCalledWith(failure, { componentStack: expect.any(String) });
});

it('propagates a failing fallback without capturing it again', () => {
  const fallbackFailure = new Error('fallback failed');
  expect(() => render(
    <DuckpanelErrorBoundary fallback={() => { throw fallbackFailure; }}>
      <Broken />
    </DuckpanelErrorBoundary>
  )).toThrow(fallbackFailure);
  expect(web.captureError).not.toHaveBeenCalledWith(fallbackFailure, expect.anything());
});
