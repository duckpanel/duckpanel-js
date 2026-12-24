const { app, BrowserWindow } = require('electron');
app.dock?.hide();
app.disableHardwareAcceleration();

const { once } = require('node:events');
const { existsSync } = require('node:fs');
const { join } = require('node:path');
const origin = process.env.ENDPOINT;
const hidden = { show: false, width: 400, height: 300 };

function blockMain() {
  const file = join(app.getPath('userData'), 'duckpanel', 'hang.json');
  const start = performance.now();
  while (performance.now() - start < 2500) {}
  while (performance.now() - start < 8000 && !existsSync(file)) {}
}

app.whenReady().then(async () => {
  const { init } = require('../../dist/main.cjs');
  const client = init({ attachLogs: true, key: 'pk_test', endpoint: origin + '/collect' });
  client.identify('u1');
  const window = new BrowserWindow({
    ...hidden,
    // The local preload requires the built CommonJS entry point.
    webPreferences: { sandbox: false, preload: require.resolve('./preload.cjs') },
  });
  await window.loadURL(origin + '/page.html');
  await window.webContents.executeJavaScript('window.runMeasurements()');
  // Give the requested log time to upload before quit.
  await window.webContents.executeJavaScript('window.duckpanel.hasOptedOut()');
  await client.flush();
  await window.loadURL('about:blank');

  const second = new BrowserWindow(hidden);
  await second.loadURL('about:blank');
  const gone = once(second.webContents, 'render-process-gone');
  second.webContents.forcefullyCrashRenderer();
  await gone;

  client.screen('Main');
  blockMain();
  await fetch(origin + '/main/7');
  client.track('from_main');
  app.quit();
}).catch(error => {
  console.error(error);
  app.exit(1);
});
