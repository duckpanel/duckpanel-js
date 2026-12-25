import { EventEmitter } from 'node:events';

export const AppState = new EventEmitter();
AppState.currentState = 'active';
AppState.on('change', state => { AppState.currentState = state; });
AppState.addEventListener = (event, listener) => {
  AppState.on(event, listener);
  return { remove: () => AppState.off(event, listener) };
};
export const Platform = { OS: 'android', Version: 34 };
export const nativeApplicationVersion = '1.4.2';
export const nativeBuildVersion = '42';
export const osVersion = '14';
export const modelName = 'Pixel 7';
export default { expoConfig: { version: nativeApplicationVersion } };
export function useEffect() {}
export const View = 'View';
export const forwardRef = render => render;
export const createElement = (type, props) => ({ type, props });
