const { app, BrowserWindow } = require('electron');
app.dock?.hide();
app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  const { init } = require('../../dist/main.cjs');
  const client = init({ key: 'pk_test', endpoint: process.env.ENDPOINT });
  client.identify('u1');
  const window = new BrowserWindow({
    show: false,
    // The local preload requires the built CommonJS entry point.
    webPreferences: { sandbox: false, preload: require.resolve('./preload.cjs') },
  });
  await window.loadFile(require.resolve('./page.html'));
  // Wait for earlier bridge calls without flushing the queue before quit.
  await window.webContents.executeJavaScript('window.duckpanel.hasOptedOut()');
  client.track('from_main');
  app.quit();
}).catch(error => {
  console.error(error);
  app.exit(1);
});
