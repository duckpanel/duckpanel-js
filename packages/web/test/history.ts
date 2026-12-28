import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';

export function history() {
  const cwd = mkdtempSync(join(process.cwd(), '.history-'));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const date = '2026-12-28T10:02:11+01:00';
  const name = 'Test "\\\t🚀';
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: 'pipe',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date, GIT_AUTHOR_NAME: name, GIT_COMMITTER_NAME: name,
      GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_EMAIL: 'test@example.invalid' },
  }).trim();
  function commit(message: string, file = 'file') {
    writeFileSync(join(cwd, file), message);
    git('add', file);
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  }
  git('init', '-b', 'main');
  return { cwd, git, commit, date, name, base: commit('base') };
}
