// Shared fakes for the guard and document tests. Fake data only: nothing here resembles a real identifier or person.
//
// `simulateApiCall` stands in for B4's `runApiCall` (chain.before -> client.call -> chain.after) so a test can prove the
// other half of a refusal: that the fake client's `call` was never invoked.

import { vi } from 'vitest'
import type {
  BillingMeta,
  Environment,
  FinsourClientCore,
  FinsourResponse,
  JobHandle,
  RequestOptions,
} from '@finsour/sdk'
import {
  CONFIG_DEFAULTS,
  type CallContext,
  type ElicitRequest,
  type ElicitResult,
  type EnableableFeature,
  type GuardChain,
  type ServerConfig,
  type SessionState,
  type ToolCall,
  type ToolDef,
} from '../../src/contract'

export function makeConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    apiKey: 'fs_test_000000000000',
    baseUrl: null,
    allowProduction: false,
    maxSpendMinor: CONFIG_DEFAULTS.maxSpendMinor,
    confirmAboveMinor: CONFIG_DEFAULTS.confirmAboveMinor,
    operatorAttestsConsent: false,
    operatorConsentPurpose: CONFIG_DEFAULTS.operatorConsentPurpose,
    enabled: new Set<EnableableFeature>(),
    filesRoot: null,
    toolsets: null,
    dynamic: false,
    ...overrides,
  }
}

export function makeTool(overrides: Partial<ToolDef> = {}): ToolDef {
  return {
    name: 'vehicle_rc',
    title: 'Vehicle RC',
    description: 'Looks up a vehicle registration.',
    inputSchema: { type: 'object' },
    annotations: { readOnlyHint: true, openWorldHint: true },
    kind: 'lookup',
    operationId: 'vehicle.rc',
    family: 'vehicle',
    consentRequired: false,
    priceMinor: 500,
    billable: true,
    ...overrides,
  }
}

/** A consent-bound lookup (the PAN API is one of the twelve). */
export function makeConsentTool(overrides: Partial<ToolDef> = {}): ToolDef {
  return makeTool({
    name: 'identity_pan',
    title: 'PAN verification',
    operationId: 'identity.pan',
    family: 'identity',
    consentRequired: true,
    ...overrides,
  })
}

export function makePennyDropTool(): ToolDef {
  return makeTool({
    name: 'banking_bank_account_penny_drop',
    title: 'Bank account penny drop',
    operationId: 'banking.bankAccountPennyDrop',
    family: 'banking',
    annotations: { readOnlyHint: false, openWorldHint: true },
  })
}

export function makeCall(tool: ToolDef = makeTool(), input: unknown = {}): ToolCall {
  return { tool, operationId: tool.operationId ?? 'vehicle.rc', input }
}

let sequence = 0

export function makeBilling(
  chargedMinor: string,
  overrides: Partial<BillingMeta> = {},
): BillingMeta {
  return { chargedMinor, currency: 'INR', priceVersion: 1, billable: true, ...overrides }
}

export function makeResponse<T>(
  data: T,
  billing?: BillingMeta,
  extra: { replayed?: boolean; idempotencyKey?: string } = {},
): FinsourResponse<T> {
  sequence += 1
  return {
    requestId: 'req_01FAKE',
    clientRequestId: 'client_fake_01',
    latencyMs: 5,
    status: 200,
    rateLimit: null,
    data,
    meta: {
      productSlug: 'vehicle/rc',
      environment: 'production',
      apiVersion: '2026-09-01',
      idempotentReplay: false,
      ...(billing === undefined ? {} : { billing }),
    },
    replayed: extra.replayed ?? false,
    idempotencyKey: extra.idempotencyKey ?? `key-${sequence}-fake`,
  }
}

function unused(): never {
  throw new Error('a guard must not call this')
}

/** A client whose `call` and `documents.upload` are spies; the rest throws if a guard ever reaches for it. */
export function makeClient(environment: Environment = 'sandbox') {
  const call = vi.fn(async (_operationId: string, _input: unknown, _options?: RequestOptions) =>
    makeResponse({ found: true }),
  )
  const upload = vi.fn(async (..._args: unknown[]): Promise<JobHandle> => {
    throw new Error('upload was not stubbed')
  })
  const client = {
    environment,
    apiVersion: '2026-09-01',
    call,
    products: { list: unused },
    account: { balance: unused },
    requests: { get: unused },
    jobs: { get: unused },
    documents: { upload },
  } as unknown as FinsourClientCore
  return { client, call, upload }
}

export interface ContextOptions {
  readonly environment?: Environment
  readonly canElicit?: boolean
  readonly config?: Partial<ServerConfig>
  readonly spentMinor?: number
  /** What `elicit` answers. An `Error` makes it reject. Absent: the human cancels. */
  readonly answer?: ElicitResult | Error
}

export function makeContext(options: ContextOptions = {}) {
  const environment = options.environment ?? 'sandbox'
  const canElicit = options.canElicit ?? false
  const config = makeConfig(options.config)
  const session: SessionState = { spentMinor: options.spentMinor ?? 0, recentCalls: new Map() }
  const { client, call, upload } = makeClient(environment)
  const elicit = vi.fn(async (_request: ElicitRequest): Promise<ElicitResult> => {
    if (!canElicit) throw new Error('This client cannot ask questions.')
    const answer = options.answer
    if (answer === undefined) return { action: 'cancel' }
    if (answer instanceof Error) throw answer
    return answer
  })
  const progress = vi.fn(
    async (_progress: number, _total?: number, _message?: string): Promise<void> => undefined,
  )
  const context: CallContext = {
    client,
    config,
    environment,
    session,
    canElicit,
    elicit,
    progress,
    signal: new AbortController().signal,
  }
  return { context, client, call, upload, elicit, progress, session, config }
}

/** What B4's `runApiCall` does with the chain: ask the guards, call the client only if they allow, then redact. */
export async function simulateApiCall(
  chain: GuardChain,
  tool: ToolDef,
  input: unknown,
  parts: { context: CallContext; client: FinsourClientCore },
) {
  const call = makeCall(tool, input)
  const decision = await chain.before(call, parts.context)
  if (decision.kind === 'refuse') return { refused: true as const, reason: decision.reason }
  const options: RequestOptions =
    decision.consent === undefined ? {} : { consent: decision.consent }
  const response = await parts.client.call(call.operationId, input, options)
  return { refused: false as const, data: chain.after(call, response, parts.context), decision }
}
