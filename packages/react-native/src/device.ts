import * as Application from 'expo-application';
import Constants from 'expo-constants';
import * as Device from 'expo-device';
import { Platform } from 'react-native';
import { updatesModule } from './optional';

/** What every event of this install carries, on top of the web SDK's own auto props. */
export type DeviceProps = Record<string, unknown>;

/**
 * The debug id of the running bundle, stamped by this package's Metro wrapper into a
 * prelude (`globalThis.__DUCKPANEL_DEBUG_ID__ = "<uuid>"`, Plan 9 task 10).
 *
 * It is absent in development, where Metro serves no source map: a report then carries no
 * `$debug_id` and its frames stay as they came.
 */
export function debugId(): string | undefined {
  const id = (globalThis as { __DUCKPANEL_DEBUG_ID__?: unknown }).__DUCKPANEL_DEBUG_ID__;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

/**
 * The device and app properties of this install: read once, at `init`, from the Expo
 * modules. A property the platform cannot answer is left out rather than sent as an empty
 * string, so the server's defaults apply.
 */
export function deviceProps(): DeviceProps {
  // `expo-application` is the release build's answer; `expo-constants` covers a dev
  // client, where the native version is not set.
  const version = Application.nativeApplicationVersion ?? Constants.expoConfig?.version ?? undefined;
  const build = Application.nativeBuildVersion ?? undefined;
  const updates = updatesModule<{ updateId?: string; isEmbeddedLaunch?: boolean }>();
  const updateId = updates?.isEmbeddedLaunch === true ? undefined : updates?.updateId;

  const props: DeviceProps = {
    $platform: Platform.OS,
    $os: Platform.OS,
  };
  const locale = globalThis.navigator?.language;
  if (locale) props.$locale = locale.replaceAll('_', '-');
  if (Device.osVersion) props.$os_version = Device.osVersion;
  if (Device.modelName) props.$device_model = Device.modelName;
  if (version) props.$app_version = version;
  if (version && build) props.$release = `${version} (${build})`;
  if (updateId) props.$update_id = updateId;

  const id = debugId();
  if (id) props.$debug_id = id;

  return props;
}
