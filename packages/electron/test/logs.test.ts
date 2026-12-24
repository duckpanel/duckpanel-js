import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { init } from '../src/main';

vi.mock('electron', () => ({
  get app() { return app; },
  webContents: { getAllWebContents: () => [existing] },
  ipcMain: Object.assign(new EventEmitter(), { handle() {}, removeHandler() {} }),
}));

const app = Object.assign(new EventEmitter(), { isReady: () => true, getVersion: () => '1' });
const dir = mkdtempSync('.logs-');
let client: ReturnType<typeof init>;
afterEach(() => {
  client?.destroy();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function contents(type: string, url = '') {
  const view = Object.assign(new EventEmitter(), { getType: () => type, getURL: () => url });
  app.emit('web-contents-created', {}, view);
  return view;
}

const existing = contents('webview');
const options = { key: 'pk_test', storageDir: dir, performance: { hangs: false, network: false } };

it('records main and page lines, skips DevTools and releases listeners', () => {
  const original = vi.spyOn(console, 'info').mockImplementation(() => {});
  console.info('before');
  client = init({ ...options, attachLogs: true });
  console.info('main', 1);
  existing.emit('console-message', {}, 1, 'existing');
  const page = contents('window');
  page.emit('console-message', { level: 'warning', message: 'a\nb' }, 0, 'ignored');
  const view = contents('browserView');
  view.emit('console-message', {}, 3, 'legacy');
  view.emit('destroyed');
  expect(view.listenerCount('console-message')).toBe(0);
  contents('remote').emit('console-message', {}, 1, 'tools');
  contents('window', 'devtools://').emit('console-message', {}, 1, 'tools');
  expect(client['logs'].lines()).toEqual([
    expect.stringMatching(/Z info main 1$/),
    expect.stringMatching(/Z info existing$/),
    expect.stringMatching(/Z warning a\\nb$/),
    expect.stringMatching(/Z error legacy$/),
  ]);
  client.optOut();
  console.info('private');
  page.emit('console-message', {}, 1, 'private');
  expect(client['logs'].lines()).toEqual([]);
  client.destroy();
  expect(console.info).toBe(original);
  expect(app.listenerCount('web-contents-created')).toBe(0);
  expect(existing.eventNames()).toEqual([]);
  expect(page.eventNames()).toEqual([]);
});

it('leaves console and windows alone by default', () => {
  const original = console.log;
  client = init(options);
  expect(console.log).toBe(original);
  expect(app.listenerCount('web-contents-created')).toBe(0);
});
