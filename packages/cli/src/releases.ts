import { parseArgs } from 'node:util';
import { TOKEN_ENV } from '../../web/src/upload/index';
import { registerRelease, releaseAddress, validRelease } from '../../web/src/upload/release';

export const RELEASES_HELP = `Usage: duckpanel releases new [<release>] [options]

  --commit C        Commit to register
  --branch B        Branch name
  --repository R    Repository URL
  --update-id U     Update identifier
  --url U           Override DUCKPANEL_URL (default https://ingest.duckpanel.io)

Environment:
  DUCKPANEL_RELEASE       Release name when the argument is omitted
  DUCKPANEL_UPLOAD_TOKEN  The project's upload token
  DUCKPANEL_UPLOAD_COMMITS  Set to false to skip the commit list
  DUCKPANEL_URL           The project's address

Missing commit, branch and repository values come from Git, then the CI environment.
Exit codes: 0 registered or no token, 1 not registered, 2 could not start.
`;

export async function runReleasesNew(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const name = 'duckpanel releases new';
  function usage(message: string) {
    console.error(`${name}: ${message}`);
    return 2;
  }

  const string = { type: 'string' } as const;
  let parsed;
  try {
    parsed = parseArgs({
      args, allowPositionals: true,
      options: { commit: string, branch: string, repository: string, 'update-id': string, url: string },
    });
  } catch {
    return usage('unknown option or missing value, see --help');
  }
  const { values, positionals } = parsed;
  if (positionals.length > 1) return usage('expected only one release name');
  const release = positionals[0] || env.DUCKPANEL_RELEASE;
  if (!release) return usage('provide a release name or set DUCKPANEL_RELEASE');
  if (!validRelease(release)) return usage('release name exceeds 200 characters');
  const token = env[TOKEN_ENV];
  if (!token) {
    console.log(`${name}: ${TOKEN_ENV} is not set, so no release was registered`);
    return 0;
  }

  const address = releaseAddress(values.url, env);
  if (!address) return usage('invalid server address');
  const result = await registerRelease({
    address, token, release, cwd: process.cwd(), env,
    warn: message => console.error(name + ': ' + message),
    values: { ...values, update_id: values['update-id'] },
  });
  if (!result.registered) {
    console.error(`${name}: registration failed: ${result.reason}`);
    return 1;
  }
  console.log(`${name}: registered ${release.replaceAll(token, '[redacted]')}`);
  return 0;
}
