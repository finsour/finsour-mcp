// FROZEN IN PHASE A. Every type and name that crosses the line between lane B4 (server and tools) and lane B5 (guards
// and the document tool) is declared here. No lane edits this file.
//
// The server wraps `@finsour/sdk`. Everything the platform does with money, idempotency and errors is the SDK's;
// this server adds only what putting a language model in front of the API requires: the model must never assert a
// person's consent, never spend real money unasked, and never receive more personal data than the task needs (it may
// be hosted outside India, and the platform's rule is that verification data stays in India).

import type {
  Environment,
  Family,
  FinsourClientCore,
  FinsourResponse,
  JsonSchema,
} from '@finsour/sdk'

// ---------------------------------------------------------------------------------------------------------------
// Configuration (B4: src/config.ts parses the CLI flags and the environment into this)
// ---------------------------------------------------------------------------------------------------------------

export const SERVER_NAME = 'finsour'
export const SERVER_VERSION = '1.0.0'

/** Things a flag can switch on that are off by default. */
export type EnableableFeature = 'penny-drop'

export interface ServerConfig {
  /** From `FINSOUR_API_KEY` ONLY. Never a flag (a flag lands in shell history and process listings). */
  readonly apiKey: string
  /** `--base-url`, else `FINSOUR_BASE_URL`, else the SDK's default. */
  readonly baseUrl: string | null
  /** `--allow-production`. Without it a `fs_live_` key refuses to start. */
  readonly allowProduction: boolean
  /** `--max-spend <rupees>`, held in paise. PRODUCTION only. Default ₹100 → 10000. */
  readonly maxSpendMinor: number
  /** `--confirm-above <rupees>`, held in paise. A PRODUCTION call priced above it asks the human first. Default ₹10 → 1000. */
  readonly confirmAboveMinor: number
  /**
   * `--operator-attests-consent`. For clients without elicitation: the operator who starts the server declares that
   * every consent-bound call it makes has the person's consent. Without it, and without elicitation, those tools are hidden.
   */
  readonly operatorAttestsConsent: boolean
  /** `--consent-purpose <text>`, 1 to 64 characters, used with `--operator-attests-consent`. Default `verification`. */
  readonly operatorConsentPurpose: string
  /** `--enable penny-drop` (repeatable or comma-separated). */
  readonly enabled: ReadonlySet<EnableableFeature>
  /** `--files-root <dir>`. `document_read` exists only when this is set. No default. */
  readonly filesRoot: string | null
  /** `--toolsets vehicle,business,...`; `null` means every family. */
  readonly toolsets: ReadonlySet<Family> | null
  /** `--dynamic`: three meta-tools instead of one tool per API. */
  readonly dynamic: boolean
}

export const CONFIG_DEFAULTS = {
  maxSpendMinor: 10_000,
  confirmAboveMinor: 1_000,
  operatorConsentPurpose: 'verification',
} as const

// ---------------------------------------------------------------------------------------------------------------
// Tools (B4: src/tools/**; B5: src/tools/document-read.ts)
// ---------------------------------------------------------------------------------------------------------------

export type ToolKind = 'lookup' | 'document' | 'meta'

export interface ToolDef {
  /** `toolNameFor(operationId)` for an API tool; `finsour_*` for a meta tool. */
  readonly name: string
  readonly title: string
  /** From the spec (vendor-free), plus the price and, for a consent-bound tool, how consent is obtained. */
  readonly description: string
  /** For an API tool: the operation's `input` schema EXACTLY. The model never supplies `options`, so never consent. */
  readonly inputSchema: JsonSchema
  readonly outputSchema?: JsonSchema
  readonly annotations: {
    readonly title?: string
    /** `false` only for penny drop, which deposits ₹1 in someone's account. */
    readonly readOnlyHint: boolean
    readonly openWorldHint: true
    readonly destructiveHint?: false
    readonly idempotentHint?: boolean
  }
  readonly kind: ToolKind
  /** `null` for a meta tool. */
  readonly operationId: string | null
  readonly family: Family | null
  readonly consentRequired: boolean
  /** From `/v1/products` at start; `null` when the tool calls nothing billable. */
  readonly priceMinor: number | null
  readonly billable: boolean
}

/** `vehicle.rcByChassis` → `vehicle_rc_by_chassis`. Tool names are `[a-z0-9_]`, under 64 characters. */
export function toolNameFor(operationId: string): string {
  return operationId
    .replace(/\./g, '_')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
}

/** What a tool returns; B4's server turns it into MCP `content` + `structuredContent`. */
export interface ToolResult {
  /** Already redacted. */
  readonly structuredContent: Record<string, unknown>
  /** One or two plain sentences for the model and the person: what was found, what it cost. */
  readonly text: string
  readonly isError?: boolean
}

export interface ElicitRequest {
  readonly message: string
  readonly requestedSchema: {
    readonly type: 'object'
    readonly properties: Readonly<
      Record<
        string,
        {
          readonly type: 'string' | 'boolean' | 'number'
          readonly title?: string
          readonly description?: string
          readonly maxLength?: number
          readonly minLength?: number
          readonly default?: string | boolean | number
        }
      >
    >
    readonly required?: readonly string[]
  }
}

export interface ElicitResult {
  readonly action: 'accept' | 'decline' | 'cancel'
  readonly content?: Readonly<Record<string, unknown>>
}

/** Per server process: one MCP session. */
export interface SessionState {
  /** Paise captured in PRODUCTION so far, from `meta.billing.chargedMinor`. */
  spentMinor: number
  /**
   * Recent calls by idempotency key, so `finsour_retry_request` re-sends the SAME body under the SAME key (the only
   * safe way to follow up an `OUTCOME_UNCERTAIN`). Kept for the process's life, at most 200 entries.
   */
  readonly recentCalls: Map<string, RecentCall>
}

export interface RecentCall {
  readonly operationId: string
  readonly input: unknown
  readonly consentPurpose: string | null
  readonly at: number
}

/** Everything a tool's `run` and a guard's `check` may use. */
export interface CallContext {
  readonly client: FinsourClientCore
  readonly config: ServerConfig
  readonly environment: Environment
  readonly session: SessionState
  /** `true` when the connected client declared the `elicitation` capability. */
  readonly canElicit: boolean
  /** Rejects if `canElicit` is false. */
  elicit(request: ElicitRequest): Promise<ElicitResult>
  /** A no-op when the client sent no progress token. */
  progress(progress: number, total?: number, message?: string): Promise<void>
  readonly signal: AbortSignal
}

export interface RegisteredTool {
  readonly def: ToolDef
  run(args: Record<string, unknown>, context: CallContext): Promise<ToolResult>
}

// ---------------------------------------------------------------------------------------------------------------
// Guards (B5: src/guards/**; B4 calls the chain from every API tool and from `call_api`)
// ---------------------------------------------------------------------------------------------------------------

export type GuardName = 'production' | 'penny-drop' | 'files' | 'consent' | 'spend' | 'redact'

/** One API call as the guards see it, before it is sent. */
export interface ToolCall {
  readonly tool: ToolDef
  readonly operationId: string
  readonly input: unknown
}

export type GuardDecision =
  | {
      readonly kind: 'allow'
      /** Set by the consent guard alone: the record the human (or the operator's flag) supplied. */
      readonly consent?: { readonly obtained: true; readonly purpose: string; readonly at: string }
    }
  | { readonly kind: 'refuse'; readonly reason: string }

export interface Guard {
  readonly name: GuardName
  /** At start, before any tool is listed. Throws `StartupRefused` to stop the server. */
  onStart?(config: ServerConfig, environment: Environment): void
  /** Whether a tool appears in `tools/list` at all. Absent means visible. */
  visible?(tool: ToolDef, config: ServerConfig, canElicit: boolean): boolean
  /** Before the call. The first `refuse` wins; the consent guard's `allow` carries the consent record. */
  before?(call: ToolCall, context: CallContext): Promise<GuardDecision>
  /** After a successful call (spend records the charge). */
  after?(call: ToolCall, response: FinsourResponse<unknown>, context: CallContext): void
  /** Rewrites the result's `data` before the model sees it (redaction). */
  transform?(call: ToolCall, data: unknown): unknown
}

/** B5, `src/guards/chain.ts`. */
export interface GuardChain {
  onStart(config: ServerConfig, environment: Environment): void
  visible(tool: ToolDef, config: ServerConfig, canElicit: boolean): boolean
  /** Runs every guard's `before` in GUARD_ORDER; returns the first refusal, or an allow with the consent record. */
  before(call: ToolCall, context: CallContext): Promise<GuardDecision>
  /** Runs every `after`, then every `transform`, and returns the data the model may see. */
  after(call: ToolCall, response: FinsourResponse<unknown>, context: CallContext): unknown
}

/**
 * The order the chain runs `before`: cheap refusals first, the questions to the human last, so nobody is asked to
 * confirm a call that would be refused anyway. Consent is asked before money.
 */
export const GUARD_ORDER: readonly GuardName[] = [
  'production',
  'penny-drop',
  'files',
  'consent',
  'spend',
  'redact',
]

export class StartupRefused extends Error {
  override readonly name = 'StartupRefused'
}

/**
 * Frozen file and export names:
 *
 * B4  src/config.ts        parseConfig(argv: readonly string[], env: NodeJS.ProcessEnv): ServerConfig
 *     src/server.ts        createServer(options: { config: ServerConfig; client?: FinsourClientCore }): Promise<{
 *                            server: Server; tools: readonly RegisteredTool[] }>   (the SDK's `Server`, not yet connected)
 *     src/cli.ts           reads argv and env, createServer, connects StdioServerTransport; prints refusals to stderr
 *     src/index.ts         export { createServer, parseConfig } and the types in this file
 *     src/tools/api-tools.ts   apiTools(context: ToolFactoryContext): RegisteredTool[]
 *     src/tools/meta-tools.ts  metaTools(context: ToolFactoryContext): RegisteredTool[]
 *                              (finsour_list_apis, finsour_get_balance, finsour_get_job, finsour_get_request,
 *                               finsour_retry_request; and with --dynamic: list_apis, describe_api, call_api)
 *     src/tools/run-api-call.ts runApiCall(tool: ToolDef, operationId, input, context, idempotencyKey?): Promise<ToolResult>
 *                              the one path every lookup takes: chain.before → client.call → chain.after.
 *                              `idempotencyKey` is passed only by `finsour_retry_request`, to re-send under the same key.
 * B5  src/guards/chain.ts  createGuardChain(): GuardChain
 *     src/guards/{production,penny-drop,files,consent,spend,redact}.ts   one `Guard` each, exported as `<name>Guard`
 *                          (productionGuard, pennyDropGuard, filesGuard, consentGuard, spendGuard, redactGuard)
 *     src/guards/redact.ts also exports redactData(operationId: string, data: unknown): unknown
 *     src/guards/files.ts  also exports resolveInsideRoot(root: string, requested: string): Promise<string>
 *     src/tools/document-read.ts  documentTools(context: ToolFactoryContext): RegisteredTool[]
 *                          one tool per document API the organisation can call (`documents_pan_card`,
 *                          `documents_aadhaar_card`, `documents_vehicle_rc` by toolNameFor), each taking `{ path }`;
 *                          an empty list when `filesRoot` is not set. Each runs chain.before → client.documents.upload →
 *                          job.wait (progress notifications) → chain.after, the document equivalent of runApiCall.
 *
 * `outputSchema` is NOT sent in v1: redaction replaces values with `"[redacted]"`, which would break a declared schema.
 */
export interface ToolFactoryContext {
  readonly config: ServerConfig
  readonly environment: Environment
  readonly chain: GuardChain
  /** From `/v1/products` at start: slug → price and whether it is billable. Only ACTIVE products are present. */
  readonly products: ReadonlyMap<
    string,
    { readonly priceMinor: number; readonly billable: boolean }
  >
}

// ---------------------------------------------------------------------------------------------------------------
// Remote (Streamable HTTP) mode — FROZEN for the production setup (lane L1 builds it, lane L2 documents and deploys it)
// ---------------------------------------------------------------------------------------------------------------
//
// One process serves many MCP sessions over HTTP. Each session brings ITS OWN API key (`Authorization: Bearer
// fs_...` or `X-Api-Key: fs_...`) and gets its own `createServer({ config })`, so one customer's key, spend and
// recent calls never meet another's. The operator's settings below are the ceiling every session runs under: a client
// cannot raise them. Remote sessions never read files (no `--files-root`: a hosted server has no customer files) and
// never accept the operator consent flag (a hosted operator cannot attest for a customer's data subjects), so a
// consent-bound tool is offered only to a client that can be asked (elicitation).
//
// REJECTED for v1: OAuth 2.1 (the MCP authorization spec). The platform has no customer OAuth server; a bearer API
// key, which the customer already holds and can revoke in the console, is the interim. The header is never logged;
// sessions are keyed by a SHA-256 of the key, and a request that names a session created by another key is answered
// 404, as an unknown session is, so a session id is no use without the key that made it.

export interface HttpServerConfig {
  /** `FINSOUR_MCP_HOST`, default `127.0.0.1`: the server sits behind a reverse proxy that terminates TLS. */
  readonly host: string
  /** `PORT` or `FINSOUR_MCP_PORT`, default 8787. */
  readonly port: number
  /** The MCP endpoint path. Always `/mcp`. */
  readonly path: '/mcp'
  /**
   * `FINSOUR_MCP_ALLOWED_ORIGINS`, comma-separated, exact matches. A request whose `Origin` header is present and not
   * in the set is refused 403: the DNS-rebinding defence the MCP transport spec requires. A request with no `Origin`
   * (a server-side or desktop client) is allowed. Empty set by default.
   */
  readonly allowedOrigins: ReadonlySet<string>
  /** `FINSOUR_MCP_MAX_SESSIONS`, default 500. A new session beyond it is refused 503 with `Retry-After`. */
  readonly maxSessions: number
  /** `FINSOUR_MCP_SESSION_IDLE_SECONDS`, default 1800. An idle session is closed and its server released. */
  readonly sessionIdleMs: number
  /** `FINSOUR_MCP_MAX_BODY_BYTES`, default 1 MiB. A larger request body is refused 413 before it is parsed. */
  readonly maxBodyBytes: number
  /** `FINSOUR_MCP_RATE_LIMIT_PER_MINUTE`, default 120 (the platform's per-key default): per key, across sessions. */
  readonly rateLimitPerMinute: number
  /** `FINSOUR_BASE_URL`, else the SDK's default. */
  readonly baseUrl: string | null
  /** `FINSOUR_MCP_ALLOW_PRODUCTION=true`. Without it a session with a `fs_live_` key is refused 403 at initialize. */
  readonly allowProduction: boolean
  /** `FINSOUR_MCP_MAX_SPEND_RUPEES`, default 100 → 10000 paise, per session, production only. */
  readonly maxSpendMinor: number
  /** `FINSOUR_MCP_CONFIRM_ABOVE_RUPEES`, default 10 → 1000 paise. */
  readonly confirmAboveMinor: number
  /** `FINSOUR_MCP_ENABLE` (comma-separated, only `penny-drop` valid). */
  readonly enabled: ReadonlySet<EnableableFeature>
  /** `FINSOUR_MCP_TOOLSETS` (comma-separated families), `null` for all. */
  readonly toolsets: ReadonlySet<Family> | null
  /** `FINSOUR_MCP_DYNAMIC=true`. */
  readonly dynamic: boolean
  /** `FINSOUR_MCP_SHUTDOWN_GRACE_SECONDS`, default 20: on SIGTERM, stop accepting, let requests finish, then close. */
  readonly shutdownGraceMs: number
  /**
   * `FINSOUR_MCP_MAX_SESSIONS_PER_KEY`, default 20. One key cannot take the whole `maxSessions` table: a new session
   * beyond it is refused 429 with `Retry-After`, naming the per-key limit.
   */
  readonly maxSessionsPerKey: number
  /**
   * `FINSOUR_MCP_REJECTED_KEY_SECONDS`, default 300. When the platform refuses a key at `initialize` (an `AUTH_KEY_*`
   * code from `products.list`), its hash is remembered this long and the next `initialize` with it is answered 401
   * without asking the platform again, so an invented or revoked key cannot cost one upstream lookup per request. A
   * key that later works (a mistake fixed in the console) works again once the entry expires. 0 turns it off.
   */
  readonly rejectedKeyTtlMs: number
}

export const HTTP_CONFIG_DEFAULTS = {
  host: '127.0.0.1',
  port: 8787,
  maxSessions: 500,
  sessionIdleMs: 1_800_000,
  maxBodyBytes: 1_048_576,
  rateLimitPerMinute: 120,
  shutdownGraceMs: 20_000,
  maxSessionsPerKey: 20,
  rejectedKeyTtlMs: 300_000,
} as const

/** The handle `startHttpServer` returns. */
export interface RunningHttpServer {
  /** e.g. `http://127.0.0.1:8787/mcp`. */
  readonly url: string
  /** Stop accepting, let in-flight requests finish within the grace period, close every session. */
  close(): Promise<void>
}

/**
 * Frozen file and export names for remote mode:
 *
 * L1  src/http/config.ts   parseHttpConfig(env: NodeJS.ProcessEnv): HttpServerConfig   (refusals → StartupRefused)
 *     src/http/server.ts   startHttpServer(config: HttpServerConfig, deps?: { createClient?: (apiKey: string,
 *                            baseUrl: string | null) => FinsourClientCore }): Promise<RunningHttpServer>
 *                          Routes: POST/GET/DELETE `/mcp` (Streamable HTTP, stateful sessions), GET `/healthz` (200
 *                          while the process runs), GET `/readyz` (200 while accepting, 503 while draining).
 *     src/http/sessions.ts the session table (key hash → sessions, idle sweep, max sessions)
 *     src/http/rate-limit.ts  the per-key token bucket
 *     src/http/auth.ts     reading and checking the key header (never logged)
 *     src/http/index.ts    export { parseHttpConfig, startHttpServer }
 *     src/cli.ts           `finsour-mcp --http` starts remote mode from the environment (no other flag applies);
 *                          SIGTERM and SIGINT call `close()`
 *     src/index.ts         also exports parseHttpConfig, startHttpServer and the types above
 */
