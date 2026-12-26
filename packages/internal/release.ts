import { MAX_REPORT_FIELD_BYTES } from './errors/report';
import { truncateBytes, wellFormed } from './errors/trail';

function field(name: string, value: string): string {
  const result = truncateBytes(wellFormed(value), MAX_REPORT_FIELD_BYTES);
  if (result !== value) console.warn(`duckpanel: ${name} was shortened or repaired`);
  return result;
}

export function releaseProps(opts: {
  release?: string;
  updateId?: string;
  environment?: string;
  defaultEnvironment?: string;
  fallbackRelease?: string;
}) {
  const stamp = (globalThis as { __DUCKPANEL_RELEASE__?: unknown }).__DUCKPANEL_RELEASE__;
  const release = (typeof opts.release === 'string' && opts.release)
    || (typeof stamp === 'string' && stamp) || opts.fallbackRelease;
  let environment = opts.environment;
  if (typeof environment !== 'string' || !environment) {
    if (environment !== undefined) console.warn('duckpanel: environment must be a nonempty string, using default');
    environment = opts.defaultEnvironment ?? 'production';
  }
  return {
    ...(release && { $release: field('release', release) }),
    ...(typeof opts.updateId === 'string' && opts.updateId && { $update_id: field('updateId', opts.updateId) }),
    ...(environment !== 'production' && { $environment: field('environment', environment) }),
  };
}
