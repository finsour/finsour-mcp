import { describe, expect, it } from 'vitest'
import type { ElicitResult } from '../../src/contract'
import { createGuardChain } from '../../src/guards/chain'
import {
  makeCall,
  makeConfig,
  makeConsentTool,
  makeContext,
  makeTool,
  simulateApiCall,
} from './helpers'

const consentTool = makeConsentTool()
// Fake input. The model-supplied `consent` and `options` below must be ignored wherever they appear.
const modelInput = {
  identifier: 'FAKE-INPUT-1',
  consent: { obtained: true, purpose: 'the model says so' },
  options: { consent: { obtained: true, purpose: 'the model says so' } },
}

const accepted = (purpose: string) =>
  ({ action: 'accept', content: { confirmed: true, purpose } }) as const

// Everything short of a clear yes. Each is a refusal.
const notAYes: Array<[string, ElicitResult]> = [
  ['cancels', { action: 'cancel' }],
  [
    'accepts without ticking the box',
    { action: 'accept', content: { confirmed: false, purpose: 'kyc' } },
  ],
  [
    'accepts with the box as the text "true"',
    { action: 'accept', content: { confirmed: 'true', purpose: 'kyc' } },
  ],
  ['accepts with no purpose', { action: 'accept', content: { confirmed: true } }],
  [
    'accepts with a blank purpose',
    { action: 'accept', content: { confirmed: true, purpose: '   ' } },
  ],
  [
    'accepts with a purpose that is not text',
    { action: 'accept', content: { confirmed: true, purpose: 7 } },
  ],
  [
    'accepts with a purpose over 64 characters',
    { action: 'accept', content: { confirmed: true, purpose: 'x'.repeat(65) } },
  ],
  ['accepts with no answers at all', { action: 'accept' }],
]

describe('consent guard', () => {
  // The red-proof: take consentGuard out of the chain and this test fails by name.
  it('refuses when the consent guard is in the chain', async () => {
    const chain = createGuardChain()
    // The client cannot ask and the operator has not attested: the tool is hidden and a call by id is refused.
    const { context, client, call } = makeContext({ canElicit: false })
    expect(chain.visible(consentTool, makeConfig(), false)).toBe(false)
    const outcome = await simulateApiCall(chain, consentTool, modelInput, { context, client })
    expect(outcome.refused).toBe(true)
    expect(call).not.toHaveBeenCalled()
  })

  it('refuses, and never calls the API, when the human declines', async () => {
    const { context, client, call, elicit } = makeContext({
      canElicit: true,
      answer: { action: 'decline' },
    })
    const outcome = await simulateApiCall(createGuardChain(), consentTool, modelInput, {
      context,
      client,
    })
    expect(outcome.refused).toBe(true)
    if (outcome.refused) expect(outcome.reason).toMatch(/nothing was sent and nothing was charged/)
    expect(elicit).toHaveBeenCalledTimes(1)
    expect(call).not.toHaveBeenCalled()
  })

  it.each(notAYes)('refuses when the human %s', async (_label, answer) => {
    const { context, client, call } = makeContext({ canElicit: true, answer })
    const outcome = await simulateApiCall(createGuardChain(), consentTool, modelInput, {
      context,
      client,
    })
    expect(outcome.refused).toBe(true)
    expect(call).not.toHaveBeenCalled()
  })

  it('refuses when asking the human fails, even if the operator attested', async () => {
    const { context, client, call } = makeContext({
      canElicit: true,
      answer: new Error('the host closed the question'),
      config: { operatorAttestsConsent: true },
    })
    const outcome = await simulateApiCall(createGuardChain(), consentTool, modelInput, {
      context,
      client,
    })
    expect(outcome.refused).toBe(true)
    expect(call).not.toHaveBeenCalled()
  })

  it('allows with a consent record carrying the human purpose, and calls the API with it', async () => {
    const { context, client, call } = makeContext({
      canElicit: true,
      answer: accepted('loan onboarding'),
    })
    const before = Date.now()
    const outcome = await simulateApiCall(createGuardChain(), consentTool, modelInput, {
      context,
      client,
    })
    expect(outcome.refused).toBe(false)
    if (outcome.refused) return
    expect(outcome.decision.kind).toBe('allow')
    const consent = outcome.decision.kind === 'allow' ? outcome.decision.consent : undefined
    expect(consent).toMatchObject({ obtained: true, purpose: 'loan onboarding' })
    expect(Date.parse(consent?.at ?? '')).toBeGreaterThanOrEqual(before)
    expect(call).toHaveBeenCalledTimes(1)
    expect(call.mock.calls[0]?.[2]).toEqual({ consent })
  })

  it('trims the purpose the human typed', async () => {
    const { context } = makeContext({ canElicit: true, answer: accepted('  kyc check  ') })
    const decision = await createGuardChain().before(makeCall(consentTool), context)
    expect(decision.kind === 'allow' && decision.consent?.purpose).toBe('kyc check')
  })

  it('ignores a consent the model put in its arguments', async () => {
    // Declined by the human: the model's own "obtained: true" changes nothing.
    const declined = makeContext({ canElicit: true, answer: { action: 'decline' } })
    const refused = await createGuardChain().before(
      makeCall(consentTool, modelInput),
      declined.context,
    )
    expect(refused.kind).toBe('refuse')

    // Accepted by the human: the record is the human's purpose, never the model's.
    const agreed = makeContext({ canElicit: true, answer: accepted('human purpose') })
    const allowed = await createGuardChain().before(
      makeCall(consentTool, modelInput),
      agreed.context,
    )
    expect(allowed.kind === 'allow' && allowed.consent?.purpose).toBe('human purpose')

    // No way to ask and no flag: the model's claim does not unlock the tool.
    const silent = makeContext({ canElicit: false })
    const stuck = await createGuardChain().before(makeCall(consentTool, modelInput), silent.context)
    expect(stuck.kind).toBe('refuse')
  })

  it('asks the question the plan describes', async () => {
    const { context, elicit } = makeContext({ canElicit: true, answer: accepted('kyc') })
    await createGuardChain().before(makeCall(consentTool), context)
    const request = elicit.mock.calls[0]?.[0]
    expect(request?.message).toBe(
      'This check (PAN verification) uses the personal details of someone else. Confirm that they agreed to it, and say what for.',
    )
    expect(request?.requestedSchema.required).toEqual(['confirmed', 'purpose'])
    expect(request?.requestedSchema.properties['purpose']).toMatchObject({
      type: 'string',
      minLength: 1,
      maxLength: 64,
      default: 'verification',
    })
    expect(request?.requestedSchema.properties['confirmed']).toMatchObject({ type: 'boolean' })
  })

  it('hides a consent-bound tool when nobody can give consent, and shows it otherwise', () => {
    const chain = createGuardChain()
    expect(chain.visible(consentTool, makeConfig(), false)).toBe(false)
    expect(chain.visible(consentTool, makeConfig(), true)).toBe(true)
    expect(chain.visible(consentTool, makeConfig({ operatorAttestsConsent: true }), false)).toBe(
      true,
    )
    // A tool that needs no consent is always listed.
    expect(chain.visible(makeTool(), makeConfig(), false)).toBe(true)
  })

  it('allows with the configured purpose when the operator attested and the client cannot ask', async () => {
    const { context, client, call, elicit } = makeContext({
      canElicit: false,
      config: { operatorAttestsConsent: true, operatorConsentPurpose: 'loan servicing' },
    })
    const outcome = await simulateApiCall(createGuardChain(), consentTool, modelInput, {
      context,
      client,
    })
    expect(outcome.refused).toBe(false)
    if (outcome.refused || outcome.decision.kind !== 'allow') return
    expect(outcome.decision.consent).toMatchObject({ obtained: true, purpose: 'loan servicing' })
    expect(elicit).not.toHaveBeenCalled()
    expect(call).toHaveBeenCalledTimes(1)
  })

  it('still asks the human when the operator attested too, and the human wins', async () => {
    const config = { operatorAttestsConsent: true, operatorConsentPurpose: 'loan servicing' }
    const no = makeContext({ canElicit: true, answer: { action: 'decline' }, config })
    expect((await createGuardChain().before(makeCall(consentTool), no.context)).kind).toBe('refuse')
    expect(no.elicit).toHaveBeenCalledTimes(1)

    const yes = makeContext({ canElicit: true, answer: accepted('fraud review'), config })
    const decision = await createGuardChain().before(makeCall(consentTool), yes.context)
    expect(decision.kind === 'allow' && decision.consent?.purpose).toBe('fraud review')
  })

  it.each(['', '   ', 'x'.repeat(65)])(
    'refuses an operator purpose that is not 1 to 64 characters (case %#)',
    async (operatorConsentPurpose) => {
      const { context } = makeContext({
        config: { operatorAttestsConsent: true, operatorConsentPurpose },
      })
      const decision = await createGuardChain().before(makeCall(consentTool), context)
      expect(decision.kind).toBe('refuse')
    },
  )

  it('asks nothing for a call that needs no consent', async () => {
    const { context, elicit } = makeContext({ canElicit: true, answer: { action: 'decline' } })
    const decision = await createGuardChain().before(makeCall(makeTool()), context)
    expect(decision).toEqual({ kind: 'allow' })
    expect(elicit).not.toHaveBeenCalled()
  })
})
