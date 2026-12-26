#!/usr/bin/env node
/**
 * The device runner: builds the fixture app with this package installed, as Release, for the iOS
 * simulator and the Android emulator, launches it once per scenario and checks the batches it
 * sends to a local capture server. Not part of `check.sh`: it needs Xcode, CocoaPods, the Android
 * SDK and its NDK, and a build takes minutes.
 *
 *   node test/device/run.mjs [--platform ios|android] [--keep] [scenario …]
 *
 * The crash scenarios (`sigsegv` and `abort` on both platforms; `nsexception` on iOS; `systemcrash`, `jvmcrash`
 * and `exitcrash` on Android; `jsfatal`, an uncaught JS throw, on both) crash the app from the fixture's own native code, Kotlin or Swift, relaunch it and
 * check the report it sends about the crashed run, including that its time lies between the crashed run's
 * launch and the relaunched run's first event. A second relaunch must then send no error: one death, one report. The Expo template's Release build runs R8
 * (`android.enableMinifyInReleaseBuilds`): the JVM crash's frames then carry R8's map id, and its mapping file
 * names the fixture's hook. On iOS each crash leaves a system crash report (`.ips`) in
 * ~/Library/Logs/DiagnosticReports: the runner lists that folder before and after and deletes only the app's
 * new reports.
 *
 * The screenshot scenarios draw a text, a text field, an image, a view marked masked, a layer of a class the
 * SDK does not know and a view marked safe, raise an unhandled error and take the screenshot the SDK uploads: each
 * hidden rectangle must be one dark colour and the safe one must not (`screenshotraw`, with masking off, shows what
 * was drawn there). The pictures are kept in `DUCKPANEL_PROOF_DIR` (default `duckpanel-screenshots` in the system
 * temp dir). The `shot…` scenarios make masking unprovable (too many layers or views, a rect that is not finite, the main
 * thread busy past the deadline, a view marked no-capture, no window in the foreground; on Android also a
 * `FLAG_SECURE` window and a view animation in progress): no screenshot while that holds, one once it is undone.
 * `shotrect` is iOS only (Android's rects are whole pixels, clipped to the window); `shotsecure` and `shotanim`
 * are Android only.
 *
 * `rageclick` taps the `pay` button five times, then a text field five times, expecting one rage click on
 * `#pay`. Android uses `adb shell input tap` 150 ms apart. iOS uses a UI test with Xcode's XCUITest.
 * Every crash scenario groups the crashed run under `company: acme`; its report must carry that account.
 *
 * The `logs` and `logsearly` scenarios write one line to the OS log from the fixture's native code and one JS `console.log` line,
 * then raise an unhandled error with `attachLogs`: the uploaded log must carry both, the JS line once (React
 * Native's own copy of it in the OS log left out). The log is kept as `<platform>-<scenario>.txt` in `DUCKPANEL_PROOF_DIR`.
 *
 * Everything is built in one fresh directory under the system temp dir, deleted at the end
 * (`--keep` leaves it for a look). It boots its own simulator (`dp-rn-native`, created if missing,
 * deleted at the end) and its own headless emulator (`-read-only -no-snapshot`), and stops only
 * those.
 *
 * Environment: `DEVELOPER_DIR` (default /Applications/Xcode.app/Contents/Developer),
 * `ANDROID_HOME` (default ~/Library/Android/sdk), `JAVA_HOME` (default Android Studio's JDK),
 * `DUCKPANEL_SIM` (default dp-rn-native), `DUCKPANEL_AVD` (default Medium_Phone_API_37.0), `DUCKPANEL_EMULATOR_PORT`
 * (default 5584), `ANDROID_ADB_SERVER_PORT` (default 5199: its own adb
 * server, so another tool restarting the shared one on 5037 cannot drop the emulator mid-run; a server
 * it started is killed at the end).
 */
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, symlinkSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { launchedEvents } from './events.mjs';

const appStarts = (events) => {
  const starts = events.filter(e => e.event === '$app_start');
  return [
    ['exactly one cold start', starts.filter(e => e.props?.$start_kind === 'cold').length === 1],
    ['warm start after return', starts.some(e => e.props?.$start_kind === 'warm')],
    ['durations within bounds', starts.every(e => e.props?.$duration_ms > 0 && e.props.$duration_ms < 60000)],
  ];
};

/** The platform being run, and on iOS the built app binary, for the hang checks. */
const target = { platform: undefined, binary: undefined, api: 0, buildId: undefined, logcatPcs: undefined,
  launchTime: 0, relaunchedAt: 0 };

/** The Mach-O UUID `dwarfdump --uuid` reads from the built binary for an arch, lower-case. */
function dwarfUuid(arch) {
  const line = out('xcrun', ['dwarfdump', '--uuid', target.binary]).split('\n').find(l => l.includes(`(${arch})`));
  return /UUID: ([0-9A-F-]+)/i.exec(line ?? '')?.[1].toLowerCase();
}

/** The fixture's crash scenarios: the run crashes, and the next launch (`report`) sends the report. */
const CRASHES = {
  sigsegv: { type: 'SIGSEGV', message: 'Invalid memory access', platforms: ['ios', 'android'] },
  abort: { type: 'SIGABRT', message: 'Abort', abortMessage: 'duckpanel test abort', platforms: ['ios', 'android'] },
  // API 31+ only: no record of ours, so Android's record alone, with the run file's context.
  systemcrash: { type: 'SIGSEGV', message: 'Invalid memory access', system: true, platforms: ['android'] },
  exitcrash: { type: 'CRASH', system: true, exit: true, platforms: ['android'] },
  jvmcrash: { type: 'IllegalStateException', message: 'duckpanel test JVM crash', jvm: true, platforms: ['android'] },
  nsexception: { type: 'DuckpanelTestException', message: 'duckpanel test NSException', objc: true, platforms: ['ios'] },
  jsfatal: { type: 'Error', message: 'duckpanel test JS fatal', js: true, platforms: ['ios', 'android'] },
};
const HOOKS_LIB = 'libduckpanel_test_hooks.so';
const hex = value => { try { return BigInt(value); } catch { return undefined; } };

/** A crash report sent at the next launch: that run's context, Android's or our frames, the build id. */
function crashChecks(events, name) {
  const crash = CRASHES[name];
  const sid = events.find(e => e.event === 'device scenario' && e.props?.scenario === name)?.props?.$session_id;
  const errors = events.filter(e => e.event === '$error' && e.props?.$error_type === crash.type);
  const p = errors[0]?.props ?? {};
  const frames = Array.isArray(p.$frames) ? p.$frames : [];
  const modules = Array.isArray(p.$modules) ? p.$modules : [];
  const hooks = modules.findIndex(m => m.name === HOOKS_LIB);
  const ours = frames.map((f, i) => ({ f, i })).filter(({ f }) => f.module === hooks && hooks >= 0);
  const tombstone = target.api >= 31;
  const context = [
    ['exactly one report of the crash', errors.length === 1],
    ...crashTime(errors[0]),
    ["the crashed run's account", JSON.stringify(p.$groups) === '{"company":"acme"}'],
    ["the crashed run's release, app version, environment and session", p.$release === 'crash-run' &&
      p.$app_version === '9.9.9-crash' && p.$environment === 'development' && !!sid && p.$session_id === sid],
    crash.system
      ? ['no screen or trail saved: none sent', p.$screen_name === undefined && Array.isArray(p.$trail) && p.$trail.length === 0]
      : ["the crashed run's screen and trail", p.$screen_name === 'Crash test' &&
        Array.isArray(p.$trail) && JSON.stringify(p.$trail).includes('device scenario')],
  ];
  if (crash.exit) return [...context,
    ['fatal unhandled exit', p.$mechanism === 'exit' && p.$fatal === true && p.$handled === false],
    ['no duplicate report', events.filter(e => e.event === '$error').length === 1],
  ];
  if (crash.js) return [...context, ...jsChecks(errors[0])];
  if (crash.jvm) return [...context, ...jvmChecks(events, p, frames)];
  if (crash.objc) return [...context, ...objcChecks(events, p, frames)];
  if (target.platform === 'ios') return [...context, ...iosSignalChecks(p, frames, modules, name)];
  const checks = [
    ...context,
    ['fatal signal report', p.$fatal === true && p.$handled === false && p.$mechanism === 'signal'],
    ['frames reach the fixture library, in_app only there', ours.length >= 2 && ours.every(({ f }) => f.in_app === true) &&
      frames.filter(f => f.in_app).every(f => f.module === hooks)],
    ['fixture library debug_id equals readelf -n', hooks >= 0 && modules[hooks].debug_id === target.buildId],
  ];
  if (tombstone) {
    const pcs = new Set(target.logcatPcs ?? []);
    checks.push(
      ["Android's frames (named)", frames.some(f => typeof f.function === 'string' && f.function.length > 0)],
      ['message', p.$error_message === (crash.abortMessage ?? crash.message)],
      ['top frame as Android has it, callers +4', ours.length > 0 && ours.every(({ f, i }) => {
        const rel = hex(f.addr) - hex(modules[hooks].base);
        return pcs.has(i === 0 ? rel : rel - 4n);
      }) && ours.some(({ i }) => i > 0)],
    );
  } else {
    checks.push(
      ['our frames (unnamed)', frames.length > 0 && frames.every(f => f.function === undefined)],
      ['message', p.$error_message === crash.message],
    );
  }
  if (name !== 'abort') checks.push(['top frame in the fixture library', frames[0]?.module === hooks && hooks >= 0]);
  return checks;
}

/**
 * The recovered report's event time is the crash's: no earlier than the crashed run's launch and earlier than
 * the first event the relaunched process sends.
 */
function crashTime(error) {
  const relaunched = events.slice(target.relaunchedAt);
  const sid = relaunched.find(e => e.event === 'device scenario' && e.props?.scenario === 'report')?.props?.$session_id;
  const first = Math.min(...relaunched.filter(e => sid && e.props?.$session_id === sid).map(e => e.time));
  return [["the crash's time: after the crashed run's launch, before the relaunched run's first event",
    Number.isFinite(error?.time) && Number.isFinite(first) && error.time >= target.launchTime && error.time < first]];
}

/** A signal on iOS: frames walked from the fault, through the fixture's code in the app binary. */
function iosSignalChecks(p, frames, modules, name) {
  const app = modules.findIndex(m => m.name === basename(target.binary));
  const ours = frames.filter(f => f.module === app && app >= 0);
  const checks = [
    ['fatal signal report', p.$fatal === true && p.$handled === false && p.$mechanism === 'signal'],
    ['message', p.$error_message === CRASHES[name].message],
    ['frames reach the app, in_app only there', ours.length >= 2 && ours.every(f => f.in_app === true) &&
      frames.filter(f => f.in_app).every(f => f.module === app)],
    ['every address is a plain user address (pointer-auth bits stripped)',
      frames.length > 0 && frames.every(f => hex(f.addr) !== undefined && hex(f.addr) < 1n << 48n)],
    ['app module debug_id equals dwarfdump --uuid', app >= 0 && modules[app].debug_id === dwarfUuid(modules[app].arch)],
  ];
  if (name !== 'abort') checks.push(['top frame in the app', frames[0]?.module === app && app >= 0]);
  else checks.push(['abort named among the system frames', frames.some(f => /abort|pthread_kill/.test(f.function ?? ''))]);
  return checks;
}

/** An uncaught NSException: text frames through the fixture's hook, and nothing sent once it started. */
function objcChecks(events, p, frames) {
  return [
    ['fatal exception report', p.$fatal === true && p.$handled === false && p.$mechanism === 'exception'],
    ['message', p.$error_message === CRASHES.nsexception.message],
    ['text frames, starting in the app', frames.length > 0 && frames.every(f => typeof f.function === 'string' && f.addr === undefined) &&
      frames[0].in_app === true && frames[0].file === basename(target.binary)],
    ['nothing sent after the crash started', target.sentAfterCrash === 0],
    ['what JS tracked meanwhile went at the next launch',
      events.filter(e => e.event === 'after crash').length > target.sentAfterCrash],
  ];
}

/**
 * A JS fatal: its own report and nothing else, though React Native turned it into a native crash (an NSException,
 * or a JVM exception and an exit record), and it went only from the relaunched process.
 */
function jsChecks(error) {
  const p = error?.props ?? {};
  const all = events.slice(launchedAt).filter(e => e.event === '$error');
  return [
    ['fatal unhandled JS report', p.$fatal === true && p.$handled === false && p.$mechanism === 'exception' &&
      p.$error_message === CRASHES.jsfatal.message && Array.isArray(p.$frames) && p.$frames.length > 0],
    [`no other report: no native, system or exit record (sent: ${all.map(e => `${e.props?.$error_type}/${e.props?.$mechanism}`).join(', ') || 'none'})`, all.length === 1 && all[0] === error],
    ['sent by the relaunched process, not the crashing one', !!error && events.indexOf(error) >= target.relaunchedAt],
    ['nothing sent after the crash started', target.sentAfterCrash === 0],
  ];
}

/** One death, one report: once the report is in, a second relaunch sends no error. */
async function relaunchAgain(name, launch) {
  const from = events.length;
  launch();
  const ran = () => events.slice(from).some(e => e.event === 'device scenario' && e.props?.scenario === 'report');
  const deadline = Date.now() + WAIT_MS;
  while (!ran() && Date.now() < deadline) await sleep(250);
  await sleep(3000);
  const errors = events.slice(from).filter(e => e.event === '$error');
  const ok = ran() && errors.length === 0;
  console.log(`  ${ok ? 'PASS' : 'FAIL'} ${name}: a second relaunch sends no error (${ran() ? 'ran' : 'did not run'}, ${errors.length} errors${
    errors.length ? `: ${errors.map(e => `${e.props?.$error_type} ${e.props?.$mechanism}`).join(', ')}` : ''})`);
  return ok;
}

/** An uncaught Kotlin exception: text frames from the fixture's hook, and nothing sent once it started. */
function jvmChecks(events, p, frames) {
  const checks = [
    ['fatal exception report', p.$fatal === true && p.$handled === false && p.$mechanism === 'exception'],
    ['message', p.$error_message === CRASHES.jvmcrash.message],
    ['text frames only', frames.length > 0 && frames.every(f => typeof f.function === 'string' && f.addr === undefined)],
    ['nothing sent after the crash started', target.sentAfterCrash === 0],
    ['what JS tracked meanwhile went at the next launch',
      events.filter(e => e.event === 'after crash').length > target.sentAfterCrash],
  ];
  if (target.mapping === undefined) {
    checks.push(['top frame is the fixture hook, in_app', frames[0]?.function === 'dev.duckpanel.fixture.hooks.FixtureCrash.fail' &&
      frames[0].file === 'FixtureCrash.kt' && frames[0].in_app === true]);
  } else {
    checks.push(
      ['top frame in_app, retraced by mapping.txt to the fixture hook', frames[0]?.in_app === true &&
        retrace(frames[0]).some(name => name.startsWith('dev.duckpanel.fixture.hooks.FixtureCrash.fail('))],
      ["frames carry R8's map id (mapping.txt pg_map_id)", !!target.mapId &&
        frames.some(f => f.file === `r8-map-id-${target.mapId}`)],
    );
  }
  return checks;
}

/**
 * The original methods mapping.txt gives for an R8-renamed text frame: the lines under its class that
 * map to its method name and whose range holds its line (an inlined frame has several).
 */
function retrace(frame) {
  const renamed = frame?.function?.replace(/\.[^.]+$/, '');
  if (!renamed || target.mapping === undefined) return [];
  const method = frame.function.slice(renamed.length + 1);
  const lines = target.mapping.split('\n');
  const start = lines.findIndex(l => l.endsWith(` -> ${renamed}:`));
  const found = [];
  for (const line of start < 0 ? [] : lines.slice(start + 1)) {
    if (!line.startsWith(' ')) {
      if (line.startsWith('#')) continue;
      break;
    }
    const m = /^\s+(\d+):(\d+):(?:\S+ )?(\S+?)(?::\d+(?::\d+)?)? -> (\S+)$/.exec(line);
    if (m && m[4] === method && Number(m[1]) <= frame.line && frame.line <= Number(m[2])) found.push(m[3]);
  }
  return found;
}

/** The GNU build id `llvm-readelf -n` prints for the fixture library as built for arm64. */
function readelfBuildId(dir) {
  const lib = out('find', [dir, '-path', `*arm64-v8a/${HOOKS_LIB}`]).split('\n')[0];
  const ndk = join(env.ANDROID_HOME, 'ndk');
  const readelf = out('find', [ndk, '-name', 'llvm-readelf', '-path', '*prebuilt*']).split('\n')[0];
  return /Build ID: ([0-9a-f]+)/.exec(out(readelf, ['-n', lib]))?.[1];
}

const PROOF_DIR = process.env.DUCKPANEL_PROOF_DIR ?? join(tmpdir(), 'duckpanel-screenshots');
/** Attachment uploads by id: their Content-Type and bytes. */
const uploaded = new Map();
const pictures = new Map();

/** The screenshot an error report lists, and its upload if it arrived. */
function shotOf(error) {
  const listed = (error?.props?.$attachments ?? []).find(a => a.kind === 'screenshot');
  return { listed, upload: listed && uploaded.get(listed.id) };
}

const isJpeg = (shot) => !!shot.upload && shot.upload.type === 'image/jpeg' && shot.upload.body[0] === 0xff &&
  shot.upload.body[1] === 0xd8 && shot.upload.body.length === shot.listed.bytes;

/** The uploaded JPEG, kept as proof (and as PNG), decoded through `sips` to a bitmap. */
function picture(name, body) {
  if (pictures.has(name)) return pictures.get(name);
  mkdirSync(PROOF_DIR, { recursive: true });
  const jpg = join(PROOF_DIR, `${target.platform}-${name}.jpg`);
  writeFileSync(jpg, body);
  out('sips', ['-s', 'format', 'png', jpg, '--out', jpg.replace(/\.jpg$/, '.png')]);
  const bmp = join(target.work, `${name}.bmp`);
  out('sips', ['-s', 'format', 'bmp', jpg, '--out', bmp]);
  const b = readFileSync(bmp);
  const offset = b.readUInt32LE(10), width = b.readInt32LE(18), rows = b.readInt32LE(22), bits = b.readUInt16LE(28);
  if (b.readUInt32LE(30) !== 0 || (bits !== 24 && bits !== 32)) throw new Error(`${bmp}: unexpected bitmap format`);
  const height = Math.abs(rows), size = bits / 8, stride = Math.ceil(width * size / 4) * 4;
  const pixel = (x, y) => {
    const i = offset + (rows > 0 ? height - 1 - y : y) * stride + x * size;
    return [b[i + 2], b[i + 1], b[i]];
  };
  const decoded = { width, height, pixel, path: jpg };
  pictures.set(name, decoded);
  console.log(`  saved ${jpg} (${width}×${height}, ${body.length} bytes) and its PNG`);
  return decoded;
}

/**
 * The distinct colours inside a rect given in window points, 20 pixels in from each edge: a JPEG keeps a solid
 * block exactly solid only away from its edges.
 */
function colours(image, rect, factor) {
  const [x, y, w, h] = rect, inset = 20, found = new Set();
  for (let py = Math.ceil(y * factor) + inset; py < Math.floor((y + h) * factor) - inset; py++) {
    for (let px = Math.ceil(x * factor) + inset; px < Math.floor((x + w) * factor) - inset; px++) {
      found.add(image.pixel(px, py).join(','));
    }
  }
  return [...found];
}
const dark = c => c.length === 1 && c[0].split(',').every(v => Number(v) <= 8);

/** The masked (or, for `screenshotraw`, unmasked) screenshot of the fixture's views. */
function pictureChecks(events, name) {
  const layout = events.find(e => e.event === 'shot layout')?.props;
  const errors = events.filter(e => e.event === '$error' && e.props?.$error_message === 'duckpanel test screenshot');
  const shot = shotOf(errors[0]);
  const checks = [
    ['exactly one report of the error', errors.length === 1],
    ['one screenshot listed and uploaded as JPEG', !!shot.listed && isJpeg(shot)],
    ['the fixture drew the unknown layer', layout?.unknown === true],
  ];
  if (!checks.every(([, ok]) => ok) || !layout) return checks;
  const image = picture(name, shot.upload.body);
  const rects = JSON.parse(layout.rects);
  const factor = Math.max(image.width, image.height) / Math.max(layout.width, layout.height);
  checks.push(['at most 1,280 pixels on the longest side', Math.max(image.width, image.height) <= 1280]);
  const found = Object.fromEntries(Object.entries(rects).map(([key, rect]) => [key, colours(image, rect, factor)]));
  console.log(`  ${name} colours per rect (${factor.toFixed(3)} px/pt): ${Object.entries(found).map(([key, c]) =>
    `${key} ${c.length}${c.length === 1 ? ` (${c[0]})` : ''}`).join(', ')}`);
  const masked = name === 'screenshot';
  for (const key of ['text', 'field', 'image', 'masked', 'unknown']) {
    const c = found[key] ?? [];
    if (masked) checks.push([`${key} hidden: one dark colour`, c.length > 0 && dark(c)]);
    else if (key === 'masked' || key === 'unknown') checks.push([`${key} drawn: not dark`, c.length > 0 && !dark(c)]);
    else checks.push([`${key} drawn: more than one colour`, c.length > 1]);
  }
  checks.push(['safe view shown: more than one colour', (found.safe ?? []).length > 1]);
  return checks;
}

/** What each `shot…` scenario's condition reports once applied. */
const CONDITIONS = {
  shotlayers: applied => Number(applied) > 20000,
  shotrect: applied => applied === 'true',
  shotdeadline: applied => applied === 'true',
  shotnocapture: applied => applied === 'true',
  shotwindow: applied => applied === 'background',
  shotsecure: applied => applied === 'true',
  shotanim: applied => applied === 'true',
};
const SHOT_PLATFORMS = { shotrect: ['ios'], shotsecure: ['android'], shotanim: ['android'] };

function failClosedChecks(events, name) {
  const error = message => events.find(e => e.event === '$error' && e.props?.$error_message === message);
  const first = error('duckpanel test screenshot 1');
  const second = shotOf(error('duckpanel test screenshot 2'));
  const applied = events.find(e => e.event === 'shot condition')?.props?.applied;
  return [
    [`condition applied (${applied})`, CONDITIONS[name](applied)],
    ['no screenshot while it holds', !!first && first.props.$attachments === undefined],
    ['a screenshot once it is undone', !!second.listed && isJpeg(second)],
  ];
}

const NATIVE_LINE = 'duckpanel fixture native line';
const JS_LINE = 'duckpanel fixture js line';

/** The `logs` scenario's error, the log it lists, and that log's upload and lines once it arrived. */
function logOf(events) {
  const error = events.find(e => e.event === '$error' && e.props?.$error_message === 'duckpanel test logs');
  const listed = (error?.props?.$attachments ?? []).filter(a => a.kind === 'log');
  const upload = listed[0] && uploaded.get(listed[0].id);
  let text;
  try { text = upload && gunzipSync(upload.body).toString('utf8'); } catch { /* not gzip: checked below */ }
  return { error, listed, upload, lines: text ? text.split('\n') : [] };
}

/** The uploaded log carries the fixture's native line and its JS console line, that one once, in time order. */
function logChecks(events) {
  const { error, listed, upload, lines } = logOf(events);
  const native = lines.filter(l => l.includes(NATIVE_LINE));
  const js = lines.filter(l => l.includes(JS_LINE));
  const shape = target.platform === 'ios'
    ? /^\S+Z notice dev\.duckpanel\.fixture\[fixture\] duckpanel fixture native line$/
    : /^\S+Z info DuckpanelFixture: duckpanel fixture native line$/;
  return [
    ['one unhandled error lists one log', !!error && error.props.$handled === false && listed.length === 1],
    ['log uploaded as gzip text/plain of the listed size', !!upload && upload.type === 'text/plain' &&
      upload.body[0] === 0x1f && upload.body[1] === 0x8b && upload.body.length === listed[0].bytes],
    ['native line present, from the OS log', native.length === 1 && shape.test(native[0])],
    ['JS console line present exactly once, from the console wrapper', js.length === 1 &&
      /^\S+Z log duckpanel fixture js line$/.test(js[0])],
    // The fixture logs the native line first, but that call is dispatched through the module bridge, so the
    // system can stamp it a few ms after the console line: it passes when it is before the JS line or at most
    // 50 ms after it.
    ['native line before the JS line, or at most 50 ms after it (time order)', native.length === 1 && js.length === 1 &&
      Date.parse(native[0].slice(0, native[0].indexOf(' '))) <= Date.parse(js[0].slice(0, js[0].indexOf(' '))) + 50],
    ["React Native's echo of the console left out", lines.length > 0 &&
      !lines.some(l => l.includes('com.facebook.react.log') || / ReactNativeJS: /.test(l))],
    ['at most 500 lines of at most 2 KiB', lines.length > 0 && lines.length <= 500 &&
      lines.every(l => Buffer.byteLength(l) <= 2048)],
  ];
}

/** How often React Native's own copy of the JS line is in the OS log: what the native log reader leaves out. */
function echoInOsLog() {
  try {
    const text = target.platform === 'ios'
      ? out('xcrun', ['simctl', 'spawn', target.udid, 'log', 'show', '--last', '5m', '--style', 'compact', '--predicate',
        `subsystem == "com.facebook.react.log" AND eventMessage CONTAINS "${JS_LINE}"`])
      : adb('logcat', '-d', '-v', 'threadtime', '-s', 'ReactNativeJS');
    return text.split('\n').filter(l => l.includes(JS_LINE)).length;
  } catch (err) {
    return `unknown (${err.message.split('\n')[0]})`;
  }
}

const hangErrors = events => events.filter(e => e.event === '$error' && e.props?.$error_type === 'Hang');

/** What each scenario must send. Every scenario's app side ends with `track('device scenario')`. */
function timingRows(events) {
  const rows = events.find(e => e.event === 'log timing')?.props?.rows;
  return rows ? JSON.parse(rows) : [];
}

function printTiming(rows) {
  const labels = ['cold', ...['warm', '10 s', 'reused'].flatMap(group =>
    Array.from({ length: 5 }, (_, i) => `${group} ${i + 1}`))];
  console.table(rows.map(([open, get, iterate, entries, found], i) => ({
    case: labels[i], 'open ms': open, 'getEntries ms': get, 'iterate ms': iterate,
    entries, found: found < 0 ? 'error' : Boolean(found),
  })));
}

const SCENARIOS = {
  // The runner sends the app to the background and back once the scenario's track arrives.
  appstart: appStarts,
  frames: events => {
    const stats = events.filter(e => e.event === '$frame_stats' && e.props?.$scene === 'Frame test');
    return [
      ['frames received', stats.some(e => e.props.$buckets.some(n => n > 0))],
      // Bucket 12 includes exactly 700 ms. Frozen frames are strictly above it.
      ['UI block recorded above 700 ms', stats.some(e => e.props.$buckets.slice(13).some(n => n > 0))],
    ];
  },
  // The UI thread sleeps 3 s: one hang error with the main thread's stack.
  hang: events => {
    const errors = hangErrors(events);
    const p = errors[0]?.props ?? {};
    const frames = Array.isArray(p.$frames) ? p.$frames : [];
    const checks = [
      ['exactly one Hang error', errors.length === 1],
      ['mechanism hang, unhandled, not fatal', p.$mechanism === 'hang' && p.$handled === false && p.$fatal === false],
    ];
    if (target.platform === 'ios') {
      const app = (p.$modules ?? []).find(m => m.name === basename(target.binary));
      checks.push(
        ['main thread frames reach usleep and the app', frames.some(f => /usleep|nanosleep/.test(f.function ?? '')) &&
          frames.some(f => f.kind === 'native' && f.in_app && p.$modules?.[f.module] === app)],
        ['app module debug_id equals dwarfdump --uuid', !!app && app.debug_id === dwarfUuid(app.arch)],
      );
    } else {
      // A Release build renames the hook's own class, so the main looper proves the thread.
      checks.push(['main looper frames reach Thread.sleep',
        frames[0]?.function?.startsWith('java.lang.Thread.sleep') &&
        frames.some(f => f.function === 'android.os.Looper.loop')]);
    }
    return checks;
  },
  screenshot: pictureChecks,
  screenshotraw: pictureChecks,
  logtiming: events => [['16 store measurements', timingRows(events).length === 16]],
  logs: logChecks,
  logsearly: logChecks,
  ...Object.fromEntries(Object.keys(CONDITIONS).map(name => [name, failClosedChecks])),
  sigsegv: crashChecks,
  abort: crashChecks,
  systemcrash: crashChecks,
  jvmcrash: crashChecks,
  exitcrash: crashChecks,
  nsexception: crashChecks,
  jsfatal: crashChecks,
  // Five real taps on the `pay` button, then five on a text field (Android: `input tap`; iOS: XCUITest): one rage click, on `pay` only.
  rageclick: events => {
    const sent = events.filter(e => e.event === '$frustration');
    const p = sent[0]?.props ?? {};
    return [
      ['exactly one $frustration', sent.length === 1],
      ['rage click on #pay', p.$kind === 'rage_click' && typeof p.$target === 'string' && p.$target.endsWith('#pay')],
      ['count 3 to 5, position in thousandths', p.$count >= 3 && p.$count <= 5 &&
        [p.$x, p.$y].every(v => Number.isInteger(v) && v >= 0 && v <= 1000)],
      ['session, no super properties or accounts', typeof p.$session_id === 'string' && !('$groups' in p) && !('$locale' in p)],
    ];
  },
  // The same, with the SDK started 3 s after launch: the cold start is measured from launch anyway.
  latestart: appStarts,
  native: (events) => [
    ['DuckpanelNative started', events.some(e => e.event === 'native version' && e.props?.started === true)],
    ['DuckpanelNative.version() returned a version', events.some(e =>
      e.event === 'native version' && typeof e.props?.version === 'string' && e.props.version.length > 0)],
  ],
  // The app starts with the package installed and no native feature: it identifies and tracks.
  // Run twice in a row, the second run is already identified: its identify() is a no-op and sends nothing.
  start: (events, name) => [
    ['identified as device-user ($identify sent, or already identified)',
      events.some(e => e.event === 'device scenario' && e.props?.scenario === name && e.distinct_id === 'device-user') &&
      events.filter(e => e.event === '$identify').every(e => e.distinct_id === 'device-user')],
    ['scenario track sent', events.some(e => e.event === 'device scenario' && e.props?.scenario === name)],
  ],
};

const BUNDLE_ID = 'dev.duckpanel.fixture';
const SIM_NAME = process.env.DUCKPANEL_SIM ?? 'dp-rn-native';
const EMULATOR_PORT = Number(process.env.DUCKPANEL_EMULATOR_PORT ?? 5584);
const SERIAL = `emulator-${EMULATOR_PORT}`;
const WAIT_MS = 60_000;

const pkg = new URL('../..', import.meta.url).pathname;
const args = process.argv.slice(2);
const keep = args.includes('--keep');
const platformAt = args.indexOf('--platform');
const platforms = platformAt >= 0 ? [args[platformAt + 1]] : ['ios', 'android'];
const picked = args.filter((a, i) => !a.startsWith('--') && (platformAt < 0 || i !== platformAt + 1));
const symbols = picked.length === 1 && picked[0] === 'symbols';
const names = symbols ? [] : picked.length ? picked : Object.keys(SCENARIOS);
for (const name of names) if (!SCENARIOS[name]) throw new Error(`unknown scenario ${name}`);

const env = {
  ...process.env,
  DEVELOPER_DIR: process.env.DEVELOPER_DIR ?? '/Applications/Xcode.app/Contents/Developer',
  ANDROID_HOME: process.env.ANDROID_HOME ?? join(homedir(), 'Library/Android/sdk'),
  JAVA_HOME: process.env.JAVA_HOME ?? '/Applications/Android Studio.app/Contents/jbr/Contents/Home',
  ANDROID_ADB_SERVER_PORT: process.env.ANDROID_ADB_SERVER_PORT ?? '5199',
  LANG: 'en_US.UTF-8',
};
// Never use a developer's upload credentials in a fixture build.
delete env.DUCKPANEL_UPLOAD_TOKEN;
const uploads = new Set();
async function build(cmd, args, cwd) {
  // Keep the local HTTP server responsive while the build invokes the CLI.
  await new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env, stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new Error(cmd + ' exited ' + code)));
  });
}

function checkUploads(...expected) {
  for (const name of expected) {
    if (!uploads.has(name)) throw new Error('missing symbol upload: ' + name);
    console.log('PASS symbols: ' + name);
  }
  uploads.clear();
}

const adbPath = join(env.ANDROID_HOME, 'platform-tools/adb');
const adbPort = ['-P', env.ANDROID_ADB_SERVER_PORT];

function run(cmd, argv, cwd) {
  console.log(`$ ${cmd} ${argv.join(' ')}`);
  execFileSync(cmd, argv, { cwd, env, stdio: 'inherit' });
}
const out = (cmd, argv) => execFileSync(cmd, argv, { env, encoding: 'utf8' }).trim();
const adb = (...argv) => out(adbPath, [...adbPort, '-s', SERIAL, ...argv]);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// The capture server: every event of every batch, in arrival order. A retried batch keeps its
// `batch_id` and counts once, as on the real server. A scenario counts only what its own launch sent
// (`launchedEvents`), from `launchedAt` on.
const events = [];
let launchedAt = 0;
const launched = name => launchedEvents(events, launchedAt, name);
const batches = new Set();
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (symbols && url.pathname.startsWith('/v1/symbols')) {
    if (req.headers.authorization !== 'Bearer fixture') return res.writeHead(401).end();
    if (req.method !== 'PUT') return res.writeHead(404).end();
    const name = url.searchParams.get('name');
    const data = [];
    req.on('data', chunk => data.push(chunk));
    req.on('end', () => {
      const body = gunzipSync(Buffer.concat(data));
      const magic = body.subarray(0, 4).toString('hex');
      if (name === 'mapping.txt' ? body.includes('# pg_map_id:') :
          name.endsWith('.so') ? magic === '7f454c46' :
          ['cffaedfe', 'cafebabe', 'cafebabf'].includes(magic)) uploads.add(name);
      res.writeHead(202).end('{"state":"waiting"}');
    });
    return;
  }
  const chunks = [];
  req.on('data', c => chunks.push(c));
  if (req.method === 'PUT' && url.pathname.startsWith('/v1/attachments/')) {
    req.on('end', () => {
      uploaded.set(decodeURIComponent(url.pathname.slice('/v1/attachments/'.length)),
        { type: req.headers['content-type'], body: Buffer.concat(chunks) });
      res.writeHead(201).end();
    });
    return;
  }
  req.on('end', () => {
    let body = Buffer.concat(chunks);
    if (body[0] === 0x1f && body[1] === 0x8b) body = gunzipSync(body);
    try {
      const batch = JSON.parse(body.toString('utf8'));
      if (batches.has(batch.batch_id)) {
        console.log('  batch retried');
        return void res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      }
      batches.add(batch.batch_id);
      events.push(...(batch.events ?? []));
      console.log(`  batch: ${(batch.events ?? []).map(e => e.event === '$app_start'
        ? `$app_start (${e.props?.$start_kind} ${e.props?.$duration_ms} ms)` : e.event).join(', ')}`);
      // Ask for every attachment listed, as a server that wants them all.
      const attachments = (batch.events ?? []).flatMap(e => (e.props?.$attachments ?? []).map(({ id }) => ({ id, token: 'fixture' })));
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ attachments }));
    } catch {
      console.log(`  unreadable request to ${req.url}`);
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

async function returnToApp(name, udid) {
  const deadline = Date.now() + WAIT_MS;
  while (!launched(name).some(e => e.event === 'device scenario')) {
    if (Date.now() >= deadline) throw new Error(`${name} launch timed out`);
    await sleep(250);
  }
  await sleep(2000);
  if (udid) {
    run('xcrun', ['simctl', 'launch', udid, 'com.apple.Preferences']);
    await sleep(3000);
    run('xcrun', ['simctl', 'launch', udid, BUNDLE_ID]);
  } else {
    adb('logcat', '-b', 'events', '-c');
    adb('shell', 'input', 'keyevent', 'KEYCODE_HOME');
    // Android stops the activity only once the launcher is idle, seconds later on a busy emulator.
    // Coming back before that is no return from the background, so no warm start is due.
    const home = Date.now();
    if (!(await stoppedWithin(20_000))) {
      // A busy emulator can swallow HOME, or cover it with an "isn't responding" dialog: show what
      // is on screen, close any system dialog and press HOME once more.
      const before = screenDump();
      console.log(`  not stopped 20 s after HOME; on screen:\n${before}`);
      if (/not responding/i.test(before)) adb('shell', 'input', 'keyevent', 'KEYCODE_BACK');
      adb('shell', 'am', 'broadcast', '-a', 'android.intent.action.CLOSE_SYSTEM_DIALOGS');
      adb('shell', 'input', 'keyevent', 'KEYCODE_HOME');
      if (!(await stoppedWithin(20_000))) {
        throw new Error(`${name}: the app was not stopped after HOME, twice; on screen:\n${screenDump()}`);
      }
    }
    console.log(`  stopped ${Date.now() - home} ms after HOME`);
    await sleep(1000);
    adb('shell', 'am', 'start', '-W', '-n', `${BUNDLE_ID}/.MainActivity`);
  }
}

/** Once the app says it is ready, sends it to the background for a while and brings it back. */
async function backgroundWhenReady(udid) {
  const deadline = Date.now() + WAIT_MS;
  while (!events.slice(launchedAt).some(e => e.event === 'shot step' && e.props?.step === 'ready')) {
    if (Date.now() >= deadline) throw new Error('shotwindow: never ready');
    await sleep(250);
  }
  if (udid) {
    run('xcrun', ['simctl', 'launch', udid, 'com.apple.Preferences']);
    await sleep(4000);
    run('xcrun', ['simctl', 'launch', udid, BUNDLE_ID]);
  } else {
    // The activity is paused (no resumed window) as soon as the launcher comes up.
    adb('shell', 'input', 'keyevent', 'KEYCODE_HOME');
    await sleep(4000);
    adb('shell', 'am', 'start', '-W', '-n', `${BUNDLE_ID}/.MainActivity`);
  }
}

/** Android: five taps 150 ms apart on `pay`, then five on the text field, each burst in one shell. */
async function tapWhenReady() {
  const deadline = Date.now() + WAIT_MS;
  let layout;
  while (!(layout = events.slice(launchedAt).find(e => e.event === 'tap layout')?.props)) {
    if (Date.now() >= deadline) throw new Error('rageclick: no layout');
    await sleep(250);
  }
  console.log(`  tap layout ${JSON.stringify(layout)}`);
  for (const [x, y, w, h] of [layout.pay, layout.field]) {
    const cx = Math.round(x + w / 2);
    const cy = Math.round(y + h / 2);
    adb('shell', `for i in 1 2 3 4 5; do input tap ${cx} ${cy} & sleep 0.15; done; wait`);
    await sleep(300);
  }
  await sleep(3000);
}

/** Waits for the crashed process to be gone, keeps Android's crash log, then launches `report`. */
async function relaunchAfterCrash(name) {
  const deadline = Date.now() + WAIT_MS;
  while (!launched(name).some(e => e.event === 'device scenario')) {
    if (Date.now() >= deadline) throw new Error(`${name} launch timed out`);
    await sleep(250);
  }
  const goneBy = Date.now() + 30_000;
  while (adb('shell', `pidof ${BUNDLE_ID} || true`) !== '') {
    if (Date.now() >= goneBy) throw new Error(`${name}: the app did not crash`);
    await sleep(500);
  }
  await sleep(2000);
  // Anything that reached the server from the crashed process after the crash started.
  target.sentAfterCrash = launched(name).filter(e => e.event === 'after crash').length;
  const log = adb('logcat', '-d', '-b', 'crash');
  target.logcatPcs = [...log.matchAll(new RegExp(`#\\d+ pc ([0-9a-f]+)\\s+\\S*${HOOKS_LIB.replace('.', '\\.')}`, 'g'))]
    .map(m => BigInt('0x' + m[1]));
  console.log(`  crashed; ${log.split('\n').filter(l => /#\d+ pc /.test(l)).length} backtrace lines in the crash log`);
  target.relaunchedAt = events.length;
  run(adbPath, [...adbPort, '-s', SERIAL, 'shell', 'am', 'start', '-W', '-S', '-a', 'android.intent.action.VIEW',
    '-d', `'duckpanel-fixture://?scenario=report'`, '-n', `${BUNDLE_ID}/.MainActivity`]);
}

/** iOS: waits for the crashed process to be gone and for its crash report, then launches `report`. */
async function relaunchAfterIosCrash(name, udid, pid) {
  const deadline = Date.now() + WAIT_MS;
  while (!launched(name).some(e => e.event === 'device scenario')) {
    if (Date.now() >= deadline) throw new Error(`${name} launch timed out`);
    await sleep(250);
  }
  const goneBy = Date.now() + 30_000;
  for (;;) {
    try { process.kill(pid, 0); } catch { break; }
    if (Date.now() >= goneBy) throw new Error(`${name}: the app did not crash`);
    await sleep(500);
  }
  await sleep(2000);
  target.sentAfterCrash = launched(name).filter(e => e.event === 'after crash').length;
  const reportBy = Date.now() + 20_000;
  while (!newCrashReports().length && Date.now() < reportBy) await sleep(500);
  console.log(`  crashed; ${newCrashReports().length} new crash report(s) of the app so far`);
  target.relaunchedAt = events.length;
  run('xcrun', ['simctl', 'launch', '--terminate-running-process', udid, BUNDLE_ID, '-scenario', 'report']);
}

/** The system crash reports (`.ips`) of the fixture app written since the runner listed the folder. */
const REPORTS = join(homedir(), 'Library/Logs/DiagnosticReports');
const listReports = () => existsSync(REPORTS) ? readdirSync(REPORTS).filter(f => f.endsWith('.ips')) : [];
let reportsBefore;
function newCrashReports() {
  if (!reportsBefore || !target.binary) return [];
  const exe = basename(target.binary);
  return listReports().filter(f => !reportsBefore.has(f) && f.startsWith(`${exe}-`) &&
    readFileSync(join(REPORTS, f), 'utf8').includes(BUNDLE_ID));
}

async function stoppedWithin(ms) {
  const stopBy = Date.now() + ms;
  while (!adb('logcat', '-d', '-b', 'events', '-s', 'wm_on_stop_called').includes(`${BUNDLE_ID}.MainActivity`)) {
    if (Date.now() >= stopBy) return false;
    await sleep(500);
  }
  return true;
}

/** The focused window and the resumed activity, as the window and activity managers see them. */
function screenDump() {
  const lines = (text, pattern) => text.split('\n').filter(l => pattern.test(l)).map(l => l.trim()).join('\n');
  return [lines(adb('shell', 'dumpsys', 'window'), /mCurrentFocus|mFocusedApp/),
    lines(adb('shell', 'dumpsys', 'activity', 'activities'), /ResumedActivity/)].join('\n');
}

async function waitFor(name) {
  const deadline = Date.now() + WAIT_MS;
  let checks;
  do {
    await sleep(1000);
    checks = SCENARIOS[name](launched(name), name);
    // Run "start start" for a normal relaunch. Recovered errors carry the previous session.
    if (target.platform === 'ios' && name === 'start') {
      checks.push(['no recovered error', !events.slice(launchedAt).some(e => e.event === '$error')]);
    }
  } while (checks.some(([, ok]) => !ok) && Date.now() < deadline);
  for (const [what, ok] of checks) console.log(`  ${ok ? 'PASS' : 'FAIL'} ${name}: ${what}`);
  if (CRASHES[name]) {
    const error = launched(name).find(e => e.event === '$error' && e.props?.$error_type === CRASHES[name].type);
    const p = error?.props;
    const hooks = p?.$modules?.find(m => m.name === HOOKS_LIB);
    const app = p?.$modules?.find(m => m.name === basename(target.binary ?? ''));
    const relaunched = events.slice(target.relaunchedAt);
    const sid = relaunched.find(e => e.event === 'device scenario' && e.props?.scenario === 'report')?.props?.$session_id;
    const first = Math.min(...relaunched.filter(e => sid && e.props?.$session_id === sid).map(e => e.time));
    console.log(`  ${name} time: launched ${target.launchTime}, crash report ${error?.time}, relaunched run's first event ${first}`);
    if (app) console.log(`  app module ${app.name} debug_id ${app.debug_id} (${app.arch}), dwarfdump ${dwarfUuid(app.arch)}`);
    console.log(`  ${name} (${target.platform === 'ios' ? 'iOS' : `API ${target.api}`}): ${p?.$error_type} "${p?.$error_message}"; release ${p?.$release},`,
      `app ${p?.$app_version}, session ${p?.$session_id}, screen ${p?.$screen_name}, ${p?.$trail?.length ?? 0} crumbs;`,
      `${p?.$frames?.length ?? 0} frames: ${(p?.$frames ?? []).slice(0, 8).map(f =>
        f.addr === undefined ? `${f.function} (${f.file}:${f.line})${f.in_app ? ' in_app' : ''}`
          : `${p.$modules?.[f.module]?.name ?? '?'}${f.function ? `(${f.function})` : ''} ${f.addr}${f.in_app ? ' in_app' : ''}`).join(' < ')};`,
      `fixture debug_id ${hooks?.debug_id}, readelf ${target.buildId}; logcat pcs ${(target.logcatPcs ?? []).map(n => '0x' + n.toString(16)).join(' ')}`);
  }
  if (CRASHES[name]?.jvm && target.mapping !== undefined) {
    const p = launched(name).find(e => e.event === '$error' && e.props?.$error_type === CRASHES[name].type)?.props;
    console.log(`  retraced top frame: ${retrace(p?.$frames?.[0]).join(' < ') || 'nothing'}`);
  }
  if (name === 'logtiming') {
    console.log('  uptime at end:', out('uptime', []));
    printTiming(timingRows(launched(name)));
  }
  if (name === 'logs' || name === 'logsearly') {
    const { lines } = logOf(launched(name));
    mkdirSync(PROOF_DIR, { recursive: true });
    const file = join(PROOF_DIR, `${target.platform}-${name}.txt`);
    writeFileSync(file, lines.join('\n'));
    console.log(`  saved ${file} (${lines.length} lines); the fixture's lines:`);
    for (const line of lines.filter(l => l.includes('duckpanel fixture'))) console.log(`    ${line}`);
    console.log(`  React Native's own copy of the JS line in the OS log (left out of the upload): ${echoInOsLog()}`);
    const read = launched(name).find(e => e.event === 'native logs')?.props;
    console.log(`  native logs() read after the report: ${read ? `${read.first}, 3 s later ${read.later} (logs ${read.has}); store with no deadline: ${read.store}` : 'not sent'}`);
  }
  if (name === 'hang') {
    const events = launched(name);
    const p = hangErrors(events)[0]?.props;
    const app = p?.$modules?.find(m => m.name === basename(target.binary ?? ''));
    console.log(`  hang: $hang ${events.filter(e => e.event === '$hang').map(e => e.props?.$duration_ms).join(', ') || 'none'} ms;`,
      `${p?.$frames?.length ?? 0} frames, top: ${(p?.$frames ?? []).slice(0, 6).map(f => f.function ?? f.addr).join(' < ')}`,
      app ? `; app debug_id ${app.debug_id} (${app.arch}), dwarfdump ${dwarfUuid(app.arch)}` : '');
  }
  return checks.every(([, ok]) => ok);
}

const work = mkdtempSync(join(tmpdir(), 'duckpanel-rn-device-'));
target.work = work;
const app = join(work, 'app');
const cleanups = [];
let failed = 0;
try {
  // The fixture app, with the device layout over its own, and this package packed and installed.
  cpSync(join(pkg, 'test/fixture-app'), app, {
    recursive: true,
    filter: src => !/\/(node_modules|dist|\.duckpanel|\.expo|ios|android)$/.test(src),
  });
  cpSync(join(pkg, 'test/device/app/_layout.tsx'), join(app, 'app/_layout.tsx'));
  cpSync(join(pkg, 'test/device/app/modules'), join(app, 'modules'), { recursive: true });
  writeFileSync(join(app, '.env'), `EXPO_PUBLIC_DUCKPANEL_ENDPOINT=http://127.0.0.1:${port}\n`);
  run('npm', ['pack', '--pack-destination', work], pkg);
  const tarball = join(work, readdirSync(work).find(f => f.endsWith('.tgz')));
  // The package's peers, at the versions this Expo SDK pins.
  run('npm', ['install', '--prefer-offline', '--no-audit', '--no-fund', tarball,
    'expo-sqlite@~58.0.18', 'expo-device@~58.0.5', 'expo-application@~58.1.2'], app);
  console.log(`capture server on ${port}`);

  if (symbols) {
    symlinkSync(join(pkg, '../cli/dist/duckpanel.js'), join(app, 'node_modules/.bin/duckpanel'));
    env.DUCKPANEL_UPLOAD_TOKEN = 'fixture';
    env.DUCKPANEL_URL = 'http://127.0.0.1:' + port;
    env.DUCKPANEL_UPLOAD_SYMBOLS = 'true';
  }

  for (const platform of platforms) {
    run('npx', ['expo', 'prebuild', '--no-install', '--platform', platform], app);
    if (platform === 'ios') {
      if (!symbols && names.includes('rageclick')) {
        const ui = join(pkg, 'test/device/ios-ui');
        cpSync(join(ui, 'TapTests.swift'), join(app, 'ios/TapTests.swift'));
        appendFileSync(join(app, 'ios/Podfile'), '\n' + readFileSync(join(ui, 'TapTests.rb'), 'utf8'));
      }
      run('pod', ['install'], join(app, 'ios'));
      const workspace = readdirSync(join(app, 'ios')).find(f => f.endsWith('.xcworkspace'));
      const scheme = workspace.replace('.xcworkspace', '');
      await build('xcodebuild', ['-workspace', workspace, '-scheme', scheme, '-configuration', 'Release',
        '-sdk', 'iphonesimulator', '-destination', 'generic/platform=iOS Simulator',
        '-derivedDataPath', join(work, 'DerivedData'), '-quiet', 'build'], join(app, 'ios'));
      if (symbols) {
        checkUploads(scheme);
        continue;
      }
      const appPath = join(work, 'DerivedData/Build/Products/Release-iphonesimulator', `${scheme}.app`);
      target.platform = 'ios';
      target.binary = join(appPath, out('plutil', ['-extract', 'CFBundleExecutable', 'raw', join(appPath, 'Info.plist')]));

      const existing = JSON.parse(out('xcrun', ['simctl', 'list', 'devices', '-j'])).devices;
      let udid = Object.values(existing).flat().find(d => d.name === SIM_NAME)?.udid;
      if (!udid) {
        const runtime = JSON.parse(out('xcrun', ['simctl', 'list', 'runtimes', '-j'])).runtimes
          .filter(r => r.platform === 'iOS' && r.isAvailable).at(-1);
        const type = runtime.supportedDeviceTypes.filter(t => t.productFamily === 'iPhone').at(-1);
        udid = out('xcrun', ['simctl', 'create', SIM_NAME, type.identifier, runtime.identifier]);
      }
      target.udid = udid;
      cleanups.push(() => {
        execFileSync('xcrun', ['simctl', 'shutdown', udid], { env, stdio: 'ignore' });
        execFileSync('xcrun', ['simctl', 'delete', udid], { env, stdio: 'ignore' });
      });
      run('xcrun', ['simctl', 'bootstatus', udid, '-b']);
      run('xcrun', ['simctl', 'install', udid, appPath]);
      if (names.some(name => CRASHES[name]?.platforms.includes('ios'))) {
        reportsBefore = new Set(listReports());
        console.log(`${reportsBefore.size} crash reports in ${REPORTS} before the crash scenarios`);
        cleanups.push(() => {
          const ours = newCrashReports();
          for (const f of ours) rmSync(join(REPORTS, f));
          const others = listReports().filter(f => !reportsBefore.has(f));
          console.log(`deleted the app's ${ours.length} new crash report(s): ${ours.join(', ') || 'none'};`,
            `${listReports().length} crash reports now, ${others.length} new ones of other processes kept`);
        });
      }
      for (const name of names) {
        console.log(`ios ${name}`);
        if (CRASHES[name] && !CRASHES[name].platforms.includes('ios')) { console.log('  skipped: Android only'); continue; }
        if (SHOT_PLATFORMS[name] && !SHOT_PLATFORMS[name].includes('ios')) { console.log('  skipped: Android only'); continue; }
        launchedAt = events.length;
        target.launchTime = Date.now();
        if (name === 'logtiming') console.log('  uptime at start:', out('uptime', []));
        if (name === 'rageclick') {
          // A failed UI test (no element, a runner crash) fails this scenario only; the checks below then fail too.
          try {
            await build('xcodebuild', ['-workspace', workspace, '-scheme', 'TapTests', '-configuration', 'Release',
              '-destination', `id=${udid}`, '-parallel-testing-enabled', 'NO',
              '-derivedDataPath', join(work, 'DerivedData'), '-quiet', 'test'], join(app, 'ios'));
          } catch (err) {
            console.log(`  UI test failed: ${err.message}`);
          }
          for (const event of launched(name)) {
            if (event.event === '$frustration') console.log('  $frustration', event.props);
          }
        } else {
          const launch = out('xcrun', ['simctl', 'launch', '--terminate-running-process', udid, BUNDLE_ID, '-scenario', name]);
          console.log(`  ${launch}`);
          if (SCENARIOS[name] === appStarts || name === 'frames') await returnToApp(name, udid);
          if (CRASHES[name]) await relaunchAfterIosCrash(name, udid, Number(/:\s*(\d+)/.exec(launch)?.[1]));
          if (name === 'shotwindow') await backgroundWhenReady(udid);
        }
        if (!(await waitFor(name))) failed++;
        if (CRASHES[name] && !(await relaunchAgain(name, () => run('xcrun',
          ['simctl', 'launch', '--terminate-running-process', udid, BUNDLE_ID, '-scenario', 'report'])))) failed++;
      }
      // A running app would keep retrying into the next platform's scenarios.
      if (names.at(-1) !== 'rageclick') run('xcrun', ['simctl', 'terminate', udid, BUNDLE_ID]);
    } else {
      target.platform = 'android';
      // A release build refuses cleartext HTTP; the capture server is plain HTTP on localhost.
      const manifest = join(app, 'android/app/src/main/AndroidManifest.xml');
      writeFileSync(manifest, readFileSync(manifest, 'utf8').replace('<application ', '<application android:usesCleartextTraffic="true" '));
      await build('./gradlew', ['assembleRelease', ...(symbols ? ['-Pandroid.enableMinifyInReleaseBuilds=true'] : []), '--no-daemon', '-PreactNativeArchitectures=arm64-v8a'], join(app, 'android'));
      if (symbols) {
        checkUploads(HOOKS_LIB, 'mapping.txt');
        continue;
      }
      const agp = /^agp\s*=\s*"([^"]+)"/m.exec(readFileSync(join(app,
        'node_modules/@react-native/gradle-plugin/gradle/libs.versions.toml'), 'utf8'))?.[1];
      console.log(`AGP ${agp}`);
      const mappingFile = join(app, 'android/app/build/outputs/mapping/release/mapping.txt');
      if (existsSync(mappingFile)) {
        target.mapping = readFileSync(mappingFile, 'utf8');
        target.mapId = /^# pg_map_id: (\S+)/m.exec(target.mapping)?.[1];
        console.log(`R8 ${/^# compiler_version: (\S+)/m.exec(target.mapping)?.[1]}, map id ${target.mapId}`);
      } else console.log('R8 not run: no mapping file');
      const apk = join(app, 'android/app/build/outputs/apk/release/app-release.apk');
      target.buildId = readelfBuildId(join(app, 'android/app/build/intermediates'));
      console.log(`${HOOKS_LIB} build id (readelf -n): ${target.buildId}`);

      if (!process.env.ANDROID_ADB_SERVER_PORT) {
        cleanups.push(() => execFileSync(adbPath, [...adbPort, 'kill-server'], { env, stdio: 'ignore' }));
      }
      const emulator = spawn(join(env.ANDROID_HOME, 'emulator/emulator'), ['-avd', env.DUCKPANEL_AVD ?? 'Medium_Phone_API_37.0',
        '-port', String(EMULATOR_PORT), '-read-only', '-no-snapshot', '-no-window', '-no-audio', '-no-boot-anim'], { env, stdio: 'ignore' });
      cleanups.push(() => {
        try { adb('emu', 'kill'); } catch { emulator.kill(); }
      });
      run(adbPath, [...adbPort, '-s', SERIAL, 'wait-for-device']);
      while (adb('shell', 'getprop', 'sys.boot_completed') !== '1') await sleep(2000);
      adb('reverse', `tcp:${port}`, `tcp:${port}`);
      run(adbPath, [...adbPort, '-s', SERIAL, 'install', '-r', apk]);
      target.api = Number(adb('shell', 'getprop', 'ro.build.version.sdk'));
      for (const name of names) {
        console.log(`android ${name}`);
        launchedAt = events.length;
        if (name === 'logtiming') { console.log('  skipped: iOS only'); continue; }
        if (name === 'exitcrash' && target.api < 30) { console.log('  skipped: API 30+ only'); continue; }
        if (name === 'systemcrash' && target.api < 31) { console.log('  skipped: API 31+ only'); continue; }
        if (CRASHES[name] && !CRASHES[name].platforms.includes('android')) { console.log('  skipped: iOS only'); continue; }
        if (SHOT_PLATFORMS[name] && !SHOT_PLATFORMS[name].includes('android')) { console.log('  skipped: iOS only'); continue; }
        if (CRASHES[name]) adb('logcat', '-b', 'crash', '-c');
        target.launchTime = Date.now();
        run(adbPath, [...adbPort, '-s', SERIAL, 'shell', 'am', 'start', '-W', '-S', '-a', 'android.intent.action.VIEW',
          '-d', `'duckpanel-fixture://?scenario=${name}'`, '-n', `${BUNDLE_ID}/.MainActivity`]);
        if (SCENARIOS[name] === appStarts || name === 'frames') await returnToApp(name);
        if (CRASHES[name]) await relaunchAfterCrash(name);
        if (name === 'shotwindow') await backgroundWhenReady();
        if (name === 'rageclick') await tapWhenReady();
        if (!(await waitFor(name))) failed++;
        if (CRASHES[name] && !(await relaunchAgain(name, () => run(adbPath, [...adbPort, '-s', SERIAL, 'shell', 'am', 'start',
          '-W', '-S', '-a', 'android.intent.action.VIEW', '-d', `'duckpanel-fixture://?scenario=report'`, '-n', `${BUNDLE_ID}/.MainActivity`])))) failed++;
      }
    }
  }
} catch (err) {
  console.error(err.message);
  failed++;
} finally {
  for (const cleanup of cleanups.reverse()) {
    try { cleanup(); } catch (err) { console.error(`cleanup: ${err.message}`); }
  }
  server.close();
  if (keep) console.log(`kept ${work}`);
  else {
    rmSync(work, { recursive: true, force: true });
    // Xcode leaves a package-resolution lock beside the build dir, named after its path.
    const id = basename(work);
    for (const f of readdirSync(tmpdir())) if (f.includes(id)) rmSync(join(tmpdir(), f), { force: true });
  }
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
