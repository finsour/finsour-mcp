// The table of live MCP sessions, and the rules that bound it.
//
// A SESSION is one `Server` (the MCP SDK's) built by `createServer` for ONE API key, plus the transport that carries
// it. Each entry remembers the SHA-256 of the key that created it (`keyHash`); the HTTP layer answers 404 to any request
// that names a session made by another key, exactly as it does for an unknown id. So a session id is no use without
// the key that made it, and one customer's spend counters and recent calls (held inside the entry's `Server`) are
// unreachable from another's requests.
//
// FOUR BOUNDS, and why each exists:
//   - `maxSessions`: every session holds a tool list and a client. A new one beyond the cap is refused (the HTTP layer
//     answers 503 + Retry-After). Creating a session is slow (it calls the platform API), so the slot is RESERVED
//     before that call and turned into an entry when the transport reports the session initialised; counting entries
//     alone would let a burst of concurrent `initialize` requests all pass the check before any of them registered.
//   - `maxSessionsPerKey`: one key must not take the whole table, or any customer could starve every other by opening
//     sessions. The count is per key hash, covers reservations as well as live sessions (for the same burst reason),
//     and falls when a session closes, is swept, or never came to exist. Beyond it the HTTP layer answers 429, not
//     503: the caller can fix it (close a session), where a full table is not theirs to fix. It is checked BEFORE the
//     table-wide cap for the same reason: a key at its own limit should be told that, whatever the table looks like.
//   - the idle sweep: a client that went away without a DELETE (a closed laptop, a crashed agent) must not hold a
//     slot for ever. A session is idle when nothing has touched it for `sessionIdleMs` AND no POST/DELETE is in
//     flight on it: a tool call waiting minutes for a human's confirmation is not idle. An open GET stream does not
//     count as activity by itself, or an abandoned client with a stuck connection would never be swept.
//   - `closeAll`, at shutdown.
//
// The sweep timer is `unref()`'d: it must never be the thing that keeps a process alive.

import type { Server } from '@modelcontextprotocol/sdk/server/index.js'
import type { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'

export interface SessionEntry {
  readonly sessionId: string
  /** SHA-256 of the key that created the session, hex. */
  readonly keyHash: string
  /** First 12 characters of `keyHash`; the only form of the key that is ever logged. */
  readonly keyRef: string
  readonly transport: StreamableHTTPServerTransport
  readonly server: Server
  /** Milliseconds since the epoch of the last request start or end. */
  lastSeen: number
  /** POST and DELETE requests being served right now. */
  inFlight: number
}

export type CloseReason = 'idle' | 'shutdown' | 'client'

export interface SessionTableOptions {
  readonly maxSessions: number
  /** The most sessions (live or being created) one key hash may hold at once. */
  readonly maxSessionsPerKey: number
  readonly sessionIdleMs: number
  /** Tests pass a fake clock. */
  readonly now?: () => number
  /** Called once per session removed, after it is out of the table. */
  readonly onClosed?: (entry: SessionEntry, reason: CloseReason) => void
}

/** What `reserve` decided. */
export type Reservation = 'ok' | 'table-full' | 'key-full'

export class SessionTable {
  private readonly entries = new Map<string, SessionEntry>()
  /** Live sessions plus reservations, by key hash. An entry is removed when its count reaches zero. */
  private readonly perKey = new Map<string, number>()
  private readonly maxSessions: number
  private readonly maxSessionsPerKey: number
  private readonly sessionIdleMs: number
  private readonly now: () => number
  private readonly onClosed: ((entry: SessionEntry, reason: CloseReason) => void) | undefined
  private reserved = 0
  private timer: NodeJS.Timeout | undefined

  constructor(options: SessionTableOptions) {
    this.maxSessions = options.maxSessions
    this.maxSessionsPerKey = options.maxSessionsPerKey
    this.sessionIdleMs = options.sessionIdleMs
    this.now = options.now ?? Date.now
    this.onClosed = options.onClosed
  }

  get size(): number {
    return this.entries.size
  }

  get(sessionId: string): SessionEntry | undefined {
    return this.entries.get(sessionId)
  }

  /** Sessions (live or being created) that `keyHash` holds right now. */
  countFor(keyHash: string): number {
    return this.perKey.get(keyHash) ?? 0
  }

  /**
   * Takes a slot for a session about to be created by `keyHash`: `'key-full'` when that key is at its own limit,
   * `'table-full'` when the table is, otherwise `'ok'` (and the slot is held until `promote` or `release`).
   */
  reserve(keyHash: string): Reservation {
    if (this.countFor(keyHash) >= this.maxSessionsPerKey) return 'key-full'
    if (this.entries.size + this.reserved >= this.maxSessions) return 'table-full'
    this.reserved += 1
    this.perKey.set(keyHash, this.countFor(keyHash) + 1)
    return 'ok'
  }

  /** Gives back a slot taken by `reserve` that never became a session. */
  release(keyHash: string): void {
    this.reserved = Math.max(0, this.reserved - 1)
    this.decrementKey(keyHash)
  }

  /** Turns a reserved slot into a session. The key keeps the count the reservation gave it. */
  promote(entry: SessionEntry): void {
    this.reserved = Math.max(0, this.reserved - 1)
    this.entries.set(entry.sessionId, entry)
  }

  private decrementKey(keyHash: string): void {
    const next = this.countFor(keyHash) - 1
    if (next > 0) this.perKey.set(keyHash, next)
    else this.perKey.delete(keyHash)
  }

  /**
   * Marks a request as being served on `entry`. Returns the function that marks it finished; call it exactly once
   * (the HTTP layer calls it from the response's `close`). `work` is false for the long-lived GET stream, which
   * refreshes `lastSeen` but is not "in flight".
   */
  begin(entry: SessionEntry, work: boolean): () => void {
    entry.lastSeen = this.now()
    if (work) entry.inFlight += 1
    let ended = false
    return () => {
      if (ended) return
      ended = true
      if (work) entry.inFlight = Math.max(0, entry.inFlight - 1)
      entry.lastSeen = this.now()
    }
  }

  /**
   * The transport closed on its own (the client sent DELETE, or the SDK closed it). Removes the entry; a session
   * that this table is closing itself is already gone and nothing happens.
   */
  closedByPeer(sessionId: string): void {
    const entry = this.entries.get(sessionId)
    if (entry === undefined) return
    this.entries.delete(sessionId)
    this.decrementKey(entry.keyHash)
    this.onClosed?.(entry, 'client')
  }

  /** Removes `entry` and closes its server and transport. Safe to call twice. */
  async close(entry: SessionEntry, reason: CloseReason): Promise<void> {
    // Out of the table first: the server's own close handler then finds nothing to do and logs nothing twice.
    if (this.entries.get(entry.sessionId) === entry) {
      this.entries.delete(entry.sessionId)
      this.decrementKey(entry.keyHash)
      this.onClosed?.(entry, reason)
    }
    try {
      await entry.server.close()
    } catch {
      // Closing a connection that is already gone can fail; there is nothing left to release.
    }
  }

  /** Closes every session idle for longer than `sessionIdleMs`. Returns how many it closed. */
  async sweep(): Promise<number> {
    const now = this.now()
    const idle: SessionEntry[] = []
    for (const entry of this.entries.values()) {
      if (entry.inFlight === 0 && now - entry.lastSeen > this.sessionIdleMs) idle.push(entry)
    }
    await Promise.all(idle.map((entry) => this.close(entry, 'idle')))
    return idle.length
  }

  /** Starts the sweep. `onTick` runs on every beat, for housekeeping that shares the timer. */
  startSweep(intervalMs: number, onTick?: () => void): void {
    this.stopSweep()
    this.timer = setInterval(() => {
      this.sweep().catch(() => undefined)
      onTick?.()
    }, intervalMs)
    this.timer.unref()
  }

  stopSweep(): void {
    if (this.timer === undefined) return
    clearInterval(this.timer)
    this.timer = undefined
  }

  /** At shutdown: closes everything. */
  async closeAll(): Promise<void> {
    this.stopSweep()
    await Promise.all([...this.entries.values()].map((entry) => this.close(entry, 'shutdown')))
  }
}

/** How often the sweep runs: often enough that an idle session is closed soon after it expires, never faster than 10 ms. */
export function sweepIntervalFor(sessionIdleMs: number): number {
  return Math.max(10, Math.min(30_000, Math.floor(sessionIdleMs / 4)))
}
