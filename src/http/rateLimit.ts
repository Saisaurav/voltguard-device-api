import { tooMany } from './errors.js';

/**
 * Fixed-window-with-carry limiter (approximate sliding window), in memory, per Cloud Run instance.
 * Limits are therefore per instance: set max-instances and/or Cloud Armor for global limits (see README).
 */
export class RateLimiter {
  private buckets = new Map<string, { start: number; count: number; prev: number }>();
  constructor(private now: () => number = Date.now, private windowMs = 60_000) {}

  check(key: string, limit: number): void {
    if (limit <= 0) return;
    const t = this.now();
    const winStart = t - (t % this.windowMs);
    let b = this.buckets.get(key);
    if (!b || b.start !== winStart) {
      const prev = b && b.start === winStart - this.windowMs ? b.count : 0;
      b = { start: winStart, count: 0, prev };
      this.buckets.set(key, b);
    }
    const weight = 1 - (t - winStart) / this.windowMs;
    const estimated = b.prev * weight + b.count;
    if (estimated >= limit) {
      throw tooMany(Math.max(1, Math.ceil((winStart + this.windowMs - t) / 1000)));
    }
    b.count++;
    if (this.buckets.size > 50_000) this.sweep(winStart);
  }
  private sweep(winStart: number) {
    for (const [k, b] of this.buckets) if (b.start < winStart - this.windowMs) this.buckets.delete(k);
  }
}
