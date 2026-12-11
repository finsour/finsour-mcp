// Shared test scaffolding for the server and tool suites: a FAKE `FinsourClientCore` (no network), a recording guard
// chain for tests that need one guard at a time, and an in-memory MCP client wired to a real `createServer`.
//
// This file has no tests of its own; vitest only collects `*.test.ts`.

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
  operations,
  type Balance,
  type BillingMeta,
  type Environment,
  type FinsourClientCore,
  type FinsourReadResponse,
  type FinsourResponse,
  type JobStatus,
  type OperationMeta,
  type Product,
  type RequestOptions,
} from '@finsour/sdk'
import {
  CONFIG_DEFAULTS,
  type GuardChain,
  type GuardDecision,
  type RegisteredTool,
  type ServerConfig,
  type ToolCall,
} from '../../src/contract'
import { createServer } from '../../src/server'

// Made-up keys: the right prefix and shape, nothing that could ever authenticate.
export const SANDBOX_KEY = `fs_test_${'a'.repeat(18)}_${'b'.repeat(43)}`
export const LIVE_KEY = `fs_live_${'a'.repeat(18)}_${'b'.repeat(43)}`

export function makeConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    apiKey: SANDBOX_KEY,
    baseUrl: null,
    allowProduction: false,
    maxSpendMinor: CONFIG_DEFAULTS.maxSpendMinor,
    confirmAboveMinor: CONFIG_DEFAULTS.confirmAboveMinor,
    operatorAttestsConsent: false,
    operatorConsentPurpose: CONFIG_DEFAULTS.operatorConsentPurpose,
    enabled: new Set(),
    filesRoot: null,
    toolsets: null,
    dynamic: false,
    ...overrides,
  }
}

export function opById(id: string): OperationMeta {
  const op = operations.find((candidate) => candidate.id === id)
  if (op === undefined) throw new Error(`the SDK's operation table has no ${id}`)
  return op
}

// What a vehicle lookup returns, with the personal values a model must never see.
export const SECRET_NAME = 'ASHA VERMA'
export const SECRET_ADDRESS = '12 PALM ROAD PUNE'
export const RC_DATA = {
  found: true,
  registrationNumber: 'MH12AB1234',
  registration: { status: 'ACTIVE' },
  owner: {
    name: SECRET_NAME,
    serialNumber: 1,
    ownershipType: 'INDIVIDUAL',
    presentAddress: SECRET_ADDRESS,
    permanentAddress: SECRET_ADDRESS,
  },
  source: { fetchedAt: '2026-10-13T08:00:00Z' },
}
/** The value in the tests' call input that must never come back out in an error or a log line. */
export const INPUT_VALUE = 'KA01ZZ9876'
export const RC_INPUT = { registrationNumber: INPUT_VALUE }

export const DEFAULT_BILLING: BillingMeta = {
  chargedMinor: '1250',
  currency: 'INR',
  priceVersion: 1,
  billable: true,
}

export function readResponse<T>(data: T): FinsourReadResponse<T> {
  return {
    data,
    requestId: 'req_01READ',
    clientRequestId: 'client_01READ',
    latencyMs: 3,
    status: 200,
    rateLimit: null,
  }
}

export function okResponse(
  operationId: string,
  data: unknown,
  options: {
    environment?: Environment
    /** `null` leaves `meta.billing` out. */
    billing?: BillingMeta | null
    replayed?: boolean
    /** The spend guard counts a charge once per key, so a fake that answers a call echoes the key it was sent. */
    idempotencyKey?: string | undefined
  } = {},
): FinsourResponse<unknown> {
  const billing = options.billing === undefined ? DEFAULT_BILLING : options.billing
  return {
    data,
    requestId: 'req_01CALL',
    clientRequestId: 'client_01CALL',
    latencyMs: 12,
    status: 200,
    rateLimit: null,
    replayed: options.replayed ?? false,
    idempotencyKey: options.idempotencyKey ?? 'echoed-by-the-fake-client',
    meta: {
      productSlug: opById(operationId).slug,
      environment: options.environment ?? 'sandbox',
      apiVersion: '2026-11-01',
      idempotentReplay: false,
      ...(billing === null ? {} : { billing }),
    },
  }
}

export function productFor(slug: string, overrides: Partial<Product> = {}): Product {
  return {
    slug,
    status: 'ACTIVE',
    executionKind: 'SYNC',
    billable: true,
    unitPriceMinor: '1250',
    currency: 'INR',
    ...overrides,
  }
}

/** Every operation's product, plus a stub the SDK has no operation for, so "no product, no tool" is tested both ways. */
export function allProducts(): Product[] {
  return [...operations.map((op) => productFor(op.slug)), productFor('legal/some-stub')]
}

export interface CallRecord {
  readonly operationId: string
  readonly input: unknown
  readonly options: RequestOptions | undefined
}

export interface FakeClient extends FinsourClientCore {
  readonly calls: CallRecord[]
  readonly state: { productsListed: number }
}

export interface FakeClientOptions {
  readonly environment?: Environment
  readonly products?: readonly Product[]
  readonly productsError?: Error
  readonly onCall?: (
    operationId: string,
    input: unknown,
    options: RequestOptions | undefined,
  ) => Promise<FinsourResponse<unknown>>
  readonly balance?: Balance
  readonly onRequestGet?: (requestId: string) => Promise<FinsourReadResponse<unknown>>
  readonly onJobGet?: (jobId: string) => Promise<FinsourReadResponse<JobStatus>>
}

export function makeClient(options: FakeClientOptions = {}): FakeClient {
  const environment: Environment = options.environment ?? 'sandbox'
  const calls: CallRecord[] = []
  const state = { productsListed: 0 }
  const onCall =
    options.onCall ??
    ((operationId: string, _input: unknown, requestOptions: RequestOptions | undefined) =>
      Promise.resolve(
        okResponse(operationId, RC_DATA, {
          environment,
          idempotencyKey: requestOptions?.idempotencyKey,
        }),
      ))

  return {
    environment,
    apiVersion: '2026-09-01',
    calls,
    state,
    call: (async (operationId: string, input: unknown, requestOptions?: RequestOptions) => {
      calls.push({ operationId, input, options: requestOptions })
      return onCall(operationId, input, requestOptions)
    }) as FinsourClientCore['call'],
    products: {
      list: async () => {
        state.productsListed += 1
        if (options.productsError !== undefined) throw options.productsError
        return readResponse({ environment, products: options.products ?? allProducts() })
      },
    },
    account: {
      balance: async () =>
        readResponse(
          options.balance ?? {
            environment,
            currency: 'INR',
            availableMinor: '250000',
            reservedMinor: '1250',
          },
        ),
    },
    requests: {
      get: (async (requestId: string) =>
        options.onRequestGet === undefined
          ? readResponse({})
          : options.onRequestGet(requestId)) as FinsourClientCore['requests']['get'],
    },
    jobs: {
      get: async (jobId: string) =>
        options.onJobGet === undefined
          ? readResponse<JobStatus>({
              jobId,
              status: 'queued',
              documentType: null,
              confidence: null,
              fields: {},
              fieldsToReview: [],
            })
          : options.onJobGet(jobId),
    },
    documents: {
      upload: async () => {
        throw new Error('the fake client does not upload documents')
      },
    },
    composite: {
      start: async () => {
        throw new Error('the fake client does not start composites')
      },
      runs: {
        get: async () => {
          throw new Error('the fake client does not read composite runs')
        },
        submitOtp: async () => {
          throw new Error('the fake client does not take one-time codes')
        },
        cancel: async () => {
          throw new Error('the fake client does not cancel composite runs')
        },
      },
    },
  }
}

// ---------------------------------------------------------------------------------------------------------------
// A guard chain that records and can be told what to do
// ---------------------------------------------------------------------------------------------------------------

export interface RecordingChain extends GuardChain {
  readonly befores: ToolCall[]
  readonly afters: ToolCall[]
}

async function allow(): Promise<GuardDecision> {
  return { kind: 'allow' }
}

export function recordingChain(
  behaviour: {
    visible?: GuardChain['visible']
    before?: GuardChain['before']
    after?: GuardChain['after']
  } = {},
): RecordingChain {
  const befores: ToolCall[] = []
  const afters: ToolCall[] = []
  return {
    befores,
    afters,
    onStart: () => undefined,
    visible: behaviour.visible ?? (() => true),
    before: async (call, context) => {
      befores.push(call)
      return (behaviour.before ?? allow)(call, context)
    },
    after: (call, response, context) => {
      afters.push(call)
      return behaviour.after === undefined
        ? response.data
        : behaviour.after(call, response, context)
    },
  }
}

// ---------------------------------------------------------------------------------------------------------------
// An in-memory MCP client in front of a real `createServer`
// ---------------------------------------------------------------------------------------------------------------

export type ElicitAnswer =
  | { readonly action: 'accept'; readonly content: Record<string, string | number | boolean> }
  | { readonly action: 'decline' }
  | { readonly action: 'cancel' }

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** Answers any confirmation form "yes", whatever fields the guard asked for, so these tests do not depend on them. */
export function acceptEverything(params: unknown): ElicitAnswer {
  const schema = isObject(params) && isObject(params.requestedSchema) ? params.requestedSchema : {}
  const properties = isObject(schema.properties) ? schema.properties : {}
  const content: Record<string, string | number | boolean> = {}
  for (const [name, spec] of Object.entries(properties)) {
    if (!isObject(spec)) continue
    if (Array.isArray(spec.enum) && typeof spec.enum[0] === 'string') content[name] = spec.enum[0]
    else if (spec.type === 'boolean') content[name] = true
    else if (spec.type === 'number')
      content[name] = typeof spec.default === 'number' ? spec.default : 1
    else content[name] = typeof spec.default === 'string' ? spec.default : 'verification'
  }
  return { action: 'accept', content }
}

export interface StartOptions {
  readonly config?: Partial<ServerConfig>
  readonly client?: FakeClient
  readonly chain?: GuardChain
  /**
   * Gives the MCP client the `elicitation` capability. `capability` picks how it is declared: `{}` (what many clients
   * send) or `{ form: {} }`. `answer` is called for each form the server sends.
   */
  readonly elicitation?: {
    readonly capability?: 'empty' | 'form'
    readonly answer?: (params: unknown) => ElicitAnswer
  }
}

export interface Running {
  readonly mcp: Client
  readonly server: Server
  readonly tools: readonly RegisteredTool[]
  readonly client: FakeClient
  /** The `params` of every elicitation the server sent. */
  readonly asked: unknown[]
}

const openServers: Running[] = []

export async function startServer(options: StartOptions = {}): Promise<Running> {
  const client = options.client ?? makeClient()
  const { server, tools } = await createServer({
    config: makeConfig(options.config),
    client,
    ...(options.chain === undefined ? {} : { chain: options.chain }),
  })

  const asked: unknown[] = []
  const elicitation = options.elicitation
  const mcp = new Client(
    { name: 'test-client', version: '0.0.0' },
    {
      capabilities:
        elicitation === undefined
          ? {}
          : { elicitation: elicitation.capability === 'form' ? { form: {} } : {} },
    },
  )
  if (elicitation !== undefined) {
    const answer = elicitation.answer ?? acceptEverything
    mcp.setRequestHandler(ElicitRequestSchema, async (request) => {
      asked.push(request.params)
      return answer(request.params)
    })
  }

  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(serverSide), mcp.connect(clientSide)])

  const instance: Running = { mcp, server, tools, client, asked }
  openServers.push(instance)
  return instance
}

export async function stopAll(): Promise<void> {
  const open = openServers.splice(0, openServers.length)
  await Promise.all(open.map((instance) => instance.mcp.close()))
}

export interface ToolOutput {
  readonly text: string
  /** The second content block: the structured content, serialised. */
  readonly json: string | undefined
  readonly structured: Record<string, unknown>
  readonly isError: boolean
}

export async function callTool(
  running: Running,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolOutput> {
  const raw = (await running.mcp.callTool({ name, arguments: args })) as unknown as {
    content: { type: string; text?: string }[]
    structuredContent?: Record<string, unknown>
    isError?: boolean
  }
  return {
    text: raw.content[0]?.text ?? '',
    json: raw.content[1]?.text,
    structured: raw.structuredContent ?? {},
    isError: raw.isError === true,
  }
}

export async function listNames(running: Running): Promise<string[]> {
  const { tools } = await running.mcp.listTools()
  return tools.map((tool) => tool.name)
}
