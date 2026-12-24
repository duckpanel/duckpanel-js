import { EventEmitter } from 'node:events';
import pkg from '../package.json' with { type: 'json' };

export const app = Object.assign(new EventEmitter(), {
  getVersion: () => pkg.version,
  getPath: () => process.env.DUCKPANEL_CONFORMANCE_STATE_DIR,
  getLocale: () => 'en-US',
  isReady: () => true,
  isPackaged: false,
  quit: () => app.emit('quit'),
});

export const ipcMain = Object.assign(new EventEmitter(), {
  handle(_channel, handler) { this.handler = handler; },
  removeHandler() { delete this.handler; },
});

export const webContents = { getAllWebContents: () => [] };
export const BrowserWindow = { getFocusedWindow: () => null };
export const nativeImage = {};

export const screen = {
  getPrimaryDisplay: () => ({ size: { width: 1280, height: 720 } }),
};

export const contextBridge = {
  exposeInMainWorld(key, api) { this[key] = api; },
  executeInMainWorld() {}, // No page listeners in Node.
};

export const ipcRenderer = {
  async invoke(channel, payload) {
    if (!ipcMain.handler) throw new Error(`No handler registered for '${channel}'`);
    return ipcMain.handler({}, structuredClone(payload));
  },
};
