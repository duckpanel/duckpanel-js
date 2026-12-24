const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const { join } = require('node:path');
app.disableHardwareAcceleration();
app.dock?.hide();
setTimeout(() => app.exit(1), 19000);

async function run() {
  const { maskedBitmap } = require('../../src/screenshot.ts');
  const win = new BrowserWindow({ show: false, width: 400, height: 300 });
  const wc = win.webContents;
  await win.loadFile(join(__dirname, 'mask.html'));
  const js = code => wc.executeJavaScript(code);
  function check(image, rect, black, label) {
    assert(image, label);
    const { width, height } = image.getSize();
    const scale = width / win.getContentSize()[0] * wc.getZoomFactor();
    const [left, top, right, bottom] = rect.map(v => Math.round(v * scale));
    assert(left >= 0 && top >= 0 && right <= width && bottom <= height, label);
    const pixels = image.toBitmap();
    const colors = new Set();
    for (let y = top; y < bottom; y++) {
      for (let x = left; x < right; x++) colors.add(pixels.readUInt32LE((width*y+x)*4));
    }
    if (black) assert.deepEqual([...colors], [0xff000000], label);
    else assert(colors.size > 1, label);
  }
  // Under load a capture may give up at its time limit and return null (fail closed). Only a null is
  // retried: any picture that does come back must be fully masked.
  async function available(mask) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const image = await maskedBitmap(wc, mask);
      if (image) return image;
    }
    return null;
  }
  for (const [zoom, scroll] of [[1, 0], [1.5, 0], [1, 100]]) {
    wc.setZoomFactor(zoom);
    if (scroll) {
      await js("document.body.style.cssText='padding-top:140px;height:600px'; scrollTo(0,100)");
      assert.equal(await js('scrollY'), scroll);
    }
    const boxes = await js('boxes()');
    const image = await available(true);
    assert.equal(boxes.length, 6);
    boxes.forEach((box, i) => check(image, box, i !== 4, `zoom ${zoom}, scroll ${scroll}, box ${i}`));
    check(await available(false), boxes[0], false, 'mask off');
  }
  wc.setZoomFactor(1);
  const old = await js('boxes()[0]');
  const capture = wc.capturePage.bind(wc);
  wc.capturePage = async () => {
    const image = await capture();
    await js("secret.style.marginLeft='110px'; secret.textContent='changed'");
    return image;
  };
  const moved = await maskedBitmap(wc, true);
  check(moved, old, true, 'old');
  check(moved, await js('boxes()[0]'), true, 'new');
  win.setContentProtection(true);
  assert.equal(await maskedBitmap(wc, true), null);
  win.setContentProtection(false);
  await js("secret.dataset.duckpanelNoCapture=''");
  for (const mask of [true, false]) assert.equal(await maskedBitmap(wc, mask), null);
}
app.whenReady().then(run).then(() => app.exit(0), e => { console.error(e); app.exit(1); });
