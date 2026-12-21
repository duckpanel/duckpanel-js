import { version } from '../package.json';
import { backoff, batchUrl, clamp, classify, encodeBatch, gzip } from '../../internal/wire';

export interface DeliveryOptions {
  endpoint: string;
  flushAt?: number;
  flushIntervalMs?: number;
  maxQueuedEvents?: number;
  requestTimeoutMs?: number;
  shutdownTimeoutMs?: number;
}

interface Batch {
  json: string;
  body?: string | ArrayBuffer;
  count: number;
  due: number;
  attempts: number;
}

type Timer = ReturnType<typeof setTimeout>;

function later(fn: () => void, ms: number) {
  const timer = setTimeout(fn, ms);
  const deno = (globalThis as { Deno?: { unrefTimer(id: number): void } }).Deno;
  if (typeof timer === 'number') deno?.unrefTimer?.(timer);
  else (timer as { unref?: () => void }).unref?.();
  return timer;
}

export class Delivery {
  private readonly url: string;
  private readonly threshold: number;
  private readonly interval: number;
  private readonly cap: number;
  private readonly timeout: number;
  private readonly deadline: number;
  private readonly queue: object[] = [];
  private readonly batches = new Set<Batch>();
  private pending = 0;
  private dropped = 0;
  private intervalTimer?: Timer;
  private retryTimer?: Timer;
  private requestTimer?: Timer;
  private controller?: AbortController;
  private running?: Promise<void>;
  private stopped = false;
  private finish?: () => void;

  constructor(key: string, opts: DeliveryOptions) {
    this.url = batchUrl(opts.endpoint, key);
    this.threshold = Math.floor(clamp('flush_at', opts.flushAt ?? 50, 1, 500));
    this.interval = clamp('flush_interval', opts.flushIntervalMs ?? 10000, 1000, 600000);
    this.cap = Math.floor(clamp('max_queued_events', opts.maxQueuedEvents ?? 10000, 100, 100000));
    this.timeout = opts.requestTimeoutMs ?? 30000;
    this.deadline = clamp('shutdown_timeout_ms', opts.shutdownTimeoutMs ?? 5000, 0, 60000);
  }

  add(event: object) {
    if (this.pending >= this.cap) {
      const oldest = this.batches.values().next().value;
      if (oldest) this.batches.delete(oldest);
      else this.queue.shift();
      const lost = oldest?.count ?? 1;
      this.pending -= lost;
      this.dropped += lost;
    }
    this.pending++;
    this.queue.push(event);
    if (this.queue.length >= this.threshold) void this.flush();
    else if (this.intervalTimer === undefined) {
      this.intervalTimer = later(() => void this.flush(), this.interval);
    }
  }

  flush(): Promise<void> {
    clearTimeout(this.intervalTimer);
    this.intervalTimer = undefined;
    while (this.queue.length) {
      const events = this.queue.splice(0, this.threshold);
      const json = encodeBatch(crypto.randomUUID(), '@duckpanel/server', version, this.dropped, events);
      this.batches.add({ json, count: events.length, attempts: 0, due: 0 });
      this.dropped = 0;
    }
    return this.start();
  }

  private start(): Promise<void> {
    if (this.running) return this.running;
    clearTimeout(this.retryTimer);
    this.running = Promise.resolve().then(() => this.drain());
    return this.running;
  }

  private async drain() {
    // Set iteration includes batches appended while a request was in flight.
    for (const batch of this.batches) {
      if (this.stopped || batch.due > Date.now()) continue;
      const result = await this.send(batch);
      if (this.stopped || !this.batches.has(batch)) continue;
      if (result === 'retry') {
        batch.due = Date.now() + backoff(batch.attempts++);
      } else {
        this.batches.delete(batch);
        this.pending -= batch.count;
      }
    }
    this.running = undefined;
    if (!this.pending) this.finish?.();
    if (this.stopped || !this.batches.size) return;
    let earliest = Infinity;
    for (const batch of this.batches) earliest = Math.min(earliest, batch.due);
    this.retryTimer = later(() => void this.start(), Math.ceil(earliest - Date.now()));
  }

  private async send(batch: Batch) {
    try {
      batch.body ??= await gzip(batch.json).catch(() => batch.json);
      if (this.stopped || !this.batches.has(batch)) return 'drop';
      const controller = this.controller = new AbortController();
      this.requestTimer = later(() => controller.abort(), this.timeout);
      const response = await fetch(this.url, {
        method: 'POST', headers: { 'Content-Type': 'text/plain' },
        body: batch.body, signal: controller.signal, redirect: 'manual',
      });
      void response.body?.cancel().catch(() => {});
      return classify(response.status);
    } catch {
      return 'retry';
    } finally {
      clearTimeout(this.requestTimer);
      this.controller = undefined;
    }
  }

  async shutdown() {
    if (this.pending) {
      await new Promise<void>(resolve => {
        // An explicit shutdown must keep the process alive even after stdin closes.
        const timer = setTimeout(resolve, this.deadline);
        this.finish = () => { clearTimeout(timer); resolve(); };
        void this.flush();
      });
    }
    this.stopped = true;
    clearTimeout(this.intervalTimer);
    clearTimeout(this.retryTimer);
    clearTimeout(this.requestTimer);
    this.controller?.abort();
    this.batches.clear();
    if (this.pending) console.warn(`duckpanel: ${this.pending} undelivered events`);
    return { undelivered: this.pending };
  }
}
