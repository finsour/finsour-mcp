// The chain as a whole: the six guards are all in it, in GUARD_ORDER, and the pieces fit together.
// Each guard's own refusal test ("refuses when the <name> guard is in the chain") lives in that guard's file.

import { describe, expect, it } from 'vitest'
import { GUARD_ORDER } from '../../src/contract'
import { CHAIN_GUARDS, createGuardChain } from '../../src/guards/chain'
import {
  makeBilling,
  makeCall,
  makeConsentTool,
  makeContext,
  makePennyDropTool,
  makeResponse,
  makeTool,
} from './helpers'

describe('createGuardChain', () => {
  it('holds all six guards, in GUARD_ORDER', () => {
    expect(CHAIN_GUARDS.map((guard) => guard.name)).toEqual([...GUARD_ORDER])
  })

  it('starts quietly for a sandbox key', () => {
    expect(() => createGuardChain().onStart(makeContext().config, 'sandbox')).not.toThrow()
  })

  it('hides a tool when any one guard hides it', () => {
    const chain = createGuardChain()
    const config = makeContext().config
    expect(chain.visible(makeTool(), config, true)).toBe(true)
    // Penny drop is hidden by one guard; consent would allow it. One "no" is enough.
    expect(chain.visible(makePennyDropTool(), config, true)).toBe(false)
  })

  it('returns the first refusal, in GUARD_ORDER', async () => {
    // Penny drop is refused by its guard (second) and would also be refused by the spend guard (fifth).
    const { context } = makeContext({
      environment: 'production',
      config: { allowProduction: true },
      spentMinor: 9_999,
    })
    const decision = await createGuardChain().before(makeCall(makePennyDropTool()), context)
    expect(decision.kind).toBe('refuse')
    if (decision.kind === 'refuse') expect(decision.reason).toMatch(/penny drop/i)
  })

  it('does not ask the human anything when an earlier guard has already refused', async () => {
    // A document tool with no files folder: the files guard refuses before consent could be asked.
    const tool = makeConsentTool({ kind: 'document', operationId: 'documents.panCard' })
    const { context, elicit } = makeContext({ canElicit: true, answer: { action: 'accept' } })
    const decision = await createGuardChain().before(makeCall(tool), context)
    expect(decision.kind).toBe('refuse')
    expect(elicit).not.toHaveBeenCalled()
  })

  it('returns the consent record the human gave, and only that', async () => {
    const { context } = makeContext({
      canElicit: true,
      answer: { action: 'accept', content: { confirmed: true, purpose: 'loan onboarding' } },
    })
    const decision = await createGuardChain().before(makeCall(makeConsentTool()), context)
    expect(decision.kind).toBe('allow')
    if (decision.kind === 'allow') {
      expect(decision.consent).toMatchObject({ obtained: true, purpose: 'loan onboarding' })
    }
    const plain = await createGuardChain().before(makeCall(makeTool()), context)
    expect(plain).toEqual({ kind: 'allow' })
  })

  it('counts the charge, then redacts the data it returns', () => {
    const { context, session } = makeContext({
      environment: 'production',
      config: { allowProduction: true },
    })
    const call = makeCall(makeTool())
    const response = makeResponse(
      { found: true, ownerName: 'Test Person One', registeredOn: '2020-01-15' },
      makeBilling('500'),
    )
    const data = createGuardChain().after(call, response, context)
    expect(data).toEqual({ found: true, ownerName: '[redacted]', registeredOn: '2020-01-15' })
    expect(session.spentMinor).toBe(500)
  })
})
