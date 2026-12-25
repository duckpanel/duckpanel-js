// The fixture app's layout as the device runner builds it: it starts the SDK at load, against
// the runner's capture server, and plays the scenario named in the launch argument.
import { requireOptionalNativeModule } from 'expo-modules-core';
import { Stack } from 'expo-router';
import { Linking, Platform, Settings } from 'react-native';
import * as duckpanel from '@duckpanel/react-native';

declare const process: { env: Record<string, string | undefined> };

/** What each scenario does once the SDK is started. Each one ends with a `track` the runner waits for. */
const scenarios: Record<string, () => void> = {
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

const crashes = new Set(['sigsegv', 'abort', 'systemcrash', 'jvmcrash', 'exitcrash', 'nsexception', 'jsfatal']);

async function crash(name: string): Promise<never> {
  const native = requireOptionalNativeModule<{ crashForTest(kind: string): void; exitForTest(): void; throwForTest(): void }>('DuckpanelTestHooks');
  duckpanel.screen('Crash test');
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
  });
  if (!name) return;
  await scenarios[name]?.();
  duckpanel.track('device scenario', { scenario: name, known: name in scenarios });
  return duckpanel.flush();
});

export default function Layout() {
  return <Stack />;
}
