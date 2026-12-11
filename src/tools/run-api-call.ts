// The one path every API call takes: guards' `before`, the SDK, guards' `after`. A tool that calls the client any other
// way is a bypass of consent, spend and redaction, so API tools, `finsour_call_api` and
// `finsour_retry_request` all end here.
//
// HOW THE CHAIN REACHES A TOOL. `CallContext` (frozen) has no chain field, and a tool's `run(args, context)` receives
// only a `CallContext`. The chain is known where the tools are built (`ToolFactoryContext`), so each factory closes over
// it and hands `runApiCall` a context that also carries it: `withChain(callContext, chain)`. Rejected: a module-level
// setter (a hidden global that two servers in one process, or two tests, would overwrite) and a spread
// (`{ ...context, chain }`, which silently drops anything on a prototype). `Object.create` keeps the original context as
// the prototype, so every field and method the guards read is still there, and the chain is one more own property.
//
// WHAT THIS FILE REFUSES TO DO. It never puts the call's input, the API key or any unredacted value in an error, a log
// line or a message. The model already has its own arguments; what it must not get back is a second copy of them in
// text a client may store. Errors name the fields that failed, never the values.

import { randomUUID } from 'node:crypto'
import {
  isFinsourError,
  type FinsourError,
  type FinsourResponse,
  type JsonSchema,
  type RequestOptions,
} from '@finsour/sdk'
import type {
  CallContext,
  GuardChain,
  GuardDecision,
  RecentCall,
  SessionState,
  ToolCall,
  ToolDef,
  ToolResult,
} from '../contract'
import { describeErrorForLog, formatRupees, isRecord, truncate, writeStderr } from './format'

/** `SessionState.recentCalls` is capped here (the contract says 200); the oldest entry goes first. */
export const RECENT_CALLS_MAX = 200

/** A `CallContext` that also carries the guard chain. See the header for why this exists. */
export interface ChainedCallContext extends CallContext {
  readonly chain: GuardChain
}

export function withChain(context: CallContext, chain: GuardChain): ChainedCallContext {
  return Object.create(context, {
    chain: { value: chain, enumerable: true },
  }) as ChainedCallContext
}

/**
 * Fields only the server may set. The model's tool input is the API's `input` object and nothing else (decision M3), so
 * `options` (and with it consent, `reference` and `webhookUrl`) must never arrive through it. A schema that really
 * declares one of these names is the API's own field and is left alone.
 */
const CONTROL_FIELDS = ['options', 'consent', 'reference', 'webhookUrl'] as const

function controlFieldsIn(input: unknown, schema: JsonSchema): string[] {
  if (!isRecord(input)) return []
  const declared = isRecord(schema.properties) ? schema.properties : {}
  return CONTROL_FIELDS.filter(
    (name) => Object.hasOwn(input, name) && !Object.hasOwn(declared, name),
  )
}

function refusal(reason: string): ToolResult {
  return { isError: true, text: reason, structuredContent: { refused: true, reason } }
}

/**
 * Newest last. Re-inserting a key moves it to the newest position. Exported because the document tool records its
 * uploads the same way (same cap, same ordering), so `finsour_retry_request` finds a document call as it finds a lookup.
 */
export function rememberCall(session: SessionState, key: string, call: RecentCall): void {
  session.recentCalls.delete(key)
  session.recentCalls.set(key, call)
  while (session.recentCalls.size > RECENT_CALLS_MAX) {
    const oldest = session.recentCalls.keys().next()
    if (oldest.done === true) break
    session.recentCalls.delete(oldest.value)
  }
}

export async function runApiCall(
  tool: ToolDef,
  operationId: string,
  input: unknown,
  context: ChainedCallContext,
  idempotencyKey?: string,
): Promise<ToolResult> {
  const blocked = controlFieldsIn(input, tool.inputSchema)
  if (blocked.length > 0) {
    return refusal(
      `The field${blocked.length === 1 ? '' : 's'} ${blocked.join(', ')} can only be set by the server, never by the assistant. Remove ${blocked.length === 1 ? 'it' : 'them'} and call again with only the API's own fields.`,
    )
  }

  const { chain } = context
  const call: ToolCall = { tool, operationId, input }

  let decision: GuardDecision
  try {
    decision = await chain.before(call, context)
  } catch (err) {
    // A check that could not finish (an unanswered confirmation, a closed connection). Nothing was sent.
    writeStderr(`a check before ${tool.name} failed: ${describeErrorForLog(err)}`)
    return refusal(
      'The call was not made: a check that must run before it could not finish (for example, the confirmation was not answered). Nothing was sent and nothing was charged.',
    )
  }
  if (decision.kind === 'refuse') return refusal(decision.reason)

  const key = idempotencyKey ?? `mcp-${randomUUID()}`
  // A retry keeps the entry it came from, so its `at` still dates the platform's 24-hour idempotency record.
  if (idempotencyKey === undefined || !context.session.recentCalls.has(key)) {
    rememberCall(context.session, key, {
      operationId,
      input,
      consentPurpose: decision.consent?.purpose ?? null,
      at: Date.now(),
    })
  }

  // `consent` is passed only when the consent guard produced it: with `exactOptionalPropertyTypes` an absent key and a
  // key set to `undefined` are different things, and the SDK refuses a consent-bound call that carries neither.
  const options: RequestOptions = {
    idempotencyKey: key,
    ...(decision.consent !== undefined ? { consent: decision.consent } : {}),
  }

  let response: FinsourResponse<unknown>
  try {
    response = await context.client.call(operationId, input, options)
  } catch (err) {
    if (!isFinsourError(err)) throw err
    // Refused before it was sent: the key can never be used for anything.
    if (err.code === 'INVALID_INPUT') context.session.recentCalls.delete(key)
    return formatError(err, key)
  }

  let data: unknown
  try {
    data = chain.after(call, response, context)
  } catch (err) {
    // Fail closed: if the result cannot be checked for personal data, the model does not get it.
    writeStderr(`a check after ${tool.name} failed: ${describeErrorForLog(err)}`)
    return {
      isError: true,
      text: `The call went through (request id ${response.requestId}, idempotency key ${key}) but its result was withheld because it could not be checked for personal data. Do not repeat the call; finsour_get_request with the request id shows the stored outcome.`,
      structuredContent: {
        error: { code: 'RESULT_WITHHELD', requestId: response.requestId, idempotencyKey: key },
      },
    }
  }

  return successResult(response, data, key)
}

function successResult(response: FinsourResponse<unknown>, data: unknown, key: string): ToolResult {
  const billing = response.meta.billing
  const charged =
    billing === undefined
      ? null
      : {
          minor: billing.chargedMinor,
          currency: billing.currency,
          pending: billing.pending === true,
        }

  // Read from the redacted data: `found` is an outcome field and survives redaction, and nothing else is quoted.
  const found = isRecord(data) ? data.found : undefined
  const outcome = found === true ? 'Found.' : found === false ? 'No record found.' : 'Done.'

  let money = ''
  if (billing !== undefined && billing.billable) {
    if (billing.pending === true) {
      money = ' A charge is pending.'
    } else {
      const unit = response.meta.environment === 'sandbox' ? ' of sandbox test credit' : ''
      money = ` Charged ${formatRupees(billing.chargedMinor)}${unit}.`
    }
  }
  const replay = response.replayed
    ? ' This is an earlier answer replayed under the same idempotency key, so nothing new was charged.'
    : ''

  return {
    text: `${outcome}${money}${replay}`,
    structuredContent: {
      data,
      requestId: response.requestId,
      idempotencyKey: key,
      environment: response.meta.environment,
      charged,
      replayed: response.replayed,
    },
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------------------------

/** The outcome is not known and the money may be held: the request must be re-sent, not replaced. */
const UNCERTAIN_CODES: ReadonlySet<string> = new Set(['OUTCOME_UNCERTAIN', 'SETTLEMENT_PENDING'])
/** No answer reached the SDK, so the request may or may not have been processed. Same remedy, same key. */
const LOST_ANSWER_CODES: ReadonlySet<string> = new Set([
  'CONNECTION_FAILED',
  'CLIENT_TIMEOUT',
  'RESPONSE_UNREADABLE',
  'ABORTED',
])
const RATE_LIMIT_CODES: ReadonlySet<string> = new Set([
  'RATE_LIMITED',
  'CONCURRENCY_LIMIT',
  'OCR_QUEUE_SATURATED',
  'SERVICE_OVERLOADED',
  'MAINTENANCE_MODE',
])
const QUOTA_CODES: ReadonlySet<string> = new Set(['QUOTA_EXCEEDED', 'PLAYGROUND_GRANT_EXHAUSTED'])
const VALIDATION_CODES: ReadonlySet<string> = new Set([
  'VALIDATION_FAILED',
  'INVALID_INPUT',
  'REQUEST_MALFORMED',
  'UNSUPPORTED_MEDIA_TYPE',
  'REQUEST_TOO_LARGE',
])
const AUTH_CODES: ReadonlySet<string> = new Set([
  'AUTH_KEY_MISSING',
  'AUTH_KEY_INVALID',
  'AUTH_KEY_REVOKED',
  'AUTH_KEY_EXPIRED',
  'MISSING_API_KEY',
  'MALFORMED_API_KEY',
  'PLAYGROUND_GRANT_INVALID',
])
const PERMISSION_CODES: ReadonlySet<string> = new Set([
  'AUTH_IP_NOT_ALLOWED',
  'ORGANIZATION_SUSPENDED',
  'SCOPE_INSUFFICIENT',
  'PRODUCT_RETIRED',
  'PRODUCT_NOT_AVAILABLE',
  'ENTITLEMENT_MISSING',
])
const NOT_FOUND_CODES: ReadonlySet<string> = new Set([
  'NOT_FOUND',
  'PRODUCT_NOT_FOUND',
  'OCR_JOB_NOT_FOUND',
])
/** Stored as final with the hold released (the SDK's decisions file): nothing was charged and a new call is safe. */
const RELEASED_CODES: ReadonlySet<string> = new Set([
  'UPSTREAM_TIMEOUT',
  'NO_PROVIDER_AVAILABLE',
  'UPSTREAM_UNAVAILABLE',
  'INTERNAL_ERROR',
])

interface ErrorView {
  readonly code: string
  readonly message: string
  readonly status: number | null
  readonly requestId: string | null
  readonly idempotencyKey: string | null
  /** The NAMES of the fields that failed. Their messages are never read: a message can quote the value. */
  readonly fieldNames: readonly string[]
  readonly details: Readonly<Record<string, unknown>> | null
  readonly retryAfterSeconds: number | null
  readonly raw: Readonly<Record<string, unknown>>
}

function numberOrNull(...candidates: unknown[]): number | null {
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate
  }
  return null
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

/** Read through a loose view, so a field typed `undefined` in one place and `null` in another cannot break this. */
function viewOf(err: FinsourError): ErrorView {
  const raw = err as unknown as Record<string, unknown>
  const details = isRecord(raw.details) ? raw.details : null
  return {
    code: typeof raw.code === 'string' ? raw.code : 'UNKNOWN',
    message: typeof raw.message === 'string' ? raw.message : '',
    status: numberOrNull(raw.status),
    requestId: stringOrNull(raw.requestId),
    idempotencyKey: stringOrNull(raw.idempotencyKey),
    fieldNames: isRecord(raw.fields) ? Object.keys(raw.fields) : [],
    details,
    retryAfterSeconds: numberOrNull(raw.retryAfterSeconds, details?.retryAfterSeconds),
    raw,
  }
}

function seconds(value: number): string {
  const whole = Math.max(1, Math.ceil(value))
  return `${whole} second${whole === 1 ? '' : 's'}`
}

/**
 * A `FinsourError` as a tool result the model can act on. The text says what happened to the money, what NOT to do next,
 * and the one safe next step. It never contains the input, the key, or a field's value.
 */
export function formatError(err: FinsourError, idempotencyKey?: string | null): ToolResult {
  const view = viewOf(err)
  const key = idempotencyKey ?? view.idempotencyKey
  const ref = view.requestId === null ? '' : ` (request id ${view.requestId})`

  const fail = (text: string, extra: Readonly<Record<string, unknown>> = {}): ToolResult => ({
    isError: true,
    text,
    structuredContent: {
      error: {
        code: view.code,
        status: view.status,
        requestId: view.requestId,
        idempotencyKey: key,
        outcomeUncertain: false,
        ...extra,
      },
    },
  })

  if (UNCERTAIN_CODES.has(view.code) || LOST_ANSWER_CODES.has(view.code)) {
    const uncertain = UNCERTAIN_CODES.has(view.code)
    const cause = uncertain
      ? 'The outcome of this request is uncertain: it may have gone through, and the charge for it is being held.'
      : 'The connection failed before an answer came back, so this request may or may not have been processed, and it may have been charged.'
    const remedy =
      key === null
        ? `Do NOT call this API again with a new request. Check the stored outcome later with finsour_get_request${view.requestId === null ? '' : ` using request id ${view.requestId}`}, or look in the FinSour console.`
        : `Do NOT call this API again with a new request, because that could run it a second time and charge twice. To find out what happened, call finsour_retry_request with idempotencyKey "${key}", now or in a few minutes. It re-sends the same request under the same key and returns the stored answer.`
    return fail(`${cause} ${remedy}${ref}`, {
      outcomeUncertain: true,
      ...(key === null
        ? {}
        : { retryWith: { tool: 'finsour_retry_request', idempotencyKey: key } }),
    })
  }

  // WHY this is not in the uncertain/lost-answer branch above: nothing is uncertain. The upload finished and the platform
  // replayed its final answer, so "re-send under the same key" would replay the same answer for ever. The SDK says the
  // same thing in its README; this is the model's version of it. (The document tool handles this code itself and returns
  // the stored result; this branch covers any other path that lets the error through.)
  if (view.code === 'UPLOAD_ALREADY_COMPLETED') {
    return fail(
      view.requestId === null
        ? 'That upload already finished, and sending it again would only replay the same answer. Do NOT upload the file again. Look the request up in the FinSour console.'
        : `That upload already finished, and sending it again would only replay the same answer. Do NOT upload the file again. Read the stored result with finsour_get_request using request id ${view.requestId}.`,
    )
  }

  if (view.code === 'REQUEST_IN_PROGRESS') {
    return fail(
      key === null
        ? `The same request is still being processed. Wait a few seconds and check it again.${ref}`
        : `The same request is still being processed. Wait a few seconds, then call finsour_retry_request with idempotencyKey "${key}" to collect its answer. Do not start a new request.${ref}`,
      { outcomeUncertain: key !== null },
    )
  }

  if (view.code === 'INSUFFICIENT_BALANCE') {
    const needed = stringOrNull(view.raw.requiredMinor) ?? stringOrNull(view.details?.requiredMinor)
    const available =
      stringOrNull(view.raw.availableMinor) ?? stringOrNull(view.details?.availableMinor)
    const figures =
      needed !== null && available !== null
        ? ` (this call needs ${formatRupees(needed)}; ${formatRupees(available)} is available)`
        : ''
    return fail(
      `The wallet does not have enough balance for this call${figures}. Nothing was charged. The wallet needs a top-up through the FinSour console; this server cannot add funds.${ref}`,
    )
  }

  if (RATE_LIMIT_CODES.has(view.code)) {
    const wait =
      view.retryAfterSeconds === null ? 'a little while' : seconds(view.retryAfterSeconds)
    return fail(
      `FinSour is limiting requests right now (${view.code}). Wait ${wait}, then try again.${ref}`,
      view.retryAfterSeconds === null ? {} : { retryAfterSeconds: view.retryAfterSeconds },
    )
  }
  if (QUOTA_CODES.has(view.code)) {
    return fail(
      `A usage limit for this account has been reached (${view.code}), so trying again soon will not help. The account administrator can raise it in the FinSour console.${ref}`,
    )
  }

  if (view.code === 'CONSENT_REQUIRED') {
    return fail(
      "FinSour requires the person's consent for this API and none was recorded. Consent is asked from the person and never assumed. If this keeps happening, tell the operator who started this server.",
    )
  }
  if (view.code === 'SANDBOX_FIXTURE_MISSING') {
    return fail(
      `The sandbox only answers for its published test values, and this input is not one of them (${view.code}). Use a documented sandbox test value.${ref}`,
    )
  }
  if (VALIDATION_CODES.has(view.code)) {
    const names =
      view.fieldNames.length > 0
        ? ` Fix these fields and try again: ${view.fieldNames.join(', ')}.`
        : ' Check the tool input against its schema and try again.'
    // A client-side `INVALID_INPUT` message is the SDK's own sentence about the rule that failed ("exactly one of ...").
    const rule =
      view.code === 'INVALID_INPUT' && view.message.length > 0
        ? ` ${truncate(view.message, 300)}`
        : ''
    return fail(`The request was not valid (${view.code}).${rule}${names}${ref}`, {
      fields: view.fieldNames,
    })
  }

  if (AUTH_CODES.has(view.code)) {
    return fail(
      `FinSour did not accept the API key this server was started with (${view.code}). The operator needs to check the FINSOUR_API_KEY setting; the key may be wrong, revoked or expired.${ref}`,
    )
  }
  if (PERMISSION_CODES.has(view.code)) {
    return fail(
      `This API key is not allowed to do that (${view.code}). The account administrator controls which APIs a key may use.${ref}`,
    )
  }
  if (NOT_FOUND_CODES.has(view.code)) {
    return fail(`FinSour has no such item (${view.code}).${ref}`)
  }
  if (RELEASED_CODES.has(view.code)) {
    return fail(
      `FinSour could not complete this call (${view.code}). Nothing was charged, and calling again later is safe.${ref}`,
    )
  }
  if (view.code === 'UPSTREAM_REJECTED') {
    return fail(
      `The data source rejected this request (${view.code}). Check the input before trying again.${ref}`,
    )
  }
  if (view.code === 'IDEMPOTENCY_KEY_REUSED') {
    return fail(
      `That idempotency key was already used for a different request (${view.code}). Start a fresh request instead of reusing it.${ref}`,
    )
  }

  const message = view.message.length > 0 ? ` ${truncate(view.message, 300)}` : ''
  return fail(`The call failed (${view.code}).${message}${ref}`)
}
