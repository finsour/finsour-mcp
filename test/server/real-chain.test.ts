// The whole server through the REAL guard chain (`createGuardChain()`), end to end, with an in-memory MCP client and a
// fake SDK client: consent, redaction, the spending cap and penny drop as the model's side of the protocol sees them.
// The guards' own cases are in `test/guards/**`; these prove they are connected to the tools.

import { afterEach, describe, expect, it } from 'vitest'
import { toolNameFor } from '../../src/contract'
import { createGuardChain } from '../../src/guards/chain'
import { redactData } from '../../src/guards/redact'
import {
  INPUT_VALUE,
  LIVE_KEY,
  RC_DATA,
  RC_INPUT,
  SECRET_ADDRESS,
  SECRET_NAME,
  callTool,
  makeClient,
  okResponse,
  startServer,
  stopAll,
} from '../tools/harness'

afterEach(stopAll)

const PAN = toolNameFor('identity.pan')
const PENNY = toolNameFor('banking.bankAccountPennyDrop')

describe('a lookup through every guard', () => {
  it('returns the outcome, redacts the people, and sends no consent for an API that needs none', async () => {
    const running = await startServer({ chain: createGuardChain() })

    const result = await callTool(running, 'vehicle_rc', RC_INPUT)

    expect(result.isError).toBe(false)
    expect(running.client.calls).toHaveLength(1)
    expect(running.client.calls[0]?.options).not.toHaveProperty('consent')

    // What the model sees is exactly what the redact guard's function makes of the API's answer...
    expect(result.structured.data).toEqual(redactData('vehicle.rc', RC_DATA))
    // ...which keeps the outcome and drops the person.
    const serialised = JSON.stringify(result.structured) + (result.json ?? '')
    expect(serialised).toContain('"found":true')
    expect(serialised).toContain('MH12AB1234')
    expect(serialised).toContain('[redacted]')
    expect(serialised).not.toContain(SECRET_NAME)
    expect(serialised).not.toContain(SECRET_ADDRESS)
    expect(result.text).toBe('Found. Charged ₹12.50 of sandbox test credit.')
  })
})

describe('consent', () => {
  it('asks the person, and sends the consent they gave, not one the model wrote', async () => {
    const running = await startServer({ chain: createGuardChain(), elicitation: {} })

    const result = await callTool(running, PAN, { pan: INPUT_VALUE })

    expect(result.isError).toBe(false)
    expect(running.asked).toHaveLength(1)
    const consent = running.client.calls[0]?.options?.consent
    expect(consent).toMatchObject({ obtained: true, purpose: 'verification' })
    expect(typeof consent?.at).toBe('string')
    // The model's input went through untouched and carried no consent of its own.
    expect(running.client.calls[0]?.input).toEqual({ pan: INPUT_VALUE })
  })

  it('does not send when the person declines', async () => {
    const running = await startServer({
      chain: createGuardChain(),
      elicitation: { answer: () => ({ action: 'decline' }) },
    })

    const result = await callTool(running, PAN, { pan: INPUT_VALUE })

    expect(result.isError).toBe(true)
    expect(result.text).toContain('Consent was not confirmed')
    expect(running.client.calls).toHaveLength(0)
  })

  it('does not send when the person confirms nothing', async () => {
    const running = await startServer({
      chain: createGuardChain(),
      elicitation: {
        answer: () => ({
          action: 'accept',
          content: { confirmed: false, purpose: 'verification' },
        }),
      },
    })
    const result = await callTool(running, PAN, { pan: INPUT_VALUE })
    expect(result.isError).toBe(true)
    expect(running.client.calls).toHaveLength(0)
  })

  it('uses the operator’s declaration and purpose when the client cannot ask', async () => {
    const running = await startServer({
      chain: createGuardChain(),
      config: { operatorAttestsConsent: true, operatorConsentPurpose: 'loan onboarding' },
    })

    const result = await callTool(running, PAN, { pan: INPUT_VALUE })

    expect(result.isError).toBe(false)
    expect(running.asked).toHaveLength(0)
    expect(running.client.calls[0]?.options?.consent).toMatchObject({
      obtained: true,
      purpose: 'loan onboarding',
    })
  })
})

describe('penny drop', () => {
  it('cannot be called by name while it is switched off', async () => {
    const running = await startServer({ chain: createGuardChain() })
    const result = await callTool(running, PENNY, {})
    expect(result.isError).toBe(true)
    expect(running.client.calls).toHaveLength(0)
  })

  it('is listed and callable once the operator enables it', async () => {
    const running = await startServer({
      chain: createGuardChain(),
      config: { enabled: new Set(['penny-drop']) },
    })
    const { tools } = await running.mcp.listTools()
    expect(tools.find((tool) => tool.name === PENNY)?.annotations?.readOnlyHint).toBe(false)

    const result = await callTool(running, PENNY, { accountNumber: INPUT_VALUE })
    expect(result.isError).toBe(false)
    expect(running.client.calls[0]?.operationId).toBe('banking.bankAccountPennyDrop')
  })
})

describe('spend, in production', () => {
  const production = (overrides: { maxSpendMinor?: number; confirmAboveMinor?: number } = {}) => ({
    client: makeClient({ environment: 'production' }),
    chain: createGuardChain(),
    config: { apiKey: LIVE_KEY, allowProduction: true, ...overrides },
  })

  it('stops a session at its cap, and counts what the platform captured', async () => {
    // ₹12.50 a call, a ₹20 cap, and no confirmation line in the way.
    const running = await startServer(
      production({ maxSpendMinor: 2_000, confirmAboveMinor: 5_000 }),
    )

    const first = await callTool(running, 'vehicle_rc', RC_INPUT)
    expect(first.isError).toBe(false)
    expect(first.text).toBe('Found. Charged ₹12.50.')

    const second = await callTool(running, 'vehicle_rc', RC_INPUT)
    expect(second.isError).toBe(true)
    expect(second.text).toContain('spending cap')
    expect(running.client.calls).toHaveLength(1)
  })

  it('asks the person before a call above the confirmation line, and sends it on a yes', async () => {
    const running = await startServer({
      ...production({ confirmAboveMinor: 1_000 }),
      elicitation: {},
    })

    const result = await callTool(running, 'vehicle_rc', RC_INPUT)

    expect(result.isError).toBe(false)
    expect(running.asked).toHaveLength(1)
    expect((running.asked[0] as { message: string }).message).toContain('₹12.50')
    expect(running.client.calls).toHaveLength(1)
  })

  it('refuses such a call when the client cannot ask, rather than assuming yes', async () => {
    const running = await startServer(production({ confirmAboveMinor: 1_000 }))
    const result = await callTool(running, 'vehicle_rc', RC_INPUT)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('cannot ask')
    expect(running.client.calls).toHaveLength(0)
  })

  it('does not apply to the sandbox, whose money is test credit', async () => {
    const running = await startServer({
      chain: createGuardChain(),
      config: { maxSpendMinor: 0, confirmAboveMinor: 0 },
      client: makeClient({
        onCall: async (operationId, _input, options) =>
          okResponse(operationId, { found: true }, { idempotencyKey: options?.idempotencyKey }),
      }),
    })
    const result = await callTool(running, 'vehicle_rc', RC_INPUT)
    expect(result.isError).toBe(false)
  })
})
