// A lookup from the model's side: arguments in, one chain `before`, one SDK call, one chain `after`, a result out.
// A stub chain isolates this lane's path; `test/server/real-chain.test.ts` runs the same flow through every guard.

import { afterEach, describe, expect, it } from 'vitest'
import {
  INPUT_VALUE,
  RC_DATA,
  RC_INPUT,
  SECRET_ADDRESS,
  SECRET_NAME,
  callTool,
  makeClient,
  okResponse,
  recordingChain,
  startServer,
  stopAll,
} from './harness'

afterEach(stopAll)

describe('a lookup goes through the chain', () => {
  it('runs the guards before and after, sends the arguments as the input, and returns what the chain returned', async () => {
    const chain = recordingChain({
      // Stands in for the redact guard: whatever the API said, the model gets this.
      after: () => ({ found: true, owner: { name: '[redacted]' } }),
    })
    const running = await startServer({ chain })

    const result = await callTool(running, 'vehicle_rc', RC_INPUT)

    expect(result.isError).toBe(false)
    expect(chain.befores).toHaveLength(1)
    expect(chain.befores[0]?.operationId).toBe('vehicle.rc')
    expect(chain.befores[0]?.input).toEqual(RC_INPUT)
    expect(chain.befores[0]?.tool.name).toBe('vehicle_rc')
    expect(chain.afters).toHaveLength(1)

    expect(running.client.calls).toHaveLength(1)
    const sent = running.client.calls[0]
    expect(sent?.operationId).toBe('vehicle.rc')
    expect(sent?.input).toEqual(RC_INPUT)
    expect(sent?.options?.idempotencyKey).toMatch(/^mcp-[0-9a-f-]{36}$/)
    // No consent unless the consent guard produced one. An absent key, not a key set to undefined.
    expect(sent?.options).not.toHaveProperty('consent')

    expect(result.structured.data).toEqual({ found: true, owner: { name: '[redacted]' } })
    expect(JSON.stringify(result.structured)).not.toContain(SECRET_NAME)
    expect(JSON.stringify(result.structured)).not.toContain(SECRET_ADDRESS)
  })

  it('answers with the request id, the key, the environment, the charge, and a plain sentence', async () => {
    const running = await startServer({ chain: recordingChain() })
    const result = await callTool(running, 'vehicle_rc', RC_INPUT)

    expect(result.text).toBe('Found. Charged ₹12.50 of sandbox test credit.')
    expect(result.structured).toMatchObject({
      requestId: 'req_01CALL',
      environment: 'sandbox',
      replayed: false,
      charged: { minor: '1250', currency: 'INR', pending: false },
    })
    expect(result.structured.idempotencyKey).toBe(running.client.calls[0]?.options?.idempotencyKey)
    // Clients that show the model only `content` still get the data: the second block is the structured content.
    expect(JSON.parse(result.json ?? 'null')).toEqual(result.structured)
  })

  it('says "No record found." when the API found nothing, and "Done." when it has no found field', async () => {
    const notFound = await startServer({
      client: makeClient({
        onCall: async (operationId) => okResponse(operationId, { found: false }),
      }),
      chain: recordingChain(),
    })
    expect((await callTool(notFound, 'vehicle_rc', RC_INPUT)).text).toMatch(/^No record found\./)

    const other = await startServer({
      client: makeClient({
        onCall: async (operationId) => okResponse(operationId, { status: 'x' }, { billing: null }),
      }),
      chain: recordingChain(),
    })
    const result = await callTool(other, 'vehicle_rc', RC_INPUT)
    expect(result.text).toBe('Done.')
    expect(result.structured.charged).toBeNull()
  })

  it('reports a pending charge and a replay without claiming a charge', async () => {
    const running = await startServer({
      client: makeClient({
        onCall: async (operationId) =>
          okResponse(operationId, RC_DATA, {
            replayed: true,
            billing: {
              chargedMinor: '0',
              currency: 'INR',
              priceVersion: 1,
              billable: true,
              pending: true,
            },
          }),
      }),
      chain: recordingChain(),
    })
    const result = await callTool(running, 'vehicle_rc', RC_INPUT)
    expect(result.text).toContain('A charge is pending.')
    expect(result.text).toContain('replayed')
    expect(result.text).not.toContain('Charged')
    expect(result.structured.replayed).toBe(true)
  })

  it('makes a new idempotency key for every call', async () => {
    const running = await startServer({ chain: recordingChain() })
    await callTool(running, 'vehicle_rc', RC_INPUT)
    await callTool(running, 'vehicle_rc', RC_INPUT)
    const keys = running.client.calls.map((call) => call.options?.idempotencyKey)
    expect(new Set(keys).size).toBe(2)
  })
})

describe('a refusal from the chain', () => {
  it('stops the call before the SDK is touched, and says why', async () => {
    const chain = recordingChain({
      before: async () => ({ kind: 'refuse', reason: 'Spending was not confirmed.' }),
    })
    const running = await startServer({ chain })

    const result = await callTool(running, 'vehicle_rc', RC_INPUT)

    expect(result.isError).toBe(true)
    expect(result.text).toBe('Spending was not confirmed.')
    expect(result.structured).toEqual({ refused: true, reason: 'Spending was not confirmed.' })
    expect(running.client.calls).toHaveLength(0)
    expect(chain.afters).toHaveLength(0)
  })

  it('fails closed when a check cannot finish: nothing is sent', async () => {
    const chain = recordingChain({
      before: async () => {
        throw new Error('the person closed the window')
      },
    })
    const running = await startServer({ chain })

    const result = await callTool(running, 'vehicle_rc', RC_INPUT)

    expect(result.isError).toBe(true)
    expect(result.text).toContain('Nothing was sent')
    expect(result.text).not.toContain('closed the window')
    expect(running.client.calls).toHaveLength(0)
  })

  it('fails closed when the result cannot be checked: the model gets the key and the request id, not the data', async () => {
    const chain = recordingChain({
      after: () => {
        throw new Error('redaction broke')
      },
    })
    const running = await startServer({ chain })

    const result = await callTool(running, 'vehicle_rc', RC_INPUT)

    expect(result.isError).toBe(true)
    expect(result.text).toContain('withheld')
    expect(result.text).toContain('req_01CALL')
    expect(JSON.stringify(result.structured)).not.toContain(SECRET_NAME)
    expect(result.text).not.toContain('redaction broke')
  })
})

describe('what the model cannot supply', () => {
  it.each(['options', 'consent', 'reference', 'webhookUrl'])(
    'refuses an input field named %s, before the chain and before the SDK',
    async (field) => {
      const chain = recordingChain()
      const running = await startServer({ chain })

      const result = await callTool(running, 'vehicle_rc', {
        ...RC_INPUT,
        [field]: { obtained: true, purpose: 'x' },
      })

      expect(result.isError).toBe(true)
      expect(result.text).toContain(field)
      expect(result.text).toContain('only be set by the server')
      expect(chain.befores).toHaveLength(0)
      expect(running.client.calls).toHaveLength(0)
    },
  )
})

describe('unknown and unexpected', () => {
  it('answers an unknown tool with an error result, not a protocol failure', async () => {
    const running = await startServer({ chain: recordingChain() })
    const result = await callTool(running, 'no_such_tool', {})
    expect(result.isError).toBe(true)
    expect(result.text).toContain('Unknown tool')
  })

  it('turns an unexpected exception into a generic message that quotes neither the error nor the input', async () => {
    const running = await startServer({
      client: makeClient({
        onCall: async () => {
          throw new TypeError(`cannot read ${INPUT_VALUE}`)
        },
      }),
      chain: recordingChain(),
    })

    const result = await callTool(running, 'vehicle_rc', RC_INPUT)

    expect(result.isError).toBe(true)
    expect(result.text).toContain('unexpected error')
    expect(result.text).toContain('may or may not have been processed')
    expect(result.text).not.toContain(INPUT_VALUE)
    expect(result.text).not.toContain('cannot read')
  })
})
