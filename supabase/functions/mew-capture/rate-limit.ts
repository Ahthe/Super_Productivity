// ============================================================================
// Per-user sliding-window rate limiter for `mew-capture`.
// Bounded in-memory Map keyed by authenticated Supabase user ID (never IP-only
// or unauthenticated input). Safe for Deno Edge Runtime isolates.
// ============================================================================

export type RateLimitConfig = {
  windowMs: number;
  maxRequests: number;
  maxTrackedUsers?: number;
};

export type RateLimitDecision =
  | { allowed: true; remaining: number }
  | { allowed: false; retryAfterSec: number };

export class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, number[]>();
  private readonly windowMs: number;
  private readonly maxRequests: number;
  private readonly maxTrackedUsers: number;

  constructor(config: RateLimitConfig) {
    this.windowMs = config.windowMs;
    this.maxRequests = config.maxRequests;
    this.maxTrackedUsers = config.maxTrackedUsers ?? 2000;
  }

  public check(userId: string, nowMs = Date.now()): RateLimitDecision {
    const cutoff = nowMs - this.windowMs;
    const existing = this.buckets.get(userId);
    const recent = existing ? existing.filter((ts) => ts > cutoff) : [];

    if (recent.length >= this.maxRequests) {
      this.buckets.set(userId, recent);
      const oldest = recent[0];
      const retryAfterSec = Math.max(1, Math.ceil((oldest + this.windowMs - nowMs) / 1000));
      return { allowed: false, retryAfterSec };
    }

    recent.push(nowMs);
    // Refresh insertion order for simple LRU eviction if map grows large
    this.buckets.delete(userId);
    this.buckets.set(userId, recent);

    if (this.buckets.size > this.maxTrackedUsers) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey !== undefined) this.buckets.delete(oldestKey);
    }

    return { allowed: true, remaining: this.maxRequests - recent.length };
  }

  public reset(): void {
    this.buckets.clear();
  }
}
