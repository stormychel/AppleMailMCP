//
//  ratelimit.ts
//  AppleMailMCP
//
//  Token bucket for authenticated requests, plus a concurrency cap so one
//  client cannot fan out unbounded reads of the mail store.
//

export class TokenBucket {
  private tokens: number;
  private updated: number;
  private readonly perMinute: number;
  private readonly burst: number;
  private readonly now: () => number;

  constructor(perMinute: number, burst: number, now: () => number = Date.now) {
    if (perMinute <= 0 || burst <= 0) {
      throw new Error("rate limit must be positive");
    }
    this.perMinute = perMinute;
    this.burst = burst;
    this.now = now;
    this.tokens = burst;
    this.updated = now();
  }

  take(): { ok: true } | { ok: false; retryAfterSec: number } {
    const t = this.now();
    const elapsedMin = Math.max(0, (t - this.updated) / 60_000);
    this.updated = t;
    this.tokens = Math.min(this.burst, this.tokens + elapsedMin * this.perMinute);
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return { ok: true };
    }
    const need = 1 - this.tokens;
    const retryAfterSec = Math.max(1, Math.ceil((need / this.perMinute) * 60));
    return { ok: false, retryAfterSec };
  }
}

export class Slots {
  private used = 0;
  private readonly max: number;

  constructor(max: number) {
    if (max <= 0) throw new Error("concurrency must be positive");
    this.max = max;
  }

  tryAcquire(): boolean {
    if (this.used >= this.max) return false;
    this.used += 1;
    return true;
  }

  release(): void {
    this.used = Math.max(0, this.used - 1);
  }
}
