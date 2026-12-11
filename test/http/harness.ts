// Shared scaffolding for the remote-mode suites: a real HTTP server on an ephemeral port in front of FAKE SDK clients
// (no network beyond loopback), a raw JSON-RPC-over-HTTP helper for the cases the MCP SDK's own client would never
// send (no key, a foreign Origin, an oversized body), and a stderr capture for the log-hygiene cases.
//
// This file has no tests of its own; vitest only collects `*.test.ts`.

import { request, type IncomingHttpHeaders } from 'node:http'
import { expect, vi } from 'vitest'
import { CONFIG_DEFAULTS, type HttpServerConfig, type RunningHttpServer } from '../../src/contract'
import { startHttpServer } from '../../src/http/server'
import { SANDBOX_KEY, makeClient, type FakeClient } from '../tools/harness'

export { LIVE_KEY, RC_DATA, RC_INPUT, SANDBOX_KEY } from '../tools/harness'

// Made-up keys with the right prefix and shape, different from each other and from the shared harness's.
export const OTHER_KEY = `fs_test_${'c'.repeat(18)}_${'d'.repeat(43)}`
export const THIRD_KEY = `fs_test_${'e'.repeat(18)}_${'f'.repeat(43)}`
export const OTHER_LIVE_KEY = `fs_live_${'c'.repeat(18)}_${'d'.repeat(43)}`

export function makeHttpConfig(overrides: Partial<HttpServerConfig> = {}): HttpServerConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    path: '/mcp',
    allowedOrigins: new Set(),
    maxSessions: 50,
    // As high as the table itself by default, so only the cases about the per-key limit are decided by it.
    maxSessionsPerKey: 50,
    sessionIdleMs: 60_000,
    maxBodyBytes: 1_048_576,
    rateLimitPerMinute: 10_000,
    baseUrl: null,
    allowProduction: false,
    maxSpendMinor: CONFIG_DEFAULTS.maxSpendMinor,
    confirmAboveMinor: CONFIG_DEFAULTS.confirmAboveMinor,
    enabled: new Set(),
    toolsets: null,
    dynamic: false,
    shutdownGraceMs: 2_000,
    rejectedKeyTtlMs: 60_000,
    ...overrides,
  }
}

export interface CreatedClient {
  readonly apiKey: string
  readonly baseUrl: string | null
  readonly client: FakeClient
}

export interface TestServer {
  readonly running: RunningHttpServer
  /** `http://127.0.0.1:<port>/mcp` */
  readonly url: string
  /** `http://127.0.0.1:<port>` */
  readonly origin: string
  /** One per session the server built, in order: which key it was built for, and the fake it got. */
  readonly created: CreatedClient[]
}

export interface StartTestOptions {
  readonly config?: Partial<HttpServerConfig>
  /** Builds the fake for a key. Default: a sandbox fake, or a production one for a `fs_live_` key. */
  readonly client?: (apiKey: string) => FakeClient
}

const open: RunningHttpServer[] = []

export async function startTestServer(options: StartTestOptions = {}): Promise<TestServer> {
  const created: CreatedClient[] = []
  const running = await startHttpServer(makeHttpConfig(options.config), {
    createClient: (apiKey, baseUrl) => {
      const client =
        options.client?.(apiKey) ??
        makeClient({ environment: apiKey.startsWith('fs_live_') ? 'production' : 'sandbox' })
      created.push({ apiKey, baseUrl, client })
      return client
    },
  })
  open.push(running)
  return { running, url: running.url, origin: new URL(running.url).origin, created }
}

/** `afterEach` for every suite that starts a server: closes each one (idempotent) so no port or timer outlives a test. */
export async function stopAllHttp(): Promise<void> {
  const servers = open.splice(0, open.length)
  await Promise.all(servers.map((server) => server.close()))
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function waitFor(condition: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('waitFor: the condition did not become true in time')
    // oxlint-disable-next-line no-await-in-loop -- a poll: each check must wait for the one before it
    await sleep(10)
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Raw JSON-RPC over HTTP
// ---------------------------------------------------------------------------------------------------------------

export interface RpcResponse {
  readonly status: number
  readonly headers: IncomingHttpHeaders
  readonly text: string
  /** The JSON-RPC message in the body (from the SSE `data:` line, or the JSON body), `undefined` when there is none. */
  readonly json: unknown
}

export interface RpcOptions {
  /** `null` sends no key at all. Default: the sandbox key. */
  readonly key?: string | null
  readonly sessionId?: string
  readonly method?: 'POST' | 'GET' | 'DELETE' | 'OPTIONS'
  readonly headers?: Readonly<Record<string, string>>
  /** Overrides the JSON body (a deliberately bad one). */
  readonly rawBody?: string
  /** Leave out Content-Length, so the body goes as chunks and only the streaming cap can see its size. */
  readonly chunked?: boolean
}

function parseBody(contentType: string | undefined, text: string): unknown {
  if (text.length === 0) return undefined
  try {
    if (contentType?.includes('text/event-stream') === true) {
      const data = text
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .join('')
      return data === '' ? undefined : (JSON.parse(data) as unknown)
    }
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

/** One HTTP request with `node:http`: unlike `fetch`, it will send any header (an `Origin`, a duplicate) it is given. */
export function rpc(
  url: string,
  message?: unknown,
  options: RpcOptions = {},
): Promise<RpcResponse> {
  const method = options.method ?? 'POST'
  const key = options.key === undefined ? SANDBOX_KEY : options.key
  const headers: Record<string, string> = { Accept: 'application/json, text/event-stream' }
  const body = method === 'POST' ? (options.rawBody ?? JSON.stringify(message ?? {})) : undefined
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
    if (options.chunked !== true) headers['Content-Length'] = String(Buffer.byteLength(body))
  }
  if (key !== null) headers.Authorization = `Bearer ${key}`
  if (options.sessionId !== undefined) headers['Mcp-Session-Id'] = options.sessionId
  Object.assign(headers, options.headers)

  return new Promise((resolve, reject) => {
    const req = request(url, { method, headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('error', reject)
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        const contentType = res.headers['content-type']
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          text,
          json: parseBody(contentType, text),
        })
      })
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

export const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'http-test', version: '0.0.0' },
  },
} as const

export const TOOLS_LIST = { jsonrpc: '2.0', id: 2, method: 'tools/list' } as const

export function toolsCall(id: number, name: string, args: Record<string, unknown>): unknown {
  return { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }
}

/** initialize + the initialized notification; returns the session id. */
export async function openSession(url: string, key: string = SANDBOX_KEY): Promise<string> {
  const init = await rpc(url, INITIALIZE, { key })
  expect(init.status).toBe(200)
  const sessionId = init.headers['mcp-session-id']
  expect(typeof sessionId).toBe('string')
  if (typeof sessionId !== 'string') throw new Error('the server returned no session id')
  const ack = await rpc(
    url,
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    {
      key,
      sessionId,
    },
  )
  expect(ack.status).toBe(202)
  return sessionId
}

/** The `result` of a JSON-RPC response, or a failure that says what came back instead. */
export function resultOf(response: RpcResponse): Record<string, unknown> {
  const json = response.json
  if (typeof json === 'object' && json !== null && 'result' in json) {
    return (json as { result: Record<string, unknown> }).result
  }
  throw new Error(`no JSON-RPC result (HTTP ${response.status}): ${response.text.slice(0, 200)}`)
}

/** The first text block of a tool result. */
export function firstText(result: Record<string, unknown>): string {
  const content = result.content as { type: string; text?: string }[] | undefined
  return content?.[0]?.text ?? ''
}

// ---------------------------------------------------------------------------------------------------------------
// stderr capture
// ---------------------------------------------------------------------------------------------------------------

export interface StderrCapture {
  /** Everything written since the capture started. */
  text(): string
  /** The captured lines that are JSON objects (the server's log lines). */
  events(): Record<string, unknown>[]
  restore(): void
}

/** Swallows and records `process.stderr.write`. Call `restore()` (or `vi.restoreAllMocks()`) when done. */
export function captureStderr(): StderrCapture {
  const writes: string[] = []
  const spy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
    const text =
      typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8')
    writes.push(text)
    return true
  }) as never)
  return {
    text: () => writes.join(''),
    events: () =>
      writes
        .join('')
        .split('\n')
        .flatMap((line) => {
          try {
            const parsed = JSON.parse(line) as unknown
            return typeof parsed === 'object' && parsed !== null && 'event' in parsed
              ? [parsed as Record<string, unknown>]
              : []
          } catch {
            return []
          }
        }),
    restore: () => spy.mockRestore(),
  }
}
