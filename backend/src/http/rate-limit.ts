import type { FastifyReply } from "fastify";
import { AppError } from "./errors.ts";

/** `capacity` requests at once, refilled evenly over `perSeconds`. */
export interface RateRule {
  name: string;
  capacity: number;
  perSeconds: number;
}

/**
 * The limits. They stop password guessing, protect the Groq budget, and cap floods, while leaving
 * room for the evaluation's load test: 100 riders and 300 orders in 2 minutes, possibly from one
 * address and one customer token.
 */
export const RATE_RULES = {
  /** Per email address, whichever address the attempts come from. */
  loginPerEmail: { name: "login_email", capacity: 20, perSeconds: 300 },
  /** Per client address. */
  loginPerAddress: { name: "login_address", capacity: 60, perSeconds: 60 },
  register: { name: "register", capacity: 60, perSeconds: 60 },
  /** Each question can cost several Groq calls. */
  support: { name: "support", capacity: 20, perSeconds: 120 },
  /** Every request with a token, per account. A flood guard, far above what any real client sends. */
  api: { name: "api", capacity: 1000, perSeconds: 5 },
} satisfies Record<string, RateRule>;

interface Bucket {
  tokens: number;
  at: number;
}

/** Past this many tracked keys, full buckets are swept at once instead of waiting for the timer. */
const MAX_KEYS = 50_000;

/**
 * Token buckets kept in memory. That is enough for one instance. With several, each would allow the
 * full rate, so the limits would multiply; a shared store such as Redis would fix that.
 */
export function createRateLimiter(enabled: boolean, now: () => number = Date.now) {
  const buckets = new Map<string, Bucket & { rule: RateRule }>();

  const refill = (bucket: Bucket, rule: RateRule, at: number) =>
    Math.min(rule.capacity, bucket.tokens + ((at - bucket.at) / 1000) * (rule.capacity / rule.perSeconds));

  /** Forgets buckets that have filled up again: they behave exactly like new ones. */
  function sweep(): void {
    const at = now();
    for (const [key, bucket] of buckets) {
      if (refill(bucket, bucket.rule, at) >= bucket.rule.capacity) buckets.delete(key);
    }
  }
  const timer = setInterval(sweep, 60_000);
  timer.unref();

  /** Takes one request from the bucket. Returns how long to wait when it is empty. */
  function take(rule: RateRule, key: string): { ok: true; remaining: number } | { ok: false; retryAfterS: number } {
    const at = now();
    const id = `${rule.name}:${key}`;
    const bucket = buckets.get(id) ?? { tokens: rule.capacity, at, rule };
    bucket.tokens = refill(bucket, rule, at);
    bucket.at = at;
    if (!buckets.has(id)) {
      if (buckets.size >= MAX_KEYS) sweep();
      buckets.set(id, bucket);
    }
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return { ok: true, remaining: Math.floor(bucket.tokens) };
    }
    const perSecond = rule.capacity / rule.perSeconds;
    return { ok: false, retryAfterS: Math.max(1, Math.ceil((1 - bucket.tokens) / perSecond)) };
  }

  return {
    take,

    /** Throws 429 RATE_LIMITED, with a Retry-After header, when the caller is over the limit. */
    check(reply: FastifyReply, rule: RateRule, key: string): void {
      if (!enabled) return;
      const result = take(rule, key);
      if (result.ok) return;
      reply.header("retry-after", String(result.retryAfterS));
      throw new AppError(429, "RATE_LIMITED", `Too many requests. Try again in ${result.retryAfterS} seconds.`, {
        limit: rule.name,
        retry_after_s: result.retryAfterS,
      });
    },

    size: () => buckets.size,
    stop: () => clearInterval(timer),
  };
}

export type RateLimiter = ReturnType<typeof createRateLimiter>;
