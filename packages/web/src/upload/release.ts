import { execFileSync } from 'node:child_process';
import { networkReason, URL_ENV } from './index';

export const DEFAULT_URL = 'https://ingest.duckpanel.io';

export function releasePath(name: string): string {
  return '/v1/releases/' + encodeURIComponent(name).replace(/[!'()*]/g,
    c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

export function validRelease(name: string): boolean {
  return name.length > 0 && [...name].length <= 200;
}

export function webRelease(version: unknown, commit?: string | null): string | null {
  if (!commit) return null;
  const hash = commit.toLowerCase();
  return typeof version === 'string' && version ? version + '+' + hash.slice(0, 7) : hash.slice(0, 12);
}

export function repositoryUrl(remote: string): string | null {
  const address = remote.replace(/^[^@/:\s]+@([^/:\s]+):/, 'https://$1/');
  if (!/^(?:https?|ssh|git):\/\//i.test(address)) return null;
  try {
    const url = new URL(address);
    if (!url.hostname) return null;
    const base = url.protocol === 'ssh:' || url.protocol === 'git:' ? 'https://' + url.hostname : url.origin;
    return base + url.pathname.replace(/\/+$/, '').replace(/\.git$/, '');
  } catch {
    return null;
  }
}

export const commitVariables = [
  'GITHUB_SHA', 'CI_COMMIT_SHA', 'VERCEL_GIT_COMMIT_SHA', 'CF_PAGES_COMMIT_SHA',
  'BITBUCKET_COMMIT', 'CIRCLE_SHA1', 'BUILDKITE_COMMIT', 'BITRISE_GIT_COMMIT', 'EAS_BUILD_GIT_COMMIT_HASH',
];
export const branchVariables = [
  'GITHUB_HEAD_REF', 'CI_MERGE_REQUEST_SOURCE_BRANCH_NAME', 'CI_COMMIT_BRANCH', 'VERCEL_GIT_COMMIT_REF',
  'CF_PAGES_BRANCH', 'BITBUCKET_BRANCH', 'CIRCLE_BRANCH', 'BITRISE_GIT_BRANCH',
];

type Sources = { commit?: string; branch?: string; repository?: string };

export function gitValues(cwd: string): Sources {
  function git(...args: string[]) {
    try {
      return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      return undefined;
    }
  }
  if (!git('rev-parse', 'HEAD:./')) return {};
  return {
    commit: git('rev-parse', 'HEAD'),
    branch: git('branch', '--show-current'),
    repository: git('remote', 'get-url', 'origin'),
  };
}

function hash(value?: string) {
  return value && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value) ? value.toLowerCase() : undefined;
}

/**
 * `git` is used only when the project folder is tracked by its repository: `tracked: false` means
 * the answers are a parent folder's, and the environment is read as if git had said nothing.
 */
export function releaseSources(options: Sources, git: Sources & { tracked?: boolean }, env: NodeJS.ProcessEnv): Sources {
  if (git.tracked === false) git = {};
  const first = (keys: string[]) => keys.map(key => env[key]).find(Boolean);
  const commit = options.commit || hash(git.commit) || hash(first(commitVariables));
  const branch = options.branch || git.branch || first(branchVariables);
  const remote = options.repository || git.repository || (env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY
    ? env.GITHUB_SERVER_URL + '/' + env.GITHUB_REPOSITORY : env.CI_PROJECT_URL);
  const repository = remote && repositoryUrl(remote);
  return { ...(commit && { commit }), ...(branch && { branch }), ...(repository && { repository }) };
}

type Values = Partial<Record<keyof Sources | 'update_id', unknown>>;

export function releaseBody(values: Values) {
  const body: Record<string, string> = {};
  for (const key of ['commit', 'repository', 'branch', 'update_id'] as const) {
    const value = values[key];
    if (typeof value === 'string' && value && [...value].length <= 500) body[key] = value;
  }
  return body;
}

export function releaseBase(address: string): string | null {
  if (!/^https?:\/\//i.test(address) || /[?#]/.test(address) || !URL.canParse(address)) return null;
  return address.replace(/\/+$/, '');
}

export function releaseAddress(option: string | undefined, env: NodeJS.ProcessEnv) {
  return releaseBase(option || env[URL_ENV] || DEFAULT_URL);
}

export async function registerRelease({ address, token, release, values, timeoutMs = 10_000 }: {
  address: string;
  token: string;
  release: string;
  values: Values;
  timeoutMs?: number;
}): Promise<{ registered: true } | { registered: false; reason: string }> {
  const failed = (reason: string) => ({ registered: false as const, reason: reason.replaceAll(token, '') });
  const base = releaseBase(address);
  if (!base) return failed('invalid server address');
  if (!token) return failed('missing upload token');
  if (!validRelease(release)) return failed('release must be 1 to 200 characters');
  try {
    const response = await fetch(base + releasePath(release), {
      method: 'PUT',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(releaseBody(values)),
      redirect: 'error',
      signal: AbortSignal.timeout(Math.min(timeoutMs, 10_000)),
    });
    void response.body?.cancel().catch(() => {});
    return response.ok ? { registered: true } : failed('HTTP ' + response.status);
  } catch (error) {
    return failed(networkReason(error).replace(/[\r\n]+/g, ' '));
  }
}
