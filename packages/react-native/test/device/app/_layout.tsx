// The fixture app's layout as the device runner builds it: it starts the SDK at load, against
// the runner's capture server, and plays the scenario named in the launch argument.
import { requireOptionalNativeModule } from 'expo-modules-core';
import { Stack } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { AppState, Dimensions, Image, Linking, PixelRatio, Platform, Pressable, Settings, StyleSheet, Text, TextInput, View } from 'react-native';
import * as duckpanel from '@duckpanel/react-native';

declare const process: { env: Record<string, string | undefined> };

async function reportLogs(early: boolean) {
  if (!early) await sleep(1500);
  requireOptionalNativeModule<{ logForTest(message: string): void }>('DuckpanelTestHooks')?.logForTest('duckpanel fixture native line');
  console.log('duckpanel fixture js line');
  await sleep(early ? 300 : 1000);
  raise('duckpanel test logs');
  await sleep(2500);
  // What native's own read gives once the report is done, for the runner's log.
  const native = requireOptionalNativeModule<{ logs?(): Promise<string[]> }>('DuckpanelNative');
  const read = async () => {
    const started = Date.now();
    const lines = await native?.logs?.().catch(() => null);
    return `${Array.isArray(lines) ? lines.length : -1} lines in ${Date.now() - started} ms, fixture line ${
      Array.isArray(lines) && lines.some(l => l.includes('duckpanel fixture native line'))}`;
  };
  const first = await read();
  await sleep(3000);
  duckpanel.track('native logs', { first, later: await read(), has: typeof native?.logs,
    store: Platform.OS === 'ios' ? await hooks()?.logStoreTimingForTest?.().catch(e => String(e)) : 'n/a' });
}

/** What each scenario does once the SDK is started. Each one ends with a `track` the runner waits for. */
const scenarios: Record<string, () => void> = {
  // A button with testID `pay` and a text field, for the runner's real taps (Android: `input tap`; iOS: XCUITest).
  rageclick: async () => {
    showTaps(true);
    await sleep(1500);
  },
  frames: async () => {
    const native = requireOptionalNativeModule<{ blockFrameForTest(): void }>('DuckpanelTestHooks');
    await new Promise(resolve => setTimeout(resolve, 2500));
    duckpanel.screen('Frame test');
    native?.blockFrameForTest();
    await new Promise(resolve => setTimeout(resolve, 2500));
  },
  // A 3 s sleep on the UI thread: one hang error with the main thread's stack.
  hang: async () => {
    const native = requireOptionalNativeModule<{ hangForTest(): void }>('DuckpanelTestHooks');
    await new Promise(resolve => setTimeout(resolve, 2500));
    duckpanel.screen('Hang test');
    native?.hangForTest();
    await new Promise(resolve => setTimeout(resolve, 5000));
  },
  // A native crash from the fixture's own library, once this run's track is on the server and its
  // context is with native. The next launch (`report`) sends it with this run's context.
  sigsegv: () => crash('sigsegv'),
  abort: () => crash('abort'),
  // The crashing run has error capture off, so no handler of ours: only Android records the death.
  systemcrash: () => crash('systemcrash'),
  // An uncaught Kotlin exception (or, on iOS, NSException). Once it has started, JavaScript keeps tracking and flushing for 2.5 s:
  // nothing may leave this process; those events go at the next launch.
  exitcrash: () => crash('exitcrash'),
  jvmcrash: () => crash('jvmcrash'),
  // iOS: an uncaught NSException on the main thread, with the same after-crash tracking.
  nsexception: () => crash('nsexception'),
  // An uncaught JS throw outside any promise: React Native's fatal path, which a Release build turns into a native
  // crash. The next launch sends only the JS report.
  jsfatal: () => crash('jsfatal'),
  // Screenshots: a text, a text field, an image, a view marked masked, an unknown layer and a view marked
  // safe, captured for an unhandled error. `screenshotraw` takes the same picture with masking off.
  screenshot: () => picture(),
  screenshotraw: () => picture(),
  // Masking cannot be proven while the condition holds: no screenshot. Once it is undone, one is taken.
  shotlayers: () => failClosed(() => hooks()!.addLayersForTest(20001), () => hooks()!.removeLayersForTest()),
  shotrect: () => failClosed(() => hooks()!.addBadRectForTest(), () => hooks()!.removeLayersForTest()),
  shotdeadline: () => failClosed(async () => {
    // Android runs JS timers from the main thread's frames, so there is no sleep before the error; a busy emulator
    // can take a second or more to start the screenshot, so the block there is longer.
    hooks()!.blockMainForTest(Platform.OS === 'ios' ? 1600 : 4000);
    if (Platform.OS === 'ios') await sleep(100);
    return true;
  }, async () => true),
  shotnocapture: () => failClosed(async () => {
    show({ noCapture: true });
    await sleep(800);
    return true;
  }, async () => {
    show({ noCapture: false });
    await sleep(800);
    return true;
  }),
  // Android: the window is FLAG_SECURE, or a view animation runs.
  shotsecure: () => failClosed(() => hooks()!.secureForTest(true), () => hooks()!.secureForTest(false)),
  shotanim: () => failClosed(() => hooks()!.animateForTest(true), () => hooks()!.animateForTest(false)),
  // The runner sends the app to the background once `ready` arrives, and brings it back.
  shotwindow: () => failClosed(async () => {
    duckpanel.track('shot step', { step: 'ready' });
    await duckpanel.flush();
    // Android pauses JS timers in the background, so wait for the change itself rather than poll.
    return appState('background');
  }, async () => {
    for (let i = 0; i < 300 && AppState.currentState !== 'active'; i++) await sleep(100);
    return AppState.currentState;
  }),
  // Leave attachLogs off so the first query measures a cold store.
  logtiming: async () => {
    const rows = await hooks()!.measureLogStoreForTest();
    duckpanel.track('log timing', { rows: JSON.stringify(rows) });
  },
  logs: () => reportLogs(false),
  logsearly: () => reportLogs(true),
  report: () => {},
  appstart: () => {},
  // The SDK starts late (see below): the cold start measured at launch still arrives.
  latestart: () => {},
  native: () => {
    let version: string | undefined;
    let started = false;
    try {
      const native = requireOptionalNativeModule<{ version(): string; started(): boolean }>('DuckpanelNative');
      version = native?.version();
      started = native?.started() === true;
    } catch {
      // Send a failed result so the runner can distinguish it from a launch timeout.
    }
    duckpanel.track('native version', { version: version ?? '', started });
  },
  // The app starts with the package installed and no native feature enabled.
  start: () => {
    duckpanel.identify('device-user');
  },
};

type Hooks = {
  addLayersForTest(count: number): Promise<number>;
  addBadRectForTest(): Promise<boolean>;
  addUnknownLayerForTest(x: number, y: number, width: number, height: number): Promise<boolean>;
  removeLayersForTest(): Promise<number>;
  blockMainForTest(ms: number): void;
  secureForTest(on: boolean): Promise<boolean>;
  animateForTest(on: boolean): Promise<boolean>;
  measureLogStoreForTest(): Promise<number[][]>;
  logStoreTimingForTest?(): Promise<string>;
};
const hooks = () => requireOptionalNativeModule<Hooks>('DuckpanelTestHooks');
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Resolves with the app state once it is `target`, or with what it is after 30 s. */
function appState(target: string) {
  return new Promise<string>(resolve => {
    if (AppState.currentState === target) return resolve(target);
    const done = (state: string) => {
      subscription.remove();
      clearTimeout(timer);
      resolve(state);
    };
    const subscription = AppState.addEventListener('change', state => { if (state === target) done(state); });
    const timer = setTimeout(() => done(AppState.currentState), 30_000);
  });
}

/** An 8×8 checkerboard of four colours, stretched. */
const PICTURE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAMElEQVR4nGO4IycHRHILNEDI5g4QfTghAkQMOCUwhSBK8UhgCEGU4pbAFIIoxSkBAE+5UAF6nNg0AAAAAElFTkSuQmCC';
type Measurable = { measureInWindow(callback: (x: number, y: number, width: number, height: number) => void): void };
const shown: Record<string, Measurable | null> = {};
let show: (state: { noCapture: boolean } | null) => void = next => { pendingShow = next; };
let pendingShow: { noCapture: boolean } | null = null;

/** The screen every screenshot scenario captures, over the router's own. */
function PictureScreen({ noCapture }: { noCapture: boolean }) {
  const keep = (name: string) => (ref: Measurable | null) => { shown[name] = ref; };
  return (
    <View style={[StyleSheet.absoluteFill, styles.screen]}>
      <Text ref={keep('text') as never} style={styles.text}>Secret text</Text>
      <TextInput ref={keep('field') as never} style={styles.field} value="secret field" />
      <Image ref={keep('image') as never} style={styles.box} resizeMode="stretch" source={{ uri: PICTURE }} />
      <duckpanel.DuckpanelMask ref={keep('masked') as never} style={[styles.box, { backgroundColor: '#3060ff' }]} />
      <View ref={keep('unknown') as never} style={styles.box} />
      <duckpanel.DuckpanelUnmask ref={keep('safe') as never} style={[styles.box, { backgroundColor: '#ffe040' }]}>
        <Text style={styles.text}>Visible</Text>
      </duckpanel.DuckpanelUnmask>
      {noCapture && <duckpanel.DuckpanelNoCapture style={styles.small} />}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { backgroundColor: 'white', paddingTop: 70, alignItems: 'center', gap: 14 },
  text: { width: 260, height: 70, fontSize: 40, color: 'black' },
  field: { width: 260, height: 70, fontSize: 30, color: 'black', borderWidth: 1, borderColor: '#888' },
  box: { width: 260, height: 80 },
  small: { width: 40, height: 20, backgroundColor: '#888' },
});

/** The shown views' rects in window points, once laid out and the image is drawn. */
async function layout() {
  show({ noCapture: false });
  await sleep(2000);
  let rects: Record<string, number[]> = {};
  // A busy device can take longer to mount the screen: measure until every view has a size, for up to 20 s more.
  for (let i = 0; i < 40; i++) {
    rects = {};
    for (const name of ['text', 'field', 'image', 'masked', 'unknown', 'safe']) {
      const ref = shown[name];
      rects[name] = await new Promise(resolve => ref ? ref.measureInWindow((...rect) => resolve(rect)) : resolve([]));
    }
    if (Object.values(rects).every(rect => (rect[2] ?? 0) > 0 && (rect[3] ?? 0) > 0)) break;
    await sleep(500);
  }
  const [x, y, width, height] = rects.unknown ?? [];
  const unknown = x !== undefined && await hooks()?.addUnknownLayerForTest(x, y!, width!, height!);
  // The screenshot is of the whole window: on Android that is the screen (edge to edge).
  const window = Dimensions.get(Platform.OS === 'android' ? 'screen' : 'window');
  duckpanel.track('shot layout', { rects: JSON.stringify(rects), width: window.width, height: window.height, unknown: !!unknown });
  await sleep(300);
}

/** An unhandled, non-fatal error: the report a screenshot is taken for. */
function raise(message: string) {
  const errorUtils = (globalThis as { ErrorUtils?: { getGlobalHandler(): (error: Error, fatal: boolean) => void } }).ErrorUtils;
  errorUtils?.getGlobalHandler()(new Error(message), false);
}

async function picture() {
  await layout();
  raise('duckpanel test screenshot');
  await sleep(1500);
}

/** No screenshot while `on`'s condition holds; one after `off` undid it, past the 2 s screenshot interval. */
async function failClosed(on: () => Promise<unknown>, off: () => Promise<unknown>) {
  await layout();
  const applied = await on();
  duckpanel.track('shot condition', { applied: String(applied) });
  raise('duckpanel test screenshot 1');
  await sleep(1500);
  const undone = await off();
  duckpanel.track('shot condition undone', { undone: String(undone) });
  await sleep(1500);
  raise('duckpanel test screenshot 2');
  await sleep(1500);
}

const crashes = new Set(['sigsegv', 'abort', 'systemcrash', 'jvmcrash', 'exitcrash', 'nsexception', 'jsfatal']);

async function crash(name: string): Promise<never> {
  const native = requireOptionalNativeModule<{ crashForTest(kind: string): void; exitForTest(): void; throwForTest(): void }>('DuckpanelTestHooks');
  duckpanel.screen('Crash test');
  // The crashed run's account: the next launch's report must carry it from the saved context.
  duckpanel.group('company', 'acme');
  duckpanel.track('device scenario', { scenario: name, known: true });
  await duckpanel.flush();
  // The context push is throttled to 250 ms.
  await new Promise(resolve => setTimeout(resolve, 1000));
  if (name === 'exitcrash') native?.exitForTest();
  else if (name !== 'jvmcrash' && name !== 'nsexception' && name !== 'jsfatal') native?.crashForTest(name);
  else {
    if (name === 'jsfatal') {
      setTimeout(() => { throw new Error('duckpanel test JS fatal'); }, 0);
      // The throw goes first: everything below is tracked after the crash started.
      await new Promise(resolve => setTimeout(resolve, 50));
    } else native?.throwForTest();
    for (let i = 0; i < 10; i++) {
      duckpanel.track('after crash', { i });
      void duckpanel.flush();
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
  return new Promise(() => {});
}

/** iOS: `-scenario <name>` lands in the user defaults. Android: the launch URL's `?scenario=<name>`. */
async function scenarioName(): Promise<string | undefined> {
  if (Platform.OS === 'ios') return Settings.get('scenario') ?? undefined;
  const url = await Linking.getInitialURL();
  return url ? /[?&]scenario=([^&#]+)/.exec(url)?.[1] : undefined;
}

void scenarioName().then(async (name) => {
  // `latestart` starts the SDK 3 s after launch, long after the first native frame.
  if (name === 'latestart') await new Promise(resolve => setTimeout(resolve, 3000));
  // The hooks module chains its uncaught-exception handler when created: before the SDK's, so it runs after it.
  if (name === 'jvmcrash' || name === 'exitcrash' || name === 'nsexception') requireOptionalNativeModule('DuckpanelTestHooks');
  duckpanel.init({
    key: 'device-test', flushIntervalMs: 1000, endpoint: process.env.EXPO_PUBLIC_DUCKPANEL_ENDPOINT,
    // A crashing run has its own release, version and environment: the report must carry these, not the next run's.
    ...(name && crashes.has(name) && { release: 'crash-run', appVersion: '9.9.9-crash', environment: 'development' as const }),
    ...(name === 'systemcrash' && { captureErrors: false }),
    ...((name === 'screenshot' || name?.startsWith('shot')) && { attachScreenshot: true }),
    ...(name === 'screenshotraw' && { attachScreenshot: true, mask: false }),
    ...((name === 'logs' || name === 'logsearly') && { attachLogs: true }),
  });
  if (!name) return;
  await scenarios[name]?.();
  duckpanel.track('device scenario', { scenario: name, known: name in scenarios });
  return duckpanel.flush();
});

let pendingTaps = false;
let showTaps: (on: boolean) => void = on => { pendingTaps = on; };

/** Reports each control's rect in device pixels, for `input tap`. */
function TapScreen() {
  const pay = useRef<View>(null);
  const field = useRef<TextInput>(null);
  function report() {
    const scale = PixelRatio.get();
    pay.current?.measureInWindow((x, y, width, height) => field.current?.measureInWindow((fx, fy, fw, fh) => {
      duckpanel.track('tap layout', {
        pay: [x, y, width, height].map(v => Math.round(v * scale)),
        field: [fx, fy, fw, fh].map(v => Math.round(v * scale)),
      });
    }));
  }
  return (
    <View style={[StyleSheet.absoluteFill, { backgroundColor: 'white', paddingTop: 200, paddingHorizontal: 40 }]} onLayout={() => setTimeout(report, 300)}>
      <Pressable ref={pay} testID="pay" onPress={() => {}} style={{ height: 80, backgroundColor: '#ccc' }}><Text>Pay</Text></Pressable>
      <TextInput ref={field} style={{ marginTop: 200, height: 80, borderWidth: 1 }} />
    </View>
  );
}

export default function Layout() {
  const [state, setState] = useState(pendingShow);
  const [taps, setTaps] = useState(pendingTaps);
  useEffect(() => {
    showTaps = setTaps;
    setTaps(pendingTaps);
  }, []);
  useEffect(() => {
    show = next => setState(next);
    return () => { show = next => { pendingShow = next; }; };
  }, []);
  return (
    <>
      <Stack />
      {state && <PictureScreen noCapture={state.noCapture} />}
      {taps && <TapScreen />}
    </>
  );
}
