import { app, webContents } from 'electron';

export function captureWindowLogs(record: (line: string) => void): () => void {
  const cleanups = new Set<() => void>();
  function listen(_: unknown, contents: Electron.WebContents) {
    if (!['window', 'browserView', 'webview'].includes(contents.getType())) return;
    function message(event: Electron.WebContentsConsoleMessageEventParams, level = 1, text = '') {
      try {
        if (contents.getURL().startsWith('devtools:')) return;
        const severity = event.level ?? ['debug', 'info', 'warning', 'error'][level];
        const line = (event.message ?? text).replace(/\r\n?|\n/g, '\\n');
        record(`${new Date().toISOString()} ${severity} ${line}`);
      } catch { /* Recording must never interrupt the main process. */ }
    }
    function cleanup() {
      contents.off('console-message', message);
      contents.off('destroyed', cleanup);
      cleanups.delete(cleanup);
    }
    contents.on('console-message', message);
    contents.once('destroyed', cleanup);
    cleanups.add(cleanup);
  }
  app.on('web-contents-created', listen);
  if (app.isReady()) {
    for (const contents of webContents.getAllWebContents()) listen(undefined, contents);
  }
  return () => {
    app.off('web-contents-created', listen);
    for (const cleanup of cleanups) cleanup();
  };
}
