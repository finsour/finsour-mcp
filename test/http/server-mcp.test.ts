// Remote mode with a REAL MCP client: the SDK's `Client` over `StreamableHTTPClientTransport`, carrying the key in a
// header, against the HTTP server, the real `createServer` and the real guard chain, with only the platform client faked.
// This is the proof that what stdio mode guarantees (redaction, consent from a human, the spend cap) survives the move
// to a hosted server, and that the server's own logs stay clean while it does.

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { toolNameFor } from '../../src/contract'
import { redactData } from '../../src/guards/redact'
import { hashKey, keyRefOf } from '../../src/http/auth'
import {
  INPUT_VALUE,
  SECRET_ADDRESS,
  SECRET_NAME,
  acceptEverything,
  type ElicitAnswer,
} from '../tools/harness'
import {
  INITIALIZE,
  LIVE_KEY,
  OTHER_KEY,
  OTHER_LIVE_KEY,
  RC_DATA,
  RC_INPUT,
  SANDBOX_KEY,
  captureStderr,
  rpc,
  startTestServer,
  stopAllHttp,
  type StderrCapture,
  type TestServer,
} from './harness'

let stderr: StderrCapture
const connected: Client[] = []

beforeEach(() => {
  stderr = captureStderr()
})
afterEach(async () => {
  await Promise.all(connected.splice(0, connected.length).map((client) => client.close()))
  await stopAllHttp()
  stderr.restore()
})

const PAN = toolNameFor('identity.pan')
const PENNY = toolNameFor('banking.bankAccountPennyDrop')

async function connect(
  server: TestServer,
  key: string,
  options: { readonly elicit?: (params: unknown) => ElicitAnswer } = {},
): Promise<{ mcp: Client; transport: StreamableHTTPClientTransport }> {
  const transport = new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: { Authorization: `Bearer ${key}` } },
  })
  const mcp = new Client(
    { name: 'http-test-client', version: '0.0.0' },
    { capabilities: options.elicit === undefined ? {} : { elicitation: {} } },
  )
  const answer = options.elicit
  if (answer !== undefined) {
    mcp.setRequestHandler(ElicitRequestSchema, async (request) => answer(request.params))
  }
  // The SDK's client transport class does not satisfy its own `Transport` interface under exactOptionalPropertyTypes
  // (`sessionId`), so the call site casts. No behaviour change.
  await mcp.connect(transport as unknown as Transport)
  connected.push(mcp)
  return { mcp, transport }
}

interface ToolOutput {
  readonly text: string
  /** The second content block: the structured content, serialised. */
  readonly json: string | undefined
  readonly structured: Record<string, unknown>
  readonly isError: boolean
}

async function callTool(
  mcp: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolOutput> {
  const raw = (await mcp.callTool({ name, arguments: args })) as unknown as {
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

async function toolNames(mcp: Client): Promise<string[]> {
  const { tools } = await mcp.listTools()
  return tools.map((tool) => tool.name)
}

describe('a session over Streamable HTTP', () => {
  it('initializes, lists tools and calls one through the real guard chain, and the model sees no personal data', async () => {
    const server = await startTestServer()
    const { mcp, transport } = await connect(server, SANDBOX_KEY)

    expect(transport.sessionId).toBeDefined()
    expect(await toolNames(mcp)).toContain('vehicle_rc')

    const result = await callTool(mcp, 'vehicle_rc', RC_INPUT)

    expect(result.isError).toBe(false)
    expect(server.created).toHaveLength(1)
    const client = server.created[0]?.client
    expect(client?.calls).toHaveLength(1)
    expect(client?.calls[0]?.operationId).toBe('vehicle.rc')
    expect(client?.calls[0]?.options).not.toHaveProperty('consent')

    // What the model sees is exactly what the redact guard makes of the API's answer.
    expect(result.structured.data).toEqual(redactData('vehicle.rc', RC_DATA))
    const seen = JSON.stringify(result.structured) + (result.json ?? '')
    expect(seen).toContain('"found":true')
    expect(seen).toContain('MH12AB1234')
    expect(seen).toContain('[redacted]')
    expect(seen).not.toContain(SECRET_NAME)
    expect(seen).not.toContain(SECRET_ADDRESS)
    expect(result.text).toBe('Found. Charged ₹12.50 of sandbox test credit.')
  })

  it('refuses a real client whose key is malformed, rather than opening a session', async () => {
    const server = await startTestServer()
    await expect(connect(server, 'not-a-finsour-key')).rejects.toThrow()
    expect(server.created).toHaveLength(0)
  })

  it('applies the operator’s tool settings to every session', async () => {
    const server = await startTestServer({ config: { dynamic: true } })
    const { mcp } = await connect(server, SANDBOX_KEY)

    const names = await toolNames(mcp)

    expect(names).toContain('finsour_call_api')
    expect(names).not.toContain('vehicle_rc')
  })
})

describe('consent in remote mode', () => {
  // RED-PROOF: set `operatorAttestsConsent: true` in `sessionConfigFor` (src/http/server.ts) and the first case fails
  // by name: a hosted operator would be vouching for the consent of people it has never met.
  it('hides consent-bound tools and penny drop from a client that cannot ask, and refuses them by name', async () => {
    const server = await startTestServer()
    const { mcp } = await connect(server, SANDBOX_KEY)

    const names = await toolNames(mcp)
    expect(names).toContain('vehicle_rc')
    expect(names).not.toContain(PAN)
    expect(names).not.toContain(PENNY)

    const byName = await callTool(mcp, PAN, { pan: INPUT_VALUE })
    expect(byName.isError).toBe(true)
    expect(server.created[0]?.client.calls).toHaveLength(0)
  })

  it('never offers file reading: a hosted server has no customer files', async () => {
    const server = await startTestServer()
    const { mcp } = await connect(server, SANDBOX_KEY, { elicit: acceptEverything })
    const names = await toolNames(mcp)
    expect(names.filter((name) => name.startsWith('documents_'))).toEqual([])
  })

  it('offers a consent-bound tool to a client that can be asked, asks the person over the HTTP stream, and sends the consent they gave', async () => {
    const server = await startTestServer()
    const asked: unknown[] = []
    const { mcp } = await connect(server, SANDBOX_KEY, {
      elicit: (params) => {
        asked.push(params)
        return acceptEverything(params)
      },
    })

    // NOTE: `sendElicitation` (src/server.ts) sends the question without a related request id, so over HTTP it rides the
    // session's standalone GET stream, which the client opens just after it initialises; the round trip below gives it
    // time to be there. A client that declares elicitation but never opens that stream would not receive the question.
    expect(await toolNames(mcp)).toContain(PAN)
    const result = await callTool(mcp, PAN, { pan: INPUT_VALUE })

    expect(result.isError).toBe(false)
    expect(asked).toHaveLength(1)
    const calls = server.created[0]?.client.calls
    expect(calls?.[0]?.options?.consent).toMatchObject({ obtained: true, purpose: 'verification' })
    // The model's input went through untouched and carried no consent of its own.
    expect(calls?.[0]?.input).toEqual({ pan: INPUT_VALUE })
  })

  it('sends nothing when the person declines', async () => {
    const server = await startTestServer()
    const { mcp } = await connect(server, SANDBOX_KEY, {
      elicit: () => ({ action: 'decline' }),
    })
    // A round trip first: the question travels on the session's standalone GET stream (see the note on the previous
    // case), which the client opens just after it initialises.
    await toolNames(mcp)

    const result = await callTool(mcp, PAN, { pan: INPUT_VALUE })

    expect(result.isError).toBe(true)
    expect(result.text).toContain('Consent was not confirmed')
    expect(server.created[0]?.client.calls).toHaveLength(0)
  })
})

describe('spend in remote mode', () => {
  it('holds every session under the operator’s cap, and counts each session’s spend on its own', async () => {
    // ₹12.50 a call under a ₹20 cap, and no confirmation line in the way.
    const server = await startTestServer({
      config: { allowProduction: true, maxSpendMinor: 2_000, confirmAboveMinor: 5_000 },
    })
    const first = await connect(server, LIVE_KEY)
    const second = await connect(server, OTHER_LIVE_KEY)

    const firstCall = await callTool(first.mcp, 'vehicle_rc', RC_INPUT)
    expect(firstCall.isError).toBe(false)
    expect(firstCall.text).toBe('Found. Charged ₹12.50.')

    const secondCall = await callTool(first.mcp, 'vehicle_rc', RC_INPUT)
    expect(secondCall.isError).toBe(true)
    expect(secondCall.text).toContain('spending cap')

    // The other key's session has spent nothing, whatever the first one did.
    const otherSession = await callTool(second.mcp, 'vehicle_rc', RC_INPUT)
    expect(otherSession.isError).toBe(false)

    expect(server.created[0]?.client.calls).toHaveLength(1)
    expect(server.created[1]?.client.calls).toHaveLength(1)
  })
})

describe('what the server logs', () => {
  // RED-PROOF: log the Authorization header, a tool's input or a result anywhere in src/http and this fails by name.
  it('records sessions and refusals by key reference, and never the key, a header, an input or a result', async () => {
    const server = await startTestServer()
    const { mcp } = await connect(server, SANDBOX_KEY)
    await callTool(mcp, 'vehicle_rc', RC_INPUT)
    // A few refusals, so their lines are in the log too.
    await rpc(server.url, INITIALIZE, { key: LIVE_KEY })
    await rpc(server.url, INITIALIZE, { key: 'sk_live_not_a_finsour_key_0123456789' })
    await rpc(server.url, INITIALIZE, {
      key: OTHER_KEY,
      headers: { Origin: 'https://evil.example' },
    })

    const text = stderr.text()
    for (const secret of [
      SANDBOX_KEY,
      LIVE_KEY,
      OTHER_KEY,
      'sk_live_not_a_finsour_key',
      'Bearer',
      'Authorization',
      INPUT_VALUE,
      'MH12AB1234',
      SECRET_NAME,
      SECRET_ADDRESS,
    ]) {
      expect(text).not.toContain(secret)
    }

    const lines = text.split('\n').filter((line) => line.length > 0)
    expect(lines.length).toBeGreaterThan(0)
    for (const line of lines) {
      const parsed = JSON.parse(line) as Record<string, unknown>
      expect(typeof parsed.event).toBe('string')
      expect(typeof parsed.ts).toBe('string')
    }

    const opened = stderr.events().find((event) => event.event === 'session.opened')
    expect(opened?.keyRef).toBe(keyRefOf(hashKey(SANDBOX_KEY)))
    expect(typeof opened?.sessionId).toBe('string')
    const statuses = stderr
      .events()
      .filter((event) => event.event === 'request.refused')
      .map((event) => event.status)
    expect(statuses).toEqual([403, 401, 403])
  })
})
