// Builds the MCP server: the SDK client, the guard chain, the tool list, and the two request handlers. It does not
// connect a transport; `cli.ts` does, and tests connect an in-memory pair.
//
// START-UP ORDER, and why it is this order:
//   1. Build the client (a malformed key fails here, as a `StartupRefused`).
//   2. `chain.onStart(config, client.environment)`. A live key without `--allow-production` is refused BEFORE any request
//      leaves the machine: the production guard needs only the key's prefix, which the client already knows.
//   3. `client.products.list()`. Which tools exist depends on what the key's organisation may call, so this is the first
//      network call. A failure is a `StartupRefused` with the error code and a hint, not a stack trace.
//
// TWO THINGS ABOUT THE MCP SDK 1.32.1 THAT SHAPE THE CODE
// - `Server.elicitInput` refuses a client that declared `elicitation: {}` with no `form` member, although the spec treats
//   an empty object as "form mode" and the SDK's own `Client` does too. Many clients still declare it that way, so for
//   that case the request is sent with `server.request`, which only needs the capability to be present.
// - A tool result carries the data twice on purpose: `structuredContent`, and the same JSON as a second text block. The
//   spec asks for the text copy for older clients, and several widely used clients show the model only `content`; without
//   it they would see "Found." and none of the outcome fields.
//
// WHAT THE HANDLERS NEVER DO: log or return the API key, the call's input, or unredacted data. An unexpected error is
// logged by class and code only (`describeErrorForLog`), and the model is told the call's outcome may be unknown.

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
  CallToolRequestSchema,
  ElicitResultSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListToolsRequestSchema,
  type ElicitRequestFormParams,
  type RequestId,
} from '@modelcontextprotocol/sdk/types.js'
import {
  Finsour,
  isFinsourError,
  type FinsourClientCore,
  type Logger,
  type ProductList,
} from '@finsour/sdk'
import {
  SERVER_NAME,
  SERVER_VERSION,
  StartupRefused,
  type CallContext,
  type ElicitRequest,
  type ElicitResult,
  type GuardChain,
  type RegisteredTool,
  type ServerConfig,
  type SessionState,
  type ToolFactoryContext,
  type ToolResult,
} from './contract'
import { createGuardChain } from './guards/chain'
import { PROMPTS, renderPrompt } from './prompts'
import { documentTools } from './tools/document-read'
import { apiTools } from './tools/api-tools'
import { describeErrorForLog, truncate, writeStderr } from './tools/format'
import { metaTools } from './tools/meta-tools'
import { formatError } from './tools/run-api-call'

/** A human may take minutes to answer a confirmation; the SDK's default request timeout is 60 seconds. */
const ELICIT_TIMEOUT_MS = 10 * 60 * 1000

export interface CreateServerOptions {
  readonly config: ServerConfig
  /** Tests pass a fake. Production code omits it and gets a `Finsour` built from the config. */
  readonly client?: FinsourClientCore
  /** Tests that need one guard at a time pass a stub chain. Production code omits it and gets every guard. */
  readonly chain?: GuardChain
}

const stderrLogger: Logger = {
  warn(message, fields) {
    writeStderr(`${message}${fields === undefined ? '' : ` ${JSON.stringify(fields)}`}`)
  },
}

const KEY_HINT_CODES: ReadonlySet<string> = new Set([
  'AUTH_KEY_MISSING',
  'AUTH_KEY_INVALID',
  'AUTH_KEY_REVOKED',
  'AUTH_KEY_EXPIRED',
  'MISSING_API_KEY',
  'MALFORMED_API_KEY',
])
const NETWORK_HINT_CODES: ReadonlySet<string> = new Set([
  'CONNECTION_FAILED',
  'CLIENT_TIMEOUT',
  'RESPONSE_UNREADABLE',
])

/** A start-up failure as a refusal that says what to check. The key is never part of the message. */
function startupFailure(err: unknown, what: string): StartupRefused {
  if (!isFinsourError(err)) {
    writeStderr(`${what} failed: ${describeErrorForLog(err)}`)
    return new StartupRefused(`${what} failed unexpectedly. The details are above.`)
  }
  const raw = err as unknown as Record<string, unknown>
  const code = typeof raw.code === 'string' ? raw.code : 'UNKNOWN'
  let hint = ''
  if (KEY_HINT_CODES.has(code)) {
    hint = ' Check FINSOUR_API_KEY: the key may be mistyped, revoked or expired.'
  } else if (NETWORK_HINT_CODES.has(code)) {
    hint = ' Check the network connection, and the API host (--base-url or FINSOUR_BASE_URL).'
  } else if (code === 'AUTH_IP_NOT_ALLOWED') {
    hint = ' This key only works from the IP addresses allowed for it in the FinSour console.'
  }
  return new StartupRefused(`${what} failed (${code}).${hint}`)
}

function buildClient(config: ServerConfig): FinsourClientCore {
  try {
    return new Finsour({
      apiKey: config.apiKey,
      ...(config.baseUrl === null ? {} : { baseUrl: config.baseUrl }),
      userAgentSuffix: `finsour-mcp/${SERVER_VERSION}`,
      logger: stderrLogger,
    })
  } catch (err) {
    throw startupFailure(err, 'Setting up the FinSour client')
  }
}

/** Only ACTIVE products, and only those whose price can be read: a tool whose price is unknown is left out (fail closed). */
function productMap(list: ProductList): ToolFactoryContext['products'] {
  const products = new Map<string, { priceMinor: number; billable: boolean }>()
  for (const product of list.products) {
    if (product.status !== 'ACTIVE') continue
    const priceMinor = Number(product.unitPriceMinor)
    if (!Number.isFinite(priceMinor) || priceMinor < 0) continue
    products.set(product.slug, { priceMinor, billable: product.billable })
  }
  return products
}

function instructions(config: ServerConfig): string {
  const lines = [
    'FinSour verification APIs: look up vehicles, businesses, identities and bank details, and read documents.',
    "- Consent. Some APIs need the person's consent. It is asked from the human, who is shown a confirmation; never assume it and never answer it for them. If an API you expect is not listed, this setup does not allow that kind of call.",
    "- Money. In production every call spends real money from the organisation's wallet, up to a cap for this session, and a costly call asks the human first. In the sandbox the money is test credit.",
    '- Privacy. Results are redacted: names, dates of birth, addresses and mobile numbers appear as "[redacted]". You get outcomes (found, statuses, matches, masked numbers). Do not try to work around this.',
    '- Uncertain outcomes. If a call ends in an "outcome uncertain" error, it may have gone through and its charge is held. Never call the API again with new arguments. Call finsour_retry_request with the idempotencyKey from the error: it re-sends the same request safely.',
    '- finsour_list_apis shows what is available and what it costs; finsour_get_balance shows the wallet.',
  ]
  if (config.dynamic) {
    lines.push(
      "- This server offers a small fixed set of tools: finsour_list_apis, then finsour_describe_api for an API's input, then finsour_call_api.",
    )
  }
  return lines.join('\n')
}

/** Declared `elicitation: {}` means form mode (spec, backwards compatibility); a URL-only client cannot be asked. */
function clientCanElicit(server: Server): boolean {
  const elicitation = server.getClientCapabilities()?.elicitation
  if (elicitation === undefined) return false
  return elicitation.form !== undefined || elicitation.url === undefined
}

async function sendElicitation(
  server: Server,
  request: ElicitRequest,
  signal: AbortSignal,
  relatedRequestId: RequestId,
): Promise<ElicitResult> {
  // No `mode`: it is optional for a form request, and a client that declared plain `elicitation: {}` predates the field.
  const params: ElicitRequestFormParams = {
    message: request.message,
    // The frozen `ElicitRequest` is a readonly view of the same wire shape.
    requestedSchema:
      request.requestedSchema as unknown as ElicitRequestFormParams['requestedSchema'],
  }
  // `relatedRequestId` sends the question on the tool call's own response stream. Without it, over Streamable HTTP
  // the question goes to the session's standalone GET stream, and a client that never opened one would leave the call
  // waiting the whole ELICIT_TIMEOUT_MS for an answer to a question it never received. Over stdio it changes nothing.
  const options = { signal, timeout: ELICIT_TIMEOUT_MS, relatedRequestId }
  const declared = server.getClientCapabilities()?.elicitation
  const result =
    declared?.form !== undefined
      ? await server.elicitInput(params, options)
      : await server.request({ method: 'elicitation/create', params }, ElicitResultSchema, options)
  return result.content === undefined
    ? { action: result.action }
    : { action: result.action, content: result.content }
}

function toCallToolResult(result: ToolResult): {
  content: { type: 'text'; text: string }[]
  structuredContent: Record<string, unknown>
  isError: boolean
} {
  return {
    content: [
      { type: 'text', text: result.text },
      { type: 'text', text: JSON.stringify(result.structuredContent) },
    ],
    structuredContent: result.structuredContent,
    isError: result.isError === true,
  }
}

function plainError(text: string, code: string): ToolResult {
  return { isError: true, text, structuredContent: { error: { code, message: text } } }
}

/** Anything a tool throws. A `FinsourError` is explained; everything else is a generic message, details on stderr. */
function failureResult(err: unknown, toolName: string): ToolResult {
  if (isFinsourError(err)) return formatError(err)
  writeStderr(`${toolName} failed unexpectedly: ${describeErrorForLog(err)}`)
  return plainError(
    'An unexpected error stopped this call. If it was an API call, it may or may not have been processed: do not repeat it blindly; check finsour_get_request or the FinSour console first. The details are in the server log.',
    'UNEXPECTED_ERROR',
  )
}

export async function createServer(
  options: CreateServerOptions,
): Promise<{ server: Server; tools: readonly RegisteredTool[] }> {
  const { config } = options
  const client = options.client ?? buildClient(config)
  const chain = options.chain ?? createGuardChain()

  chain.onStart(config, client.environment)

  let productList: ProductList
  try {
    productList = (await client.products.list()).data
  } catch (err) {
    throw startupFailure(err, 'Reading the list of APIs available to this key')
  }

  const factory: ToolFactoryContext = {
    config,
    environment: client.environment,
    chain,
    products: productMap(productList),
  }

  // `--dynamic` is the meta tools alone: the point is a short list. Document tools are per-API tools, so they go too.
  const tools: RegisteredTool[] = config.dynamic
    ? metaTools(factory)
    : [...apiTools(factory), ...documentTools(factory), ...metaTools(factory)]

  const byName = new Map<string, RegisteredTool>()
  for (const tool of tools) {
    if (byName.has(tool.def.name)) {
      // A bug in how the lanes' tools are named; better to stop here than to let one tool shadow another.
      throw new Error(`Two tools are named ${tool.def.name}.`)
    }
    byName.set(tool.def.name, tool)
  }

  const session: SessionState = { spentMinor: 0, recentCalls: new Map() }

  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {}, prompts: {} }, instructions: instructions(config) },
  )

  server.setRequestHandler(ListToolsRequestSchema, () => {
    // At list time, not at start: the client's capabilities are only known after it has initialised.
    const canElicit = clientCanElicit(server)
    return {
      tools: tools
        .filter((tool) => chain.visible(tool.def, config, canElicit))
        .map(({ def }) => ({
          name: def.name,
          title: def.title,
          description: def.description,
          // `type: 'object'` is what the protocol requires; the rest is the API's own schema, unchanged.
          inputSchema: { ...def.inputSchema, type: 'object' as const },
          annotations: { ...def.annotations },
        })),
    }
  })

  // Three ready-made requests (src/prompts). They only ask the assistant to use the tools above, which pass the guards.
  server.setRequestHandler(ListPromptsRequestSchema, () => ({
    prompts: PROMPTS.map((prompt) => ({
      name: prompt.name,
      title: prompt.title,
      description: prompt.description,
      arguments: prompt.arguments.map((argument) => ({ ...argument })),
    })),
  }))

  server.setRequestHandler(GetPromptRequestSchema, (request) =>
    renderPrompt(request.params.name, request.params.arguments, { dynamic: config.dynamic }),
  )

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const name = request.params.name
    const tool = byName.get(name)
    if (tool === undefined) {
      return toCallToolResult(plainError(`Unknown tool "${truncate(name, 80)}".`, 'UNKNOWN_TOOL'))
    }

    const canElicit = clientCanElicit(server)
    // A hidden tool is not callable by name either: `tools/list` is not the only door.
    if (!chain.visible(tool.def, config, canElicit)) {
      return toCallToolResult(
        plainError(
          `The tool "${truncate(name, 80)}" is not available in this configuration.`,
          'TOOL_NOT_AVAILABLE',
        ),
      )
    }

    const progressToken = extra._meta?.progressToken
    const context: CallContext = {
      client,
      config,
      environment: client.environment,
      session,
      canElicit,
      elicit: (elicitRequest) =>
        canElicit
          ? sendElicitation(server, elicitRequest, extra.signal, extra.requestId)
          : Promise.reject(new Error('The connected client does not support elicitation.')),
      progress: async (progress, total, message) => {
        if (progressToken === undefined) return
        try {
          await extra.sendNotification({
            method: 'notifications/progress',
            params: {
              progressToken,
              progress,
              ...(total === undefined ? {} : { total }),
              ...(message === undefined ? {} : { message }),
            },
          })
        } catch {
          // The client went away between the call and the notification; there is nobody to tell.
        }
      },
      signal: extra.signal,
    }

    try {
      const args = request.params.arguments ?? {}
      return toCallToolResult(await tool.run(args, context))
    } catch (err) {
      return toCallToolResult(failureResult(err, name))
    }
  })

  return { server, tools }
}
