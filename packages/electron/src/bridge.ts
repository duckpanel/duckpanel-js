export const channel = 'duckpanel:call';
export const methods = [
  'track', 'identify', 'register', 'setUserProperties', 'setUserPropertiesOnce',
  'incrementUserProperty', 'reset', 'optIn', 'optOut', 'hasOptedOut', 'flush', 'captureError',
] as const;
