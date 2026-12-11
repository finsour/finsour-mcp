// The document tools: read a PDF or photo from the operator's files folder with the platform's document APIs.
//
// One tool per document API the organisation can call (`documents_pan_card`, `documents_aadhaar_card`,
// `documents_vehicle_rc`, and the rest of the 22 less the three in `MCP_EXCLUDED_DOCUMENT_OPERATIONS`), each taking `{ path }` and nothing else. They exist only when the server was started with
// `--files-root` (the `files` guard says the same thing, in `visible` and in `before`).
//
// This is the document twin of B4's `runApiCall`: guards first, then the SDK, then the guards again on the answer.
//   path check -> chain.before -> path check again -> remember -> documents.upload -> job.wait (progress) -> chain.after
// `runDocumentCall` is that whole path. The tool's `run` calls it, and so does `finsour_retry_request` (with the original
// key), so a re-send passes the same checks as the first send.
//
// WHY the path is checked twice: the first check is cheap and local, and it runs BEFORE the guards so that a person is
// not asked to confirm consent and spending for a file that was never going to be read (the same reason GUARD_ORDER
// puts questions last). The second runs after the guards, because a person can take minutes to answer, and the path
// handed to the SDK should be the one that was proven inside the folder just now, not a minute ago.
//
// WHY consent is not in the arguments: the input schema is `{ path }`. The model has nowhere to put a consent record,
// and the only record that reaches the SDK is the one the consent guard returned from the human or the operator.
//
// WHY errors are rewritten: a failure result is read by the model. It carries the platform's code and a plain message,
// with the file's and the folder's paths removed first (best effort; the platform's own errors never contain them).
// An error that is not the platform's is replaced by a fixed sentence, because a file-system message names the path.
// Nothing from the document itself is ever put in an error.
//
// WHY the upload gets a fresh `mcp-` key: the SDK would make one anyway; making it here lets the result and an
// `OUTCOME_UNCERTAIN` failure both carry it, and lets the call be remembered under it before it leaves.
//
// WHY EVERY UPLOAD IS REMEMBERED (`session.recentCalls`, through the same `rememberCall` the lookups use). After an
// uncertain outcome the model must be able to ask the platform what became of THAT upload, and the only safe way is the
// same body under the same key (decision M6). Before this was done the tool forgot its uploads and the prompts sent the
// model to `finsour_get_request` instead, which cannot start a job that never ran. The entry holds the RESOLVED path, the
// one proven inside the folder just now, so a retry reads the same file the first send read even if a relative name
// would point elsewhere later; if the bytes behind it changed, the platform decides whether the key still matches.
// Rejected: remembering the file's bytes (a PAN card in this process's memory for a day is personal data held for
// nothing, and the file is still on disk).
//
// WHY `UPLOAD_ALREADY_COMPLETED` IS A SUCCESS HERE. An upload re-sent under its key after the job finished is answered
// with the stored final result (a `200`), so the SDK has no job to hand back and raises that code. Treating it as an
// error sent the old advice ("same key again") round a loop for ever. So this tool reads the stored result with
// `requests.get(requestId)` and returns it as a normal answer, saying it is the stored result of the earlier upload.
// The result is redacted with `redactData` directly rather than through `chain.after`: the read has no billing
// metadata and no replay flag to build a `FinsourResponse` from, and the redaction must not depend on a chain that a
// test (or a future change) has made lighter. The cost: `chain.after`'s spend guard does not see this answer, so a
// charge whose first answer was lost is not added to the session total (the platform's balance check still applies).
// If the stored result cannot be read, the failure names the request id and says NOT to upload again.

import { randomUUID } from 'node:crypto'
import {
  FinsourError,
  operations,
  type BillingMeta,
  type DocumentOperationId,
  type DocumentUploadOptions,
  type JobStatus,
  type OperationMeta,
} from '@finsour/sdk'
import {
  toolNameFor,
  type CallContext,
  type RegisteredTool,
  type ToolCall,
  type ToolDef,
  type ToolFactoryContext,
  type ToolResult,
} from '../contract'
import { filesRootOf, resolveInsideRoot } from '../guards/files'
import { redactData } from '../guards/redact'
import { formatRupees } from '../guards/spend'
import { describeErrorForLog, isRecord, writeStderr } from './format'
import { rememberCall, withChain, type ChainedCallContext } from './run-api-call'

/** How long `job.wait` polls before giving up. The job itself may still finish; `finsour_get_job` can read it. */
const WAIT_TIMEOUT_MS = 120_000

/**
 * Document APIs that get no tool (decision M8). Their useful output is raw text, tables, line items or lab values,
 * all of which the redaction withholds, so a call would charge for an answer the model cannot read; and a blood test
 * report is health data with nothing safe to return.
 */
const MCP_EXCLUDED_DOCUMENT_OPERATIONS: ReadonlySet<string> = new Set([
  'documents.text',
  'documents.pdfTables',
  'documents.bloodTestReport',
])

const DOCUMENT_OPERATION_IDS: ReadonlySet<string> = new Set(
  operations
    .filter((op) => op.mode === 'async-document' && !MCP_EXCLUDED_DOCUMENT_OPERATIONS.has(op.id))
    .map((op) => op.id),
)

function isDocumentOperationId(id: string): id is DocumentOperationId {
  return DOCUMENT_OPERATION_IDS.has(id)
}

type Product = { readonly priceMinor: number; readonly billable: boolean }

/**
 * After these the platform may already hold the upload, and the same key is the safe way to ask what became of it.
 * The SDK's own rule for them is `same-key`; `JOB_WAIT_TIMEOUT` is the caller giving up while the job runs on.
 */
const RESEND_SAME_KEY_CODES: ReadonlySet<string> = new Set([
  'OUTCOME_UNCERTAIN',
  'SETTLEMENT_PENDING',
  'REQUEST_IN_PROGRESS',
  'CONNECTION_FAILED',
  'CLIENT_TIMEOUT',
  'RESPONSE_UNREADABLE',
  'ABORTED',
  'JOB_WAIT_TIMEOUT',
])

function retryNote(key: string): string {
  return `Do not upload this file again as a new request: the first attempt may already have been processed and charged. Call finsour_retry_request with idempotencyKey "${key}" to collect the stored answer. It re-sends the same upload under the same key, so nothing is charged twice.`
}

function failure(code: string, message: string, extra: Record<string, unknown> = {}): ToolResult {
  return {
    structuredContent: { error: { code, message, ...extra } },
    text: message,
    isError: true,
  }
}

/** Removes every known path from a message, so a failure never tells the model where the folder or file is. */
function scrub(message: string, paths: readonly (string | null)[]): string {
  let clean = message
  for (const path of paths) {
    if (path !== null && path !== '') clean = clean.split(path).join('[path]')
  }
  return clean
}

function fromError(
  error: unknown,
  idempotencyKey: string,
  paths: readonly (string | null)[],
): ToolResult {
  if (error instanceof FinsourError) {
    const message = scrub(error.message, paths)
    const key = error.idempotencyKey ?? idempotencyKey
    const resend = RESEND_SAME_KEY_CODES.has(error.code)
    return failure(error.code, resend ? `${message} ${retryNote(key)}` : message, {
      requestId: error.requestId,
      idempotencyKey: key,
      ...(resend ? { retryWith: { tool: 'finsour_retry_request', idempotencyKey: key } } : {}),
    })
  }
  // Not the platform's error (a failure inside the SDK or the file system). Its message may hold a path, so it is not shown.
  return failure('DOCUMENT_READ_FAILED', 'The document could not be read.', { idempotencyKey })
}

/** The first paragraph of the spec's description: the part that says what the API does, not how to call it over HTTP. */
function firstParagraph(text: string): string {
  const first = text.trim().split(/\r?\n/)[0]
  return first === undefined ? '' : first.trim()
}

function describeTool(op: OperationMeta, product: Product, context: ToolFactoryContext): string {
  const parts = [firstParagraph(op.description) || op.summary]
  parts.push(
    'Reads a file from the configured files folder. Give its path, relative to that folder; it must be a PDF, JPEG or PNG.',
  )
  if (product.billable) {
    parts.push(
      context.environment === 'production'
        ? `Costs ${formatRupees(product.priceMinor)} per call from your production wallet.`
        : `Costs ${formatRupees(product.priceMinor)} per call, in test credit in the sandbox.`,
    )
  } else {
    parts.push('Free to call.')
  }
  if (op.consentRequired) {
    parts.push(
      'This uses the personal details of someone else and needs their consent. The server confirms it with the person you are working with, or the operator has attested to it when starting the server; you cannot supply it.',
    )
  }
  parts.push(
    'Names, dates of birth, addresses and other personal details in the answer are withheld from you; outcomes and masked numbers are kept.',
  )
  return parts.join(' ')
}

function chargeSentence(billing: BillingMeta, context: CallContext): string {
  if (billing.pending === true) return 'The charge is still pending.'
  if (/^0*$/.test(billing.chargedMinor)) return 'Nothing was charged.'
  const credit = context.environment === 'sandbox' ? ' of test credit' : ''
  return `Charged ${formatRupees(billing.chargedMinor)}${credit}.`
}

// ---------------------------------------------------------------------------------------------------------------
// The upload that had already finished
// ---------------------------------------------------------------------------------------------------------------

const ALREADY_FINISHED = 'The earlier upload of this file already finished'

/** The stored outcome of the earlier upload could not be read. Whatever the reason, uploading again cannot help. */
function storedReadFailed(
  readError: unknown,
  requestId: string,
  key: string,
  paths: readonly (string | null)[],
): ToolResult {
  const lead = `${ALREADY_FINISHED} (request id ${requestId}).`
  const advice =
    'Do NOT upload the file again: that would only replay the same answer. Call finsour_get_request with the request id to read the outcome, now or in a few minutes.'
  const extra = { requestId, idempotencyKey: key }
  if (readError instanceof FinsourError) {
    // A stored FAILURE re-reads as that failure (the platform replays the original status), so this code can be an
    // `OCR_*` one: it is the earlier upload's real outcome, and the model should see it as such.
    return failure(
      readError.code,
      `${lead} Reading its stored outcome gave this error: ${scrub(readError.message, paths)} ${advice}`,
      extra,
    )
  }
  writeStderr(`reading a stored upload result failed: ${describeErrorForLog(readError)}`)
  return failure(
    'STORED_RESULT_UNAVAILABLE',
    `${lead} Its stored outcome could not be read just now. ${advice}`,
    extra,
  )
}

async function storedResult(
  error: FinsourError,
  key: string,
  operationId: string,
  context: CallContext,
  paths: readonly (string | null)[],
): Promise<ToolResult> {
  const requestId = error.requestId
  if (requestId === null || requestId === '') {
    return failure(
      'UPLOAD_ALREADY_COMPLETED',
      `${ALREADY_FINISHED}, but the platform did not say which request it was. Do NOT upload the file again; look the request up in the FinSour console.`,
      { idempotencyKey: key },
    )
  }

  let stored: unknown
  try {
    stored = (await context.client.requests.get(requestId)).data
  } catch (readError) {
    return storedReadFailed(readError, requestId, key, paths)
  }

  let data: unknown
  try {
    data = redactData(operationId, stored)
  } catch (redactError) {
    // Fail closed: a result that cannot be checked for personal data is not shown.
    writeStderr(`redaction failed for a stored upload result: ${describeErrorForLog(redactError)}`)
    return failure(
      'RESULT_WITHHELD',
      `${ALREADY_FINISHED} (request id ${requestId}), but its result could not be checked for personal data, so it was not returned. Do NOT upload the file again.`,
      { requestId, idempotencyKey: key },
    )
  }
  return {
    structuredContent: { data, requestId, idempotencyKey: key, replayed: true },
    text: `This upload had already finished, so this is the stored result of the earlier upload (request id ${requestId}). Nothing new was charged. The extracted fields are in the result; personal details are withheld.`,
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The run path
// ---------------------------------------------------------------------------------------------------------------

/**
 * One document call, start to finish. `input` is the tool's arguments (`{ path }`). `idempotencyKey` is passed only by
 * `finsour_retry_request`, to re-send the earlier upload under its original key; its entry in `recentCalls` is then kept,
 * so its `at` still dates the platform's 24-hour record.
 */
export async function runDocumentCall(
  tool: ToolDef,
  operationId: string,
  input: unknown,
  context: ChainedCallContext,
  idempotencyKey?: string,
): Promise<ToolResult> {
  const requested = isRecord(input) ? input['path'] : undefined
  if (typeof requested !== 'string' || requested.trim() === '') {
    return failure(
      'INVALID_INPUT',
      'Give the path of a PDF, JPEG or PNG file inside the files folder.',
    )
  }
  if (!isDocumentOperationId(operationId)) {
    return failure('INVALID_INPUT', 'That is not a document API.')
  }

  const { chain } = context
  const root = filesRootOf(context.config)
  const call: ToolCall = { tool, operationId, input: { path: requested } }

  // 1. Is the file allowed at all? Before anyone is asked anything. Without a root there is nothing to check
  //    here, and the `files` guard refuses in step 2.
  if (root !== null) {
    try {
      await resolveInsideRoot(root, requested)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'That file cannot be read.'
      return failure('FILE_NOT_ALLOWED', message)
    }
  }

  // 2. The guards: production, penny drop, files, consent, spend.
  const decision = await chain.before(call, context)
  if (decision.kind === 'refuse') return failure('REFUSED', decision.reason)
  // A chain that allowed a document call with no folder is broken; reading nothing is the only safe answer.
  if (root === null) {
    return failure('REFUSED', 'Reading documents is switched off: no files folder is set.')
  }

  const key = idempotencyKey ?? `mcp-${randomUUID()}`
  let resolved: string | null = null
  try {
    // 3. The path that goes to the SDK is the one proven inside the folder now.
    resolved = await resolveInsideRoot(root, requested)

    // Remembered before it leaves, under the key it will carry, so an uncertain outcome can be followed up with
    // `finsour_retry_request`. A retry keeps the entry it came from (its `at` dates the platform's record).
    if (idempotencyKey === undefined || !context.session.recentCalls.has(key)) {
      rememberCall(context.session, key, {
        operationId,
        input: { path: resolved },
        consentPurpose: decision.consent?.purpose ?? null,
        at: Date.now(),
      })
    }

    const options: DocumentUploadOptions =
      decision.consent === undefined
        ? { idempotencyKey: key }
        : { idempotencyKey: key, consent: decision.consent }

    // 4. Upload, then poll. Each poll is a progress notification, so the host knows the call is alive.
    let step = 0
    const report = (message: string): void => {
      step += 1
      try {
        void context.progress(step, undefined, message).catch(() => undefined)
      } catch {
        // A host that cannot take progress notifications must not fail the read.
      }
    }
    const job = await context.client.documents.upload(operationId, { path: resolved }, options)
    report('The document was accepted and is being read.')
    const response = await job.wait({
      timeoutMs: WAIT_TIMEOUT_MS,
      signal: context.signal,
      onProgress: (status: JobStatus) => report(`Reading the document (${status.status}).`),
    })

    // 5. The guards on the answer: count the charge, then withhold the personal details.
    const data = chain.after(call, response, context)
    const billing = response.meta?.billing
    const charged =
      billing === undefined
        ? null
        : {
            chargedMinor: billing.chargedMinor,
            currency: billing.currency,
            billable: billing.billable,
            ...(billing.pending === true ? { pending: true } : {}),
          }
    const chargeText = billing === undefined ? '' : ` ${chargeSentence(billing, context)}`
    const toReview =
      isRecord(data) && Array.isArray(data['fieldsToReview']) ? data['fieldsToReview'] : []
    const review =
      isRecord(data) && data['status'] === 'needs_review' && toReview.length > 0
        ? ` Some fields need a person to check them: ${toReview.filter((name) => typeof name === 'string').join(', ')}.`
        : ''
    return {
      structuredContent: {
        data,
        requestId: response.requestId,
        idempotencyKey: key,
        jobId: job.jobId,
        charged,
      },
      text: `Read your ${tool.title} file. The extracted fields are in the result; personal details are withheld.${review}${chargeText}`,
    }
  } catch (error) {
    if (error instanceof FinsourError) {
      if (error.code === 'UPLOAD_ALREADY_COMPLETED') {
        return await storedResult(error, key, operationId, context, [resolved, root])
      }
      // Refused before it was sent (a file the SDK could not read, a type or size it refused): the key is of no use.
      if (error.code === 'INVALID_INPUT') context.session.recentCalls.delete(key)
    }
    return fromError(error, key, [resolved, root])
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The tools
// ---------------------------------------------------------------------------------------------------------------

interface DocumentApi {
  readonly op: OperationMeta
  readonly id: DocumentOperationId
  readonly product: Product
}

/** The document APIs this server could offer: a files folder is set, the toolset allows them, the key may call them. */
function eligibleDocumentApis(ctx: ToolFactoryContext): DocumentApi[] {
  if (filesRootOf(ctx.config) === null) return []
  const found: DocumentApi[] = []
  for (const op of operations) {
    if (op.mode !== 'async-document') continue
    const id = op.id
    if (!isDocumentOperationId(id)) continue
    if (ctx.config.toolsets !== null && !ctx.config.toolsets.has(op.family)) continue
    const product = ctx.products.get(op.slug)
    if (product === undefined) continue
    found.push({ op, id, product })
  }
  return found
}

function toolDefFor(factory: ToolFactoryContext, api: DocumentApi): ToolDef {
  const { op, product } = api
  return {
    name: toolNameFor(op.id),
    title: op.summary,
    description: describeTool(op, product, factory),
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path of a PDF, JPEG or PNG inside the files folder' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    kind: 'document',
    operationId: op.id,
    family: op.family,
    consentRequired: op.consentRequired,
    priceMinor: product.billable ? product.priceMinor : null,
    billable: product.billable,
  }
}

export function documentTools(ctx: ToolFactoryContext): RegisteredTool[] {
  return eligibleDocumentApis(ctx).map((api): RegisteredTool => {
    const def = toolDefFor(ctx, api)
    return {
      def,
      run: (args, callContext) =>
        runDocumentCall(def, api.id, args, withChain(callContext, ctx.chain)),
    }
  })
}

/**
 * For `finsour_retry_request`: the definition of a document operation already called, or `null` when this server does
 * not offer it (no files folder, the toolset leaves it out, the key has no product for it, or `--dynamic`, where the
 * document tools are not registered at all). It does not ask whether a guard hides the tool; the caller does.
 */
export function documentToolDefById(
  ctx: ToolFactoryContext,
  operationId: string,
): { readonly op: OperationMeta; readonly def: ToolDef } | null {
  if (ctx.config.dynamic) return null
  const api = eligibleDocumentApis(ctx).find((candidate) => candidate.id === operationId)
  return api === undefined ? null : { op: api.op, def: toolDefFor(ctx, api) }
}
