export function resolve(specifier, context, nextResolve) {
  const file = {
    'react-native': 'native',
    react: 'native',
    'expo-application': 'native',
    'expo-device': 'native',
    'expo-constants': 'native',
    'expo-sqlite/kv-store': 'storage',
  }[specifier];
  if (file) {
    return { url: new URL(`./${file}.mjs`, import.meta.url).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  const module = await nextLoad(url, context);
  // Expose private helpers in memory while preserving relative chunk imports.
  if (url !== new URL('../dist/index.js', import.meta.url).href) return module;
  return { ...module, source: module.source + '\nexport { NativeClient, resolveEndpoint, endpointName, ttlDays };' };
}
