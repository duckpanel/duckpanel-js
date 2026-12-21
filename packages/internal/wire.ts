const MAX_BACKOFF_MS = 300_000;

export function clamp(name: string, value: number, min: number, max: number): number {
  if (value >= min && value <= max) return value;
  const result = value > max ? max : min;
  console.warn(`duckpanel: ${name} ${value} is out of range ${min}–${max}; using ${result}`);
  return result;
}

/** `min(300s, 1s · 2^attempts)` with ±20% jitter, so a retry storm never lines up. */
export function backoff(attempts: number): number {
  const base = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** attempts);
  return base * (0.8 + Math.random() * 0.4);
}

export function encodeBatch(batch_id: string, name: string, version: string, dropped: number, events: unknown[]) {
  const sdk = dropped > 0 ? { name, version, dropped } : { name, version };
  return JSON.stringify({ batch_id, sdk, events });
}

export function batchUrl(endpoint: string, key: string) {
  return `${endpoint.replace(/\/+$/, '')}/v1/batch?key=${encodeURIComponent(key)}`;
}

export function classify(status: number) {
  if (status >= 200 && status < 300) return 'ok';
  // 429 is a throttle and 5xx means nothing was stored: both are worth retrying.
  // Every other 4xx is the batch's own fault, so retrying it is pointless.
  if (status === 429 || status >= 500) return 'retry';
  return 'drop';
}

/** Gzip-compresses `body`, or returns it as-is where `CompressionStream` is missing. */
export async function gzip(body: string): Promise<string | ArrayBuffer> {
  if (typeof CompressionStream === 'undefined') return body;
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(body));
      controller.close();
    },
  });
  // CompressionStream's `writable` is typed as `BufferSource`, which TypeScript
  // will not widen to `Uint8Array` for `pipeThrough`.
  const gzipped = source.pipeThrough(
    new CompressionStream('gzip') as unknown as TransformStream<Uint8Array, Uint8Array>,
  );
  const chunks: Uint8Array[] = [];
  const reader = gzipped.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  const bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes.buffer;
}
