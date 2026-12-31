# duckpanel

The official command line for [duckpanel](https://duckpanel.io), simple and affordable product analytics.

Upload a build's source maps and native symbol files so errors point to your own code.

The command line is new; its options and its output can still change before 1.0.

## Install

```bash
npm i duckpanel --save-dev
npx duckpanel --help
```

Node 20 or newer. The package has **no runtime dependencies**: the published file is one bundle
that imports nothing but Node's own modules, so `npx duckpanel` works on a machine that installed
nothing else.

## Without Node: the self-contained file

For a build machine that has no Node (a Flutter, Unity, Godot, Rust or server build), there is
one file per platform that needs nothing installed. It has the same commands, options, output and
exit codes as the npm package. `duckpanel --version` prints `0.2.0 (standalone)` so you can tell
which one ran.

| Platform | File | Tested |
|---|---|---|
| macOS, Apple silicon | `duckpanel-darwin-arm64` | every command-level test of the npm package |
| macOS, Intel | `duckpanel-darwin-x64` | a short run, under Rosetta on Apple silicon |
| Linux x64 (glibc) | `duckpanel-linux-x64` | a short run in a Debian container, emulated on Apple silicon |
| Linux arm64 (glibc) | `duckpanel-linux-arm64` | a short run in a Debian container |
| Windows x64 | `duckpanel-windows-x64.exe` | a release and a source map upload, run on Windows 11 ARM under x64 emulation, not on an x64 processor |

A short run registers a release twice, uploads one source map and one symbol file to a local
stand-in server, and checks what was sent.

There is no file for Alpine Linux (musl) or for Windows on ARM. The files are large (about 65 MB
for macOS, 95 MB for Linux and Windows) because each carries its own JavaScript runtime.

Releases on the
[duckpanel-js releases page](https://github.com/duckpanel/duckpanel-js/releases) will carry the
files and a `SHA256SUMS` file that lists their checksums. Download the file for your platform
and `SHA256SUMS`, check the download, and make it executable:

```bash
shasum -a 256 --ignore-missing -c SHA256SUMS   # on Linux: sha256sum --ignore-missing -c SHA256SUMS
chmod +x duckpanel-linux-x64
DUCKPANEL_UPLOAD_TOKEN=dp_up_… ./duckpanel-linux-x64 releases new 1.2.3
```

The files are not signed with a developer certificate and not notarised.
macOS asks for confirmation before running a copy downloaded with a browser, and Windows may
warn about one; a copy fetched by `curl` in a build script runs without a prompt.

It differs from the npm package in these ways:

- **Proxies.** The self-contained file honours `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY`. The
  npm package ignores them.
- **Connections.** A symbol file upload opens a new connection for each file instead of
  reusing one.
- **Error wording.** When the server cannot be reached, the reason after `failed` or
  `registration failed:` is worded differently (for example `Unable to connect` where Node says
  `ECONNREFUSED`). Exit codes are the same.
- **Rosetta.** Run under Rosetta, the macOS Intel file first prints a two-line warning that the
  processor lacks AVX, then works. Use the Apple silicon file on an Apple silicon Mac.
- A `.env` file in the current folder is not read by either; both read only the real environment.
- A private certificate authority is given the same way to both, with `NODE_EXTRA_CA_CERTS`.

To build the files yourself you need [Bun](https://bun.sh) 1.3.14: run
`packages/cli/scripts/build-standalone.sh` in a checkout of this repository. The files and
`SHA256SUMS` land in `packages/cli/standalone/`.

## Register a release

Run `duckpanel releases new [<release>] [options]` in your deploy script. Use the same release
name as your app. Get an upload token from the project's Settings under "Upload tokens".

```bash
DUCKPANEL_UPLOAD_TOKEN=dp_up_… npx duckpanel releases new 1.2.3
```

Omit the name to use `DUCKPANEL_RELEASE`. Names must be 1 to 200 characters long.
Put `--` before a name that starts with a dash, as in `npx duckpanel releases new -- -preview`.

Use `--commit C`, `--branch B` and `--repository URL` to supply the commit, branch and repository.
For missing values the command checks Git first, then the CI environment. It uses Git only
when the current folder is tracked at HEAD. Use `--update-id U` to include an update identifier.
A value that none of them gives is left out, and the release is still registered without it.
The server address comes from `--url URL`, then `DUCKPANEL_URL`, then `https://ingest.duckpanel.io`.

With an upload token set and the project tracked by Git, registering HEAD also sends the
commits since the last registered release on the branch. The list includes commit IDs,
author names and email addresses, times, messages (up to 4,000 characters each) and changed
file names. It never includes file contents or diffs. The server keeps only a hash of each
email address. Set `DUCKPANEL_UPLOAD_COMMITS=false` to skip the list. A failure to send
the list never fails the build.

| Code | Meaning |
|---|---|
| 0 | The command prints `registered <release>` on success. Without `DUCKPANEL_UPLOAD_TOKEN` it explains why it sent nothing and also exits 0. |
| 1 | Registration failed. The command prints the reason. |
| 2 | The command could not start because of invalid arguments, a missing or invalid name, or an invalid server address. |

## Upload a build's maps

Three builds, three commands. In all three the token is an upload token from the project's
Settings, "Upload tokens" — a build secret, never a person's token.

After `eas update` (or `npx expo export`), from the app's root:

```bash
DUCKPANEL_UPLOAD_TOKEN=dp_up_… npx duckpanel sourcemaps upload dist
```

Every `*.map` under `dist/` that carries a debug id is uploaded; one without an id is skipped with
a word.

After a `vite build`, with the folder the `@duckpanel/web` Vite plugin kept the maps in:

```bash
DUCKPANEL_URL=https://app.example.com \
DUCKPANEL_UPLOAD_TOKEN=dp_up_… npx duckpanel sourcemaps upload --build dist-maps
```

It reads `dist-maps/web-build.json` and uploads each chunk under its own file name.

Inside a build, as the app's `package.json` script:

```json
"scripts": {
  "eas-build-on-success": "duckpanel sourcemaps upload --eas"
}
```

EAS Build runs it after a successful build with the profile's environment in place. A build whose
profile carries no token prints one line, sends nothing and exits **0**, so the build still
succeeds and its maps are simply not uploaded; a development-client profile is skipped the same
way, because its bundle has no map worth having.

`npx duckpanel sourcemaps upload --help` lists the options.

### Register a release with the maps

Add `--release 1.2.3` to any of the three commands to register the release before uploading.
The command uses `--release` first, then `DUCKPANEL_RELEASE`, then the release in
`web-build.json` for `--build`. Without a name it skips registration. It takes the commit,
branch and repository from the build file when available, then checks Git and CI for missing values.

On success it prints `registered release <name>`. If the name differs from the build file's
release or the file supplies none, it reminds you to pass the same release to `init`.
If registration fails, it prints one warning and continues. Registration never changes the upload exit code.

Registration needs `DUCKPANEL_UPLOAD_TOKEN`, like the upload itself. Without a token
`sourcemaps upload` fails with exit code 2 and sends nothing, in `--build` mode too, so a CI job
that lacks the token fails at that line; only an `--eas` run treats a missing token as nothing to
do and exits 0. An `--eas` run in a development profile sends nothing at all.

### Source map environment

| Variable | What it is |
|---|---|
| `DUCKPANEL_UPLOAD_TOKEN` | The project's upload token (Settings, Upload tokens). Required, except in a `--eas` run, where it may be absent. |
| `DUCKPANEL_URL` | The command checks `--url`, then `DUCKPANEL_URL`, then `app.json`. It defaults to `https://ingest.duckpanel.io`. |
| `EAS_BUILD_PROFILE`, `EAS_BUILD_PLATFORM` | Read only by `--eas`: which profile is building, and which platform's map to send. |

### Source map exit codes

| Code | Meaning |
|---|---|
| 0 | Every map uploaded, or nothing to do, or help/version asked for |
| 1 | A map did not upload (the rest were still tried) |
| 2 | The command could not start: no token outside an `--eas` run, no directory, nothing to upload, an unknown option |

## The SDKs ship the same command

`@duckpanel/web` and `@duckpanel/react-native` also install this upload as
`duckpanel-upload-sourcemaps` — the same command, already inside the SDK, nothing extra to
install. `npx duckpanel-upload-sourcemaps dist` and `npx duckpanel sourcemaps upload dist` do the
same thing; only the name each line starts with differs.

See the [web SDK](https://www.npmjs.com/package/@duckpanel/web) for Vite setup and the [React Native SDK](https://www.npmjs.com/package/@duckpanel/react-native) for Metro and Expo setup.

## Upload a build's symbol files

```bash
npx duckpanel symbols upload <path…> [--url U] [--wait [--timeout S]] [--strict] [--dart-obfuscation-map <file>] [--il2cpp-line-map <file>]
```

Pass one or more files or folders. The command walks folders recursively, skips symbolic
links and identifies files by their contents. It checks each file's SHA-256 fingerprint
with the server and streams new files with gzip compression.
When the server says it is busy, the command waits up to 10 minutes in total for it to catch up, then stops with exit 1.
HTTP 401, 409 and 503 without a Retry-After header end the run immediately, while a 429 makes the command print how long it will wait before retrying.

The command skips object files and CMake build folders because they contain temporary files
the app never loads. It skips extra copies of the same library, keeping the copy with debug info.

| Kind | What the command looks for |
|---|---|
| dSYM | Mach-O files under `*.dSYM/Contents/Resources/DWARF/` |
| Dart symbols (macOS/iOS) | A thin Mach-O whose name ends in `.symbols`. Other loose Mach-O files are skipped. |
| ELF | A `.debug_info`, `.zdebug_info` or `.symtab` section |
| PDB | The Microsoft MSF 7.00 signature |
| Portable PDB | The `BSJB` signature |
| R8 / ProGuard mapping | Text whose leading `#` lines carry `# pg_map_id: <hex>` (Android Gradle Plugin 8+ writes `app/build/outputs/mapping/release/mapping.txt`) |

Use `--dart-obfuscation-map <file>` to upload a Dart JSON array after the symbol files, once per distinct build ID.
The CLI reads the ID from each `.symbols` file's GNU build ID note (`NT_GNU_BUILD_ID`, lowercase hex) for ELF
or its `LC_UUID` command (lowercase dashed UUID) for thin Mach-O.
If it finds no build ID, the command exits 2 before uploading anything.
Dart crashes on Apple platforms are not matched to their symbols yet.

The command skips mappings without a valid `pg_map_id` because the server cannot match them to reports.

Set `DUCKPANEL_UPLOAD_TOKEN` to the project's upload token in your build secrets.
The server address comes from `--url`, then `DUCKPANEL_URL`, then
`https://ingest.duckpanel.io`. This command ignores `app.json`.

| Exit code | Meaning |
|---|---|
| 0 | Uploads were accepted or already present, or there was no token or no symbol file. Conversion may still be running. |
| 1 | An upload failed, conversion failed or timed out under `--wait`, or `--strict` flagged a skipped failed or too large file. |
| 2 | A path is missing or an option is invalid. A file given with `--dart-obfuscation-map` or `--il2cpp-line-map` is not a map, or its libraries were not found. |

Large builds will hit the server's limit of 30 calls per minute per token (one check and one upload per new file), so the CLI prints how long it will wait and then waits.

The CLI re-sends a file marked too large only if the server returns `resend: true` or omits `resend` and includes “upload it again” in the reason.
It warns and skips all other files marked too large and all files marked failed.
By default that warning leaves the exit code at 0. Use `--strict` to make it exit 1.

With `--wait`, the command checks pending files, including those already on the server,
immediately after uploads and every 5 seconds. It prints debug IDs for completed files.
If a file sent by this run ends as failed or too large, the command exits 1.
It also exits 1 if any file is still pending at the deadline. Use `--timeout S` only
with `--wait` to set a non-negative whole number of seconds (default 600).
Rate-limit delays during polling count toward this limit.
With `--timeout 0`, the command uploads files and makes no further checks, reporting any pending files as still waiting.

### Unity IL2CPP line maps

A line map shows the C# file and line in native IL2CPP crashes.
Unity writes `LineNumberMappings.json` when the duckpanel Unity package's line map option is on.
The package turns it on when you set an upload token and uploads the map itself for normal builds.
Use `--il2cpp-line-map` for an **exported Android Gradle project** or when CI exports from Unity and builds elsewhere.

Run these commands from the root of the exported Gradle project:

```bash
./gradlew assembleRelease   # or bundleRelease
DUCKPANEL_UPLOAD_TOKEN=dp_up_… npx duckpanel symbols upload \
  --il2cpp-line-map unityLibrary/src/main/Il2CppOutputProject/Source/il2cppOutput/Symbols/LineNumberMappings.json \
  .
```

Run the upload after Gradle has built `libil2cpp.so`.
The CLI finds `libil2cpp.so` for each ABI and reads its GNU build ID even from stripped copies.
It uploads the native libraries as usual, then the map once per build ID.
If the server already has the map for that library, the CLI skips it.

For an exported Xcode project, pass the map in the project and the folder holding
`UnityFramework.framework.dSYM`, such as an archive's `dSYMs` folder:

```bash
npx duckpanel symbols upload \
  --il2cpp-line-map "<xcode project>/Il2CppOutputProject/Source/il2cppOutput/Symbols/LineNumberMappings.json" \
  "<MyGame.xcarchive>/dSYMs"
```

The CLI uses each slice's UUID. For macOS players, pass `GameAssembly.dylib` or its dSYM.
If the CLI finds no `libil2cpp.so`, `GameAssembly.dylib` or `UnityFramework` under the given paths,
it prints one line and exits 2 without uploading anything.

Unzip `symbols.zip` first. The CLI cannot read archives.
Point it at one build's output only. Every IL2CPP library under the given paths gets the same map.
Windows (`GameAssembly.dll`) is not supported.
