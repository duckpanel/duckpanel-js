import { BrowserWindow, nativeImage } from 'electron';
import type { ScreenshotSource } from '../../internal/attachments/attachments';

const privateTags = new Set([
  'INPUT', 'TEXTAREA', 'SELECT', 'IMG', 'PICTURE', 'SVG', 'CANVAS', 'VIDEO',
  'IFRAME', 'FRAME', 'EMBED', 'OBJECT', 'WEBVIEW',
]);

type Box = [number, number, number, number];
interface Snapshot {
  strings: string[];
  documents: {
    scrollOffsetX: number;
    scrollOffsetY: number;
    nodes: { nodeName: number[]; attributes: number[][] };
    layout: { nodeIndex: number[]; bounds: Box[]; styles: number[][] };
    textBoxes: { bounds: Box[] };
  }[];
}

function rectangles({ strings, documents }: Snapshot) {
  const { nodes, layout, textBoxes, scrollOffsetX, scrollOffsetY } = documents[0]!;
  const count = layout.nodeIndex.length;
  if (!count || count > 20000 || count !== layout.bounds.length || count !== layout.styles.length ||
      !Number.isFinite(scrollOffsetX) || !Number.isFinite(scrollOffsetY)) return null;
  const safe: Box[] = [];
  const hidden = [...textBoxes.bounds];
  function read(index: number) {
    const value = strings[index];
    if (typeof value !== 'string') throw new Error('Invalid snapshot string');
    return value;
  }
  for (const [i, node] of layout.nodeIndex.entries()) {
    const tag = read(nodes.nodeName[node]!).toUpperCase();
    const attrs = nodes.attributes[node]!;
    if (attrs.length % 2) return null;
    const names = attrs.filter((_, j) => j % 2 === 0).map(read);
    if (names.includes('data-duckpanel-no-capture')) return null;
    const box = layout.bounds[i]!;
    if (names.includes('data-duckpanel-unmask')) safe.push(box);
    const style = layout.styles[i]!;
    if (!tag.startsWith('#') && style.length !== 1) return null;
    if (privateTags.has(tag) || names.includes('contenteditable') || names.includes('data-duckpanel-mask') ||
        (style.length && read(style[0]!) !== 'none')) hidden.push(box);
  }
  for (const box of [...layout.bounds, ...textBoxes.bounds]) {
    if (box.length !== 4 || !box.every(Number.isFinite) || box[2] < 0 || box[3] < 0) return null;
  }
  return hidden.filter(([x, y, w, h]) => !safe.some(([a, b, c, d]) =>
    x >= a && y >= b && x + w <= a + c && y + h <= b + d))
    .map(([x, y, w, h]): Box => [x - scrollOffsetX, y - scrollOffsetY, w, h]);
}

function cover(image: Electron.NativeImage, boxes: Box[], ratio: number) {
  const pixels = image.toBitmap();
  const { width, height } = image.getSize();
  if (pixels.length !== width * height * 4 || !Number.isFinite(ratio) || ratio <= 0) return null;
  const black = Buffer.from([0, 0, 0, 255]);
  for (const [x, y, w, h] of boxes) {
    const left = Math.max(0, Math.floor(x * ratio) - 1);
    const right = Math.min(width, Math.ceil((x + w) * ratio) + 1);
    if (left >= right) continue;
    const bottom = Math.min(height, Math.ceil((y + h) * ratio) + 1);
    for (let row = Math.max(0, Math.floor(y * ratio) - 1); row < bottom; row++) {
      pixels.fill(black, (row * width + left) * 4, (row * width + right) * 4);
    }
  }
  return nativeImage.createFromBitmap(pixels, { width, height });
}

export async function maskedBitmap(wc: Electron.WebContents, mask: boolean): Promise<Electron.NativeImage | null> {
  try {
    const allowed = () => !wc.isDestroyed() && !wc.isCrashed() &&
      !wc.isDevToolsOpened() && !wc.getURL().startsWith('devtools:') &&
      ['window', 'browserView', 'webview'].includes(wc.getType()) &&
      BrowserWindow.fromWebContents(wc)?.isContentProtected() === false;
    if (!allowed() || wc.debugger.isAttached()) return null;
    const debug = wc.debugger;
    const width = BrowserWindow.fromWebContents(wc)!.getContentSize()[0]!;
    const zoom = wc.getZoomFactor();
    const snapshot = () => debug.sendCommand('DOMSnapshot.captureSnapshot', {
      computedStyles: ['background-image'], includeDOMRects: true,
    });
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(reject, 1000); });
    let image: Electron.NativeImage;
    let boxes: Box[];
    let attached = false;
    try {
      debug.attach();
      attached = true;
      const before = rectangles(await Promise.race([snapshot(), timeout]));
      if (!before || !allowed()) return null;
      image = await Promise.race([wc.capturePage(), timeout]);
      if (!allowed() || image.isEmpty()) return null;
      if (!mask) return image;
      const after = rectangles(await Promise.race([snapshot(), timeout]));
      if (!after || !allowed() || zoom !== wc.getZoomFactor() ||
          width !== BrowserWindow.fromWebContents(wc)!.getContentSize()[0]) return null;
      boxes = before.concat(after);
    } finally {
      clearTimeout(timer);
      if (attached) debug.detach();
    }
    // Chromium already applies page zoom to snapshot coordinates.
    return cover(image, boxes, image.getSize().width / width);
  } catch {
    return null;
  }
}

export function electronScreenshot(contents: () => Electron.WebContents | undefined): ScreenshotSource {
  return async ({ mask }) => {
    try {
      const wc = contents();
      const image = wc && await maskedBitmap(wc, mask);
      if (!image) return null;
      const { width, height } = image.getSize();
      const scaled = Math.max(width, height) <= 1280 ? image :
        image.resize(width >= height ? { width: 1280 } : { height: 1280 });
      return {
        type: 'image/jpeg',
        encode(step) {
          try { return scaled.toJPEG(step ? 40 : 70); } catch { return null; }
        },
      };
    } catch {
      return null;
    }
  };
}
