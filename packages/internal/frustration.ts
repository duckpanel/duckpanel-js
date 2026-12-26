import { routeName } from './route';

export interface Click {
  x: number;
  y: number;
  width: number;
  height: number;
  target: string;
  dead: boolean;
}

export function frustrationTarget({ tag, role, id, name, testId }: {
  tag: string; role?: string; id?: string; name?: string; testId?: string;
}): string {
  let target = tag;
  if (role) target += '[role=' + role + ']';
  if (id) target += '#' + routeName(id);
  if (name) target += '[data-dp-name=' + routeName(name) + ']';
  else if (testId) target += '[data-testid=' + routeName(testId) + ']';
  return Array.from(target).slice(0, 120).join('');
}

interface Burst {
  first: Click;
  count: number;
  due: number;
  candidates: Click[];
}

function position(px: number, size: number) {
  return size > 0 ? Math.max(0, Math.min(1000, Math.round(px / size * 1000))) : 0;
}

export class Frustration {
  private bursts: Burst[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private session?: string;
  private sent = 0;
  private recent = new Map<string, number>();

  constructor(
    private clock: () => number,
    private sessionId: () => string,
    private send: (fields: Record<string, unknown>) => void,
  ) {}

  click(click: Click): void {
    const now = this.clock();
    this.drain(now, false);
    let burst = this.bursts.at(-1);
    if (!burst || Math.hypot(click.x - burst.first.x, click.y - burst.first.y) > 30) {
      // A distant click starts another burst but the earlier one still needs its quiet period.
      burst = { first: click, count: 0, due: 0, candidates: [] };
      this.bursts.push(burst);
    }
    burst.due = now + 1000;
    burst.count++;
    if (click.dead && burst.count < 3) burst.candidates.push(click);
    this.arm();
  }

  activity(): void {
    this.checkDue();
    for (const burst of this.bursts) burst.candidates = [];
  }

  stop(): void {
    clearTimeout(this.timer);
    this.bursts = [];
  }

  private arm(): void {
    clearTimeout(this.timer);
    const next = this.bursts[0];
    if (next) this.timer = setTimeout(() => this.checkDue(), Math.max(0, next.due - this.clock()));
  }

  checkDue(): void {
    this.drain(this.clock(), true);
    this.arm();
  }

  private drain(now: number, inclusive: boolean): void {
    while (this.bursts.length) {
      const burst = this.bursts[0]!;
      if (burst.due > now || (!inclusive && burst.due === now)) break;
      this.bursts.shift();
      if (burst.count >= 3) this.emit(burst.first, now, burst.count);
      else for (const click of burst.candidates) this.emit(click, now);
    }
  }

  private emit(click: Click, now: number, count?: number): void {
    const session = this.sessionId();
    if (session !== this.session) {
      this.session = session;
      this.sent = 0;
    }
    for (const [target, time] of this.recent) {
      if (now - time >= 5000) this.recent.delete(target);
    }
    if (this.sent >= 10 || this.recent.has(click.target)) return;
    this.sent++;
    this.recent.set(click.target, now);
    this.send({
      $kind: count ? 'rage_click' : 'dead_click',
      ...(count && { $count: Math.min(count, 50) }),
      $target: click.target,
      $x: position(click.x, click.width),
      $y: position(click.y, click.height),
    });
  }
}
