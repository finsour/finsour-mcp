// One tool per lookup the key's organisation can call, built from the SDK's operation table and `/v1/products`.
//
// WHICH OPERATIONS BECOME TOOLS. `mode === 'sync'` only, less `MCP_EXCLUDED_OPERATIONS` below: the DigiLocker flows are
// session steps, the document APIs are uploads that return a job (B5's `document-read.ts`) and the composites are runs
// that can wait for a person's code (decision M9); v1 exposes none of them as a lookup. `internal.pinLookup` is never
// exposed. A product the organisation cannot call (absent from `/v1/products`, or not
// ACTIVE) gets no tool, so the model is never offered something that would only answer 403.
//
// THE SCHEMA IS THE API'S, EXACTLY. `inputSchema` is the operation's `input` schema untouched. It never contains
// `options`, so the model has nowhere to write a consent record (decision M3); consent comes from the consent guard.
//
// Shared with the meta tools: `finsour_list_apis`, `finsour_describe_api`, `finsour_call_api` and
// `finsour_retry_request` need the same ToolDef an API tool has (the guards read price, consent and the operation from
// it), so the builders are exported rather than re-derived there.

import { EXCLUDED_OPERATIONS, operations, type OperationMeta } from '@finsour/sdk'
import {
  toolNameFor,
  type RegisteredTool,
  type ToolDef,
  type ToolFactoryContext,
} from '../contract'
import { priceText } from './format'
import { runApiCall, withChain } from './run-api-call'

/**
 * Operations this server never turns into tools, on top of the SDK's own `EXCLUDED_OPERATIONS` (decision M8). Every one
 * is a `sync` operation in the SDK's table, so without this list it would become a tool.
 *
 * - DigiLocker consent links (v1 does not expose DigiLocker): the link and read APIs for PAN and driving licence.
 * - A person's one-time code or a signature would pass through the model: the email code pair, and Aadhaar eSign
 *   with its status (which also sends a document to be signed and returns the signed one).
 * - Not in the public documentation, and the input is a person's mobile number: `vehicle.ownerMobile` and
 *   `vehicle.rcByMobile`. The SDK keeps them; this server matches the docs.
 * - Images the model would have to hold as base64: face match, ID-card fields, face crop, cheque image. The document
 *   tools read the same cards and cheques from the files folder instead, and the answer never carries a photo.
 */
export const MCP_EXCLUDED_OPERATIONS: readonly string[] = [
  'identity.panBasicLink',
  'identity.panBasic',
  'identity.dlDigilockerLink',
  'identity.dlDigilocker',
  'identity.emailStart',
  'identity.emailVerifyOtp',
  'legal.aadhaarEsign',
  'legal.aadhaarEsignStatus',
  'identity.faceMatch',
  'identity.idCardFields',
  'identity.faceCrop',
  'banking.cheque',
  'vehicle.ownerMobile',
  'vehicle.rcByMobile',
]

/** Defence in depth: whatever the table says, nothing DigiLocker-shaped is ever a tool. */
function isDigilockerId(id: string): boolean {
  return /digilocker/i.test(id)
}

/** The one API that writes: it deposits ₹1 in someone's account. Everything else only reads. */
const PENNY_DROP_ID = 'banking.bankAccountPennyDrop'

/** Operations that could be tools: `sync`, entitled, active, in the requested toolsets, and never an excluded one. */
export function eligibleOperations(context: ToolFactoryContext): OperationMeta[] {
  const excluded = new Set<string>([...EXCLUDED_OPERATIONS, ...MCP_EXCLUDED_OPERATIONS])
  return operations.filter(
    (op) =>
      op.mode === 'sync' &&
      !excluded.has(op.id) &&
      !isDigilockerId(op.id) &&
      context.products.has(op.slug) &&
      (context.config.toolsets === null || context.config.toolsets.has(op.family)),
  )
}

/** The tool definition for one operation, or `null` when the key's organisation has no active product for it. */
export function apiToolDef(op: OperationMeta, context: ToolFactoryContext): ToolDef | null {
  const product = context.products.get(op.slug)
  if (product === undefined) return null

  const parts = [
    op.description.trim(),
    `Price: ${priceText(product.priceMinor, product.billable, context.environment)}.`,
  ]
  if (op.consentRequired) {
    parts.push(
      context.config.operatorAttestsConsent
        ? "The operator who started this server attests that the person's consent has been obtained for these calls."
        : "Before it runs you will be asked to confirm the person's consent.",
    )
  }

  const writes = op.id === PENNY_DROP_ID
  return {
    name: toolNameFor(op.id),
    title: op.summary,
    description: parts.join('\n\n'),
    // Untouched, on purpose: see the header.
    inputSchema: op.inputSchema,
    annotations: writes
      ? { readOnlyHint: false, openWorldHint: true, destructiveHint: false }
      : { readOnlyHint: true, openWorldHint: true },
    kind: 'lookup',
    operationId: op.id,
    family: op.family,
    consentRequired: op.consentRequired,
    priceMinor: product.priceMinor,
    billable: product.billable,
  }
}

export function apiTools(context: ToolFactoryContext): RegisteredTool[] {
  const tools: RegisteredTool[] = []
  for (const op of eligibleOperations(context)) {
    const def = apiToolDef(op, context)
    if (def === null) continue
    tools.push({
      def,
      run: (args, callContext) =>
        runApiCall(def, op.id, args, withChain(callContext, context.chain)),
    })
  }
  return tools
}

export interface VisibleApi {
  readonly op: OperationMeta
  readonly def: ToolDef
}

/**
 * The APIs the guards would list right now. `canElicit` is the client's capability at the time of asking, so this is the
 * same set `tools/list` shows in per-API mode, and the set `finsour_call_api` accepts in dynamic mode.
 */
export function visibleApis(context: ToolFactoryContext, canElicit: boolean): VisibleApi[] {
  const found: VisibleApi[] = []
  for (const op of eligibleOperations(context)) {
    const def = apiToolDef(op, context)
    if (def !== null && context.chain.visible(def, context.config, canElicit)) {
      found.push({ op, def })
    }
  }
  return found
}

export type ApiLookup =
  | { readonly kind: 'ok'; readonly op: OperationMeta; readonly def: ToolDef }
  | { readonly kind: 'hidden' }
  | { readonly kind: 'unknown' }

/**
 * Finds an API by tool name (`vehicle_rc`), slug (`vehicle/rc`) or operation id (`vehicle.rc`). `hidden` means it exists
 * for this key but a guard keeps it out of the list right now, so `finsour_call_api` must not reach it either.
 */
export function findApi(context: ToolFactoryContext, canElicit: boolean, name: string): ApiLookup {
  const wanted = name.trim()
  for (const op of eligibleOperations(context)) {
    const def = apiToolDef(op, context)
    if (def === null) continue
    if (def.name !== wanted && op.slug !== wanted && op.id !== wanted) continue
    return context.chain.visible(def, context.config, canElicit)
      ? { kind: 'ok', op, def }
      : { kind: 'hidden' }
  }
  return { kind: 'unknown' }
}

/** For `finsour_retry_request`: the definition of an operation already called, without asking whether it is listed. */
export function apiToolDefById(
  context: ToolFactoryContext,
  operationId: string,
): { readonly op: OperationMeta; readonly def: ToolDef } | null {
  const op = eligibleOperations(context).find((candidate) => candidate.id === operationId)
  if (op === undefined) return null
  const def = apiToolDef(op, context)
  return def === null ? null : { op, def }
}
