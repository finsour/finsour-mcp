// A short memory of keys the platform has refused, so a refused key costs one upstream lookup and not one per request.
//
// WHY: creating a session calls the platform API with the caller's key (`createServer` lists the key's products), and
// the per-key rate limit cannot see this cost: an invented or revoked key that keeps retrying is rate limited like any
// other, yet each `initialize` it sends still reaches the platform. When the platform answers such a key with an
// `AUTH_KEY_*` code, its SHA-256 is remembered for `rejectedKeyTtlMs` and the next `initialize` with it is answered 401
// before anything is built or sent.
//
// WHAT IT STORES: the hash and an expiry, never the key. WHAT IT COSTS A LEGITIMATE USER: a key that was refused and is
// then fixed in the console (reissued, un-revoked) is still refused here until its entry expires, at most
// `rejectedKeyTtlMs`. That is why the default is minutes and not hours, and why 0 turns the cache off (nothing is
// remembered, nothing is consulted).
//
// WHAT IT DOES NOT COVER: a flood of DISTINCT invented keys; each is new to the cache and costs one lookup. That is
// the rate limit's and the reverse proxy's to bound (per-IP), not something a per-key memory can see.
//
// BOUNDED: every entry has the same lifetime, so the map's insertion order is expiry order. `prune` (run by the
// session sweep) drops the expired from the front; past `MAX_ENTRIES` the oldest goes first. Rejected: an unbounded map,
// which lets a stream of invented keys grow the heap for as long as their entries live.

const MAX_ENTRIES = 100_000

export class RejectedKeyCache {
  /** keyHash → the time (ms since the epoch) the entry stops counting. */
  private readonly expiries = new Map<string, number>()
  private readonly ttlMs: number
  private readonly now: () => number

  constructor(ttlMs: number, now: () => number = Date.now) {
    this.ttlMs = ttlMs
    this.now = now
  }

  /** `false` when the cache is off. */
  get enabled(): boolean {
    return this.ttlMs > 0
  }

  get size(): number {
    return this.expiries.size
  }

  /** Whether `keyHash` was refused by the platform recently enough to be refused again without asking. */
  has(keyHash: string): boolean {
    if (!this.enabled) return false
    const expiry = this.expiries.get(keyHash)
    if (expiry === undefined) return false
    if (expiry <= this.now()) {
      this.expiries.delete(keyHash)
      return false
    }
    return true
  }

  /** Remembers a refused key. A key already present has its lifetime restarted. */
  add(keyHash: string): void {
    if (!this.enabled) return
    // Re-inserted, so the map stays ordered by expiry.
    this.expiries.delete(keyHash)
    this.expiries.set(keyHash, this.now() + this.ttlMs)
    if (this.expiries.size > MAX_ENTRIES) this.shrink()
  }

  /** Drops every expired entry. */
  prune(): void {
    const now = this.now()
    for (const [keyHash, expiry] of this.expiries) {
      // Ordered by expiry: the first live entry means every later one is live too.
      if (expiry > now) return
      this.expiries.delete(keyHash)
    }
  }

  private shrink(): void {
    this.prune()
    while (this.expiries.size > MAX_ENTRIES) {
      const oldest = this.expiries.keys().next()
      if (oldest.done === true) return
      this.expiries.delete(oldest.value)
    }
  }
}
