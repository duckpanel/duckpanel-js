import { expect, it, vi } from 'vitest';
import { View } from 'react-native';
import { DuckpanelNoFrustration, DuckpanelMask, DuckpanelNoCapture, DuckpanelUnmask } from '../src/index';

it.each([
  ['duckpanel-no-frustration', DuckpanelNoFrustration],
  ['duckpanel-no-capture', DuckpanelNoCapture],
  ['duckpanel-mask', DuckpanelMask],
  ['duckpanel-unmask', DuckpanelUnmask],
] as const)('renders one View with the reserved nativeID %s', (nativeID, Marker) => {
  const ref = vi.fn();
  const props = { nativeID: 'other', children: 'child', style: { width: 42 }, onLayout: vi.fn() };
  const element = (Marker as unknown as { render(props: object, ref: unknown): unknown }).render(props, ref);
  expect(element).toEqual({ type: View, props: { ...props, nativeID, ref } });
  expect(ref).not.toHaveBeenCalled();
});
