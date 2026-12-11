// Remote mode, request by request: the probes, the key, the Origin check, the body limits, the rate limit, and what
// happens when a session cannot be started. Real HTTP on an ephemeral port in front of fake SDK clients. The MCP traffic
// itself (tools, redaction, consent, spend) is in `server-mcp.test.ts`, and session lifecycle in `server-sessions.test.ts`.

import { AuthenticationError, ConnectionError } from '@finsour/sdk'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { StartupRefused } from '../../src/contract'
import { hashKey, keyRefOf } from '../../src/http/auth'
import { startHttpServer } from '../../src/http/server'
import { makeClient } from '../tools/harness'
import {
  INITIALIZE,
  LIVE_KEY,
  OTHER_KEY,
  SANDBOX_KEY,
  TOOLS_LIST,
  captureStderr,
  makeHttpConfig,
  openSession,
  rpc,
  sleep,
  startTestServer,
  stopAllHttp,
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

function errorCode(response: { json: unknown }): number | undefined {
  const json = response.json as { error?: { code?: number } } | undefined
  return json?.error?.code
}

describe('probes', () => {
  it('/healthz and /readyz answer 200 while the server runs, with the documented bodies', async () => {
    const server = await startTestServer()

    const health = await fetch(`${server.origin}/healthz`)
    expect(health.status).toBe(200)
    expect(await health.json()).toEqual({ status: 'ok' })

    const ready = await fetch(`${server.origin}/readyz`)
    expect(ready.status).toBe(200)
    expect(await ready.json()).toEqual({ status: 'ready' })
  })

  it('probes need no key, and ignore a query string', async () => {
    const server = await startTestServer()
    expect((await fetch(`${server.origin}/healthz?probe=1`)).status).toBe(200)
  })

  it('answers 404 for a path it does not serve, and 405 for a probe that is not a GET', async () => {
    const server = await startTestServer()
    expect((await fetch(`${server.origin}/nope`)).status).toBe(404)
    expect((await fetch(`${server.origin}/healthz`, { method: 'POST' })).status).toBe(405)
  })

  it('answers 405 with an Allow header for a method /mcp does not take', async () => {
    const server = await startTestServer()
    const put = await fetch(server.url, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${SANDBOX_KEY}` },
    })
    expect(put.status).toBe(405)
    expect(put.headers.get('allow')).toBe('GET, POST, DELETE')
  })
})

describe('listening', () => {
  it('reports the real port when asked for port 0, and serves /mcp', async () => {
    const server = await startTestServer()
    const url = new URL(server.url)
    expect(url.hostname).toBe('127.0.0.1')
    expect(Number(url.port)).toBeGreaterThan(0)
    expect(url.pathname).toBe('/mcp')
  })

  it('refuses to start, as a StartupRefused, when the port is taken', async () => {
    const first = await startTestServer()
    const taken = Number(new URL(first.url).port)

    await expect(startHttpServer(makeHttpConfig({ port: taken }))).rejects.toBeInstanceOf(
      StartupRefused,
    )
    await expect(startHttpServer(makeHttpConfig({ port: taken }))).rejects.toThrow(/Cannot listen/)
  })
})

describe('the API key', () => {
  it('refuses a request with no key: 401 with a Bearer challenge, and no session work', async () => {
    const server = await startTestServer()

    const response = await rpc(server.url, INITIALIZE, { key: null })

    expect(response.status).toBe(401)
    expect(String(response.headers['www-authenticate'])).toContain('Bearer')
    expect(errorCode(response)).toBeDefined()
    expect(server.created).toHaveLength(0)
  })

  it('refuses a malformed key with 401, and never echoes it in the answer or the log', async () => {
    const server = await startTestServer()
    const notOurs = 'sk_live_not_a_finsour_key_0123456789'

    const response = await rpc(server.url, INITIALIZE, { key: notOurs })

    expect(response.status).toBe(401)
    expect(response.text).not.toContain(notOurs)
    expect(stderr.text()).not.toContain(notOurs)
    expect(server.created).toHaveLength(0)
  })

  it('refuses two different keys in the two headers with 400', async () => {
    const server = await startTestServer()
    const response = await rpc(server.url, INITIALIZE, {
      key: SANDBOX_KEY,
      headers: { 'X-Api-Key': OTHER_KEY },
    })
    expect(response.status).toBe(400)
    expect(server.created).toHaveLength(0)
  })

  it('takes the key from X-Api-Key as well as from Authorization, and hands it to the session', async () => {
    const server = await startTestServer({ config: { baseUrl: 'https://api.example.test' } })

    const response = await rpc(server.url, INITIALIZE, {
      key: null,
      headers: { 'X-Api-Key': SANDBOX_KEY },
    })

    expect(response.status).toBe(200)
    expect(server.created).toHaveLength(1)
    expect(server.created[0]?.apiKey).toBe(SANDBOX_KEY)
    expect(server.created[0]?.baseUrl).toBe('https://api.example.test')
  })

  // RED-PROOF: delete the `live && !options.allowProduction` branch in src/http/auth.ts and this fails by name.
  it('refuses a fs_live_ key with 403 unless the operator enabled production, before any API call', async () => {
    const server = await startTestServer()

    const response = await rpc(server.url, INITIALIZE, { key: LIVE_KEY })

    expect(response.status).toBe(403)
    expect(response.text).toMatch(/production/i)
    expect(response.text).not.toContain(LIVE_KEY)
    expect(server.created).toHaveLength(0)

    const logged = stderr
      .events()
      .find((event) => event.event === 'request.refused' && event.status === 403)
    expect(logged?.keyRef).toBe(keyRefOf(hashKey(LIVE_KEY)))
    expect(stderr.text()).not.toContain(LIVE_KEY)
  })

  it('opens a production session when the operator enabled production', async () => {
    const server = await startTestServer({ config: { allowProduction: true } })

    const response = await rpc(server.url, INITIALIZE, { key: LIVE_KEY })

    expect(response.status).toBe(200)
    expect(server.created[0]?.client.environment).toBe('production')
  })
})

describe('the Origin check', () => {
  // RED-PROOF: delete the `allowedOrigins.has(origin)` refusal at the top of `handleMcp` and this fails by name.
  it('refuses a foreign Origin with 403 BEFORE looking at the key, and builds nothing', async () => {
    const server = await startTestServer()
    const headers = { Origin: 'https://evil.example' }

    const withoutKey = await rpc(server.url, INITIALIZE, { key: null, headers })
    const withKey = await rpc(server.url, INITIALIZE, { headers })

    // 403 and not 401: a page we did not name must not learn whether its key is good.
    expect(withoutKey.status).toBe(403)
    expect(withKey.status).toBe(403)
    expect(server.created).toHaveLength(0)
  })

  it('refuses every request that carries an Origin while the allow-list is empty, and allows one that has none', async () => {
    const server = await startTestServer()
    const refused = await rpc(server.url, INITIALIZE, {
      headers: { Origin: 'http://localhost:3000' },
    })
    expect(refused.status).toBe(403)

    const noOrigin = await rpc(server.url, INITIALIZE)
    expect(noOrigin.status).toBe(200)
  })

  it('lets a named origin through and answers its CORS needs, and still refuses the others', async () => {
    const server = await startTestServer({
      config: { allowedOrigins: new Set(['https://app.example.com']) },
    })

    const allowed = await rpc(server.url, INITIALIZE, {
      headers: { Origin: 'https://app.example.com' },
    })
    expect(allowed.status).toBe(200)
    expect(allowed.headers['access-control-allow-origin']).toBe('https://app.example.com')
    expect(String(allowed.headers['access-control-expose-headers'])).toContain('Mcp-Session-Id')
    expect(allowed.headers['mcp-session-id']).toBeDefined()

    const other = await rpc(server.url, INITIALIZE, {
      headers: { Origin: 'https://other.example.com' },
    })
    expect(other.status).toBe(403)
    expect(other.headers['access-control-allow-origin']).toBeUndefined()
  })

  it('answers a preflight from a named origin with 204, and refuses one from any other', async () => {
    const server = await startTestServer({
      config: { allowedOrigins: new Set(['https://app.example.com']) },
    })

    const preflight = await rpc(server.url, undefined, {
      method: 'OPTIONS',
      key: null,
      headers: { Origin: 'https://app.example.com', 'Access-Control-Request-Method': 'POST' },
    })
    expect(preflight.status).toBe(204)
    expect(String(preflight.headers['access-control-allow-headers'])).toContain('X-Api-Key')
    expect(String(preflight.headers['access-control-allow-methods'])).toContain('DELETE')

    const foreign = await rpc(server.url, undefined, {
      method: 'OPTIONS',
      key: null,
      headers: { Origin: 'https://evil.example' },
    })
    expect(foreign.status).toBe(403)

    const noOrigin = await rpc(server.url, undefined, { method: 'OPTIONS', key: null })
    expect(noOrigin.status).toBe(405)
  })
})

describe('request bodies', () => {
  // RED-PROOF: delete the cap in `readBody` and the oversized cases fail by name (the body would be parsed).
  it('refuses a body whose declared length is over the cap with 413, before parsing it', async () => {
    const server = await startTestServer({ config: { maxBodyBytes: 1024 } })

    const response = await rpc(server.url, undefined, { rawBody: 'x'.repeat(4000) })

    expect(response.status).toBe(413)
    expect(errorCode(response)).toBeDefined()
    expect(server.created).toHaveLength(0)
  })

  it('refuses a streamed body that grows past the cap with 413, and closes the connection', async () => {
    const server = await startTestServer({ config: { maxBodyBytes: 1024 } })

    const response = await rpc(server.url, undefined, { rawBody: 'x'.repeat(4000), chunked: true })

    expect(response.status).toBe(413)
    expect(response.headers.connection).toBe('close')
    expect(server.created).toHaveLength(0)
  })

  it('accepts a body under the cap', async () => {
    const server = await startTestServer({ config: { maxBodyBytes: 1024 } })
    expect((await rpc(server.url, INITIALIZE)).status).toBe(200)
  })

  it('refuses a body that is not JSON with 400 and the JSON-RPC parse-error code', async () => {
    const server = await startTestServer()
    const response = await rpc(server.url, undefined, { rawBody: '{this is not json' })
    expect(response.status).toBe(400)
    expect(errorCode(response)).toBe(-32700)
  })

  it('refuses a content type other than JSON with 415', async () => {
    const server = await startTestServer()
    const response = await rpc(server.url, INITIALIZE, {
      headers: { 'Content-Type': 'text/plain' },
    })
    expect(response.status).toBe(415)
    expect(server.created).toHaveLength(0)
  })

  it('refuses a first request that is not initialize with 400, without building a session', async () => {
    const server = await startTestServer()
    const response = await rpc(server.url, TOOLS_LIST)
    expect(response.status).toBe(400)
    expect(server.created).toHaveLength(0)
  })

  it('refuses an initialize from a client that cannot take both response types with 406, without building a session', async () => {
    const server = await startTestServer()
    const response = await rpc(server.url, INITIALIZE, { headers: { Accept: 'application/json' } })
    expect(response.status).toBe(406)
    expect(server.created).toHaveLength(0)
  })

  it('refuses a GET or DELETE that names no session with 400', async () => {
    const server = await startTestServer()
    expect((await rpc(server.url, undefined, { method: 'GET' })).status).toBe(400)
    expect((await rpc(server.url, undefined, { method: 'DELETE' })).status).toBe(400)
  })
})

describe('the rate limit', () => {
  // RED-PROOF: delete the `limiter.take` check in `handleMcp` and this fails by name.
  it('answers 429 with Retry-After once a key spends its allowance, and only for that key', async () => {
    const server = await startTestServer({ config: { rateLimitPerMinute: 3 } })

    const statuses: number[] = []
    for (let i = 0; i < 3; i += 1) {
      // A GET with no session is a 400 once it gets past the limiter; it still spends a token.
      // oxlint-disable-next-line no-await-in-loop -- sequential on purpose: the requests spend the bucket one by one
      statuses.push((await rpc(server.url, undefined, { method: 'GET' })).status)
    }
    const limited = await rpc(server.url, undefined, { method: 'GET' })

    expect(statuses).toEqual([400, 400, 400])
    expect(limited.status).toBe(429)
    const retryAfter = Number(limited.headers['retry-after'])
    expect(retryAfter).toBeGreaterThanOrEqual(1)
    expect(retryAfter).toBeLessThanOrEqual(20)
    expect(limited.text).not.toContain(SANDBOX_KEY)

    // Another key has its own bucket.
    const other = await rpc(server.url, undefined, { method: 'GET', key: OTHER_KEY })
    expect(other.status).toBe(400)
  })

  it('counts every session of a key against the one allowance', async () => {
    // initialize + initialized = 2 requests per session, so a limit of 4 is spent by two sessions of the same key.
    const server = await startTestServer({ config: { rateLimitPerMinute: 4 } })
    await openSession(server.url, SANDBOX_KEY)
    await openSession(server.url, SANDBOX_KEY)
    const third = await rpc(server.url, INITIALIZE, { key: SANDBOX_KEY })
    expect(third.status).toBe(429)
  })
})

describe('a session that cannot be started', () => {
  it('turns a key the platform rejects into 401 in a remote client’s words, and frees the slot it took', async () => {
    const server = await startTestServer({
      config: { maxSessions: 1 },
      client: (apiKey) =>
        apiKey === OTHER_KEY
          ? makeClient({
              productsError: new AuthenticationError('AUTH_KEY_INVALID', 'The key is not valid.', {
                status: 401,
              }),
            })
          : makeClient(),
    })

    const rejected = await rpc(server.url, INITIALIZE, { key: OTHER_KEY })

    expect(rejected.status).toBe(401)
    expect(rejected.text).toContain('did not accept this API key')
    // `createServer` words this for a person at a terminal ("Check FINSOUR_API_KEY"); a remote client has no such variable.
    expect(rejected.text).not.toContain('FINSOUR_API_KEY')
    expect(rejected.text).not.toContain(OTHER_KEY)

    // The one slot is free again: a good key opens a session.
    const accepted = await rpc(server.url, INITIALIZE, { key: SANDBOX_KEY })
    expect(accepted.status).toBe(200)
  })

  it('turns an unreachable platform into 502', async () => {
    const server = await startTestServer({
      client: () =>
        makeClient({
          productsError: new ConnectionError('CONNECTION_FAILED', 'Could not connect.'),
        }),
    })
    const response = await rpc(server.url, INITIALIZE)
    expect(response.status).toBe(502)
  })

  it('turns an unexpected failure into 502 without quoting it', async () => {
    const server = await startTestServer({
      client: () => makeClient({ productsError: new Error('socket hang up at 10.0.0.1') }),
    })
    const response = await rpc(server.url, INITIALIZE)
    expect(response.status).toBe(502)
    expect(response.text).not.toContain('10.0.0.1')
    expect(stderr.text()).not.toContain('10.0.0.1')
  })

  it('does not keep a slot, or a per-key count, for a start that failed', async () => {
    let built = 0
    const server = await startTestServer({
      config: { maxSessions: 1, maxSessionsPerKey: 1 },
      client: () => {
        built += 1
        return built === 1
          ? makeClient({
              productsError: new ConnectionError('CONNECTION_FAILED', 'Could not connect.'),
            })
          : makeClient()
      },
    })

    expect((await rpc(server.url, INITIALIZE)).status).toBe(502)
    expect((await rpc(server.url, INITIALIZE)).status).toBe(200)
  })
})

describe('a key the platform refused is remembered', () => {
  const refused = (): AuthenticationError =>
    new AuthenticationError('AUTH_KEY_INVALID', 'The key is not valid.', { status: 401 })

  // RED-PROOF: delete the `rejectedKeys.has(...)` check in `startSession` and this fails by name: the second and third
  // initialize would each build a client and list the key's products again.
  it('answers the next initialize with that key from memory: 401, and no call to the platform', async () => {
    const server = await startTestServer({
      client: (apiKey) =>
        apiKey === OTHER_KEY ? makeClient({ productsError: refused() }) : makeClient(),
    })

    const first = await rpc(server.url, INITIALIZE, { key: OTHER_KEY })
    const second = await rpc(server.url, INITIALIZE, { key: OTHER_KEY })
    const third = await rpc(server.url, INITIALIZE, { key: OTHER_KEY })

    expect([first.status, second.status, third.status]).toEqual([401, 401, 401])
    // The same words, whether the platform was just asked or the answer was remembered.
    expect(second.text).toBe(first.text)
    expect(String(second.headers['www-authenticate'])).toContain('Bearer')
    // One client was built and one lookup made, for three requests.
    expect(server.created).toHaveLength(1)
    expect(server.created[0]?.client.state.productsListed).toBe(1)
    const remembered = stderr
      .events()
      .filter((event) => event.event === 'request.refused' && event.reason === 'rejected-key')
    expect(remembered).toHaveLength(2)
    expect(remembered[0]?.keyRef).toBe(keyRefOf(hashKey(OTHER_KEY)))
    expect(stderr.text()).not.toContain(OTHER_KEY)
  })

  it('remembers one key only: another key still asks the platform and is served', async () => {
    const server = await startTestServer({
      client: (apiKey) =>
        apiKey === OTHER_KEY ? makeClient({ productsError: refused() }) : makeClient(),
    })
    await rpc(server.url, INITIALIZE, { key: OTHER_KEY })
    await rpc(server.url, INITIALIZE, { key: OTHER_KEY })

    const good = await rpc(server.url, INITIALIZE, { key: SANDBOX_KEY })

    expect(good.status).toBe(200)
    expect(server.created.map((created) => created.apiKey)).toEqual([OTHER_KEY, SANDBOX_KEY])
  })

  it('asks the platform again once the entry expires, so a key that has been fixed works again', async () => {
    let built = 0
    const server = await startTestServer({
      config: { rejectedKeyTtlMs: 300 },
      client: () => {
        built += 1
        return built === 1 ? makeClient({ productsError: refused() }) : makeClient()
      },
    })

    expect((await rpc(server.url, INITIALIZE)).status).toBe(401)
    expect((await rpc(server.url, INITIALIZE)).status).toBe(401)
    expect(server.created).toHaveLength(1)

    await sleep(700)

    // The entry has expired: the platform is asked again, and this time the key opens.
    expect((await rpc(server.url, INITIALIZE)).status).toBe(200)
    expect(server.created).toHaveLength(2)
  })

  it('remembers nothing when the lifetime is 0: every initialize asks the platform', async () => {
    const server = await startTestServer({
      config: { rejectedKeyTtlMs: 0 },
      client: () => makeClient({ productsError: refused() }),
    })

    expect((await rpc(server.url, INITIALIZE)).status).toBe(401)
    expect((await rpc(server.url, INITIALIZE)).status).toBe(401)
    expect((await rpc(server.url, INITIALIZE)).status).toBe(401)

    expect(server.created).toHaveLength(3)
  })

  const notTheKeysFault: [string, number, () => Error][] = [
    [
      'an unreachable platform',
      502,
      () => new ConnectionError('CONNECTION_FAILED', 'Could not connect.'),
    ],
    [
      'an address restriction',
      403,
      () => new AuthenticationError('AUTH_IP_NOT_ALLOWED', 'Not from here.', { status: 403 }),
    ],
    ['an unexpected failure', 502, () => new Error('boom')],
  ]

  // Only the platform's own `AUTH_KEY_*` verdict is remembered: a key refused because the platform could not be
  // reached, or because of where the request came from, may work on the very next try.
  it.each(notTheKeysFault)(
    'does not remember a key refused because of %s',
    async (_name, status, make) => {
      const server = await startTestServer({
        client: () => makeClient({ productsError: make() }),
      })

      expect((await rpc(server.url, INITIALIZE)).status).toBe(status)
      expect((await rpc(server.url, INITIALIZE)).status).toBe(status)

      expect(server.created).toHaveLength(2)
    },
  )

  it('takes no slot for a remembered key', async () => {
    const server = await startTestServer({
      config: { maxSessions: 1, maxSessionsPerKey: 1 },
      client: (apiKey) =>
        apiKey === OTHER_KEY ? makeClient({ productsError: refused() }) : makeClient(),
    })
    await rpc(server.url, INITIALIZE, { key: OTHER_KEY })
    await openSession(server.url, SANDBOX_KEY)

    // The table is full, and a remembered key is still answered 401 and not 503: it never asks for a slot.
    const again = await rpc(server.url, INITIALIZE, { key: OTHER_KEY })
    expect(again.status).toBe(401)
  })
})
