/**
 * Sliding-window rate limit kept in memory: at most `limit` hits per key in any `windowMs`.
 * Enough for one instance; several instances behind a load balancer would need a shared store.
 */

export interface RateLimitOptions {
  /** Requests allowed per key and window. Default 20. */
  limit?: number;
  /** Window length. Default one minute. */
  windowMs?: number;
  /** Most keys tracked; the oldest are dropped beyond this. Default 10,000. */
  maxKeys?: number;
  now?: () => number;
}

export interface RateLimitDecision {
  allowed: boolean;
  /** Seconds until the next request would be allowed; 0 when allowed. */
  retryAfterSec: number;
}

export class RateLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private readonly now: () => number;

  constructor(options: RateLimitOptions = {}) {
    this.limit = options.limit ?? 20;
    this.windowMs = options.windowMs ?? 60_000;
    this.maxKeys = options.maxKeys ?? 10_000;
    this.now = options.now ?? Date.now;
  }

  /** Counts one request for `key` if it is within the limit. */
  hit(key: string): RateLimitDecision {
    const at = this.now();
    const recent = (this.hits.get(key) ?? []).filter((t) => at - t < this.windowMs);
    this.hits.delete(key);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      const oldest = recent[0] ?? at;
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((oldest + this.windowMs - at) / 1000)),
      };
    }
    recent.push(at);
    this.hits.set(key, recent);
    while (this.hits.size > this.maxKeys) {
      const first = this.hits.keys().next();
      if (first.done) break;
      this.hits.delete(first.value);
    }
    return { allowed: true, retryAfterSec: 0 };
  }
}
