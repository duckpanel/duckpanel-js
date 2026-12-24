import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { expect, it } from 'vitest';

it('masks private pixels in a hidden window', () => {
  const profile = realpathSync(mkdtempSync('.electron-'));
  try {
    const child = spawnSync(createRequire(import.meta.url)('electron'),
      [`--user-data-dir=${profile}`, realpathSync('test/e2e/screenshot.cjs')], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined }, timeout: 20000, stdio: 'inherit',
      });
    expect(child.status).toBe(0);
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
}, 30000);
