import { spawnSync } from 'node:child_process';

export function commitList(cwd: string, known: string[], deadline: number) {
  function git(...args: string[]) {
    const timeout = deadline - Date.now();
    if (timeout <= 0) return;
    const result = spawnSync('git', args, {
      cwd, timeout, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
    });
    if (result.error || Date.now() >= deadline) return;
    return result;
  }

  let base;
  for (const id of known) {
    if (!/^[a-f0-9]{7,64}$/i.test(id)) continue;
    const check = git('merge-base', '--is-ancestor', id, 'HEAD');
    if (check?.status === 0) {
      base = id;
      break;
    }
    // A shallow clone may lack the object entirely.
    if (check?.status !== 1 && check?.status !== 128) return;
  }
  const depth = git('rev-parse', '--is-shallow-repository');
  if (depth?.status !== 0) return;
  const shallow = depth.stdout.trim() === 'true';
  const log = git('-c', 'log.showSignature=false', '-c', 'i18n.logOutputEncoding=UTF-8',
    'log', '-n', base || shallow ? '1000' : '1', '-z', '--name-only',
    '--format=%x1e%H%x1f%an%x1f%ae%x1f%aI%x1f%B%x1f', base ? base + '..HEAD' : 'HEAD', '--');
  if (log?.status !== 0) return;

  const commits = [];
  for (const record of log.stdout.split('\x1e').slice(1)) {
    const fields = record.split('\x1f');
    if (fields.length !== 6) return;
    const [id, name, email, time, message, files] = fields as [string, string, string, string, string, string];
    commits.push({
      id, author: { name, email }, time,
      message: [...message].slice(0, 4000).join('').replace(/[\r\n]+$/, ''),
      files: files.split('\0').map(file => file.replace(/^\n+|\n+$/g, '')).filter(Boolean),
    });
  }
  if (Date.now() < deadline) return { commits, partial: !base || shallow };
}
