// The session table: its slots, the idle sweep and what "idle" means, and closing. Stub servers and transports and a fake
// clock, so each rule is exercised on its own; `server.test.ts` proves the table is wired into the HTTP server.

import type { Server } from '@modelcontextprotocol/sdk/server/index.js'
import type { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  SessionTable,
  sweepIntervalFor,
  type CloseReason,
  type SessionEntry,
} from '../../src/http/sessions'

function clock(start = 1_000_000): { now: () => number; advance(ms: number): void } {
  let current = start
  return {
    now: () => current,
    advance: (ms) => {
      current += ms
    },
  }
}

interface StubEntry {
  readonly entry: SessionEntry
  readonly closeServer: ReturnType<typeof vi.fn>
}

function stubEntry(sessionId: string, time: number, keyHash = 'hash-a'): StubEntry {
  const closeServer = vi.fn().mockResolvedValue(undefined)
  const entry: SessionEntry = {
    sessionId,
    keyHash,
    keyRef: keyHash.slice(0, 12),
    transport: {} as unknown as StreamableHTTPServerTransport,
    server: { close: closeServer } as unknown as Server,
    lastSeen: time,
    inFlight: 0,
  }
  return { entry, closeServer }
}

function makeTable(
  options: { maxSessions?: number; maxSessionsPerKey?: number; sessionIdleMs?: number } = {},
) {
  const time = clock()
  const closed: { sessionId: string; reason: CloseReason }[] = []
  const table = new SessionTable({
    maxSessions: options.maxSessions ?? 2,
    // High by default, so the cases about the table as a whole are not decided by the per-key limit.
    maxSessionsPerKey: options.maxSessionsPerKey ?? 100,
    sessionIdleMs: options.sessionIdleMs ?? 1_000,
    now: time.now,
    onClosed: (entry, reason) => closed.push({ sessionId: entry.sessionId, reason }),
  })
  return { table, time, closed }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('SessionTable: slots', () => {
  // RED-PROOF: count only `entries.size` in `reserve` and the concurrent-initialize case fails by name.
  it('counts a reserved slot before the session exists, so a burst cannot all pass the check', () => {
    const { table } = makeTable({ maxSessions: 2 })
    expect(table.reserve('hash-a')).toBe('ok')
    expect(table.reserve('hash-a')).toBe('ok')
    expect(table.reserve('hash-a')).toBe('table-full')
    expect(table.size).toBe(0)
  })

  it('turns a reservation into a session without taking a second slot', () => {
    const { table, time } = makeTable({ maxSessions: 1 })
    expect(table.reserve('hash-a')).toBe('ok')
    table.promote(stubEntry('s1', time.now()).entry)

    expect(table.size).toBe(1)
    expect(table.reserve('hash-a')).toBe('table-full')
  })

  it('gives a slot back when the session never came to exist', () => {
    const { table } = makeTable({ maxSessions: 1 })
    expect(table.reserve('hash-a')).toBe('ok')
    table.release('hash-a')
    expect(table.reserve('hash-a')).toBe('ok')
  })

  it('frees a slot when a session closes', async () => {
    const { table, time } = makeTable({ maxSessions: 1 })
    table.reserve('hash-a')
    const { entry } = stubEntry('s1', time.now())
    table.promote(entry)
    expect(table.reserve('hash-a')).toBe('table-full')

    await table.close(entry, 'client')
    expect(table.reserve('hash-a')).toBe('ok')
  })

  it('finds a session by id', () => {
    const { table, time } = makeTable()
    const { entry } = stubEntry('s1', time.now(), 'hash-a')
    table.reserve('hash-a')
    table.promote(entry)
    expect(table.get('s1')).toBe(entry)
    expect(table.get('s2')).toBeUndefined()
  })
})

describe('SessionTable: the per-key limit', () => {
  // RED-PROOF: delete the `countFor(keyHash) >= maxSessionsPerKey` line in `reserve` and this fails by name: one key
  // could then take the whole table.
  it('refuses a key at its own limit while another key still has room', () => {
    const { table } = makeTable({ maxSessions: 10, maxSessionsPerKey: 2 })

    expect(table.reserve('hash-a')).toBe('ok')
    expect(table.reserve('hash-a')).toBe('ok')
    expect(table.reserve('hash-a')).toBe('key-full')
    expect(table.reserve('hash-b')).toBe('ok')
    expect(table.countFor('hash-a')).toBe(2)
    expect(table.countFor('hash-b')).toBe(1)
  })

  it('counts a session being created, so a burst of one key cannot all pass the check', () => {
    const { table, time } = makeTable({ maxSessions: 10, maxSessionsPerKey: 2 })
    expect(table.reserve('hash-a')).toBe('ok')
    expect(table.reserve('hash-a')).toBe('ok')
    // Neither has become a session yet.
    expect(table.size).toBe(0)
    expect(table.reserve('hash-a')).toBe('key-full')

    // Becoming a session does not change the count.
    table.promote(stubEntry('s1', time.now()).entry)
    expect(table.countFor('hash-a')).toBe(2)
    expect(table.reserve('hash-a')).toBe('key-full')
  })

  it('tells a key at its own limit so even when the table is full too', () => {
    const { table } = makeTable({ maxSessions: 1, maxSessionsPerKey: 1 })
    expect(table.reserve('hash-a')).toBe('ok')
    expect(table.reserve('hash-a')).toBe('key-full')
    expect(table.reserve('hash-b')).toBe('table-full')
  })

  it('gives the count back when a reservation is released', () => {
    const { table } = makeTable({ maxSessionsPerKey: 1 })
    expect(table.reserve('hash-a')).toBe('ok')
    table.release('hash-a')
    expect(table.countFor('hash-a')).toBe(0)
    expect(table.reserve('hash-a')).toBe('ok')
  })

  it('gives the count back when a session is closed, ended by the client, or swept', async () => {
    const { table, time } = makeTable({
      maxSessions: 10,
      maxSessionsPerKey: 3,
      sessionIdleMs: 1_000,
    })
    const closed = stubEntry('closed', time.now())
    const ended = stubEntry('ended', time.now())
    const swept = stubEntry('swept', time.now())
    for (const stub of [closed, ended, swept]) {
      table.reserve('hash-a')
      table.promote(stub.entry)
    }
    expect(table.reserve('hash-a')).toBe('key-full')

    await table.close(closed.entry, 'client')
    expect(table.countFor('hash-a')).toBe(2)

    table.closedByPeer('ended')
    expect(table.countFor('hash-a')).toBe(1)

    time.advance(1_001)
    expect(await table.sweep()).toBe(1)
    expect(table.countFor('hash-a')).toBe(0)
    expect(table.reserve('hash-a')).toBe('ok')
  })

  it('does not take the count down twice when a session is closed twice', async () => {
    const { table, time } = makeTable({ maxSessions: 10, maxSessionsPerKey: 2 })
    const first = stubEntry('first', time.now())
    const second = stubEntry('second', time.now())
    for (const stub of [first, second]) {
      table.reserve('hash-a')
      table.promote(stub.entry)
    }

    await table.close(first.entry, 'idle')
    await table.close(first.entry, 'idle')
    table.closedByPeer('first')

    expect(table.countFor('hash-a')).toBe(1)
  })

  it('closeAll empties every key’s count', async () => {
    const { table, time } = makeTable({ maxSessions: 10, maxSessionsPerKey: 5 })
    for (const [id, keyHash] of [
      ['a1', 'hash-a'],
      ['a2', 'hash-a'],
      ['b1', 'hash-b'],
    ] as const) {
      table.reserve(keyHash)
      table.promote(stubEntry(id, time.now(), keyHash).entry)
    }

    await table.closeAll()

    expect(table.countFor('hash-a')).toBe(0)
    expect(table.countFor('hash-b')).toBe(0)
  })
})

describe('SessionTable: the idle sweep', () => {
  it('closes a session idle for longer than the limit, and only that one', async () => {
    const { table, time, closed } = makeTable({ sessionIdleMs: 1_000 })
    const stale = stubEntry('stale', time.now())
    table.reserve('hash-a')
    table.promote(stale.entry)

    time.advance(600)
    const fresh = stubEntry('fresh', time.now())
    table.reserve('hash-a')
    table.promote(fresh.entry)

    time.advance(600)
    expect(await table.sweep()).toBe(1)

    expect(table.get('stale')).toBeUndefined()
    expect(table.get('fresh')).toBe(fresh.entry)
    expect(stale.closeServer).toHaveBeenCalledTimes(1)
    expect(fresh.closeServer).not.toHaveBeenCalled()
    expect(closed).toEqual([{ sessionId: 'stale', reason: 'idle' }])
  })

  it('does not close a session at exactly the limit', async () => {
    const { table, time } = makeTable({ sessionIdleMs: 1_000 })
    table.reserve('hash-a')
    table.promote(stubEntry('s1', time.now()).entry)
    time.advance(1_000)
    expect(await table.sweep()).toBe(0)
    time.advance(1)
    expect(await table.sweep()).toBe(1)
  })

  // RED-PROOF: drop the `inFlight === 0` test from `sweep` and this fails by name: a tool call waiting for a human's
  // confirmation would be closed under them.
  it('never closes a session with a request in flight, however long it has waited', async () => {
    const { table, time } = makeTable({ sessionIdleMs: 1_000 })
    const { entry, closeServer } = stubEntry('busy', time.now())
    table.reserve('hash-a')
    table.promote(entry)

    const end = table.begin(entry, true)
    time.advance(60_000)
    expect(await table.sweep()).toBe(0)
    expect(closeServer).not.toHaveBeenCalled()

    // Finishing the request counts as activity: the idle clock starts again from here.
    end()
    expect(await table.sweep()).toBe(0)
    time.advance(1_001)
    expect(await table.sweep()).toBe(1)
  })

  it('an open GET stream refreshes the clock when it starts but does not hold the session open', async () => {
    const { table, time } = makeTable({ sessionIdleMs: 1_000 })
    const { entry } = stubEntry('streaming', time.now())
    table.reserve('hash-a')
    table.promote(entry)

    time.advance(900)
    table.begin(entry, false)
    expect(entry.inFlight).toBe(0)
    expect(await table.sweep()).toBe(0)

    time.advance(1_001)
    expect(await table.sweep()).toBe(1)
  })

  it('marks a request finished once, however many times the end function is called', () => {
    const { table, time } = makeTable()
    const { entry } = stubEntry('s1', time.now())
    table.reserve('hash-a')
    table.promote(entry)

    const first = table.begin(entry, true)
    const second = table.begin(entry, true)
    expect(entry.inFlight).toBe(2)
    first()
    first()
    expect(entry.inFlight).toBe(1)
    second()
    expect(entry.inFlight).toBe(0)
  })

  it('runs on its timer, which is unref’d so it never keeps a process alive', async () => {
    vi.useFakeTimers()
    const { table, time, closed } = makeTable({ sessionIdleMs: 1_000 })
    table.reserve('hash-a')
    table.promote(stubEntry('s1', time.now()).entry)
    const ticks = vi.fn()

    table.startSweep(50, ticks)
    time.advance(5_000)
    await vi.advanceTimersByTimeAsync(60)

    expect(ticks).toHaveBeenCalled()
    expect(closed).toEqual([{ sessionId: 's1', reason: 'idle' }])
    table.stopSweep()
  })

  it('creates its timer unref’d', () => {
    const { table } = makeTable()
    table.startSweep(60_000)
    const timer = (table as unknown as { timer: NodeJS.Timeout }).timer
    expect(timer.hasRef()).toBe(false)
    table.stopSweep()
  })

  it('picks a sweep interval of a quarter of the limit, between 10 ms and 30 s', () => {
    expect(sweepIntervalFor(1_800_000)).toBe(30_000)
    expect(sweepIntervalFor(120)).toBe(30)
    expect(sweepIntervalFor(4)).toBe(10)
  })
})

describe('SessionTable: closing', () => {
  it('reports a session the transport closed on its own, once, as the client’s', () => {
    const { table, time, closed } = makeTable()
    table.reserve('hash-a')
    table.promote(stubEntry('s1', time.now()).entry)

    table.closedByPeer('s1')
    table.closedByPeer('s1')
    table.closedByPeer('unknown')

    expect(table.size).toBe(0)
    expect(closed).toEqual([{ sessionId: 's1', reason: 'client' }])
  })

  it('does not report a session twice when its own close brings the transport’s hook back', async () => {
    const { table, time, closed } = makeTable()
    const { entry, closeServer } = stubEntry('s1', time.now())
    // The real server calls the transport hook from inside `close()`.
    closeServer.mockImplementation(async () => {
      table.closedByPeer('s1')
    })
    table.reserve('hash-a')
    table.promote(entry)

    await table.close(entry, 'idle')

    expect(closed).toEqual([{ sessionId: 's1', reason: 'idle' }])
  })

  it('closeAll closes every session and reports each as a shutdown', async () => {
    const { table, time, closed } = makeTable({ maxSessions: 5 })
    const a = stubEntry('a', time.now())
    const b = stubEntry('b', time.now())
    for (const stub of [a, b]) {
      table.reserve('hash-a')
      table.promote(stub.entry)
    }

    await table.closeAll()

    expect(table.size).toBe(0)
    expect(a.closeServer).toHaveBeenCalledTimes(1)
    expect(b.closeServer).toHaveBeenCalledTimes(1)
    expect(closed.map((entry) => entry.reason)).toEqual(['shutdown', 'shutdown'])
  })

  it('survives a server that fails to close', async () => {
    const { table, time } = makeTable()
    const { entry, closeServer } = stubEntry('s1', time.now())
    closeServer.mockRejectedValue(new Error('already gone'))
    table.reserve('hash-a')
    table.promote(entry)

    await expect(table.close(entry, 'idle')).resolves.toBeUndefined()
    expect(table.size).toBe(0)
  })
})
