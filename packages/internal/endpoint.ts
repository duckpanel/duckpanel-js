export const DEFAULT_ENDPOINT = 'https://ingest.duckpanel.io';

export function resolveEndpoint(value?: unknown): string | null {
  if (value == null || (typeof value === 'string' && !value.trim())) return DEFAULT_ENDPOINT;
  if (typeof value === 'string' && /^https?:\/\/[^/]/i.test(value) && !/[?#\\\s\x00-\x1f]/.test(value)) {
    try {
      // Validate the authority but preserve the original spelling and path.
      new URL(value);
      return value.replace(/\/+$/, '');
    } catch {
      // Malformed hosts and ports are refused below.
    }
  }
  console.warn('duckpanel: invalid endpoint; expected an http(s) base URL without query or fragment');
  return null;
}
