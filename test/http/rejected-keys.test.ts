// The memory of keys the platform has refused, with a fake clock so expiry is exact. `server-requests.test.ts` proves it
// is consulted before the platform is asked.

import { describe, expect, it } from 'vitest'
import { RejectedKeyCache } from '../../src/http/rejected-keys'

function clock(start = 1_000_000): { now: () => number; advance(ms: number): void } {
  let current = start
  return {
    now: () => current,
    advance: (ms) => {
      current += ms
    },
  }
}

describe('RejectedKeyCache', () => {
  it('remembers a key until its lifetime is over, and not a moment longer', () => {
    const time = clock()
    const cache = new RejectedKeyCache(1_000, time.now)

    expect(cache.has('hash-a')).toBe(false)
    cache.add('hash-a')
    expect(cache.has('hash-a')).toBe(true)

    time.advance(999)
    expect(cache.has('hash-a')).toBe(true)
    time.advance(1)
    expect(cache.has('hash-a')).toBe(false)
    expect(cache.size).toBe(0)
  })

  it('keeps each key on its own clock', () => {
    const time = clock()
    const cache = new RejectedKeyCache(1_000, time.now)
    cache.add('hash-a')
    time.advance(600)
    cache.add('hash-b')
    time.advance(500)

    expect(cache.has('hash-a')).toBe(false)
    expect(cache.has('hash-b')).toBe(true)
    expect(cache.has('hash-c')).toBe(false)
  })

  it('restarts the lifetime of a key that is refused again', () => {
    const time = clock()
    const cache = new RejectedKeyCache(1_000, time.now)
    cache.add('hash-a')
    time.advance(900)
    cache.add('hash-a')
    time.advance(900)

    expect(cache.has('hash-a')).toBe(true)
    expect(cache.size).toBe(1)
  })

  // RED-PROOF: drop the `enabled` test from `add` and `has` and this fails by name: "0 turns it off" would remember
  // keys for no time at all and still cost a map entry each.
  it('remembers nothing at all when the lifetime is 0', () => {
    const time = clock()
    const cache = new RejectedKeyCache(0, time.now)

    cache.add('hash-a')

    expect(cache.enabled).toBe(false)
    expect(cache.has('hash-a')).toBe(false)
    expect(cache.size).toBe(0)
  })

  it('prune drops the expired and keeps the rest', () => {
    const time = clock()
    const cache = new RejectedKeyCache(1_000, time.now)
    cache.add('old-1')
    cache.add('old-2')
    time.advance(700)
    cache.add('new')
    time.advance(400)

    cache.prune()

    expect(cache.size).toBe(1)
    expect(cache.has('new')).toBe(true)
  })

  it('prune on an empty or all-live cache changes nothing', () => {
    const time = clock()
    const cache = new RejectedKeyCache(1_000, time.now)
    cache.prune()
    cache.add('hash-a')
    cache.prune()
    expect(cache.size).toBe(1)
  })
})
