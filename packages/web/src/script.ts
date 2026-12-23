import {
  init, track, time, timeEnd, screen, identify, register, setUserProperties, setUserPropertiesOnce,
  incrementUserProperty, captureError, reset, flush, optIn, optOut, hasOptedOut,
} from './index';

const methods = {
  init, track, time, timeEnd, screen, identify, register, setUserProperties, setUserPropertiesOnce,
  incrementUserProperty, captureError, reset, flush, optIn, optOut,
};

let initialized = false;

function push(entry: unknown) {
  try {
    if (!Array.isArray(entry)) throw new TypeError('expected an array');
    const [name, ...args] = entry;
    if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(methods, name)) {
      console.warn(`duckpanel: unknown method ${name} in the queue`);
      return;
    }
    const result = Reflect.apply(methods[name as keyof typeof methods], undefined, args);
    if (name === 'init') initialized = true;
    return result;
  } catch (error) {
    console.warn('duckpanel: queued call failed', error);
  }
}

function install() {
  const previous = (window as Window & { duckpanel?: unknown }).duckpanel;
  if (previous && !Array.isArray(previous)) {
    console.warn('duckpanel: the script was loaded twice');
    return;
  }
  const script = document.currentScript ??
    Array.from(document.querySelectorAll<HTMLScriptElement>('script[src*="duckpanel"][data-key]')).pop();
  const { key, endpoint, appVersion, environment, release, optOutByDefault, ttlDays } = script?.dataset ?? {};
  if (key) {
    init({
      key, endpoint, appVersion, release,
      environment: environment === 'production' || environment === 'development' ? environment : undefined,
      optOutByDefault: optOutByDefault === 'true',
      ttl: ttlDays === undefined ? undefined : { days: Number(ttlDays) },
    });
    initialized = true;
  }
  if (Array.isArray(previous)) {
    for (const entry of previous) push(entry);
  }
  if (!initialized) console.warn('duckpanel: the script tag needs data-key, or call duckpanel.init');
  Object.assign(window, { duckpanel: { ...methods, hasOptedOut, push } });
}

install();
