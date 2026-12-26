export function resolve(specifier, context, nextResolve) {
  if (specifier === 'electron') {
    return { url: new URL('./electron.mjs', import.meta.url).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  const module = await nextLoad(url, context);
  // Expose private helpers in memory while preserving relative chunk imports.
  if (url === new URL('../dist/preload.js', import.meta.url).href) {
    return { ...module, source: module.source + '\nexport { frustrationTarget };' };
  }
  if (url !== new URL('../dist/main.js', import.meta.url).href) return module;
  return { ...module, source: module.source + '\nexport { resolveEndpoint, endpointName, ttlDays };' };
}
