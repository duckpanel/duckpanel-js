import { EventEmitter } from 'node:events';

export const AppState = new EventEmitter();
export const Platform = { OS: 'android', Version: 34 };
export const nativeApplicationVersion = '1.4.2';
export const nativeBuildVersion = '42';
export const osVersion = '14';
export const modelName = 'Pixel 7';
export default { expoConfig: { version: nativeApplicationVersion } };
export function useEffect() {}
