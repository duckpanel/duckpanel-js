/**
 * A hand-written dispatcher keeps the commands free of CLI dependencies.
 * The build bundles packages/web/src/upload so the CLI and SDKs share one
 * source-map uploader. The symbol uploader lives in src/symbols.
 */
import { RELEASES_HELP, runReleasesNew } from './releases';
import { runSymbolsUpload } from './symbols/upload';
import { CLI_VERSION } from './version';
import { runUpload } from '../../web/src/upload/index';

const HELP = `duckpanel ${CLI_VERSION}, the duckpanel command line

Usage: duckpanel <command> <subcommand> [options]

Commands:
  releases new        Register a release
  symbols upload      Upload a build's native symbol files
                      [--dart-obfuscation-map <file>] [--il2cpp-line-map <file>]
  sourcemaps upload   Upload a build's source maps, so errors read as your own files

Options:
  -h, --help          Show this help
  -v, --version       Print the version

Run duckpanel <command> --help for a command's options.
`;

const SOURCEMAPS_HELP = `Usage: duckpanel sourcemaps upload [dir] [--eas] [--url U] [--release R]
       duckpanel sourcemaps upload --build <mapsDir> [--url U] [--release R]

  [dir]              Every *.map with a debug id under this folder (after expo export or eas update)
  --build <mapsDir>  A Vite build's maps, kept by the @duckpanel/web/vite plugin
  --eas              Inside eas-build-on-success: the release build's map
  --release R        Register this release before uploading maps
  --url U            The project's address (else DUCKPANEL_URL, app.json or https://ingest.duckpanel.io)

Environment:
  DUCKPANEL_RELEASE       Release when --release is omitted (else the release in web-build.json)
  DUCKPANEL_UPLOAD_TOKEN  The project's upload token (Settings, Upload tokens)
  DUCKPANEL_URL           The project's address

Exit codes: 0 uploaded or nothing to do, 1 an upload failed, 2 could not start.
`;

const SYMBOLS_HELP = `Usage: duckpanel symbols upload <path…> [--url U] [--wait [--timeout S]]
       [--strict] [--dart-obfuscation-map <file>] [--il2cpp-line-map <file>]

  Files or folders containing dSYM, ELF, PDB or Portable PDB symbols.
  Object files, CMake build folders and extra copies of a library are skipped
  and counted on one line.
  A busy server (503 with Retry-After) is waited out for up to 10 minutes in all.
  R8 / ProGuard mapping — text whose leading # lines carry # pg_map_id: <hex>
  (Android Gradle Plugin 8+ writes app/build/outputs/mapping/release/mapping.txt)
  --url U    Override DUCKPANEL_URL (default https://ingest.duckpanel.io)
  --wait     Check conversion immediately and every 5 seconds. Exit 1 on timeout
             or if a file sent by this run ends as failed or too large.
  --timeout S  Limit --wait to S seconds (non-negative integer, default 600).
  --dart-obfuscation-map <file>  Upload the map once per distinct Dart .symbols build ID.
  --il2cpp-line-map <file>  Upload a Unity IL2CPP line map (LineNumberMappings.json) once per
                            libil2cpp.so, GameAssembly.dylib or UnityFramework debug id found
                            under the paths. None found is an error (exit 2). For Android,
                            run it after Gradle has built libil2cpp.so.
  --strict   Exit 1 for skipped failed or too large files (otherwise warn and exit 0)
             Too large files are re-sent only when the server asks for another upload.

Set DUCKPANEL_UPLOAD_TOKEN to upload. Without it the command sends nothing and exits 0.
Exit codes: 0 uploaded or nothing to do, 1 an upload failed, 2 could not start.
`;

const isHelp = (args: string[]): boolean => args.includes('--help') || args.includes('-h');

/**
 * Runs one invocation and answers its exit code: 0 done or help/version printed, 1 a command
 * failed, 2 could not start (which includes every usage error). It answers the code rather than
 * exiting, so the bin decides that and a test can call it directly.
 */
export async function main(argv: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const [command, ...rest] = argv;

  // Nothing to run is a usage error, so the help goes to stderr: stdout stays empty for a pipe.
  if (command === undefined) {
    process.stderr.write(HELP);
    return 2;
  }
  if (command === '--help' || command === '-h' || command === 'help') {
    process.stdout.write(HELP);
    return 0;
  }
  if (command === '--version' || command === '-v') {
    process.stdout.write(`${CLI_VERSION}\n`);
    return 0;
  }
  if (command !== 'sourcemaps' && command !== 'symbols' && command !== 'releases') {
    process.stderr.write(`duckpanel: unknown command "${command}". Commands: sourcemaps, symbols, releases. Run duckpanel --help\n`);
    return 2;
  }

  const help = command === 'releases' ? RELEASES_HELP : command === 'symbols' ? SYMBOLS_HELP : SOURCEMAPS_HELP;
  const [subcommand, ...args] = rest;
  if (subcommand === '--help' || subcommand === '-h') {
    process.stdout.write(help);
    return 0;
  }
  if (subcommand === undefined) {
    process.stderr.write(help);
    return 2;
  }
  const verb = command === 'releases' ? 'new' : 'upload';
  if (subcommand !== verb) {
    const token = env.DUCKPANEL_UPLOAD_TOKEN;
    const label = token ? subcommand.replaceAll(token, '[redacted]') : subcommand;
    process.stderr.write(`duckpanel ${command}: unknown subcommand "${label}". Subcommands: ${verb}\n`);
    return 2;
  }
  // Before the upload parser sees it: `runUpload` would answer "unknown option --help" and exit 2.
  if (isHelp(args)) {
    process.stdout.write(help);
    return 0;
  }

  if (command === 'releases') return runReleasesNew(args, env);
  // `env` is the environment the upload reads its token and address from; passed on, never merged.
  // `args` is everything after the verb: the upload's own flags and its directory.
  if (command === 'symbols') return runSymbolsUpload(args, env);
  return await runUpload(args, env, 'duckpanel sourcemaps upload');
}
