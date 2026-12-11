// The tools that are not one API each: what is available, the wallet, a stored job or request, and the one safe follow-up
// to an uncertain call. With `--dynamic` the server offers only these, plus `finsour_describe_api` and `finsour_call_api`,
// for clients that cope badly with thirty tools.
//
// `list_apis` is ONE tool in both modes (`finsour_list_apis`): in per-API mode it lists what `tools/list` shows, in
// dynamic mode it is how the model finds what `finsour_call_api` accepts. Two tools with the same job would only give
// the model a choice to get wrong.
//
// WHAT MUST NOT HAPPEN HERE
// - `finsour_call_api` and `finsour_retry_request` reach the API only through `runApiCall`, so the guards run on them
//   exactly as on a per-API tool. `call_api` additionally refuses an API whose per-API tool the guards would hide right
//   now (consent that cannot be asked, penny drop switched off).
// - Stored data (`finsour_get_job`, `finsour_get_request`) is redacted like a live result. A job's `result` and a stored
//   request are the same personal data a lookup returns, read a second way. If redaction throws, nothing is returned.
// - `finsour_retry_request` re-sends the stored body under the stored key and never builds a new request: a second
//   request after an uncertain one is how a customer is charged twice (decision M6). A document upload is stored too (the
//   resolved path), and is re-sent through `runDocumentCall`, so it passes the same guards; if the document tools are not
//   offered it is refused, never sent another way.

import { operationById, operations, type JsonSchema } from '@finsour/sdk'
import type { RegisteredTool, ToolDef, ToolFactoryContext, ToolResult } from '../contract'
import { apiToolDefById, findApi, visibleApis } from './api-tools'
import { documentToolDefById, runDocumentCall } from './document-read'
import {
  formatRupees,
  isRecord,
  truncate,
  writeStderr,
  describeErrorForLog,
  priceText,
} from './format'
import { runApiCall, withChain } from './run-api-call'
import { redactData } from '../guards/redact'

/**
 * The platform keeps an idempotency record for 24 hours. Past that, the same key and body would be a NEW request that
 * runs and charges again, so a retry is refused a little earlier (the clock here starts just before the first send).
 */
export const RETRY_WINDOW_MS = 23 * 60 * 60 * 1000

const NO_INPUT: JsonSchema = { type: 'object', properties: {}, additionalProperties: false }

/** A job id is a bare ULID. This keeps a path fragment (`../`, `?`) out of the URL the SDK builds from it. */
const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

function metaDef(
  name: string,
  title: string,
  description: string,
  inputSchema: JsonSchema,
  readOnly = true,
): ToolDef {
  return {
    name,
    title,
    description,
    inputSchema,
    annotations: { readOnlyHint: readOnly, openWorldHint: true },
    kind: 'meta',
    operationId: null,
    family: null,
    consentRequired: false,
    priceMinor: null,
    billable: false,
  }
}

function badArgument(message: string): ToolResult {
  return {
    isError: true,
    text: message,
    structuredContent: { error: { code: 'INVALID_ARGUMENT', message } },
  }
}

function shortPrice(priceMinor: number | null, billable: boolean): string {
  return billable && priceMinor !== null ? formatRupees(priceMinor) : 'free'
}

function operationIdForSlug(slug: string | null): string {
  if (slug === null) return 'unknown'
  return operations.find((op) => op.slug === slug)?.id ?? 'unknown'
}

function slugOf(value: unknown): string | null {
  if (!isRecord(value)) return null
  if (typeof value.productSlug === 'string') return value.productSlug
  return isRecord(value.meta) && typeof value.meta.productSlug === 'string'
    ? value.meta.productSlug
    : null
}

/**
 * Redacts a stored envelope. When it has a `data` member, that member is redacted as the API's own `data` (so the
 * operation's rules apply at the level they were written for), and the whole value is then passed once more, so a field
 * the envelope carries outside `data` is covered too. Redaction is idempotent: `"[redacted]"` stays `"[redacted]"`.
 */
function redactStored(operationId: string, value: unknown): unknown {
  const inner =
    isRecord(value) && 'data' in value
      ? { ...value, data: redactData(operationId, value.data) }
      : value
  return redactData(operationId, inner)
}

function withheld(what: string, err: unknown): ToolResult {
  writeStderr(`redaction failed for ${what}: ${describeErrorForLog(err)}`)
  return {
    isError: true,
    text: `The ${what} was found but could not be checked for personal data, so it was not returned.`,
    structuredContent: { error: { code: 'RESULT_WITHHELD' } },
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The tools
// ---------------------------------------------------------------------------------------------------------------

function listApis(context: ToolFactoryContext): RegisteredTool {
  const dynamic = context.config.dynamic
  const def = metaDef(
    'finsour_list_apis',
    'List available APIs',
    dynamic
      ? "Lists the verification APIs this key can call, with their price and whether each needs the person's consent. Call finsour_describe_api for an API's input schema, then finsour_call_api to use it."
      : "Lists the verification APIs this key can call, with their price and whether each needs the person's consent.",
    NO_INPUT,
  )
  return {
    def,
    run: async (_args, ctx) => {
      const apis = visibleApis(context, ctx.canElicit).map(({ op, def: api }) => ({
        tool: api.name,
        api: op.slug,
        title: api.title,
        family: op.family,
        priceMinor: api.priceMinor,
        price: shortPrice(api.priceMinor, api.billable),
        billable: api.billable,
        consentRequired: api.consentRequired,
      }))
      const text =
        apis.length === 0
          ? 'No verification APIs are available to this key in the current configuration.'
          : `${apis.length} API${apis.length === 1 ? '' : 's'} available: ${apis
              .map(
                (api) =>
                  `${api.tool} (${api.price}${api.consentRequired ? ', needs consent' : ''})`,
              )
              .join(', ')}.`
      return {
        text,
        structuredContent: { environment: context.environment, dynamic, apis },
      }
    },
  }
}

function getBalance(): RegisteredTool {
  const def = metaDef(
    'finsour_get_balance',
    'Get wallet balance',
    'Reads the balance of the wallet this key spends from: sandbox test credit for a test key, the production wallet for a live key. It does not change anything.',
    NO_INPUT,
  )
  return {
    def,
    run: async (_args, ctx) => {
      const { data } = await ctx.client.account.balance()
      const label = data.environment === 'sandbox' ? 'Sandbox test credit' : 'Production wallet'
      return {
        text: `${label}: ${formatRupees(data.availableMinor)} available, ${formatRupees(data.reservedMinor)} reserved.`,
        structuredContent: {
          environment: data.environment,
          currency: data.currency,
          availableMinor: data.availableMinor,
          reservedMinor: data.reservedMinor,
          available: formatRupees(data.availableMinor),
          reserved: formatRupees(data.reservedMinor),
        },
      }
    },
  }
}

function getJob(): RegisteredTool {
  const def = metaDef(
    'finsour_get_job',
    'Get a document job',
    'Reads the status of a document-reading job, and its result once it has succeeded (personal data redacted). It does not change anything.',
    {
      type: 'object',
      properties: {
        jobId: {
          type: 'string',
          minLength: 1,
          maxLength: 64,
          description: 'The job id returned when the document was submitted.',
        },
      },
      required: ['jobId'],
      additionalProperties: false,
    },
  )
  return {
    def,
    run: async (args, ctx) => {
      const jobId = typeof args.jobId === 'string' ? args.jobId.trim() : ''
      if (!JOB_ID.test(jobId))
        return badArgument('jobId must be the job id returned when the document was submitted.')
      const { data: job, requestId } = await ctx.client.jobs.get(jobId)
      // The poll answer is the lean document result itself (API version 2026-11-01): the job's own status, the type,
      // the confidence and the extracted fields. It is redacted as a document result.
      let redacted: Record<string, unknown>
      try {
        const value = redactStored('documents.job', job)
        redacted = isRecord(value) ? value : {}
      } catch (err) {
        return withheld('job result', err)
      }
      const finished = job.status === 'completed' || job.status === 'needs_review'
      const advice =
        job.status === 'queued' || job.status === 'processing'
          ? ' Check again shortly.'
          : finished
            ? ' The extracted fields are included, with personal data redacted.'
            : ''
      return {
        text: `Job ${job.jobId} is ${job.status}.${advice}`,
        structuredContent: {
          job: {
            jobId: job.jobId,
            status: job.status,
            documentType: job.documentType,
            confidence: job.confidence,
            failureReason: job.failureReason ?? null,
            ...(finished
              ? { fields: redacted.fields ?? {}, fieldsToReview: redacted.fieldsToReview ?? [] }
              : {}),
          },
          requestId,
        },
      }
    },
  }
}

function getRequest(): RegisteredTool {
  const def = metaDef(
    'finsour_get_request',
    'Get a stored request',
    'Reads the stored outcome of an earlier request by its request id (personal data redacted). It does not change anything.',
    {
      type: 'object',
      properties: {
        requestId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: 'The request id from an earlier result or error.',
        },
      },
      required: ['requestId'],
      additionalProperties: false,
    },
  )
  return {
    def,
    run: async (args, ctx) => {
      const requestId = typeof args.requestId === 'string' ? args.requestId.trim() : ''
      if (!REQUEST_ID.test(requestId))
        return badArgument('requestId must be the request id from an earlier result or error.')
      const { data: stored } = await ctx.client.requests.get(requestId)
      let request: unknown
      try {
        request = redactStored(operationIdForSlug(slugOf(stored)), stored)
      } catch (err) {
        return withheld('stored request', err)
      }
      return {
        text: `Stored request ${requestId} read; personal data is redacted.`,
        structuredContent: { requestId, request },
      }
    },
  }
}

function retryRequest(context: ToolFactoryContext): RegisteredTool {
  // Retrying re-runs a call that may be penny drop, so the hint is only "read-only" while that cannot be reached.
  const def = metaDef(
    'finsour_retry_request',
    'Re-send an earlier call safely',
    'The ONLY correct follow-up to an "outcome uncertain" or connection error: it re-sends the earlier call (a lookup, or a document upload of the same file) exactly as it was, under its original idempotency key, so the platform answers with the stored result instead of running it twice. Pass the idempotencyKey from the error. Never call the API again with new arguments instead.',
    {
      type: 'object',
      properties: {
        idempotencyKey: {
          type: 'string',
          minLength: 8,
          maxLength: 255,
          description: 'The idempotencyKey given in the error message.',
        },
      },
      required: ['idempotencyKey'],
      additionalProperties: false,
    },
    !context.config.enabled.has('penny-drop'),
  )
  return {
    def,
    run: async (args, ctx) => {
      const key = typeof args.idempotencyKey === 'string' ? args.idempotencyKey.trim() : ''
      if (key.length < 8 || key.length > 255) {
        return badArgument('idempotencyKey must be the key given in the earlier error message.')
      }
      const recent = ctx.session.recentCalls.get(key)
      if (recent === undefined) {
        return badArgument(
          'No recent call in this session used that idempotency key. Only calls made through this server since it started are remembered (the latest 200), so a key from another session cannot be re-sent here. Look the request up in the FinSour console instead.',
        )
      }
      if (Date.now() - recent.at > RETRY_WINDOW_MS) {
        return badArgument(
          'That call is too old to re-send safely: the platform keeps an idempotency record for 24 hours, and past that the same key would run the request again and charge again. Look the request up in the FinSour console instead.',
        )
      }
      // A document upload is re-sent through the document tool's own run path (the file is read again from the files
      // folder, under the original key). Everything about it is checked first, because "refuse" is the only safe answer
      // when the tool that would send it is not there.
      if (operationById(recent.operationId)?.mode === 'async-document') {
        const document = documentToolDefById(context, recent.operationId)
        if (
          document === null ||
          !context.chain.visible(document.def, context.config, ctx.canElicit)
        ) {
          return badArgument(
            'That call was a document upload, and reading documents is not available on this server right now (it needs --files-root, and the document tool must be offered to this client), so it cannot be re-sent. Do not upload the file as a new request. Look the earlier request up with finsour_get_request, or in the FinSour console.',
          )
        }
        return runDocumentCall(
          document.def,
          recent.operationId,
          recent.input,
          withChain(ctx, context.chain),
          key,
        )
      }
      const target = apiToolDefById(context, recent.operationId)
      if (target === null) {
        return badArgument(
          'That API is no longer available to this server, so the call cannot be re-sent.',
        )
      }
      // The guards run again, consent included: a re-send is a call, and the person is asked once more.
      return runApiCall(
        target.def,
        recent.operationId,
        recent.input,
        withChain(ctx, context.chain),
        key,
      )
    },
  }
}

function describeApi(context: ToolFactoryContext): RegisteredTool {
  const def = metaDef(
    'finsour_describe_api',
    'Describe an API',
    "Returns one API's description, price, whether it needs consent, and its exact input schema. Use the name from finsour_list_apis.",
    {
      type: 'object',
      properties: {
        api: {
          type: 'string',
          minLength: 1,
          maxLength: 120,
          description: 'The API name from finsour_list_apis, for example vehicle_rc.',
        },
      },
      required: ['api'],
      additionalProperties: false,
    },
  )
  return {
    def,
    run: async (args, ctx) => {
      const name = typeof args.api === 'string' ? args.api : ''
      const found = findApi(context, ctx.canElicit, name)
      if (found.kind !== 'ok') return unavailable(name, found.kind)
      const api = found.def
      return {
        text: `${api.title} (${api.name}): ${priceText(api.priceMinor, api.billable, context.environment)}.${api.consentRequired ? " It needs the person's consent." : ''} The input schema is in structuredContent.`,
        structuredContent: {
          tool: api.name,
          api: found.op.slug,
          title: api.title,
          description: api.description,
          inputSchema: api.inputSchema,
          priceMinor: api.priceMinor,
          price: shortPrice(api.priceMinor, api.billable),
          consentRequired: api.consentRequired,
          readOnly: api.annotations.readOnlyHint,
        },
      }
    },
  }
}

function unavailable(name: string, kind: 'hidden' | 'unknown'): ToolResult {
  const shown = truncate(name.trim(), 80)
  return badArgument(
    kind === 'hidden'
      ? `The API "${shown}" is not available in this configuration. For example, it may need the person's consent and this client cannot ask for it, or the operator has not switched it on.`
      : `There is no API called "${shown}". Call finsour_list_apis for the names that can be used.`,
  )
}

function callApi(context: ToolFactoryContext): RegisteredTool {
  const def = metaDef(
    'finsour_call_api',
    'Call an API',
    'Calls one verification API by name with its input, exactly as finsour_describe_api shows it. The same checks apply as for a dedicated tool: consent is asked from the person, production spend is capped, and personal data in the result is redacted.',
    {
      type: 'object',
      properties: {
        api: {
          type: 'string',
          minLength: 1,
          maxLength: 120,
          description: 'The API name from finsour_list_apis, for example vehicle_rc.',
        },
        input: {
          type: 'object',
          description: "The API's input object, exactly as finsour_describe_api shows it.",
          additionalProperties: true,
        },
      },
      required: ['api', 'input'],
      additionalProperties: false,
    },
    !context.config.enabled.has('penny-drop'),
  )
  return {
    def,
    run: async (args, ctx) => {
      const name = typeof args.api === 'string' ? args.api : ''
      if (name.trim().length === 0)
        return badArgument('api is required: a name from finsour_list_apis.')
      if (!isRecord(args.input))
        return badArgument("input must be an object holding the API's input fields.")
      // A hidden API stays hidden here: dynamic mode must not be a way around a guard's `visible`.
      const found = findApi(context, ctx.canElicit, name)
      if (found.kind !== 'ok') return unavailable(name, found.kind)
      return runApiCall(found.def, found.op.id, args.input, withChain(ctx, context.chain))
    },
  }
}

/**
 * Always: list, balance, job, request, retry. With `--dynamic`: also describe and call. The server decides whether the
 * per-API tools join them.
 */
export function metaTools(context: ToolFactoryContext): RegisteredTool[] {
  const tools = [listApis(context), getBalance(), getJob(), getRequest(), retryRequest(context)]
  if (context.config.dynamic) tools.push(describeApi(context), callApi(context))
  return tools
}
