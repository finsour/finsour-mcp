// A token bucket per API key, in memory.
//
// WHY PER KEY AND NOT PER SESSION: a customer's limit on the platform is per key, and a client can open many sessions
// with one key. Counting sessions separately would let one key multiply its allowance by the number of sessions it
// opens. The bucket is keyed by the key's SHA-256 (`auth.ts`), so the key itself is never a map key.
//
// WHAT IT IS FOR: a hosted server must not be made to do unbounded work by one caller (each request can reach the
// platform API). It is a fairness bound, not the platform's own limit, which still applies behind it.
//
// SHAPE: capacity = `rateLimitPerMinute` tokens, refilled continuously (capacity / 60 s), one token per request. A
// refused request does not spend a token. `retryAfterSeconds` is when one whole token will exist, rounded up, never 0.
//
// MEMORY: a bucket exists for every well-formed key anyone has presented, including keys the platform will reject.
// Buckets that have refilled to full carry no information, so `prune` drops them (the session sweep calls it), and the
// map is capped: past `MAX_BUCKETS` the least recently used goes first. Rejected: keeping every bucket for the process's
// life, which lets a stream of invented keys grow the heap without bound.

const MAX_BUCKETS = 100_000
const WINDOW_MS = 60_000

interface Bucket {
  tokens: number
  updatedAt: number
}

export interface RateDecision {
  readonly allowed: boolean
  /** 0 when allowed. */
  readonly retryAfterSeconds: number
}

export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>()
  private readonly capacity: number
  private readonly now: () => number

  constructor(ratePerMinute: number, now: () => number = Date.now) {
    this.capacity = Math.max(1, ratePerMinute)
    this.now = now
  }

  /** Spends one token for `keyHash` if there is one. */
  take(keyHash: string): RateDecision {
    const now = this.now()
    let bucket = this.buckets.get(keyHash)
    if (bucket === undefined) {
      bucket = { tokens: this.capacity, updatedAt: now }
    } else {
      // Re-inserted below, so the map's order is least-recently-used first.
      this.buckets.delete(keyHash)
      this.refill(bucket, now)
    }

    let decision: RateDecision
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1
      decision = { allowed: true, retryAfterSeconds: 0 }
    } else {
      // Arithmetic on whole numbers first (tokens x 60 000 / capacity), so 3 a minute reads "20 seconds", not 21.
      const seconds = Math.ceil(((1 - bucket.tokens) * WINDOW_MS) / this.capacity / 1000)
      decision = { allowed: false, retryAfterSeconds: Math.max(1, seconds) }
    }

    this.buckets.set(keyHash, bucket)
    if (this.buckets.size > MAX_BUCKETS) this.shrink()
    return decision
  }

  /** Drops buckets that have refilled completely. */
  prune(): void {
    const now = this.now()
    for (const [keyHash, bucket] of this.buckets) {
      this.refill(bucket, now)
      if (bucket.tokens >= this.capacity) this.buckets.delete(keyHash)
    }
  }

  get size(): number {
    return this.buckets.size
  }

  private refill(bucket: Bucket, now: number): void {
    const elapsed = Math.max(0, now - bucket.updatedAt)
    bucket.tokens = Math.min(this.capacity, bucket.tokens + (elapsed * this.capacity) / WINDOW_MS)
    bucket.updatedAt = now
  }

  private shrink(): void {
    this.prune()
    while (this.buckets.size > MAX_BUCKETS) {
      const oldest = this.buckets.keys().next()
      if (oldest.done === true) return
      this.buckets.delete(oldest.value)
    }
  }
}
