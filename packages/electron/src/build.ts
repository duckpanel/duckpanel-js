import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TOKEN_ENV } from '../../web/src/upload/index';
import {
  registerRelease as sendRelease, releaseAddress, validRelease,
} from '../../web/src/upload/release';

const attempted = new Set<string>();

function packageVersion(projectDir: string) {
  try {
    const { version } = JSON.parse(readFileSync(join(projectDir, 'package.json'), 'utf8'));
    if (typeof version === 'string') return version;
  } catch {
    return undefined;
  }
}

/** Register the packaged app's release once per process without interrupting packaging. */
export async function registerRelease(
  options: { projectDir: string; release?: string; version?: string; timeoutMs?: number },
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  try {
    const token = env[TOKEN_ENV];
    if (!token) return console.log('duckpanel: DUCKPANEL_UPLOAD_TOKEN is not set, so no release was registered');
    const release = options.release || env.DUCKPANEL_RELEASE || options.version || packageVersion(options.projectDir);
    if (!release) return console.log('duckpanel: no app version found, so no release was registered');
    if (!validRelease(release)) return console.warn('duckpanel: release exceeds 200 characters');
    const address = releaseAddress(undefined, env);
    if (!address) return console.warn('duckpanel: invalid server address');
    if (attempted.has(release)) return;

    const timeoutMs = options.timeoutMs;
    attempted.add(release);
    const result = await sendRelease({
      address, token, release, values: {}, timeoutMs, cwd: options.projectDir, env,
      warn: message => console.warn('duckpanel: ' + message),
    });
    const clean = (text: string) => text.replaceAll(token, '').replace(/[\r\n]+/g, ' ');
    if (result.registered) console.log('duckpanel: registered release ' + clean(release));
    else console.warn('duckpanel: release ' + clean(release) + ' not registered: ' + clean(result.reason));
  } catch {
    console.warn('duckpanel: unexpected error registering release');
  }
}

/** electron-builder calls this once per packaged platform and architecture. */
export async function afterPack(context: unknown): Promise<void> {
  try {
    const packager = (context as { packager?: { projectDir?: unknown; appInfo?: { version?: unknown } } })?.packager;
    const projectDir = packager?.projectDir;
    const version = packager?.appInfo?.version;
    await registerRelease({
      projectDir: typeof projectDir === 'string' ? projectDir : process.cwd(),
      version: typeof version === 'string' && version ? version : undefined,
    });
  } catch {
    // Unreadable packager properties must never interrupt packaging.
  }
}

/** Electron Forge calls this after packaging from the project folder. */
export async function postPackage(forgeConfig: unknown): Promise<void> {
  try {
    const version = (forgeConfig as { packagerConfig?: { appVersion?: unknown } })?.packagerConfig?.appVersion;
    await registerRelease({
      projectDir: process.cwd(),
      version: typeof version === 'string' && version ? version : undefined,
    });
  } catch {
    // Unreadable Forge properties must never interrupt packaging.
  }
}
