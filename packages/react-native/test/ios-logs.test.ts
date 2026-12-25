import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'vitest';

it.skipIf(process.platform !== 'darwin' || spawnSync('swiftc', ['--version']).status !== 0)(
  'reads recent iOS logs within the attachment deadline', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ios-logs-'));
    try {
      const binary = join(dir, 'logs');
      execFileSync('swiftc', ['-module-cache-path', join(dir, 'cache'), 'ios/Logs.swift', 'test/ios-logs/main.swift', '-o', binary]);
      execFileSync(binary, { timeout: 10000 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180000,
);
