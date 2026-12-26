import { Component, createContext, createElement, useContext, useEffect, useRef, useState } from 'react';
import type { ErrorInfo, ReactNode } from 'react';
import * as web from '@duckpanel/web';
import type { DuckpanelClient, InitOptions } from '@duckpanel/web';

const ClientContext = createContext<DuckpanelClient | undefined>(undefined);
let client: DuckpanelClient | undefined;

interface ProviderProps {
  options: InitOptions;
  children?: ReactNode;
}

export function DuckpanelProvider({ options, children }: ProviderProps) {
  // Child boundaries report during commit, before provider effects run.
  if (client?.isDestroyed) client = undefined;
  const value = typeof window === 'undefined' ? undefined : (client ??= web.init(options));
  const [initial] = useState(() => ({ ...options }));
  const warned = useRef(false);
  useEffect(() => {
    if (warned.current) return;
    const keys = Object.keys({ ...initial, ...options }) as (keyof InitOptions)[];
    if (keys.some(key => !Object.is(initial[key], options[key]))) {
      warned.current = true;
      console.warn("duckpanel: the provider's settings are read once; later changes are ignored");
    }
  });
  return createElement(ClientContext.Provider, { value }, children);
}

// Web exposes the public operations before init, but not the client internals.
const fallbackClient: DuckpanelClient = {
  track: web.track,
  time: web.time,
  screen: web.screen,
  timeEnd: web.timeEnd,
  captureError: web.captureError,
  group: web.group,
  register: web.register,
  identify: web.identify,
  setUserProperties: web.setUserProperties,
  setUserPropertiesOnce: web.setUserPropertiesOnce,
  incrementUserProperty: web.incrementUserProperty,
  reset: web.reset,
  flush: web.flush,
  optOut: web.optOut,
  optIn: web.optIn,
  hasOptedOut: web.hasOptedOut,
  sendError: () => {},
  trailSnapshot: () => [],
  distinctId: () => '',
};

export function useDuckpanel(): DuckpanelClient {
  return useContext(ClientContext) ?? fallbackClient;
}

interface BoundaryProps {
  children?: ReactNode;
  fallback: ReactNode | ((error: Error, reset: () => void) => ReactNode);
}

interface BoundaryState {
  error: Error | null;
}

export class DuckpanelErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  static contextType = ClientContext;
  declare context: DuckpanelClient | undefined;
  state: BoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): BoundaryState {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: unknown, { componentStack }: ErrorInfo) {
    (this.context ?? web).captureError(error, { componentStack });
  }

  private reset = () => this.setState({ error: null });

  render() {
    const { error } = this.state;
    if (error === null) return this.props.children;
    const { fallback } = this.props;
    return typeof fallback === 'function' ? fallback(error, this.reset) : fallback;
  }
}
