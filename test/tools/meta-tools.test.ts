// The meta tools: list, balance, a stored job or request (redacted), and the dynamic describe/call pair.

import { InvalidRequestError, NotFoundError, OutcomeUncertainError } from '@finsour/sdk'
import { afterEach, describe, expect, it } from 'vitest'
import { toolNameFor } from '../../src/contract'
import { createGuardChain } from '../../src/guards/chain'
import {
  INPUT_VALUE,
  RC_DATA,
  RC_INPUT,
  SECRET_ADDRESS,
  SECRET_NAME,
  callTool,
  makeClient,
  opById,
  readResponse,
  recordingChain,
  startServer,
  stopAll,
} from './harness'

afterEach(stopAll)

describe('finsour_get_balance', () => {
  it('reads the wallet and says it is test credit in the sandbox', async () => {
    const running = await startServer({ chain: recordingChain() })
    const result = await callTool(running, 'finsour_get_balance')
    expect(result.isError).toBe(false)
    expect(result.text).toBe('Sandbox test credit: ₹2500.00 available, ₹12.50 reserved.')
    expect(result.structured).toMatchObject({
      environment: 'sandbox',
      currency: 'INR',
      availableMinor: '250000',
      reservedMinor: '1250',
      available: '₹2500.00',
    })
  })

  it('calls the production wallet by its name', async () => {
    const running = await startServer({
      client: makeClient({ environment: 'production' }),
      config: { allowProduction: true },
      chain: recordingChain(),
    })
    expect((await callTool(running, 'finsour_get_balance')).text).toMatch(/^Production wallet:/)
  })
})

describe('finsour_list_apis', () => {
  it('lists what tools/list shows, with price and consent, not the DigiLocker or document APIs', async () => {
    const running = await startServer({ chain: recordingChain() })
    const result = await callTool(running, 'finsour_list_apis')
    const apis = result.structured.apis as {
      tool: string
      api: string
      price: string
      consentRequired: boolean
    }[]
    const rc = apis.find((api) => api.tool === 'vehicle_rc')
    expect(rc).toMatchObject({ api: 'vehicle/rc', price: '₹12.50', consentRequired: false })
    expect(apis.find((api) => api.tool === toolNameFor('identity.pan'))?.consentRequired).toBe(true)
    expect(apis.some((api) => api.tool.includes('digilocker'))).toBe(false)
    expect(apis.some((api) => api.tool.startsWith('documents_'))).toBe(false)
    expect(result.text).toContain('vehicle_rc (₹12.50)')
  })

  it('lists only what the guards would show right now', async () => {
    const hidden = await startServer({ chain: createGuardChain() })
    const apis = (await callTool(hidden, 'finsour_list_apis')).structured.apis as { tool: string }[]
    expect(apis.some((api) => api.tool === toolNameFor('identity.pan'))).toBe(false)
    expect(apis.some((api) => api.tool === 'vehicle_rc')).toBe(true)

    const asking = await startServer({ chain: createGuardChain(), elicitation: {} })
    const withConsent = (await callTool(asking, 'finsour_list_apis')).structured.apis as {
      tool: string
    }[]
    expect(withConsent.some((api) => api.tool === toolNameFor('identity.pan'))).toBe(true)
  })
})

describe('finsour_get_job', () => {
  it('reads a finished job and redacts its fields like a live one', async () => {
    const running = await startServer({
      client: makeClient({
        onJobGet: async (jobId) =>
          readResponse({
            jobId,
            status: 'completed' as const,
            documentType: 'PAN_CARD',
            confidence: 0.97,
            fields: { maskedNumber: 'XXXXXX000X', name: SECRET_NAME, accountNumber: '12345678901' },
            fieldsToReview: ['name'],
          }),
      }),
      chain: recordingChain(),
    })

    const result = await callTool(running, 'finsour_get_job', {
      jobId: '01J00000000000000000000000',
    })

    expect(result.isError).toBe(false)
    expect(result.text).toContain('is completed')
    const serialised = JSON.stringify(result.structured) + (result.json ?? '')
    expect(serialised).toContain('XXXXXX000X')
    expect(serialised).toContain('"confidence":0.97')
    expect(serialised).not.toContain(SECRET_NAME)
    // A field nobody named as safe is withheld, whatever its key.
    expect(serialised).not.toContain('12345678901')
    expect(serialised).toContain('[redacted]')
  })

  it('says a queued job is not done yet', async () => {
    const running = await startServer({ chain: recordingChain() })
    const result = await callTool(running, 'finsour_get_job', {
      jobId: '01J00000000000000000000000',
    })
    expect(result.text).toContain('is queued')
    expect(result.text).toContain('Check again shortly')
  })

  it.each(['', '../account/balance', 'a/b', 'job?x=1', 'x'.repeat(65)])(
    'refuses the job id %j, so a path fragment never reaches the URL',
    async (jobId) => {
      const running = await startServer({ chain: recordingChain() })
      const result = await callTool(running, 'finsour_get_job', { jobId })
      expect(result.isError).toBe(true)
      expect(result.text).toContain('jobId')
    },
  )

  it('explains a platform error', async () => {
    const running = await startServer({
      client: makeClient({
        onJobGet: async () => {
          throw new NotFoundError('OCR_JOB_NOT_FOUND', 'No such job.')
        },
      }),
      chain: recordingChain(),
    })
    const result = await callTool(running, 'finsour_get_job', {
      jobId: '01J00000000000000000000000',
    })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('OCR_JOB_NOT_FOUND')
  })
})

describe('finsour_get_request', () => {
  it('reads a stored request and redacts it', async () => {
    const running = await startServer({
      client: makeClient({
        onRequestGet: async () =>
          readResponse({
            success: true,
            data: RC_DATA,
            requestId: 'req_01STORED',
            latencyMs: 12,
            meta: { productSlug: opById('vehicle.rc').slug, environment: 'sandbox' },
          }),
      }),
      chain: recordingChain(),
    })

    const result = await callTool(running, 'finsour_get_request', { requestId: 'req_01STORED' })

    expect(result.isError).toBe(false)
    const serialised = JSON.stringify(result.structured) + (result.json ?? '')
    expect(serialised).not.toContain(SECRET_NAME)
    expect(serialised).not.toContain(SECRET_ADDRESS)
    expect(serialised).toContain('"found":true')
  })

  it.each(['', '../x', 'a b', '/v1/jobs/1'])('refuses the request id %j', async (requestId) => {
    const running = await startServer({ chain: recordingChain() })
    const result = await callTool(running, 'finsour_get_request', { requestId })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('requestId')
  })

  it('a stored uncertain failure (thrown on read) points at the request id, not at a key it does not have', async () => {
    const running = await startServer({
      client: makeClient({
        onRequestGet: async () => {
          throw new OutcomeUncertainError('OUTCOME_UNCERTAIN', 'Uncertain.', {
            status: 502,
            requestId: 'req_01STORED',
          })
        },
      }),
      chain: recordingChain(),
    })
    const result = await callTool(running, 'finsour_get_request', { requestId: 'req_01STORED' })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('finsour_get_request')
    expect(result.text).not.toContain('finsour_retry_request')
  })
})

describe('--dynamic: finsour_describe_api and finsour_call_api', () => {
  const dynamic = { dynamic: true } as const

  it.each(['vehicle_rc', 'vehicle/rc', 'vehicle.rc'])(
    'describes an API named %s, with its exact schema and price',
    async (api) => {
      const running = await startServer({ config: dynamic, chain: recordingChain() })
      const result = await callTool(running, 'finsour_describe_api', { api })
      expect(result.isError).toBe(false)
      expect(result.structured).toMatchObject({
        tool: 'vehicle_rc',
        api: 'vehicle/rc',
        priceMinor: 1250,
        price: '₹12.50',
        consentRequired: false,
      })
      expect(result.structured.inputSchema).toEqual(opById('vehicle.rc').inputSchema)
    },
  )

  it('refuses to describe an unknown API', async () => {
    const running = await startServer({ config: dynamic, chain: recordingChain() })
    const result = await callTool(running, 'finsour_describe_api', { api: 'nope' })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('finsour_list_apis')
  })

  it('calls an API through the same path as a dedicated tool: the chain, the SDK, the chain again', async () => {
    const chain = recordingChain({ after: () => ({ found: true, owner: '[redacted]' }) })
    const running = await startServer({ config: dynamic, chain })

    const result = await callTool(running, 'finsour_call_api', {
      api: 'vehicle_rc',
      input: RC_INPUT,
    })

    expect(result.isError).toBe(false)
    expect(chain.befores).toHaveLength(1)
    expect(chain.befores[0]?.operationId).toBe('vehicle.rc')
    expect(chain.afters).toHaveLength(1)
    expect(running.client.calls[0]?.input).toEqual(RC_INPUT)
    expect(running.client.calls[0]?.options?.idempotencyKey).toMatch(/^mcp-/)
    expect(result.structured.data).toEqual({ found: true, owner: '[redacted]' })
  })

  it('refuses an API the guards would hide, so dynamic mode is not a way round them', async () => {
    const running = await startServer({ config: dynamic, chain: createGuardChain() })

    const pan = await callTool(running, 'finsour_call_api', {
      api: toolNameFor('identity.pan'),
      input: { pan: INPUT_VALUE },
    })
    const penny = await callTool(running, 'finsour_call_api', {
      api: toolNameFor('banking.bankAccountPennyDrop'),
      input: {},
    })

    expect(pan.isError).toBe(true)
    expect(pan.text).toContain('not available in this configuration')
    expect(penny.isError).toBe(true)
    expect(penny.text).toContain('not available in this configuration')
    expect(running.client.calls).toHaveLength(0)
  })

  it('refuses a missing api, an unknown api, and an input that is not an object', async () => {
    const running = await startServer({ config: dynamic, chain: recordingChain() })
    expect((await callTool(running, 'finsour_call_api', { input: {} })).isError).toBe(true)
    expect((await callTool(running, 'finsour_call_api', { api: 'nope', input: {} })).isError).toBe(
      true,
    )
    expect(
      (await callTool(running, 'finsour_call_api', { api: 'vehicle_rc', input: 'MH12' })).isError,
    ).toBe(true)
    expect(running.client.calls).toHaveLength(0)
  })

  it('still refuses fields only the server may set', async () => {
    const chain = recordingChain()
    const running = await startServer({ config: dynamic, chain })
    const result = await callTool(running, 'finsour_call_api', {
      api: 'vehicle_rc',
      input: { ...RC_INPUT, options: { consent: { obtained: true, purpose: 'x' } } },
    })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('options')
    expect(chain.befores).toHaveLength(0)
    expect(running.client.calls).toHaveLength(0)
  })

  it('explains an SDK refusal of a bad input by field name', async () => {
    const running = await startServer({
      config: dynamic,
      client: makeClient({
        onCall: async () => {
          throw new InvalidRequestError('VALIDATION_FAILED', 'Invalid.', {
            fields: { registrationNumber: `bad ${INPUT_VALUE}` },
          })
        },
      }),
      chain: recordingChain(),
    })
    const result = await callTool(running, 'finsour_call_api', {
      api: 'vehicle_rc',
      input: RC_INPUT,
    })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('registrationNumber')
    expect(result.text).not.toContain(INPUT_VALUE)
  })
})
