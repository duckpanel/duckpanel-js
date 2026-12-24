import { batchAnswer } from '../../internal/attachments/upload';
import { batchUrl, classify, gzip } from '../../internal/wire';
/** What the caller should do with a batch: it landed, retry it, or give up on it. */
export type SendResult = 'ok' | 'retry' | 'drop';

export interface SendOptions {
  /** Use `navigator.sendBeacon`, for the tab-hidden path where fetch may not finish. */
  beacon: boolean;
  /** @internal */
  requestTimeoutMs?: number;
}

/**
 * Browsers cap a `keepalive` request body at about 64 KiB and reject anything larger,
 * so the SDK only uses it under a 60 KiB cap on the final body.
 */
const KEEPALIVE_MAX_BYTES = 60 * 1024;

/**
 * POSTs one batch. The body is gzipped when the browser can (the server sniffs the
 * gzip magic bytes), and `text/plain` keeps the request out of CORS preflight.
 *
 * `send` is exported from the package, so it can be called without a `Client` and
 * without the constructor's normalisation: it strips a trailing `/` itself, since
 * `https://x//v1/batch` is a 404 and a 404 is a dropped batch.
 */
export async function send(
  endpoint: string,
  key: string,
  body: string,
  opts: SendOptions,
): Promise<SendResult> {
  const onAnswer = (opts as SendOptions & { [batchAnswer]?: (text?: string) => void })[batchAnswer];
  const { result, answer } = await sendBatch(endpoint, key, body, opts, !!onAnswer);
  if (result !== 'retry') onAnswer?.(answer);
  return result;
}

/** @internal */
export async function sendBatch(endpoint: string, key: string, body: string, opts: SendOptions, readAnswer = true):
  Promise<{ result: SendResult; answer?: string }> {
  const url = batchUrl(endpoint, key);
  if (opts.beacon) {
    // A beacon is never compressed, so the cap applies to the body as it stands.
    // Skipping it leaves the batch in the outbox for the next normal send.
    if (byteLength(body) > KEEPALIVE_MAX_BYTES) return { result: 'retry' };
    const blob = new Blob([body], { type: 'text/plain' });
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      return { result: navigator.sendBeacon(url, blob) ? 'ok' : 'retry' };
    }
    return post(url, blob, true, readAnswer, opts.requestTimeoutMs);
  }
  const payload = await gzip(body);
  return post(url, payload, byteLength(payload) <= KEEPALIVE_MAX_BYTES, readAnswer, opts.requestTimeoutMs);
}

async function post(url: string, body: BodyInit, keepalive: boolean, readAnswer: boolean, timeoutMs = 30_000): Promise<{ result: SendResult; answer?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const init: RequestInit = {
    signal: controller.signal,
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body,
  };
  // Left off entirely rather than set to `false`: an oversized body cannot be a
  // keepalive request at all, and the browser would throw it away.
  if (keepalive) init.keepalive = true;
  try {
    const response = await fetch(url, init);
    const result = classify(response.status);
    if (readAnswer && result === 'ok') {
      try {
        return { result, answer: await readBatchAnswer(response) };
      } catch { /* An unreadable answer does not invalidate the acknowledgement. */ }
    }
    return { result };
  } catch {
    // The server may have accepted the batch before the timeout.
    return { result: 'retry' };
  } finally {
    clearTimeout(timer);
  }
}

/** The size of a body in bytes: a string's UTF-8 length, or a buffer's own. */
function byteLength(body: string | ArrayBuffer): number {
  return typeof body === 'string' ? new TextEncoder().encode(body).length : body.byteLength;
}

async function readBatchAnswer(response: Response): Promise<string | undefined> {
  const limit = 65536;
  if (Number(response.headers?.get?.('Content-Length')) > limit) return;
  const reader = response.body?.getReader?.();
  if (!reader) {
    const text = await response.text();
    return byteLength(text) <= limit ? text : undefined;
  }
  const bytes = new Uint8Array(limit);
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return new TextDecoder().decode(bytes.subarray(0, size));
    if (size + value.length > limit) {
      void reader.cancel().catch(() => {});
      return;
    }
    bytes.set(value, size);
    size += value.length;
  }
}
