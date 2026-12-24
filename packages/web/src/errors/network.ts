import { deviceFile } from '../../../internal/route';
import type { Trail } from './trail';

/**
 * One `network` crumb for a failed request (status ≥ 400, or a rejection), shared by both SDKs
 * so the privacy rule has one home: **method, URL without its query string, status**. Never a
 * header and never a body (§7.4).
 *
 * The SDK's own batches are not the app's traffic, so they are left out: a report's POST that
 * failed is the outbox's business, and counting it would make every offline page log itself.
 */
export function networkCrumb(
  trail: Trail,
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  status: number,
): void {
  try {
    const path = urlWithoutQuery(input);
    if (path.includes('/v1/batch')) return;
    const url = /^file:/i.test(path) ? (deviceFile(path) ?? '/') : path;
    const method = (init?.method ?? 'GET').toUpperCase();
    trail.add({
      t: Date.now(),
      kind: 'network',
      message: `${method} ${url} ${status}`,
      data: { method, url, status },
    });
  } catch {
    // A crumb is never worth a failure in the app's own network code.
  }
}

/**
 * A request's URL without its query string or fragment. A token or a session id in a URL must
 * never reach a report, which is why the query string goes entirely rather than its named
 * parts (§7.4).
 */
export function urlWithoutQuery(input: RequestInfo | URL): string {
  const raw =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : typeof input === 'object' && input !== null && 'url' in input
          ? String((input as { url: unknown }).url)
          : '';
  return raw.split(/[?#]/)[0] ?? '';
}
