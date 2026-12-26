const { app } = require('electron');
app.dock?.hide();
app.disableHardwareAcceleration();

const endpoint = process.env.DUCKPANEL_FIXTURE_ENDPOINT;
if (!endpoint || !URL.canParse(endpoint) ||
    !['http:', 'https:'].includes(new URL(endpoint).protocol) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(endpoint).hostname)) {
  console.error('DUCKPANEL_FIXTURE_ENDPOINT must be a local HTTP or HTTPS URL');
  app.exit(2);
} else {
  app.whenReady().then(async () => {
    const { init } = require('./sdk/main.cjs');
    const client = init({ key: 'pk_test', endpoint });
    client.track('fixture_opened');
    await client.flush();
    app.quit();
  }).catch(error => {
    console.error(error);
    app.exit(1);
  });
}
