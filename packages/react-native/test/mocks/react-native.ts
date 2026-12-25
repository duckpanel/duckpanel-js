/** The stand-in for `react-native`: only what the SDK reads, and a mid-range Android. */
export const Platform = { OS: 'android', Version: 34 };

type Listener = (state: string) => void;
export const listeners = new Set<Listener>();
export const AppState = {
  currentState: 'active',
  addEventListener(_event: 'change', listener: Listener) {
    listeners.add(listener);
    return { remove: () => listeners.delete(listener) };
  },
  emit(state: string) {
    this.currentState = state;
    listeners.forEach(listener => listener(state));
  },
};

export interface ViewProps { nativeID?: string }
export const View = 'View' as unknown as typeof import('react').Component<ViewProps>;
export interface View extends React.Component<ViewProps> {}
