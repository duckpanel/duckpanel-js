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

/** iOS: `-scenario <name>` lands in the user defaults. Android: the launch URL's `?scenario=<name>`. */
async function scenarioName(): Promise<string | undefined> {
  if (Platform.OS === 'ios') return Settings.get('scenario') ?? undefined;
  const url = await Linking.getInitialURL();
  return url ? /[?&]scenario=([^&#]+)/.exec(url)?.[1] : undefined;
}

void scenarioName().then(async (name) => {
  // `latestart` starts the SDK 3 s after launch, long after the first native frame.
  if (name === 'latestart') await new Promise(resolve => setTimeout(resolve, 3000));
  duckpanel.init({ key: 'device-test', flushIntervalMs: 1000, endpoint: process.env.EXPO_PUBLIC_DUCKPANEL_ENDPOINT });
  if (!name) return;
  await scenarios[name]?.();
  duckpanel.track('device scenario', { scenario: name, known: name in scenarios });
  return duckpanel.flush();
});

export default function Layout() {
  return <Stack />;
}
