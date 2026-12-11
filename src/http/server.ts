// Remote mode: the MCP server over Streamable HTTP, for many sessions, each with its own API key.
//
// THE SHAPE: one `node:http` server. `/healthz` and `/readyz` are probes. `/mcp` takes POST, GET and DELETE. Every MCP
// session is its own `createServer({ config })` (the same function stdio mode uses, so the whole guard chain, the
// redaction and the spend cap come with it) joined to its own `StreamableHTTPServerTransport`. A session's API key,
// spend counter and recent calls therefore live in objects no other session can reach.
//
// THE ORDER OF CHECKS on /mcp, and why it is this order:
//   1. Origin, because it costs nothing and a request from a page we did not name must not even learn whether its key
//      is good. A request with no Origin (a server-side or desktop client) passes.
//   2. Method, then "are we draining".
//   3. The key (`auth.ts`): shape, and a live key needs the operator's `allowProduction`.
//   4. The per-key rate limit. After auth, so the bucket is keyed by something that was at least well-formed; before
//      the body is read, so a flood costs a hash and a map lookup and nothing more.
//   5. The session. An id that is unknown, and an id made by ANOTHER key, get the same 404 with the same body: a
//      session id is no use without the key that made it, and the answer does not say which case it was.
//   6. The body: content type, size cap (413), JSON (400).
//   7. A new session only for an `initialize` request; not for a key the platform refused in the last few minutes
//      (401 from `rejected-keys.ts`, with no upstream call); only if that key is under its own session limit (429) and
//      the table has a free slot (503); and only if the key opens (`createServer` lists the key's products; a refused
//      key is a 401 here, not a session that fails later, and is remembered so it is refused once per lifetime).
//
// WHAT THE CLIENT IS TOLD: a JSON-RPC-shaped error with a sentence that says what to do. Never a stack, never a
// library's message, never any part of what it sent. WHAT THE LOG IS TOLD: `keyRef`, `sessionId`, `status`, a short
// reason (`log.ts`). Never the key, a header, a tool's input or its result.
//
// THE SDK'S OWN ORIGIN PROTECTION is switched on too, when the operator named origins: `enableDnsRebindingProtection`
// with `allowedOrigins` (both marked deprecated in 1.32.1 in favour of external middleware, which is what check 1 is).
// It repeats the same rule inside the transport, so a future route that reaches `handleRequest` without passing
// check 1 is still covered. With no origins named it is left off: the SDK ignores an empty list, whereas check 1 refuses
// every request that carries an Origin, which is the stricter default the contract asks for. Host-header validation
// is NOT used: the server sits behind a reverse proxy, so the Host it sees is the proxy's public name, which this
// process cannot know.
//
// SHUTDOWN (`close`): readiness fails first, so the proxy stops sending; new /mcp work is answered 503 while requests
// already being served finish (up to `shutdownGraceMs`); then every session is closed and the listener stops.
// Rejected: calling `server.close()` first, as the obvious order. A closed listener cannot answer a readiness probe, so
// the proxy would see "connection refused" instead of "draining" and could not tell a crash from a deploy.
// The standalone GET stream of each session is long-lived by design and is NOT waited for; closing the sessions ends it.
//
// Rejected: express. Four routes and a body cap do not need a framework, and `package.json` gains nothing.

import { randomUUID } from 'node:crypto'
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http'
import type { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js'
import type { FinsourClientCore } from '@finsour/sdk'
import {
  CONFIG_DEFAULTS,
  StartupRefused,
  type HttpServerConfig,
  type RunningHttpServer,
  type ServerConfig,
} from '../contract'
import { createServer as createMcpServer } from '../server'
import { authenticate, type AuthResult } from './auth'
import { errorClass, logEvent, type LogFields } from './log'
import { RateLimiter } from './rate-limit'
import { RejectedKeyCache } from './rejected-keys'
import { SessionTable, sweepIntervalFor, type SessionEntry } from './sessions'

export interface HttpServerDeps {
  /** Tests pass a fake client. Production code omits it and `createServer` builds a `Finsour` from the key. */
  readonly createClient?: (apiKey: string, baseUrl: string | null) => FinsourClientCore
}

// JSON-RPC error codes. -32000 is the implementation-defined range; the others are the spec's.
const RPC_SERVER_ERROR = -32000
const RPC_SESSION_NOT_FOUND = -32001
const RPC_INVALID_REQUEST = -32600
const RPC_PARSE_ERROR = -32700

/** What `createServer` says when the platform rejected the key. The codes are the SDK's. */
const KEY_REJECTED_CODES: ReadonlySet<string> = new Set([
  'AUTH_KEY_MISSING',
  'AUTH_KEY_INVALID',
  'AUTH_KEY_REVOKED',
  'AUTH_KEY_EXPIRED',
  'MISSING_API_KEY',
  'MALFORMED_API_KEY',
])

/** The one sentence a refused key gets, whether the platform was just asked or the answer was remembered. */
const KEY_REFUSED_MESSAGE =
  'The FinSour API did not accept this API key. Check that it is correct and has not been revoked or expired.'

/** A session that could not be started, as an HTTP answer. */
interface StartFailure {
  readonly status: number
  readonly message: string
  /** The platform itself refused the key (`AUTH_KEY_*`): the one failure the rejected-key cache remembers. */
  readonly keyRefused: boolean
}

type Built =
  { readonly ok: true; readonly server: Server } | ({ readonly ok: false } & StartFailure)

type HeaderMap = Readonly<Record<string, string>>

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: HeaderMap = {},
): void {
  if (res.headersSent || res.writableEnded) return
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    ...headers,
  })
  res.end(payload)
}

function sendRpcError(
  res: ServerResponse,
  status: number,
  code: number,
  message: string,
  headers: HeaderMap = {},
): void {
  sendJson(res, status, { jsonrpc: '2.0', error: { code, message }, id: null }, headers)
}

function applyCors(res: ServerResponse, origin: string): void {
  // Only reached for an origin the operator named. Without these a browser would let the request through the
  // allow-list and then hide the answer from the page, which would make naming an origin pointless.
  res.setHeader('Access-Control-Allow-Origin', origin)
  res.setHeader('Vary', 'Origin')
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, Retry-After, WWW-Authenticate')
}

function preflight(res: ServerResponse): void {
  res.writeHead(204, {
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers':
      'Authorization, X-Api-Key, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID',
    'Access-Control-Max-Age': '600',
  })
  res.end()
}

function headerOf(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name]
  return Array.isArray(value) ? value.join(', ') : value
}

function isJsonContentType(value: string | undefined): boolean {
  return value !== undefined && /^application\/json\s*(?:;.*)?$/i.test(value.trim())
}

type BodyRead =
  | { readonly kind: 'ok'; readonly text: string }
  | { readonly kind: 'too-large' }
  | { readonly kind: 'aborted' }

/**
 * Reads a request body up to `maxBytes`. A declared Content-Length over the cap is refused without reading; otherwise
 * the read gives up as soon as more has arrived than the cap. Once it has given up it keeps CONSUMING and discarding
 * what arrives: closing a socket with unread data in it resets the connection, and the client would then never see
 * the 413 it was owed. (Leaving a `for await` early would do exactly that, which is why this is not one.)
 */
function readBody(req: IncomingMessage, maxBytes: number): Promise<BodyRead> {
  return new Promise((resolve) => {
    const declared = Number(req.headers['content-length'])
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume()
      resolve({ kind: 'too-large' })
      return
    }
    const chunks: Buffer[] = []
    let received = 0
    let settled = false
    const settle = (result: BodyRead): void => {
      if (settled) return
      settled = true
      chunks.length = 0
      resolve(result)
    }
    req.on('data', (chunk: Buffer) => {
      if (settled) return
      received += chunk.length
      if (received > maxBytes) {
        settle({ kind: 'too-large' })
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => settle({ kind: 'ok', text: Buffer.concat(chunks).toString('utf8') }))
    req.on('error', () => settle({ kind: 'aborted' }))
    req.on('close', () => settle({ kind: 'aborted' }))
  })
}

function displayHost(host: string): string {
  if (host === '0.0.0.0' || host === '::') return 'localhost'
  return host.includes(':') ? `[${host}]` : host
}

/** A key may appear in a StartupRefused message only if some future message quotes it; this removes it if so. */
function scrubMessage(message: string, key: string): string {
  const withoutKey = key.length > 0 ? message.split(key).join('[key]') : message
  const scrubbed = withoutKey.replace(/fs_(?:live|test)_[\x21-\x7e]*/g, '[key]')
  return scrubbed.length > 300 ? `${scrubbed.slice(0, 299)}…` : scrubbed
}

/**
 * A refusal to start a session, as an HTTP answer. `createServer` words its refusals for a person at a terminal
 * ("Check FINSOUR_API_KEY"); a remote client has no such variable, so the key and network cases are re-worded here
 * and only a guard's own refusal (which names a setting, never a key) is passed through.
 */
function startupFailureResponse(err: unknown, key: string): StartFailure {
  if (!(err instanceof StartupRefused)) {
    return { status: 500, message: 'The session could not be started.', keyRefused: false }
  }
  const code = /failed \(([A-Z][A-Z0-9_]*)\)/.exec(err.message)?.[1]
  if (code !== undefined && KEY_REJECTED_CODES.has(code)) {
    // Only the platform's own `AUTH_KEY_*` verdicts are worth remembering (`rejected-keys.ts`); the other codes in
    // the set describe a key that never reached the platform.
    return { status: 401, message: KEY_REFUSED_MESSAGE, keyRefused: code.startsWith('AUTH_KEY_') }
  }
  if (code === 'AUTH_IP_NOT_ALLOWED') {
    return {
      status: 403,
      message:
        "This API key is not allowed from this server's address. Allow the address in the FinSour console, or use a key without an address restriction.",
      keyRefused: false,
    }
  }
  if (code !== undefined || err.message.includes('failed unexpectedly')) {
    return {
      status: 502,
      message: 'The FinSour API could not be reached or did not answer. Try again shortly.',
      keyRefused: false,
    }
  }
  return { status: 403, message: scrubMessage(err.message, key), keyRefused: false }
}

function listenFailure(err: NodeJS.ErrnoException, config: HttpServerConfig): StartupRefused {
  const code = typeof err.code === 'string' ? err.code : 'UNKNOWN'
  return new StartupRefused(
    `Cannot listen on ${config.host}:${config.port} (${code}). Choose another address or port with FINSOUR_MCP_HOST and PORT.`,
  )
}

export async function startHttpServer(
  config: HttpServerConfig,
  deps: HttpServerDeps = {},
): Promise<RunningHttpServer> {
  const limiter = new RateLimiter(config.rateLimitPerMinute)
  const rejectedKeys = new RejectedKeyCache(config.rejectedKeyTtlMs)
  const sessions = new SessionTable({
    maxSessions: config.maxSessions,
    maxSessionsPerKey: config.maxSessionsPerKey,
    sessionIdleMs: config.sessionIdleMs,
    onClosed: (entry, reason) =>
      logEvent('session.closed', { keyRef: entry.keyRef, sessionId: entry.sessionId, reason }),
  })

  // Requests being served that shutdown should wait for: POST and DELETE on /mcp, from admission until the response
  // is done. A GET on /mcp is a stream that lives as long as its session and is deliberately not in here.
  const working = new Set<ServerResponse>()
  let draining = false
  let onQuiet: (() => void) | undefined

  function trackWork(res: ServerResponse): void {
    working.add(res)
    res.once('close', () => {
      working.delete(res)
      if (working.size === 0) onQuiet?.()
    })
  }

  function refuse(
    res: ServerResponse,
    status: number,
    code: number,
    message: string,
    fields: LogFields = {},
    headers: HeaderMap = {},
  ): void {
    logEvent('request.refused', { status, ...fields })
    sendRpcError(res, status, code, message, headers)
  }

  async function readJson(
    req: IncomingMessage,
    res: ServerResponse,
    keyRef: string,
  ): Promise<{ readonly ok: true; readonly value: unknown } | { readonly ok: false }> {
    if (!isJsonContentType(headerOf(req, 'content-type'))) {
      refuse(
        res,
        415,
        RPC_SERVER_ERROR,
        'Unsupported Media Type: Content-Type must be application/json',
        { reason: 'content-type', keyRef },
      )
      return { ok: false }
    }
    const read = await readBody(req, config.maxBodyBytes)
    if (read.kind === 'aborted') return { ok: false }
    if (read.kind === 'too-large') {
      refuse(
        res,
        413,
        RPC_SERVER_ERROR,
        `Payload Too Large: the request body must not exceed ${config.maxBodyBytes} bytes.`,
        { reason: 'body-size', keyRef },
        { Connection: 'close' },
      )
      return { ok: false }
    }
    try {
      return { ok: true, value: JSON.parse(read.text) as unknown }
    } catch {
      refuse(res, 400, RPC_PARSE_ERROR, 'Parse error: Invalid JSON', { reason: 'json', keyRef })
      return { ok: false }
    }
  }

  /** The `ServerConfig` a session runs under: the operator's ceiling, this key, and no files and no consent flag. */
  function sessionConfigFor(apiKey: string): ServerConfig {
    return {
      apiKey,
      baseUrl: config.baseUrl,
      allowProduction: config.allowProduction,
      maxSpendMinor: config.maxSpendMinor,
      confirmAboveMinor: config.confirmAboveMinor,
      // A hosted operator cannot attest that the customer's data subjects consented, so the flag does not exist here:
      // a consent-bound tool is offered only to a client that can ask the person.
      operatorAttestsConsent: false,
      operatorConsentPurpose: CONFIG_DEFAULTS.operatorConsentPurpose,
      enabled: config.enabled,
      // A hosted server has no customer files; `document_read` is never offered.
      filesRoot: null,
      toolsets: config.toolsets,
      dynamic: config.dynamic,
    }
  }

  /** Builds the session's MCP server with the caller's key, or says why it could not be built (as an HTTP answer). */
  async function buildServer(auth: Extract<AuthResult, { ok: true }>): Promise<Built> {
    try {
      const client = deps.createClient?.(auth.key, config.baseUrl)
      const { server } = await createMcpServer({
        config: sessionConfigFor(auth.key),
        ...(client === undefined ? {} : { client }),
      })
      return { ok: true, server }
    } catch (err) {
      if (!(err instanceof StartupRefused)) {
        logEvent('session.error', { keyRef: auth.keyRef, error: errorClass(err) })
      }
      return { ok: false, ...startupFailureResponse(err, auth.key) }
    }
  }

  async function startSession(
    req: IncomingMessage,
    res: ServerResponse,
    body: unknown,
    auth: Extract<AuthResult, { ok: true }>,
  ): Promise<void> {
    // Checked before `createServer` because creating a session calls the platform API with the caller's key: a
    // request the transport would refuse anyway must not cost that call.
    if (!isInitializeRequest(body)) {
      refuse(
        res,
        400,
        RPC_SERVER_ERROR,
        'Bad Request: a session starts with an initialize request, then every request carries its Mcp-Session-Id.',
        { reason: 'not-initialize', keyRef: auth.keyRef },
      )
      return
    }
    const accept = headerOf(req, 'accept') ?? ''
    if (!accept.includes('application/json') || !accept.includes('text/event-stream')) {
      refuse(
        res,
        406,
        RPC_SERVER_ERROR,
        'Not Acceptable: Client must accept both application/json and text/event-stream',
        { reason: 'accept', keyRef: auth.keyRef },
      )
      return
    }
    // A key the platform refused a moment ago is refused again here, before it takes a slot or reaches the platform.
    if (rejectedKeys.has(auth.keyHash)) {
      refuse(
        res,
        401,
        RPC_SERVER_ERROR,
        KEY_REFUSED_MESSAGE,
        { reason: 'rejected-key', keyRef: auth.keyRef },
        { 'WWW-Authenticate': 'Bearer realm="finsour-mcp"' },
      )
      return
    }
    const slot = sessions.reserve(auth.keyHash)
    if (slot === 'key-full') {
      refuse(
        res,
        429,
        RPC_SERVER_ERROR,
        `This API key already has ${config.maxSessionsPerKey} open sessions, the per-key limit on this server. Close one, or wait for an idle session to expire, and try again.`,
        { reason: 'max-sessions-per-key', keyRef: auth.keyRef },
        { 'Retry-After': '30' },
      )
      return
    }
    if (slot === 'table-full') {
      refuse(
        res,
        503,
        RPC_SERVER_ERROR,
        'This server is at its session limit. Try again shortly.',
        { reason: 'max-sessions', keyRef: auth.keyRef },
        { 'Retry-After': '30' },
      )
      return
    }

    let promoted = false
    try {
      const built = await buildServer(auth)
      if (!built.ok) {
        if (built.keyRefused) rejectedKeys.add(auth.keyHash)
        refuse(
          res,
          built.status,
          RPC_SERVER_ERROR,
          built.message,
          { reason: 'start', keyRef: auth.keyRef },
          built.status === 401 ? { 'WWW-Authenticate': 'Bearer realm="finsour-mcp"' } : {},
        )
        return
      }
      const server = built.server

      const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (sessionId) => {
          const entry: SessionEntry = {
            sessionId,
            keyHash: auth.keyHash,
            keyRef: auth.keyRef,
            transport,
            server,
            lastSeen: Date.now(),
            inFlight: 0,
          }
          sessions.promote(entry)
          promoted = true
          logEvent('session.opened', { keyRef: auth.keyRef, sessionId })
        },
        ...(config.allowedOrigins.size > 0
          ? {
              enableDnsRebindingProtection: true,
              allowedOrigins: [...config.allowedOrigins],
            }
          : {}),
      })
      // `server.onclose` is the SDK's hook for "the transport closed" (a DELETE, or this table closing the session).
      // The transport's own `onclose` is left alone: `connect` installs the server's cleanup there, and assigning it
      // again would replace that cleanup.
      // oxlint-disable-next-line unicorn/prefer-add-event-listener -- the MCP SDK's callback property, not a DOM event
      server.onclose = () => {
        const sessionId = transport.sessionId
        if (sessionId !== undefined) sessions.closedByPeer(sessionId)
      }
      // oxlint-disable-next-line unicorn/prefer-add-event-listener -- the MCP SDK's callback property, not a DOM event
      server.onerror = (err) =>
        logEvent('session.error', {
          keyRef: auth.keyRef,
          sessionId: transport.sessionId,
          error: errorClass(err),
        })

      try {
        // The SDK's own transport class does not satisfy its own `Transport` interface under exactOptionalPropertyTypes
        // (`onclose` is declared `(() => void) | undefined`), so the call site casts. No behaviour change.
        await server.connect(transport as unknown as Transport)
        await transport.handleRequest(req, res, body)
      } catch (err) {
        await server.close().catch(() => undefined)
        throw err
      }
      // The transport refused the request before it initialised anything: nothing registered, so nothing else will
      // ever close this server.
      if (!promoted) await server.close().catch(() => undefined)
    } finally {
      if (!promoted) sessions.release(auth.keyHash)
    }
  }

  async function handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET'

    const origin = headerOf(req, 'origin')
    if (origin !== undefined) {
      if (!config.allowedOrigins.has(origin)) {
        refuse(res, 403, RPC_SERVER_ERROR, 'This origin is not allowed to call this server.', {
          reason: 'origin',
        })
        return
      }
      applyCors(res, origin)
      if (method === 'OPTIONS') {
        preflight(res)
        return
      }
    }

    if (method !== 'POST' && method !== 'GET' && method !== 'DELETE') {
      sendRpcError(res, 405, RPC_SERVER_ERROR, 'Method not allowed.', {
        Allow: 'GET, POST, DELETE',
      })
      return
    }

    if (draining) {
      refuse(
        res,
        503,
        RPC_SERVER_ERROR,
        'This server is shutting down. Reconnect shortly.',
        { reason: 'draining' },
        { 'Retry-After': '5', Connection: 'close' },
      )
      return
    }
    // Registered before the first `await`, so shutdown cannot slip between admission and tracking.
    if (method !== 'GET') trackWork(res)

    const auth = authenticate(req.headers, { allowProduction: config.allowProduction })
    if (!auth.ok) {
      refuse(
        res,
        auth.status,
        auth.status === 400 ? RPC_INVALID_REQUEST : RPC_SERVER_ERROR,
        auth.message,
        { reason: 'auth', keyRef: auth.keyRef },
        auth.status === 401 ? { 'WWW-Authenticate': 'Bearer realm="finsour-mcp"' } : {},
      )
      return
    }

    const decision = limiter.take(auth.keyHash)
    if (!decision.allowed) {
      refuse(
        res,
        429,
        RPC_SERVER_ERROR,
        'Too many requests for this API key. Slow down and retry.',
        { reason: 'rate-limit', keyRef: auth.keyRef },
        { 'Retry-After': String(decision.retryAfterSeconds) },
      )
      return
    }

    const sessionId = headerOf(req, 'mcp-session-id')
    if (sessionId !== undefined) {
      const entry = sessions.get(sessionId)
      // Both sides are SHA-256 digests, so a plain comparison leaks nothing usable. The point of this line is that
      // the two cases (unknown id, someone else's id) look identical from outside.
      if (entry === undefined || entry.keyHash !== auth.keyHash) {
        refuse(res, 404, RPC_SESSION_NOT_FOUND, 'Session not found', {
          reason: 'session',
          keyRef: auth.keyRef,
        })
        return
      }
      res.once('close', sessions.begin(entry, method !== 'GET'))
      let body: unknown
      if (method === 'POST') {
        const parsed = await readJson(req, res, auth.keyRef)
        if (!parsed.ok) return
        body = parsed.value
      }
      await entry.transport.handleRequest(req, res, body)
      return
    }

    if (method !== 'POST') {
      refuse(res, 400, RPC_SERVER_ERROR, 'Bad Request: Mcp-Session-Id header is required', {
        reason: 'no-session',
        keyRef: auth.keyRef,
      })
      return
    }
    const parsed = await readJson(req, res, auth.keyRef)
    if (!parsed.ok) return
    await startSession(req, res, parsed.value, auth)
  }

  function probe(
    req: IncomingMessage,
    res: ServerResponse,
    status: number,
    body: unknown,
    headers: HeaderMap = {},
  ): void {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'GET, HEAD' })
      return
    }
    sendJson(res, status, body, headers)
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? '/').split('?', 1)[0] ?? '/'
    if (path === '/healthz') {
      probe(req, res, 200, { status: 'ok' })
      return
    }
    if (path === '/readyz') {
      if (draining) probe(req, res, 503, { status: 'draining' }, { 'Retry-After': '5' })
      else probe(req, res, 200, { status: 'ready' })
      return
    }
    if (path === config.path) {
      await handleMcp(req, res)
      return
    }
    sendJson(res, 404, { error: 'not_found' })
  }

  const httpServer = createHttpServer((req, res) => {
    // A client that vanishes mid-request raises 'error' on the stream; unhandled, that would end the process.
    req.on('error', () => undefined)
    res.on('error', () => undefined)
    route(req, res).catch((err: unknown) => {
      logEvent('request.error', { error: errorClass(err) })
      if (res.headersSent) res.destroy()
      else sendRpcError(res, 500, RPC_SERVER_ERROR, 'Internal error.')
    })
  })
  // Longer than the usual proxy idle timeout (60 s), or the proxy reuses a connection this side has just closed and
  // the client sees a 502. `headersTimeout` must exceed `keepAliveTimeout`.
  httpServer.keepAliveTimeout = 65_000
  httpServer.headersTimeout = 66_000

  await new Promise<void>((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException): void => reject(listenFailure(err, config))
    httpServer.once('error', onError)
    httpServer.listen(config.port, config.host, () => {
      httpServer.off('error', onError)
      resolve()
    })
  })
  httpServer.on('error', (err) => logEvent('server.error', { error: errorClass(err) }))

  sessions.startSweep(sweepIntervalFor(config.sessionIdleMs), () => {
    limiter.prune()
    rejectedKeys.prune()
  })

  const address = httpServer.address()
  const port = typeof address === 'object' && address !== null ? address.port : config.port
  const url = `http://${displayHost(config.host)}:${port}${config.path}`

  function waitUntilQuiet(graceMs: number): Promise<void> {
    if (working.size === 0) return Promise.resolve()
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        onQuiet = undefined
        resolve()
      }
      const timer = setTimeout(done, graceMs)
      onQuiet = done
    })
  }

  function stopListening(): Promise<void> {
    return new Promise((resolve) => {
      // A connection that survives its sessions closing (a client holding a socket open) must not hold the process.
      const force = setTimeout(() => httpServer.closeAllConnections(), 1_000)
      httpServer.close(() => {
        clearTimeout(force)
        resolve()
      })
      httpServer.closeIdleConnections()
    })
  }

  async function shutdown(): Promise<void> {
    draining = true
    logEvent('draining', { inFlight: working.size, sessions: sessions.size })
    await waitUntilQuiet(config.shutdownGraceMs)
    await sessions.closeAll()
    await stopListening()
    logEvent('closed')
  }

  let closing: Promise<void> | undefined
  return {
    url,
    close: () => {
      closing ??= shutdown()
      return closing
    },
  }
}
