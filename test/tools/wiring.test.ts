// WIRING: every way an API call can leave this server passes the guard chain first.
//
// RED-PROOF: make `runApiCall` skip `chain.before`, or make any tool factory call `context.client.call` itself, and the
// case named "every lookup tool reaches the guard chain before the client" fails, naming the tool that got through.
// This is the F26 failure this lane would otherwise repeat: a tool that works, passes its own unit test, and is not
// connected to the thing that makes it safe. The chain here refuses everything, so a call that reaches the client at all
// is a bypass.

import { OutcomeUncertainError } from '@finsour/sdk'
import { afterEach, describe, expect, it } from 'vitest'
import {
  RC_INPUT,
  callTool,
  makeClient,
  recordingChain,
  startServer,
  stopAll,
  type RecordingChain,
} from './harness'

afterEach(stopAll)

function refuseEverything(): RecordingChain {
  return recordingChain({
    before: async () => ({ kind: 'refuse', reason: 'refused by the wiring test' }),
  })
}

describe('wiring: nothing reaches the SDK without the chain', () => {
  it('every lookup tool reaches the guard chain before the client', async () => {
    const chain = refuseEverything()
    const running = await startServer({ chain })
    const lookups = running.tools.filter((tool) => tool.def.kind === 'lookup')
    // Not vacuous: the server really built the lookups it was meant to.
    expect(lookups.length).toBeGreaterThan(15)

    const results = await Promise.all(
      lookups.map(async (tool) => ({
        name: tool.def.name,
        result: await callTool(running, tool.def.name, {}),
      })),
    )
    const bypassed = results
      .filter(({ result }) => !result.isError || result.structured.refused !== true)
      .map(({ name }) => name)

    expect(bypassed).toEqual([])
    expect(chain.befores).toHaveLength(lookups.length)
    expect(running.client.calls).toHaveLength(0)
  })

  it('finsour_call_api reaches the guard chain before the client', async () => {
    const chain = refuseEverything()
    const running = await startServer({ config: { dynamic: true }, chain })

    const result = await callTool(running, 'finsour_call_api', {
      api: 'vehicle_rc',
      input: RC_INPUT,
    })

    expect(result.isError).toBe(true)
    expect(result.structured.refused).toBe(true)
    expect(chain.befores).toHaveLength(1)
    expect(running.client.calls).toHaveLength(0)
  })

  it('finsour_retry_request reaches the guard chain before the client', async () => {
    let allowed = 0
    const chain = recordingChain({
      // The first send is allowed (so there is something to retry); every later one is refused.
      before: async () => {
        allowed += 1
        return allowed === 1
          ? { kind: 'allow' }
          : { kind: 'refuse', reason: 'refused by the wiring test' }
      },
    })
    const running = await startServer({
      chain,
      client: makeClient({
        onCall: async (operationId, _input, options) => {
          throw new OutcomeUncertainError('OUTCOME_UNCERTAIN', 'Uncertain.', {
            idempotencyKey: options?.idempotencyKey ?? null,
            operationId,
          })
        },
      }),
    })
    await callTool(running, 'vehicle_rc', RC_INPUT)
    const key = running.client.calls[0]?.options?.idempotencyKey as string

    const retry = await callTool(running, 'finsour_retry_request', { idempotencyKey: key })

    expect(retry.isError).toBe(true)
    expect(retry.structured.refused).toBe(true)
    expect(chain.befores).toHaveLength(2)
    expect(running.client.calls).toHaveLength(1)
  })

  it('the result of a call is whatever the chain returns, never the SDK’s data directly', async () => {
    const chain = recordingChain({ after: () => ({ found: true, replaced: 'by the chain' }) })
    const running = await startServer({ chain })
    const result = await callTool(running, 'vehicle_rc', RC_INPUT)
    expect(result.structured.data).toEqual({ found: true, replaced: 'by the chain' })
  })
})
