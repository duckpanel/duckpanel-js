export const captureUnhandled = 'captureUnhandled';
export const vitalsChannel = 'duckpanel:vitals';
export const channel = 'duckpanel:call';
export const methods = [
  'screen', 'time', 'timeEnd', 'track', 'identify', 'group', 'register', 'setUserProperties', 'setUserPropertiesOnce',
  'incrementUserProperty', 'reset', 'optIn', 'optOut', 'hasOptedOut', 'flush', 'captureError',
] as const;
