// How a failed call reads to the model. The two that move money (OUTCOME_UNCERTAIN, INSUFFICIENT_BALANCE) get the most
// attention, and every case checks the same thing: the input's values never appear in the text.

import {
  AuthenticationError,
  ConnectionError,
  DocumentError,
  FinsourError,
  InsufficientBalanceError,
  InvalidRequestError,
  OutcomeUncertainError,
  PermissionError,
  RateLimitError,
  UpstreamError,
} from '@finsour/sdk'
import { afterEach, describe, expect, it } from 'vitest'
import { formatError } from '../../src/tools/run-api-call'
import {
  INPUT_VALUE,
  RC_INPUT,
  callTool,
  makeClient,
  recordingChain,
  startServer,
  stopAll,
} from './harness'

afterEach(stopAll)

const KEY = 'mcp-12345678-aaaa-bbbb-cccc-1234567890ab'

describe('formatError: outcome uncertain', () => {
  it('says the call may have gone through, not to start a new request, and names the key to retry with', () => {
    const err = new OutcomeUncertainError('OUTCOME_UNCERTAIN', 'The vendor did not answer.', {
      status: 502,
      requestId: 'req_01ERR',
      idempotencyKey: KEY,
      operationId: 'vehicle.rc',
    })

    const result = formatError(err, KEY)

    expect(result.isError).toBe(true)
    expect(result.text).toMatch(/may have gone through/)
    expect(result.text).toMatch(/charge .* held/)
    expect(result.text).toContain('Do NOT call this API again with a new request')
    expect(result.text).toContain('finsour_retry_request')
    expect(result.text).toContain(`idempotencyKey "${KEY}"`)
    expect(result.text).toContain('req_01ERR')
    expect(result.text).not.toContain(INPUT_VALUE)
    expect(result.structuredContent).toMatchObject({
      error: {
        code: 'OUTCOME_UNCERTAIN',
        outcomeUncertain: true,
        idempotencyKey: KEY,
        retryWith: { tool: 'finsour_retry_request', idempotencyKey: KEY },
      },
    })
  })

  it('takes the key from the error when the caller passes none, and treats SETTLEMENT_PENDING the same', () => {
    const err = new OutcomeUncertainError('SETTLEMENT_PENDING', 'Parked for reconciliation.', {
      idempotencyKey: KEY,
    })
    const result = formatError(err)
    expect(result.text).toContain(KEY)
    expect(result.text).toContain('Do NOT call this API again')
  })

  it('without a key (a stored failure read back by request id) points at finsour_get_request instead', () => {
    const err = new OutcomeUncertainError('OUTCOME_UNCERTAIN', 'Uncertain.', {
      requestId: 'req_01STORED',
    })
    const result = formatError(err)
    expect(result.text).toContain('finsour_get_request')
    expect(result.text).toContain('req_01STORED')
    expect(result.text).not.toContain('finsour_retry_request')
  })

  // The loop this prevents: an upload re-sent under its key after the job finished is answered with the stored final
  // result, and advice to "re-send under the same key" would have the model replay that answer for ever.
  it('an upload that already finished is never sent back to finsour_retry_request', () => {
    const err = new DocumentError('UPLOAD_ALREADY_COMPLETED', 'The upload already finished.', {
      requestId: 'req_01DONE',
      idempotencyKey: KEY,
      operationId: 'documents.panCard',
    })

    const result = formatError(err, KEY)

    expect(result.isError).toBe(true)
    expect(result.text).not.toContain('retry_request')
    expect(result.text).not.toContain(KEY)
    expect(result.text).toContain('already finished')
    expect(result.text).toContain('Do NOT upload the file again')
    expect(result.text).toContain('finsour_get_request')
    expect(result.text).toContain('req_01DONE')
    expect(result.structuredContent).toMatchObject({
      error: { code: 'UPLOAD_ALREADY_COMPLETED', outcomeUncertain: false },
    })
    expect(JSON.stringify(result.structuredContent)).not.toContain('retryWith')
  })

  it('an upload that already finished, with no request id, points at the console', () => {
    const result = formatError(new DocumentError('UPLOAD_ALREADY_COMPLETED', 'Done.'), KEY)
    expect(result.text).toContain('FinSour console')
    expect(result.text).not.toContain('retry_request')
  })

  it('a lost answer gets the same remedy: the request may have been processed, so re-send the same one', () => {
    const err = new ConnectionError('CLIENT_TIMEOUT', 'No answer in time.', { idempotencyKey: KEY })
    const result = formatError(err, KEY)
    expect(result.text).toMatch(/may or may not have been processed/)
    expect(result.text).toContain('Do NOT call this API again with a new request')
    expect(result.text).toContain(`idempotencyKey "${KEY}"`)
  })
})

describe('formatError: money and limits', () => {
  it('INSUFFICIENT_BALANCE says the wallet needs a top-up through the console, with the amounts', () => {
    const err = new InsufficientBalanceError('INSUFFICIENT_BALANCE', 'Not enough.', {
      status: 402,
      details: { requiredMinor: '1250', availableMinor: '300', currency: 'INR' },
    })
    const result = formatError(err, KEY)
    expect(result.text).toMatch(/top-up/i)
    expect(result.text).toContain('FinSour console')
    expect(result.text).toContain('₹12.50')
    expect(result.text).toContain('₹3.00')
    expect(result.text).toContain('Nothing was charged')
    expect(result.structuredContent).toMatchObject({
      error: { code: 'INSUFFICIENT_BALANCE', outcomeUncertain: false },
    })
  })

  it('INSUFFICIENT_BALANCE without amounts still says what to do', () => {
    const err = new InsufficientBalanceError('INSUFFICIENT_BALANCE', 'Not enough.')
    expect(formatError(err, KEY).text).toMatch(/top-up/i)
  })

  it('a rate limit says when to try again', () => {
    const err = new RateLimitError('RATE_LIMITED', 'Slow down.', { retryAfterSeconds: 7 })
    const result = formatError(err, KEY)
    expect(result.text).toContain('7 seconds')
    expect(result.structuredContent).toMatchObject({ error: { retryAfterSeconds: 7 } })
  })

  it('a rate limit with no stated wait still gives advice, and rounds a fraction up', () => {
    expect(formatError(new RateLimitError('RATE_LIMITED', 'x'), KEY).text).toContain(
      'a little while',
    )
    expect(
      formatError(new RateLimitError('RATE_LIMITED', 'x', { retryAfterSeconds: 0.2 }), KEY).text,
    ).toContain('1 second,')
  })

  it('a quota is not "try again soon"', () => {
    const result = formatError(new RateLimitError('QUOTA_EXCEEDED', 'Quota used.'), KEY)
    expect(result.text).toContain('will not help')
  })
})

describe('formatError: the request itself', () => {
  it('validation names the fields and never their messages or values', () => {
    const err = new InvalidRequestError('VALIDATION_FAILED', 'Invalid input.', {
      status: 400,
      fields: {
        registrationNumber: `Invalid value, received '${INPUT_VALUE}'`,
        'owner.mobile': 'must be 10 digits',
      },
    })
    const result = formatError(err, KEY)
    expect(result.text).toContain('registrationNumber')
    expect(result.text).toContain('owner.mobile')
    expect(result.text).not.toContain(INPUT_VALUE)
    expect(result.text).not.toContain('must be 10 digits')
    expect(result.structuredContent).toMatchObject({
      error: { fields: ['registrationNumber', 'owner.mobile'] },
    })
  })

  it('an SDK-side INVALID_INPUT carries its own sentence about the rule', () => {
    const err = new InvalidRequestError(
      'INVALID_INPUT',
      'Exactly one of registrationNumber, tagId is required.',
    )
    expect(formatError(err, KEY).text).toContain('Exactly one of registrationNumber, tagId')
  })

  it('a rejected key points at FINSOUR_API_KEY and never prints a key', () => {
    const err = new AuthenticationError('AUTH_KEY_REVOKED', 'Key revoked.', { status: 401 })
    const result = formatError(err, KEY)
    expect(result.text).toContain('FINSOUR_API_KEY')
    expect(result.text).not.toMatch(/fs_(test|live)_/)
  })

  it('a permission error is explained, and a released upstream failure says nothing was charged', () => {
    expect(
      formatError(new PermissionError('ENTITLEMENT_MISSING', 'No entitlement.'), KEY).text,
    ).toContain('not allowed')
    const upstream = formatError(new UpstreamError('UPSTREAM_TIMEOUT', 'Timed out.'), KEY)
    expect(upstream.text).toContain('Nothing was charged')
    expect(upstream.text).toContain('safe')
  })

  it('an unknown code still produces a sentence with the code in it', () => {
    const result = formatError(new FinsourError('SOMETHING_NEW', 'A new failure.'), KEY)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('SOMETHING_NEW')
  })
})

describe('errors through the server', () => {
  it('OUTCOME_UNCERTAIN names the key the call really used, and never the input', async () => {
    const running = await startServer({
      client: makeClient({
        onCall: async (operationId, _input, options) => {
          throw new OutcomeUncertainError('OUTCOME_UNCERTAIN', 'The vendor did not answer.', {
            status: 502,
            requestId: 'req_01ERR',
            idempotencyKey: options?.idempotencyKey ?? null,
            operationId,
          })
        },
      }),
      chain: recordingChain(),
    })

    const result = await callTool(running, 'vehicle_rc', RC_INPUT)

    const usedKey = running.client.calls[0]?.options?.idempotencyKey
    expect(usedKey).toBeDefined()
    expect(result.isError).toBe(true)
    expect(result.text).toContain(usedKey as string)
    expect(result.text).toContain('finsour_retry_request')
    expect(result.text).toContain('Do NOT call this API again with a new request')
    expect(result.text).not.toContain(INPUT_VALUE)
    expect(result.json).not.toContain(INPUT_VALUE)
    expect(result.structured).toMatchObject({
      error: { code: 'OUTCOME_UNCERTAIN', outcomeUncertain: true, idempotencyKey: usedKey },
    })
  })

  it('INSUFFICIENT_BALANCE is explained and releases nothing', async () => {
    const running = await startServer({
      client: makeClient({
        onCall: async () => {
          throw new InsufficientBalanceError('INSUFFICIENT_BALANCE', 'Not enough.', {
            status: 402,
            details: { requiredMinor: '1250', availableMinor: '0', currency: 'INR' },
          })
        },
      }),
      chain: recordingChain(),
    })
    const result = await callTool(running, 'vehicle_rc', RC_INPUT)
    expect(result.isError).toBe(true)
    expect(result.text).toMatch(/top-up/i)
    expect(result.text).not.toContain(INPUT_VALUE)
  })

  it('an input the SDK refuses before sending is forgotten, so it cannot be "retried"', async () => {
    const running = await startServer({
      client: makeClient({
        onCall: async () => {
          throw new InvalidRequestError('INVALID_INPUT', 'registrationNumber is required.')
        },
      }),
      chain: recordingChain(),
    })
    await callTool(running, 'vehicle_rc', RC_INPUT)
    const key = running.client.calls[0]?.options?.idempotencyKey as string
    const retry = await callTool(running, 'finsour_retry_request', { idempotencyKey: key })
    expect(retry.isError).toBe(true)
    expect(retry.text).toContain('No recent call')
  })
})
