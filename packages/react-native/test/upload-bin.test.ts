/**
 * The React Native bin still runs, and it is the *built* bin that runs: `pretest` builds, and the
 * test below spawns `dist/duckpanel-upload-sourcemaps.js` the way an app's `npx` would, so a build
 * that ships a command nothing can run fails here rather than in a phone's build script. The
 * command's own tests moved to the web SDK with the command, so what is left to pin is the wiring
 * this package owns: its bin carries the shared command bundle, hands it this process's arguments
 * and environment, and exits with the code it answers.
 *
 * The cheapest way to run the real command end to end is Plan 9's `--eas` in a development-client
 * profile: it exits 0 before it looks at a token, a url or the network.
 */
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

const source = fileURLToPath(new URL('../bin/duckpanel-upload-sourcemaps.mjs', import.meta.url));
const built = fileURLToPath(new URL('../dist/duckpanel-upload-sourcemaps.js', import.meta.url));

/** The built command, run as a child process with only the environment the test sets. */
function run(args: string[], env: Record<string, string> = {}) {
  return new Promise<{ status: number; stdout: string; stderr: string }>((resolve) => {
    execFile(
      process.execPath,
      [built, ...args],
      {
        encoding: 'utf8',
        // Only what the test sets: an exported DUCKPANEL_* in the shell must not reach the command.
        env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env } as NodeJS.ProcessEnv,
        timeout: 30_000,
      },
      (error: { code?: unknown } | null, stdout: string, stderr: string) => {
        const code = error?.code;
        resolve({ status: typeof code === 'number' ? code : error ? 1 : 0, stdout, stderr });
      },
    );
  });
}

test(
  'the built bin runs the shared command and exits with its code',
  async () => {
    const { status, stdout, stderr } = await run(['--eas'], {
      EAS_BUILD_PROFILE: 'development-client',
    });

    // First, so a bin that cannot start shows node's own complaint instead of a bare status.
    expect(stderr).toBe('');
    expect(status).toBe(0);
    expect(stdout).toContain('development-client');
  },
  30_000,
);

test('the bin is the shared command, and this tarball carries it', async () => {
  // The wrapper is three lines by design: everything the command does lives in the web SDK, and
  // the build bundles that in, because the bin imports it by path. If the import ever became a
  // package specifier, or were marked external, `npm pack` would ship a bin that needs a package
  // the app does not have — which is the failure the test above sees.
  const text = readFileSync(source, 'utf8');
  expect(text).toContain("from '../../web/src/upload/index'");
  expect(text).toContain('process.exit(await runUpload(');
});
