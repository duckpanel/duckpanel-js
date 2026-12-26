import { createElement, forwardRef } from 'react';
import { View, type ViewProps } from 'react-native';

function marker(nativeID: string) {
  return forwardRef<View, ViewProps>((props, ref) =>
    createElement(View, { ...props, ref, nativeID }));
}

export const DuckpanelNoCapture = marker('duckpanel-no-capture');
export const DuckpanelNoFrustration = marker('duckpanel-no-frustration');
export const DuckpanelMask = marker('duckpanel-mask');
export const DuckpanelUnmask = marker('duckpanel-unmask');
