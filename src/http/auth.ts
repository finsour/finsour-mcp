// Reads and checks the API key a remote client sends. The key is the only credential in remote mode: there is no
// OAuth server on the platform (contract.ts, "REJECTED for v1"), so the customer's own key, which they can revoke in
// the console, is what authenticates a session.
//
// WHERE THE KEY MAY COME FROM: `Authorization: Bearer <key>` or `X-Api-Key: <key>`. Both are accepted because MCP
// clients differ in which header they let a user set. Both present and different is a 400, not a pick: a client that
// sends two keys has a configuration mistake, and silently choosing one could bill the wrong organisation.
// An `Authorization` header that is not a Bearer one (a proxy's Basic credentials, say) is ignored rather than refused,
// so a deployment can put its own gate in front without breaking `X-Api-Key`.
//
// WHAT THIS FILE NEVER DOES: echo the key, or any part of what was sent, in a message. A refusal says what shape is
// wanted, not what was received. The key is held in memory for the request and handed to `createServer`; everything
// that is logged or compared uses `keyHash` / `keyRef`.
//
// THE CHECK IS A SHAPE CHECK ONLY. A well-formed key that the API does not know is found out when the session is
// created (`createServer` lists the key's products, and a rejected key stops there). Rejected: asking the API on every
// request, which would make the hosted server an amplifier for anyone who can send it bytes.

import { createHash } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'

/** Longer than any real key (`fs_test_` + 18 + `_` + 43 is 70) by a wide margin; a bound, not a format. */
export const KEY_MAX_LENGTH = 200

const KEY_PATTERN = /^fs_(test|live)_[\x21-\x7e]+$/
const BEARER = /^Bearer[ \t]+(\S+)[ \t]*$/i

export type AuthResult =
  | {
      readonly ok: true
      readonly key: string
      /** SHA-256 of the key, hex. What sessions and rate limits are keyed by. */
      readonly keyHash: string
      /** The first 12 characters of `keyHash`: safe to log. */
      readonly keyRef: string
      readonly live: boolean
    }
  | {
      readonly ok: false
      readonly status: 400 | 401 | 403
      readonly message: string
      /** Present once a well-formed key was read, so a refusal can be logged against it. */
      readonly keyRef?: string
    }

export function hashKey(key: string): string {
  return createHash('sha256').update(key).digest('hex')
}

export function keyRefOf(keyHash: string): string {
  return keyHash.slice(0, 12)
}

function single(value: string | string[] | undefined): string | undefined | null {
  if (value === undefined) return undefined
  // Two copies of one header: `null` means "present but unusable", which is a refusal, not an absence.
  return Array.isArray(value) ? null : value
}

const NEEDS_KEY =
  'An API key is required: send it as "Authorization: Bearer <key>" or as "X-Api-Key: <key>". Keys start with fs_test_ (sandbox) or fs_live_ (production).'
const MALFORMED_KEY =
  'The API key is not in the expected form. A FinSour key starts with fs_test_ (sandbox) or fs_live_ (production) and is plain printable text.'

export function authenticate(
  headers: IncomingHttpHeaders,
  options: { readonly allowProduction: boolean },
): AuthResult {
  const authorization = single(headers.authorization)
  const apiKeyHeader = single(headers['x-api-key'])
  if (authorization === null || apiKeyHeader === null) {
    return { ok: false, status: 400, message: 'Send the API key once, in one header.' }
  }

  const fromBearer = authorization === undefined ? undefined : BEARER.exec(authorization)?.[1]
  // An empty X-Api-Key (a client template with the value left blank) is an absence, not a second key.
  const trimmedHeader = apiKeyHeader?.trim()
  const fromHeader = trimmedHeader === undefined || trimmedHeader === '' ? undefined : trimmedHeader

  if (fromBearer !== undefined && fromHeader !== undefined && fromBearer !== fromHeader) {
    return {
      ok: false,
      status: 400,
      message:
        'Authorization and X-Api-Key carry different keys. Send the key in one of them, or the same key in both.',
    }
  }

  const key = fromBearer ?? fromHeader
  if (key === undefined || key.length === 0) {
    return { ok: false, status: 401, message: NEEDS_KEY }
  }
  const match = KEY_PATTERN.exec(key)
  if (key.length > KEY_MAX_LENGTH || match === null) {
    return { ok: false, status: 401, message: MALFORMED_KEY }
  }

  const live = match[1] === 'live'
  const keyHash = hashKey(key)
  const keyRef = keyRefOf(keyHash)
  if (live && !options.allowProduction) {
    return {
      ok: false,
      status: 403,
      message:
        'Production keys are not enabled on this server. Use a sandbox key (fs_test_...), or ask the operator of this server to enable production.',
      keyRef,
    }
  }
  return { ok: true, key, keyHash, keyRef, live }
}
