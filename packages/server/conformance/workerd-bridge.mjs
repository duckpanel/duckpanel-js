import { spawn } from 'node:child_process';

// SIGKILL closes the pipe, so the inner bridge can dispose Miniflare even during startup.
const child = spawn(process.execPath, [import.meta.dirname + '/workerd-inner.mjs'], {
  stdio: ['pipe', 'pipe', 'inherit'],
});
process.stdin.pipe(child.stdin);
child.stdout.pipe(process.stdout);
child.on('close', code => {
  process.stdin.pause();
  process.exitCode = code ?? 1;
});
