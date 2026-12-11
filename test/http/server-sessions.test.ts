// Remote mode, session by session: a session belongs to the key that made it, the table is bounded, an idle session is
// swept but a busy one is not, DELETE ends one, and `close()` drains. Real HTTP, fake SDK clients.

import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { makeClient, okResponse } from '../tools/harness'
import {
  INITIALIZE,
  OTHER_KEY,
  RC_DATA,
  RC_INPUT,
  SANDBOX_KEY,
  THIRD_KEY,
  TOOLS_LIST,
  captureStderr,
  openSession,
  resultOf,
  rpc,
  sleep,
  startTestServer,
  stopAllHttp,
  toolsCall,
  waitFor,
  type StderrCapture,
} from './harness'

let stderr: StderrCapture
beforeEach(() => {
  stderr = captureStderr()
})
afterEach(async () => {
  await stopAllHttp()
  stderr.restore()
})

const noop = (): void => undefined

/** A fake whose lookups wait at a gate, so a test can hold a request in flight and let it go when it chooses. */
function gatedClient() {
  let release: () => void = noop
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  return {
    release: () => release(),
    make: () =>
      makeClient({
        onCall: async (operationId, _input, options) => {
          await gate
          return okResponse(operationId, RC_DATA, { idempotencyKey: options?.idempotencyKey })
        },
      }),
  }
}

describe('a session belongs to the key that made it', () => {
  // RED-PROOF: delete the `entry.keyHash !== auth.keyHash` half of the session check in `handleMcp` and this fails by
  // name: key B would be served from key A's session, with key A's spend counter and recent calls.
  it('answers another key using the session id exactly as it answers an unknown id: 404, same body', async () => {
    const server = await startTestServer()
    const sessionId = await openSession(server.url, SANDBOX_KEY)

    const foreign = await rpc(server.url, TOOLS_LIST, { key: OTHER_KEY, sessionId })
    const unknown = await rpc(server.url, TOOLS_LIST, { key: SANDBOX_KEY, sessionId: randomUUID() })

    expect(foreign.status).toBe(404)
    expect(unknown.status).toBe(404)
    expect(foreign.text).toBe(unknown.text)
    expect(foreign.text).not.toContain(sessionId)
  })

  it('does not let another key read, call, stream or end it', async () => {
    const server = await startTestServer()
    const sessionId = await openSession(server.url, SANDBOX_KEY)

    const call = await rpc(server.url, toolsCall(3, 'vehicle_rc', RC_INPUT), {
      key: OTHER_KEY,
      sessionId,
    })
    const stream = await rpc(server.url, undefined, { method: 'GET', key: OTHER_KEY, sessionId })
    const end = await rpc(server.url, undefined, { method: 'DELETE', key: OTHER_KEY, sessionId })

    expect([call.status, stream.status, end.status]).toEqual([404, 404, 404])
    expect(server.created).toHaveLength(1)
    expect(server.created[0]?.client.calls).toHaveLength(0)
    // The owner's session is untouched by all of it.
    expect((await rpc(server.url, TOOLS_LIST, { sessionId })).status).toBe(200)
  })

  it('gives each session its own client, built for its own key, so calls never cross', async () => {
    const server = await startTestServer()
    const first = await openSession(server.url, SANDBOX_KEY)
    const second = await openSession(server.url, OTHER_KEY)

    const response = await rpc(server.url, toolsCall(3, 'vehicle_rc', RC_INPUT), {
      key: OTHER_KEY,
      sessionId: second,
    })

    expect(response.status).toBe(200)
    expect(resultOf(response).isError).toBe(false)
    expect(server.created.map((created) => created.apiKey)).toEqual([SANDBOX_KEY, OTHER_KEY])
    expect(server.created[0]?.client.calls).toHaveLength(0)
    expect(server.created[1]?.client.calls).toHaveLength(1)
    expect(first).not.toBe(second)
  })

  it('lets one key hold several sessions', async () => {
    const server = await startTestServer()
    const first = await openSession(server.url, SANDBOX_KEY)
    const second = await openSession(server.url, SANDBOX_KEY)

    expect(first).not.toBe(second)
    expect((await rpc(server.url, TOOLS_LIST, { sessionId: first })).status).toBe(200)
    expect((await rpc(server.url, TOOLS_LIST, { sessionId: second })).status).toBe(200)
  })
})

describe('the session limit', () => {
  // RED-PROOF: delete the `slot === 'table-full'` refusal in `startSession` and this fails by name.
  it('refuses a new session beyond the limit with 503 and Retry-After, without calling the API', async () => {
    const server = await startTestServer({ config: { maxSessions: 1 } })
    await openSession(server.url, SANDBOX_KEY)

    const refused = await rpc(server.url, INITIALIZE, { key: OTHER_KEY })

    expect(refused.status).toBe(503)
    expect(refused.headers['retry-after']).toBe('30')
    expect(server.created).toHaveLength(1)
  })

  it('counts a session being created, so a burst cannot all pass the check at once', async () => {
    const server = await startTestServer({ config: { maxSessions: 1 } })
    const keys = [SANDBOX_KEY, OTHER_KEY, THIRD_KEY, `fs_test_${'g'.repeat(18)}_${'h'.repeat(43)}`]

    const responses = await Promise.all(keys.map((key) => rpc(server.url, INITIALIZE, { key })))

    expect(responses.filter((response) => response.status === 200)).toHaveLength(1)
    expect(responses.filter((response) => response.status === 503)).toHaveLength(keys.length - 1)
    expect(server.created).toHaveLength(1)
  })

  it('frees the slot when the client ends its session', async () => {
    const server = await startTestServer({ config: { maxSessions: 1 } })
    const sessionId = await openSession(server.url, SANDBOX_KEY)
    expect((await rpc(server.url, INITIALIZE, { key: OTHER_KEY })).status).toBe(503)

    const ended = await rpc(server.url, undefined, { method: 'DELETE', sessionId })
    expect(ended.status).toBe(200)

    expect((await rpc(server.url, INITIALIZE, { key: OTHER_KEY })).status).toBe(200)
  })
})

describe('the per-key session limit', () => {
  // RED-PROOF: delete the `slot === 'key-full'` refusal in `startSession` and this fails by name: one key could take
  // every slot in the table.
  it('refuses a key’s new session beyond its limit with 429, naming the limit, and leaves other keys alone', async () => {
    const server = await startTestServer({ config: { maxSessionsPerKey: 2 } })
    const first = await openSession(server.url, SANDBOX_KEY)
    await openSession(server.url, SANDBOX_KEY)

    const refused = await rpc(server.url, INITIALIZE, { key: SANDBOX_KEY })

    expect(refused.status).toBe(429)
    expect(refused.headers['retry-after']).toBe('30')
    expect(refused.text).toContain('2 open sessions')
    expect(refused.text).toContain('per-key limit')
    expect(refused.text).not.toContain(SANDBOX_KEY)
    // The refused request built nothing and called nothing.
    expect(server.created).toHaveLength(2)

    // The sessions it has keep working, and another key opens its own.
    expect((await rpc(server.url, TOOLS_LIST, { sessionId: first })).status).toBe(200)
    expect((await rpc(server.url, INITIALIZE, { key: OTHER_KEY })).status).toBe(200)
    expect(server.created).toHaveLength(3)
  })

  it('counts a session being created, so a burst of one key cannot all pass the check', async () => {
    const server = await startTestServer({ config: { maxSessionsPerKey: 1 } })

    const responses = await Promise.all(
      [1, 2, 3, 4].map(() => rpc(server.url, INITIALIZE, { key: SANDBOX_KEY })),
    )

    expect(responses.filter((response) => response.status === 200)).toHaveLength(1)
    expect(responses.filter((response) => response.status === 429)).toHaveLength(3)
    expect(server.created).toHaveLength(1)
  })

  it('is checked before the table’s own limit: a key at its limit is told so even when the table is full', async () => {
    const server = await startTestServer({ config: { maxSessions: 1, maxSessionsPerKey: 1 } })
    await openSession(server.url, SANDBOX_KEY)

    expect((await rpc(server.url, INITIALIZE, { key: SANDBOX_KEY })).status).toBe(429)
    expect((await rpc(server.url, INITIALIZE, { key: OTHER_KEY })).status).toBe(503)
  })

  it('gives the slot back when the client ends a session', async () => {
    const server = await startTestServer({ config: { maxSessionsPerKey: 1 } })
    const sessionId = await openSession(server.url, SANDBOX_KEY)
    expect((await rpc(server.url, INITIALIZE, { key: SANDBOX_KEY })).status).toBe(429)

    expect((await rpc(server.url, undefined, { method: 'DELETE', sessionId })).status).toBe(200)

    expect((await rpc(server.url, INITIALIZE, { key: SANDBOX_KEY })).status).toBe(200)
  })

  it('gives the slot back when the idle sweep closes a session', async () => {
    const server = await startTestServer({
      config: { maxSessionsPerKey: 1, sessionIdleMs: 150 },
    })
    await openSession(server.url, SANDBOX_KEY)
    expect((await rpc(server.url, INITIALIZE, { key: SANDBOX_KEY })).status).toBe(429)

    await sleep(600)

    expect((await rpc(server.url, INITIALIZE, { key: SANDBOX_KEY })).status).toBe(200)
  })
})

describe('ending a session', () => {
  it('DELETE ends it: the id is then unknown, and so is a second DELETE', async () => {
    const server = await startTestServer()
    const sessionId = await openSession(server.url, SANDBOX_KEY)

    expect((await rpc(server.url, undefined, { method: 'DELETE', sessionId })).status).toBe(200)

    expect((await rpc(server.url, TOOLS_LIST, { sessionId })).status).toBe(404)
    expect((await rpc(server.url, undefined, { method: 'DELETE', sessionId })).status).toBe(404)
    const closed = stderr.events().filter((event) => event.event === 'session.closed')
    expect(closed).toHaveLength(1)
    expect(closed[0]?.reason).toBe('client')
  })
})

describe('the idle sweep', () => {
  // RED-PROOF: remove `sessions.startSweep(...)` from `startHttpServer` and this fails by name.
  it('closes a session left idle for longer than the limit', async () => {
    const server = await startTestServer({ config: { sessionIdleMs: 150 } })
    const sessionId = await openSession(server.url, SANDBOX_KEY)
    expect((await rpc(server.url, TOOLS_LIST, { sessionId })).status).toBe(200)

    await sleep(600)

    expect((await rpc(server.url, TOOLS_LIST, { sessionId })).status).toBe(404)
    const closed = stderr.events().filter((event) => event.event === 'session.closed')
    expect(closed.map((event) => event.reason)).toEqual(['idle'])
  })

  it('keeps a session whose request is still being served, and starts the clock again when it ends', async () => {
    const gated = gatedClient()
    const server = await startTestServer({ config: { sessionIdleMs: 300 }, client: gated.make })
    const sessionId = await openSession(server.url, SANDBOX_KEY)

    const call = rpc(server.url, toolsCall(3, 'vehicle_rc', RC_INPUT), { sessionId })
    await waitFor(() => (server.created[0]?.client.calls.length ?? 0) === 1)
    // Several sweeps and several idle limits go by while the call waits.
    await sleep(900)
    gated.release()

    const finished = await call
    expect(finished.status).toBe(200)
    expect(resultOf(finished).isError).toBe(false)
    expect((await rpc(server.url, TOOLS_LIST, { sessionId })).status).toBe(200)
  })
})

describe('close()', () => {
  it('closes every session and stops listening', async () => {
    const server = await startTestServer()
    await openSession(server.url, SANDBOX_KEY)
    await openSession(server.url, OTHER_KEY)

    await server.running.close()

    const reasons = stderr
      .events()
      .filter((event) => event.event === 'session.closed')
      .map((event) => event.reason)
    expect(reasons).toEqual(['shutdown', 'shutdown'])
    await expect(fetch(`${server.origin}/healthz`)).rejects.toThrow()
  })

  it('may be called more than once', async () => {
    const server = await startTestServer()
    await Promise.all([server.running.close(), server.running.close()])
    await server.running.close()
  })

  // RED-PROOF: remove the `draining` flag from `/readyz` and `handleMcp` and this fails by name.
  it('fails readiness at once, turns new MCP work away, lets a request in flight finish, then stops', async () => {
    const gated = gatedClient()
    const server = await startTestServer({ client: gated.make })
    const sessionId = await openSession(server.url, SANDBOX_KEY)

    const inFlight = rpc(server.url, toolsCall(3, 'vehicle_rc', RC_INPUT), { sessionId })
    await waitFor(() => (server.created[0]?.client.calls.length ?? 0) === 1)

    const closing = server.running.close()

    // The listener stays up while draining, so a probe sees "draining" and not "connection refused".
    const ready = await fetch(`${server.origin}/readyz`)
    expect(ready.status).toBe(503)
    expect(await ready.json()).toEqual({ status: 'draining' })
    expect((await fetch(`${server.origin}/healthz`)).status).toBe(200)

    const turnedAway = await rpc(server.url, TOOLS_LIST, { sessionId })
    expect(turnedAway.status).toBe(503)
    expect(turnedAway.headers['retry-after']).toBe('5')
    expect((await rpc(server.url, INITIALIZE, { key: OTHER_KEY })).status).toBe(503)

    // The request that was already being served is allowed to finish, and gets its answer.
    gated.release()
    const finished = await inFlight
    expect(finished.status).toBe(200)
    expect(resultOf(finished).isError).toBe(false)

    await closing
    await expect(fetch(`${server.origin}/healthz`)).rejects.toThrow()
  })

  it('does not wait longer than the grace period for a request that never finishes', async () => {
    // The gate is never released: this request cannot finish.
    const gated = gatedClient()
    const server = await startTestServer({ config: { shutdownGraceMs: 250 }, client: gated.make })
    const sessionId = await openSession(server.url, SANDBOX_KEY)
    const stuck = rpc(server.url, toolsCall(3, 'vehicle_rc', RC_INPUT), { sessionId }).catch(
      () => undefined,
    )
    await waitFor(() => (server.created[0]?.client.calls.length ?? 0) === 1)

    const started = Date.now()
    await server.running.close()
    const elapsed = Date.now() - started

    expect(elapsed).toBeGreaterThanOrEqual(200)
    expect(elapsed).toBeLessThan(5_000)
    await stuck
  })
})
