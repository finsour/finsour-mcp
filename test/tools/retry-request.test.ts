// `finsour_retry_request` is the only correct follow-up to an uncertain call (decision M6): it re-sends the stored body
// under the stored key, through the guards again, and refuses anything it cannot send safely.

import { OutcomeUncertainError } from '@finsour/sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createGuardChain } from '../../src/guards/chain'
import {
  INPUT_VALUE,
  RC_INPUT,
  acceptEverything,
  callTool,
  makeClient,
  okResponse,
  recordingChain,
  startServer,
  stopAll,
  type CallRecord,
} from './harness'

afterEach(async () => {
  vi.useRealTimers()
  await stopAll()
})

/** A client whose first call ends uncertain and whose later calls succeed, as the platform would on a re-send. */
function uncertainThenFine() {
  let attempts = 0
  return makeClient({
    onCall: async (operationId, _input, options) => {
      attempts += 1
      if (attempts === 1) {
        throw new OutcomeUncertainError('OUTCOME_UNCERTAIN', 'The vendor did not answer.', {
          status: 502,
          requestId: 'req_01ERR',
          idempotencyKey: options?.idempotencyKey ?? null,
          operationId,
        })
      }
      return okResponse(
        operationId,
        { found: true, status: 'ACTIVE' },
        {
          idempotencyKey: options?.idempotencyKey,
          replayed: true,
        },
      )
    },
  })
}

function firstKey(calls: CallRecord[]): string {
  const key = calls[0]?.options?.idempotencyKey
  if (key === undefined) throw new Error('the first call carried no idempotency key')
  return key
}

describe('finsour_retry_request', () => {
  it('re-sends the same body under the same key, and runs the guards again', async () => {
    const chain = recordingChain()
    const running = await startServer({ client: uncertainThenFine(), chain })

    const first = await callTool(running, 'vehicle_rc', RC_INPUT)
    expect(first.isError).toBe(true)
    const key = firstKey(running.client.calls)

    const retry = await callTool(running, 'finsour_retry_request', { idempotencyKey: key })

    expect(retry.isError).toBe(false)
    expect(running.client.calls).toHaveLength(2)
    const resent = running.client.calls[1]
    expect(resent?.operationId).toBe('vehicle.rc')
    expect(resent?.input).toEqual(RC_INPUT)
    expect(resent?.options?.idempotencyKey).toBe(key)
    // The guards are not skipped just because this is a re-send.
    expect(chain.befores).toHaveLength(2)
    expect(chain.befores[1]?.tool.name).toBe('vehicle_rc')
    expect(retry.structured.idempotencyKey).toBe(key)
    expect(retry.text).toContain('replayed')
  })

  it('answers an unknown key with a clear error and sends nothing', async () => {
    const running = await startServer({ chain: recordingChain() })

    const result = await callTool(running, 'finsour_retry_request', {
      idempotencyKey: 'mcp-00000000-0000-0000-0000-000000000000',
    })

    expect(result.isError).toBe(true)
    expect(result.text).toContain('No recent call')
    expect(result.text).toContain('FinSour console')
    expect(running.client.calls).toHaveLength(0)
  })

  it.each([{}, { idempotencyKey: 'short' }, { idempotencyKey: 42 }])(
    'refuses a key that is missing or too short to be one: %j',
    async (args) => {
      const running = await startServer({ chain: recordingChain() })
      const result = await callTool(running, 'finsour_retry_request', args)
      expect(result.isError).toBe(true)
      expect(result.text).toContain('idempotencyKey')
      expect(running.client.calls).toHaveLength(0)
    },
  )

  it('refuses a call past the platform’s 24-hour idempotency record, because a re-send would run it again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-10-13T08:00:00Z'))
    const running = await startServer({ client: uncertainThenFine(), chain: recordingChain() })
    await callTool(running, 'vehicle_rc', RC_INPUT)
    const key = firstKey(running.client.calls)

    vi.setSystemTime(new Date('2026-10-14T08:30:00Z'))
    const late = await callTool(running, 'finsour_retry_request', { idempotencyKey: key })

    expect(late.isError).toBe(true)
    expect(late.text).toContain('too old')
    expect(running.client.calls).toHaveLength(1)
  })

  it('still re-sends well inside that window', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-10-13T08:00:00Z'))
    const running = await startServer({ client: uncertainThenFine(), chain: recordingChain() })
    await callTool(running, 'vehicle_rc', RC_INPUT)
    const key = firstKey(running.client.calls)

    vi.setSystemTime(new Date('2026-10-13T20:00:00Z'))
    const soon = await callTool(running, 'finsour_retry_request', { idempotencyKey: key })

    expect(soon.isError).toBe(false)
    expect(running.client.calls).toHaveLength(2)
  })

  it('does not extend the window by retrying: the entry keeps the time of the first send', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-10-13T08:00:00Z'))
    const running = await startServer({ client: uncertainThenFine(), chain: recordingChain() })
    await callTool(running, 'vehicle_rc', RC_INPUT)
    const key = firstKey(running.client.calls)

    vi.setSystemTime(new Date('2026-10-13T20:00:00Z'))
    await callTool(running, 'finsour_retry_request', { idempotencyKey: key })
    vi.setSystemTime(new Date('2026-10-14T08:30:00Z'))
    const late = await callTool(running, 'finsour_retry_request', { idempotencyKey: key })

    expect(late.isError).toBe(true)
    expect(late.text).toContain('too old')
  })

  it('never puts the input in its own messages', async () => {
    const running = await startServer({ client: uncertainThenFine(), chain: recordingChain() })
    await callTool(running, 'vehicle_rc', RC_INPUT)
    const key = firstKey(running.client.calls)
    const retry = await callTool(running, 'finsour_retry_request', { idempotencyKey: key })
    expect(JSON.stringify(retry)).not.toContain(INPUT_VALUE)
  })
})

describe('finsour_retry_request through the real guards', () => {
  it('asks the person for consent again, and sends that fresh consent with the re-send', async () => {
    let questions = 0
    const running = await startServer({
      client: uncertainThenFine(),
      chain: createGuardChain(),
      elicitation: {
        answer: (params) => {
          questions += 1
          return acceptEverything(params)
        },
      },
    })

    const first = await callTool(running, 'identity_pan', { pan: INPUT_VALUE })
    expect(first.isError).toBe(true)
    expect(questions).toBe(1)
    const key = firstKey(running.client.calls)

    const retry = await callTool(running, 'finsour_retry_request', { idempotencyKey: key })

    expect(retry.isError).toBe(false)
    expect(questions).toBe(2)
    const resent = running.client.calls[1]
    expect(resent?.options?.idempotencyKey).toBe(key)
    expect(resent?.options?.consent).toMatchObject({ obtained: true })
  })

  it('does not re-send when the person declines the second time', async () => {
    let questions = 0
    const running = await startServer({
      client: uncertainThenFine(),
      chain: createGuardChain(),
      elicitation: {
        answer: (params) => {
          questions += 1
          return questions === 1 ? acceptEverything(params) : { action: 'decline' }
        },
      },
    })
    await callTool(running, 'identity_pan', { pan: INPUT_VALUE })
    const key = firstKey(running.client.calls)

    const retry = await callTool(running, 'finsour_retry_request', { idempotencyKey: key })

    expect(retry.isError).toBe(true)
    expect(retry.text).toContain('Consent was not confirmed')
    expect(running.client.calls).toHaveLength(1)
  })
})
