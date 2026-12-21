/**
 * The modules an app may not have installed: `expo-router`, `expo-updates`, `expo-crypto` and
 * React Native's rejection tracker.
 *
 * Each one is looked up by a **literal** id, at its own call, because Metro records a
 * `require("id")` as a dependency only when the id is a string literal — it then swaps in the
 * module's numeric id at bundle time. With a variable id nothing is recorded, and on a phone
 * a name-based `require` exists only in `__DEV__`: a release build lands in the `catch` and
 * the feature disappears without a word. `@sentry/react-native` looks its optional modules up
 * the same way.
 *
 * The lookup is inside a `try` because a missing module is not an error: an app that routes
 * some other way, or has no OTA updates, is a supported app.
 */
declare const require: (id: string) => unknown;

export function routerModule<T>(): T | undefined {
  try {
    return require('expo-router') as T;
  } catch {
    return undefined;
  }
}

export function updatesModule<T>(): T | undefined {
  try {
    return require('expo-updates') as T;
  } catch {
    return undefined;
  }
}

/** The app's own secure random source, for the ids the SDK mints (`ids.ts`). */
export function expoCryptoModule<T>(): T | undefined {
  try {
    return require('expo-crypto') as T;
  } catch {
    return undefined;
  }
}

export function rejectionTrackerModule<T>(): T | undefined {
  try {
    return require('promise/setimmediate/rejection-tracking') as T;
  } catch {
    return undefined;
  }
}
