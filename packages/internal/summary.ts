export const FRAME: readonly number[] = [4, 8, 12, 17, 25, 33, 50, 75, 100, 150, 250, 400, 700, 1000, 2000];
export const CALL: readonly number[] = [10, 25, 50, 100, 150, 250, 400, 600, 1000, 1500, 2500, 4000, 6000, 10000, 30000];

export function bucket(ladder: readonly number[], ms: number): number {
  let i = 0;
  while (i < ladder.length && ms > ladder[i]!) i++;
  return i;
}

export class Summary {
  readonly frames = new Map<string, { $scene: string; $buckets: number[] }>();
  readonly calls = new Map<string, { $endpoint: string; $method: string; $failed: number; $buckets: number[] }>();

  constructor(readonly due: number) {}

  frame(scene: string, ms: number): void {
    if (this.frames.size >= 10 && !this.frames.has(scene)) scene = 'other';
    let stats = this.frames.get(scene);
    if (!stats) {
      stats = { $scene: scene, $buckets: Array(16).fill(0) };
      this.frames.set(scene, stats);
    }
    stats.$buckets[bucket(FRAME, ms)]!++;
  }

  call(endpoint: string, method: string, ms: number, failed: boolean): void {
    method = method.toUpperCase();
    let key = JSON.stringify([endpoint, method]);
    if (this.calls.size >= 50 && !this.calls.has(key)) {
      endpoint = 'other';
      method = 'OTHER';
      key = JSON.stringify([endpoint, method]);
    }
    let stats = this.calls.get(key);
    if (!stats) {
      stats = { $endpoint: endpoint, $method: method, $failed: 0, $buckets: Array(16).fill(0) };
      this.calls.set(key, stats);
    }
    stats.$buckets[bucket(CALL, ms)]!++;
    if (failed) stats.$failed++;
  }
}
