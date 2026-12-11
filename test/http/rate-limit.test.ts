// The per-key token bucket, with a fake clock so refill is exact.

import { describe, expect, it } from 'vitest'
import { RateLimiter } from '../../src/http/rate-limit'

function clock(start = 1_000_000): { now: () => number; advance(ms: number): void } {
  let current = start
  return {
    now: () => current,
    advance: (ms) => {
      current += ms
    },
  }
}

describe('RateLimiter', () => {
  it('lets a key spend its whole capacity at once, then refuses', () => {
    const time = clock()
    const limiter = new RateLimiter(3, time.now)

    expect(limiter.take('a').allowed).toBe(true)
    expect(limiter.take('a').allowed).toBe(true)
    expect(limiter.take('a').allowed).toBe(true)
    const refused = limiter.take('a')
    expect(refused.allowed).toBe(false)
    expect(refused.retryAfterSeconds).toBeGreaterThanOrEqual(1)
  })

  it('refills continuously: 120 a minute is one token every half second', () => {
    const time = clock()
    const limiter = new RateLimiter(120, time.now)
    for (let i = 0; i < 120; i += 1) expect(limiter.take('a').allowed).toBe(true)
    expect(limiter.take('a').allowed).toBe(false)

    time.advance(400)
    expect(limiter.take('a').allowed).toBe(false)
    time.advance(150)
    expect(limiter.take('a').allowed).toBe(true)
    expect(limiter.take('a').allowed).toBe(false)
  })

  it('never holds more than its capacity, however long a key was idle', () => {
    const time = clock()
    const limiter = new RateLimiter(2, time.now)
    limiter.take('a')
    time.advance(60 * 60 * 1000)
    expect(limiter.take('a').allowed).toBe(true)
    expect(limiter.take('a').allowed).toBe(true)
    expect(limiter.take('a').allowed).toBe(false)
  })

  it('tells the caller when one whole token will exist, rounded up and never zero', () => {
    const time = clock()
    // 3 a minute: one token per 20 s.
    const limiter = new RateLimiter(3, time.now)
    for (let i = 0; i < 3; i += 1) limiter.take('a')

    expect(limiter.take('a').retryAfterSeconds).toBe(20)
    time.advance(15_000)
    expect(limiter.take('a').retryAfterSeconds).toBe(5)
    time.advance(4_999)
    expect(limiter.take('a').retryAfterSeconds).toBe(1)
  })

  it('does not spend a token on a refusal', () => {
    const time = clock()
    const limiter = new RateLimiter(1, time.now)
    expect(limiter.take('a').allowed).toBe(true)
    for (let i = 0; i < 50; i += 1) expect(limiter.take('a').allowed).toBe(false)
    time.advance(60_000)
    expect(limiter.take('a').allowed).toBe(true)
  })

  // RED-PROOF: key the bucket by anything coarser than the key (the session, the IP) and this fails by name.
  it('keeps each key’s bucket separate', () => {
    const time = clock()
    const limiter = new RateLimiter(1, time.now)
    expect(limiter.take('a').allowed).toBe(true)
    expect(limiter.take('a').allowed).toBe(false)
    expect(limiter.take('b').allowed).toBe(true)
  })

  it('prune drops buckets that have refilled completely, and keeps the ones still draining', () => {
    const time = clock()
    const limiter = new RateLimiter(10, time.now)
    limiter.take('idle')
    for (let i = 0; i < 10; i += 1) limiter.take('busy')
    expect(limiter.size).toBe(2)

    time.advance(30_000)
    limiter.prune()
    // 'idle' lost one token and is full again after 30 s; 'busy' was empty and has refilled to 5 of 10.
    expect(limiter.size).toBe(1)
    expect(limiter.take('busy').allowed).toBe(true)
  })
})
