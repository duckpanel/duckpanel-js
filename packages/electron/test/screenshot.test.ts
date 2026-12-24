import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { init } from '../src/main';
import { expect, it, vi } from 'vitest';
import { AttachmentCapture } from '../../internal/attachments/attachments';
import { electronScreenshot, maskedBitmap } from '../src/screenshot';

const focus = vi.fn();
const handle = vi.fn();
vi.mock('electron', () => ({
  app: Object.assign(new EventEmitter(), { isReady: () => false, getVersion: () => '1' }),
  ipcMain: Object.assign(new EventEmitter(), { handle: (...args: unknown[]) => handle(...args), removeHandler() {} }),
  BrowserWindow: { getFocusedWindow: () => focus(), fromWebContents: (page: { owner: () => unknown }) => page.owner() },
  nativeImage: { createFromBitmap: (pixels: Buffer) => ({ toBitmap: () => pixels }) },
}));

function fixture() {
  let attached = false;
  const snapshot = (x: number) => ({
    strings: ['IMG', 'none', 'data-duckpanel-no-capture'],
    documents: [{ scrollOffsetX: 0, scrollOffsetY: 0,
      nodes: { nodeName: [0], attributes: [[] as number[]] },
      layout: { nodeIndex: [0], bounds: [[x, 0, 1, 1]], styles: [[1]] },
      textBoxes: { bounds: [] },
    }],
  });
  const debug = {
    isAttached: () => attached, attach: () => { attached = true; },
    detach: vi.fn(() => { attached = false; }),
    sendCommand: vi.fn(async () => snapshot(8)).mockResolvedValueOnce(snapshot(1)),
  };
  const image = {
    isEmpty: () => false, getSize: () => ({ width: 10, height: 1 }),
    toBitmap: () => Buffer.alloc(40, 255), resize: vi.fn(), toJPEG: vi.fn(),
  };
  const page = {
    debugger: debug, isDestroyed: vi.fn(() => false), isCrashed: () => false,
    isDevToolsOpened: () => false, getURL: () => '', getType: () => 'window', getZoomFactor: () => 1,
    owner: () => ({ getContentSize: () => [10, 1], isContentProtected: () => false }),
    capturePage: vi.fn(async () => image),
  };
  return { debug, page, image, snapshot, wc: page as unknown as Electron.WebContents };
}

it('blacks out both snapshots and releases the debugger', async () => {
  const { wc, debug } = fixture();
  const pixels = (await maskedBitmap(wc, true))!.toBitmap();
  expect([1, 5, 8].map(x => pixels.readUInt32LE(x*4))).toEqual([0xff000000, 0xffffffff, 0xff000000]);
  expect(debug.isAttached()).toBe(false);
});

it('leaves another debugger alone', async () => {
  const { wc, debug } = fixture();
  debug.attach();
  expect(await maskedBitmap(wc, true)).toBeNull();
  expect(debug.detach).not.toHaveBeenCalled();
});

it('times out and detaches', async () => {
  vi.useFakeTimers();
  try {
    const { wc, debug } = fixture();
    debug.sendCommand.mockReset().mockReturnValue(new Promise(() => {}));
    const result = maskedBitmap(wc, true);
    await vi.advanceTimersByTimeAsync(999);
    expect(debug.isAttached()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBeNull();
    expect(debug.isAttached()).toBe(false);
  } finally { vi.useRealTimers(); }
});

it.each(['marker','protected','destroyed','crashed','devtools','inspected','throw','invalid'])('skips %s before capture', async reason => {
  const { wc, debug, page, snapshot } = fixture();
  const data = snapshot(1);
  if (reason === 'marker') data.documents[0]!.nodes.attributes = [[2, 1]];
  if (reason === 'invalid') data.documents[0]!.layout.bounds = [];
  debug.sendCommand.mockReset().mockResolvedValue(data);
  if (reason === 'throw') debug.sendCommand.mockRejectedValue(new Error());
  if (reason === 'protected') page.owner = () => ({ getContentSize: () => [10,1], isContentProtected: () => true });
  if (reason === 'destroyed') page.isDestroyed.mockReturnValue(true);
  if (reason === 'crashed') page.isCrashed = () => true;
  if (reason === 'devtools') page.getURL = () => 'devtools://';
  if (reason === 'inspected') page.isDevToolsOpened = () => true;
  expect(await maskedBitmap(wc, false)).toBeNull();
  expect(page.capturePage).not.toHaveBeenCalled();
  expect(debug.isAttached()).toBe(false);
});

it('drops a window closed during capture', async () => {
  const { wc, page, image, debug } = fixture();
  page.capturePage.mockImplementation(async () => { page.isDestroyed.mockReturnValue(true); return image; });
  expect(await maskedBitmap(wc, true)).toBeNull();
  expect(debug.isAttached()).toBe(false);
});

it('resizes and retries oversized JPEGs once before dropping', async () => {
  const { wc, image } = fixture();
  image.getSize = () => ({ width: 3000, height: 2000 });
  image.resize.mockReturnValue(image);
  image.toJPEG.mockReturnValue(Buffer.alloc(307201));
  const pipeline = new AttachmentCapture({ attachScreenshot: true, mask: false });
  expect(await pipeline.prepare({ $mechanism: 'exception', $handled: false },
    electronScreenshot(() => wc), [], Date.now, () => 'id', 1)).toEqual([]);
  expect(image.resize).toHaveBeenCalledWith({ width: 1280 });
  expect(image.toJPEG.mock.calls).toEqual([[70], [40]]);
});

it.each(['captureError', 'captureUnhandled', 'main', 'unfocused'])('selects the window for %s', method => {
  const sender = fixture();
  const focused = fixture();
  focus.mockReset().mockReturnValue(method === 'unfocused' ? null : { webContents: focused.wc });
  const storageDir = mkdtempSync('.client-');
  const client = init({ key: 'pk_test', storageDir, attachScreenshot: true, attachOn: 'all' });
  try {
    const renderer = method.startsWith('capture');
    if (renderer) handle.mock.lastCall![1]({ sender: sender.wc }, { method, args: [{ message: 'error' }] });
    else client.captureError(new Error('error'));
    expect(focus).toHaveBeenCalledTimes(renderer ? 0 : 1);
    expect(sender.debug.isAttached()).toBe(renderer);
    expect(focused.debug.isAttached()).toBe(method === 'main');
  } finally {
    client.destroy();
    rmSync(storageDir, { recursive: true, force: true });
  }
});
