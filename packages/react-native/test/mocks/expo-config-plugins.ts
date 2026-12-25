/** The stand-in for `@expo/config-plugins`: the two wrappers the plugin uses, passed through. */
export function withXcodeProject<T>(config: T, action: (config: T) => T): T {
  return action(config);
}

export function createRunOncePlugin<T>(plugin: T): T {
  return plugin;
}
export const withAppBuildGradle = withXcodeProject;
