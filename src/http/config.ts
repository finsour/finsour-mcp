// Turns the environment into an `HttpServerConfig` for remote mode, or refuses to start with a message a person can
// act on.
//
// WHY THE ENVIRONMENT AND NOT FLAGS: the server is deployed as a container, where settings arrive as environment
// variables, and `finsour-mcp --http` takes no other argument (`mode.ts`). There is no API key here at all: in remote
// mode every session brings its own, in a request header (`auth.ts`). `FINSOUR_API_KEY` is deliberately not read.
//
// THE DEFAULTS ARE THE SAFE ONES, as in stdio mode: no production, a ₹100 cap per session, a ₹10 confirmation line,
// no penny drop, and an empty origin allow-list (a request from a browser page is refused until the operator names
// the page's origin).
//
// WHAT A REFUSAL NAMES: the variable, and what is wanted. It does not repeat the value: a variable that was set to
// the wrong thing is, now and then, one that holds a secret in the wrong place.
//
// Rejected: silently treating an unrecognised boolean ("yes", "1", "ture") as false. A typo in
// FINSOUR_MCP_ALLOW_PRODUCTION would leave production off while the operator believed it on; a typo in
// FINSOUR_MCP_DYNAMIC would be harmless but confusing. Every boolean is `true` or `false`, or the server stops.

import { isIP } from 'node:net'
import { FAMILIES, type Family } from '@finsour/sdk'
import { rupeesToPaise } from '../config'
import {
  CONFIG_DEFAULTS,
  HTTP_CONFIG_DEFAULTS,
  StartupRefused,
  type EnableableFeature,
  type HttpServerConfig,
} from '../contract'

const ENABLEABLE_FEATURES: readonly EnableableFeature[] = ['penny-drop']

/** The longest idle time accepted: a week. A session that outlives that is a leak, not a convenience. */
const MAX_IDLE_SECONDS = 7 * 24 * 60 * 60
const MAX_BODY_BYTES_CEILING = 64 * 1024 * 1024
const MAX_GRACE_SECONDS = 600
/** A day. A refused key that is fixed should not stay refused longer than that. */
const MAX_REJECTED_KEY_SECONDS = 24 * 60 * 60

function text(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const raw = env[name]?.trim()
  return raw === undefined || raw === '' ? undefined : raw
}

/** A whole number in [min, max], or `fallback` when the variable is unset or blank. */
function readInteger(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = text(env, name)
  if (raw === undefined) return fallback
  const value = /^\d{1,12}$/.test(raw) ? Number(raw) : Number.NaN
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new StartupRefused(`${name} must be a whole number from ${min} to ${max}.`)
  }
  return value
}

function readFlag(env: NodeJS.ProcessEnv, name: string): boolean {
  const raw = text(env, name)?.toLowerCase()
  if (raw === undefined || raw === 'false') return false
  if (raw === 'true') return true
  throw new StartupRefused(`${name} must be "true" or "false".`)
}

function readRupees(env: NodeJS.ProcessEnv, name: string, fallbackMinor: number): number {
  const raw = text(env, name)
  return raw === undefined ? fallbackMinor : rupeesToPaise(name, raw)
}

/** A list entry as it may appear in a message: a value that is really a key pasted in the wrong place is not echoed. */
function shown(item: string): string {
  return item.length > 60 || /fs_(?:live|test)_/.test(item) ? '(an unrecognised value)' : item
}

function splitList(name: string, raw: string): string[] {
  const items = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
  if (items.length === 0) throw new StartupRefused(`${name} needs at least one value.`)
  return items
}

function readHost(env: NodeJS.ProcessEnv): string {
  const host = text(env, 'FINSOUR_MCP_HOST') ?? HTTP_CONFIG_DEFAULTS.host
  if (isIP(host) === 0 && !/^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(host)) {
    throw new StartupRefused('FINSOUR_MCP_HOST must be an IP address or a host name.')
  }
  return host
}

function readPort(env: NodeJS.ProcessEnv): number {
  // The product-specific name wins over the platform's generic PORT, so a container that injects PORT can still be
  // pinned explicitly.
  const name = text(env, 'FINSOUR_MCP_PORT') === undefined ? 'PORT' : 'FINSOUR_MCP_PORT'
  return readInteger(env, name, HTTP_CONFIG_DEFAULTS.port, 0, 65_535)
}

function readOrigins(env: NodeJS.ProcessEnv): ReadonlySet<string> {
  const name = 'FINSOUR_MCP_ALLOWED_ORIGINS'
  const raw = text(env, name)
  const origins = new Set<string>()
  if (raw === undefined) return origins
  for (const item of splitList(name, raw)) {
    let canonical: string | null = null
    try {
      const url = new URL(item)
      if (url.protocol === 'http:' || url.protocol === 'https:') canonical = url.origin
    } catch {
      // Reported below, with the other ways an entry can be wrong.
    }
    if (canonical === null || canonical !== item) {
      throw new StartupRefused(
        `${name} entries must be origins exactly as a browser sends them: http(s)://host[:port], lower case, no path and no trailing slash. "${shown(item)}" is not.`,
      )
    }
    origins.add(item)
  }
  return origins
}

function readBaseUrl(env: NodeJS.ProcessEnv): string | null {
  const name = 'FINSOUR_BASE_URL'
  const raw = text(env, name)
  if (raw === undefined) return null
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new StartupRefused(`${name} is not a valid URL.`)
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    // Every session's key travels to this host in a header; never in clear text over a network.
    throw new StartupRefused(`${name} must be an https URL (http is accepted only for localhost).`)
  }
  return raw
}

function readEnabled(env: NodeJS.ProcessEnv): ReadonlySet<EnableableFeature> {
  const name = 'FINSOUR_MCP_ENABLE'
  const raw = text(env, name)
  const enabled = new Set<EnableableFeature>()
  if (raw === undefined) return enabled
  for (const item of splitList(name, raw)) {
    const feature = ENABLEABLE_FEATURES.find((candidate) => candidate === item)
    if (feature === undefined) {
      throw new StartupRefused(
        `Unknown feature "${shown(item)}" in ${name}. Valid: ${ENABLEABLE_FEATURES.join(', ')}.`,
      )
    }
    enabled.add(feature)
  }
  return enabled
}

function readToolsets(env: NodeJS.ProcessEnv): ReadonlySet<Family> | null {
  const name = 'FINSOUR_MCP_TOOLSETS'
  const raw = text(env, name)
  if (raw === undefined) return null
  const families = new Set<Family>()
  for (const item of splitList(name, raw)) {
    const family = FAMILIES.find((candidate) => candidate === item)
    if (family === undefined) {
      throw new StartupRefused(
        `Unknown family "${shown(item)}" in ${name}. Valid: ${FAMILIES.join(', ')}.`,
      )
    }
    families.add(family)
  }
  return families
}

export function parseHttpConfig(env: NodeJS.ProcessEnv): HttpServerConfig {
  return Object.freeze({
    host: readHost(env),
    port: readPort(env),
    path: '/mcp' as const,
    allowedOrigins: readOrigins(env),
    maxSessions: readInteger(
      env,
      'FINSOUR_MCP_MAX_SESSIONS',
      HTTP_CONFIG_DEFAULTS.maxSessions,
      1,
      100_000,
    ),
    sessionIdleMs:
      readInteger(
        env,
        'FINSOUR_MCP_SESSION_IDLE_SECONDS',
        HTTP_CONFIG_DEFAULTS.sessionIdleMs / 1000,
        1,
        MAX_IDLE_SECONDS,
      ) * 1000,
    maxBodyBytes: readInteger(
      env,
      'FINSOUR_MCP_MAX_BODY_BYTES',
      HTTP_CONFIG_DEFAULTS.maxBodyBytes,
      1,
      MAX_BODY_BYTES_CEILING,
    ),
    rateLimitPerMinute: readInteger(
      env,
      'FINSOUR_MCP_RATE_LIMIT_PER_MINUTE',
      HTTP_CONFIG_DEFAULTS.rateLimitPerMinute,
      1,
      1_000_000,
    ),
    baseUrl: readBaseUrl(env),
    allowProduction: readFlag(env, 'FINSOUR_MCP_ALLOW_PRODUCTION'),
    maxSpendMinor: readRupees(env, 'FINSOUR_MCP_MAX_SPEND_RUPEES', CONFIG_DEFAULTS.maxSpendMinor),
    confirmAboveMinor: readRupees(
      env,
      'FINSOUR_MCP_CONFIRM_ABOVE_RUPEES',
      CONFIG_DEFAULTS.confirmAboveMinor,
    ),
    enabled: readEnabled(env),
    toolsets: readToolsets(env),
    dynamic: readFlag(env, 'FINSOUR_MCP_DYNAMIC'),
    shutdownGraceMs:
      readInteger(
        env,
        'FINSOUR_MCP_SHUTDOWN_GRACE_SECONDS',
        HTTP_CONFIG_DEFAULTS.shutdownGraceMs / 1000,
        0,
        MAX_GRACE_SECONDS,
      ) * 1000,
    maxSessionsPerKey: readInteger(
      env,
      'FINSOUR_MCP_MAX_SESSIONS_PER_KEY',
      HTTP_CONFIG_DEFAULTS.maxSessionsPerKey,
      1,
      100_000,
    ),
    // 0 is a real value: it turns the rejected-key memory off.
    rejectedKeyTtlMs:
      readInteger(
        env,
        'FINSOUR_MCP_REJECTED_KEY_SECONDS',
        HTTP_CONFIG_DEFAULTS.rejectedKeyTtlMs / 1000,
        0,
        MAX_REJECTED_KEY_SECONDS,
      ) * 1000,
  })
}

/** The remote-mode section of `--help`. `usage()` in `../config` is the stdio half and is not changed. */
export function httpUsage(): string {
  return [
    'Remote mode: finsour-mcp --http',
    '',
    'Serves MCP over Streamable HTTP at /mcp (with /healthz and /readyz) for many sessions at once. --http takes no',
    'other option; everything is set by environment variables. Each client session brings its own API key, as',
    '"Authorization: Bearer <key>" or "X-Api-Key: <key>". FINSOUR_API_KEY is not read in this mode. Put a reverse',
    'proxy that terminates TLS in front of it.',
    '',
    'Environment variables (defaults in brackets):',
    `  FINSOUR_MCP_HOST                    Address to listen on [${HTTP_CONFIG_DEFAULTS.host}].`,
    `  PORT or FINSOUR_MCP_PORT            Port to listen on; FINSOUR_MCP_PORT wins [${HTTP_CONFIG_DEFAULTS.port}].`,
    '  FINSOUR_MCP_ALLOWED_ORIGINS         Comma-separated browser origins allowed to call /mcp [none].',
    `  FINSOUR_MCP_MAX_SESSIONS            Sessions at once; beyond it a new one gets 503 [${HTTP_CONFIG_DEFAULTS.maxSessions}].`,
    `  FINSOUR_MCP_SESSION_IDLE_SECONDS    Close a session idle this long [${HTTP_CONFIG_DEFAULTS.sessionIdleMs / 1000}].`,
    `  FINSOUR_MCP_MAX_BODY_BYTES          Largest request body; beyond it 413 [${HTTP_CONFIG_DEFAULTS.maxBodyBytes}].`,
    `  FINSOUR_MCP_RATE_LIMIT_PER_MINUTE   Requests per minute per API key; beyond it 429 [${HTTP_CONFIG_DEFAULTS.rateLimitPerMinute}].`,
    '  FINSOUR_BASE_URL                    The API host. Must be https (http only for localhost) [the SDK default].',
    '  FINSOUR_MCP_ALLOW_PRODUCTION        "true" lets fs_live_ keys open sessions [false].',
    `  FINSOUR_MCP_MAX_SPEND_RUPEES        Production spend cap per session [${CONFIG_DEFAULTS.maxSpendMinor / 100}].`,
    `  FINSOUR_MCP_CONFIRM_ABOVE_RUPEES    Ask the person before a production call priced above this [${CONFIG_DEFAULTS.confirmAboveMinor / 100}].`,
    `  FINSOUR_MCP_ENABLE                  Off-by-default features, comma-separated. Valid: ${ENABLEABLE_FEATURES.join(', ')} [none].`,
    `  FINSOUR_MCP_TOOLSETS                Offer only these API families, comma-separated. Valid: ${FAMILIES.join(', ')} [all].`,
    '  FINSOUR_MCP_DYNAMIC                 "true" offers a small fixed set of tools instead of one per API [false].',
    `  FINSOUR_MCP_SHUTDOWN_GRACE_SECONDS  On SIGTERM, how long in-flight requests may finish [${HTTP_CONFIG_DEFAULTS.shutdownGraceMs / 1000}].`,
    `  FINSOUR_MCP_MAX_SESSIONS_PER_KEY    Sessions one API key may hold at once; beyond it 429 [${HTTP_CONFIG_DEFAULTS.maxSessionsPerKey}].`,
    `  FINSOUR_MCP_REJECTED_KEY_SECONDS    Remember a key the platform refused this long; 0 turns it off [${HTTP_CONFIG_DEFAULTS.rejectedKeyTtlMs / 1000}].`,
    '',
    "Remote sessions never read files, and never accept an operator's consent declaration: a consent-bound tool is",
    'offered only to a client that can ask the person.',
  ].join('\n')
}
