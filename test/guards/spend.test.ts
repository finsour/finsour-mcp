import { describe, expect, it } from 'vitest'
import type { ElicitResult } from '../../src/contract'
import { createGuardChain } from '../../src/guards/chain'
import { formatRupees } from '../../src/guards/spend'
import {
  makeBilling,
  makeCall,
  makeContext,
  makeResponse,
  makeTool,
  simulateApiCall,
  type ContextOptions,
} from './helpers'

/** A production session: the key was allowed, the default cap is ₹100 and calls over ₹10 are confirmed. */
const production = (options: ContextOptions = {}) =>
  makeContext({
    ...options,
    environment: 'production',
    config: { allowProduction: true, ...options.config },
  })

// Everything short of a clear yes to the spending question.
const notAYes: Array<[string, ElicitResult]> = [
  ['declines', { action: 'decline' }],
  ['cancels', { action: 'cancel' }],
  ['accepts without confirming', { action: 'accept', content: { confirm: false } }],
  ['accepts with the text "true"', { action: 'accept', content: { confirm: 'true' } }],
  ['accepts with nothing ticked', { action: 'accept' }],
]

const rupees = (amount: number) => makeTool({ priceMinor: amount * 100 })

describe('spend guard', () => {
  // The red-proof: take spendGuard out of the chain and this test fails by name.
  it('refuses when the spend guard is in the chain', async () => {
    const { context, client, call } = production({ spentMinor: 9_800 })
    // ₹5 on top of ₹98 is ₹103, over the ₹100 cap.
    const outcome = await simulateApiCall(createGuardChain(), rupees(5), {}, { context, client })
    expect(outcome.refused).toBe(true)
    if (outcome.refused) {
      expect(outcome.reason).toContain('--max-spend')
      expect(outcome.reason).toContain('₹100.00')
      expect(outcome.reason).toContain('₹98.00')
    }
    expect(call).not.toHaveBeenCalled()
  })

  it('allows a call that lands exactly on the cap, and refuses one paise more', async () => {
    const chain = createGuardChain()
    const exact = production({ spentMinor: 9_500 })
    expect((await chain.before(makeCall(rupees(5)), exact.context)).kind).toBe('allow')
    const over = production({ spentMinor: 9_501 })
    expect((await chain.before(makeCall(rupees(5)), over.context)).kind).toBe('refuse')
  })

  it('checks the cap before it asks the human anything', async () => {
    const { context, elicit } = production({
      canElicit: true,
      answer: { action: 'accept', content: { confirm: true } },
      spentMinor: 9_000,
    })
    // ₹20 is above the ₹10 confirmation line AND over the cap: refused without a question.
    const decision = await createGuardChain().before(makeCall(rupees(20)), context)
    expect(decision.kind).toBe('refuse')
    expect(elicit).not.toHaveBeenCalled()
  })

  it('refuses a call above --confirm-above when the client cannot ask, naming the flag', async () => {
    const { context, client, call } = production({ canElicit: false })
    const outcome = await simulateApiCall(createGuardChain(), rupees(12), {}, { context, client })
    expect(outcome.refused).toBe(true)
    if (outcome.refused) {
      expect(outcome.reason).toContain('--confirm-above')
      expect(outcome.reason).toContain('₹12.00')
    }
    expect(call).not.toHaveBeenCalled()
  })

  it('asks the human to confirm a call above --confirm-above, and goes ahead on yes', async () => {
    const { context, client, call, elicit } = production({
      canElicit: true,
      answer: { action: 'accept', content: { confirm: true } },
    })
    const outcome = await simulateApiCall(createGuardChain(), rupees(12), {}, { context, client })
    expect(outcome.refused).toBe(false)
    expect(call).toHaveBeenCalledTimes(1)
    const request = elicit.mock.calls[0]?.[0]
    expect(request?.message).toBe('This call costs ₹12.00 from your production wallet. Go ahead?')
    expect(request?.requestedSchema.required).toEqual(['confirm'])
  })

  it.each(notAYes)(
    'refuses a call above --confirm-above when the human %s',
    async (_label, answer) => {
      const { context, client, call } = production({ canElicit: true, answer })
      const outcome = await simulateApiCall(createGuardChain(), rupees(12), {}, { context, client })
      expect(outcome.refused).toBe(true)
      expect(call).not.toHaveBeenCalled()
    },
  )

  it('refuses when asking the human fails', async () => {
    const { context } = production({ canElicit: true, answer: new Error('the host went away') })
    const decision = await createGuardChain().before(makeCall(rupees(12)), context)
    expect(decision.kind).toBe('refuse')
  })

  it('does not ask about a call at or below --confirm-above', async () => {
    const { context, elicit } = production({ canElicit: true })
    expect((await createGuardChain().before(makeCall(rupees(10)), context)).kind).toBe('allow')
    expect(elicit).not.toHaveBeenCalled()
  })

  it('applies no checks in the sandbox, where the credit is test credit', async () => {
    const { context, client, call, elicit } = makeContext({
      environment: 'sandbox',
      canElicit: true,
      spentMinor: 1_000_000,
    })
    const outcome = await simulateApiCall(
      createGuardChain(),
      makeTool({ priceMinor: 99_999_900 }),
      {},
      { context, client },
    )
    expect(outcome.refused).toBe(false)
    expect(elicit).not.toHaveBeenCalled()
    expect(call).toHaveBeenCalledTimes(1)
  })

  it('applies no checks to a call that is not billable', async () => {
    const { context, elicit } = production({ canElicit: true, spentMinor: 10_000 })
    const free = makeTool({ billable: false, priceMinor: null })
    expect((await createGuardChain().before(makeCall(free), context)).kind).toBe('allow')
    expect(elicit).not.toHaveBeenCalled()
  })

  it('refuses a billable call whose price is not known', async () => {
    const { context } = production()
    const unpriced = makeTool({ billable: true, priceMinor: null })
    const decision = await createGuardChain().before(makeCall(unpriced), context)
    expect(decision.kind).toBe('refuse')
    if (decision.kind === 'refuse') expect(decision.reason).toMatch(/price .* not known/)
  })

  describe('after', () => {
    it('adds the charge the platform captured to the session total', () => {
      const { context, session } = production()
      const chain = createGuardChain()
      chain.after(makeCall(rupees(5)), makeResponse({}, makeBilling('500')), context)
      chain.after(makeCall(rupees(5)), makeResponse({}, makeBilling('250')), context)
      expect(session.spentMinor).toBe(750)
    })

    it('counts what was captured, not what the price list said', () => {
      const { context, session } = production()
      createGuardChain().after(makeCall(rupees(5)), makeResponse({}, makeBilling('800')), context)
      expect(session.spentMinor).toBe(800)
    })

    it('adds nothing for a pending charge, whose amount is "0"', () => {
      const { context, session } = production({ spentMinor: 100 })
      const pending = makeBilling('0', { pending: true })
      createGuardChain().after(makeCall(rupees(5)), makeResponse({}, pending), context)
      expect(session.spentMinor).toBe(100)
    })

    it('adds nothing in the sandbox', () => {
      const { context, session } = makeContext({ environment: 'sandbox' })
      createGuardChain().after(makeCall(rupees(5)), makeResponse({}, makeBilling('500')), context)
      expect(session.spentMinor).toBe(0)
    })

    it('adds nothing when the response has no billing and the tool is not billable', () => {
      const { context, session } = production()
      const free = makeTool({ billable: false, priceMinor: null })
      createGuardChain().after(makeCall(free), makeResponse({}), context)
      expect(session.spentMinor).toBe(0)
    })

    // The platform can turn billing metadata off (`edge.response.includeBillingMeta`). Counting nothing then would
    // leave the cap blind to every call in production.
    it('counts the listed price when the platform sends no billing', () => {
      const { context, session } = production()
      const chain = createGuardChain()
      chain.after(makeCall(rupees(5)), makeResponse({}), context)
      expect(session.spentMinor).toBe(500)
      // A replay of a call already counted adds nothing, with or without the metadata.
      const key = 'mcp-no-billing-replay'
      chain.after(
        makeCall(rupees(5)),
        makeResponse({}, undefined, { idempotencyKey: key }),
        context,
      )
      chain.after(
        makeCall(rupees(5)),
        makeResponse({}, undefined, { idempotencyKey: key, replayed: true }),
        context,
      )
      expect(session.spentMinor).toBe(1000)
      // A billable tool with no listed price counts nothing, and does not throw.
      chain.after(makeCall(makeTool({ priceMinor: null })), makeResponse({}), context)
      expect(session.spentMinor).toBe(1000)
    })

    it('adds nothing when neither the tool nor the platform says it was billable', () => {
      const { context, session } = production()
      const free = makeTool({ billable: false, priceMinor: null })
      const billing = makeBilling('0', { billable: false })
      createGuardChain().after(makeCall(free), makeResponse({}, billing), context)
      expect(session.spentMinor).toBe(0)
    })

    it('counts the listed price when the charged amount cannot be read', () => {
      const { context, session } = production()
      const garbled = makeBilling('five rupees')
      createGuardChain().after(makeCall(rupees(5)), makeResponse({}, garbled), context)
      expect(session.spentMinor).toBe(500)
    })

    it('counts a replay of a call it already counted only once', () => {
      const { context, session } = production()
      const chain = createGuardChain()
      const key = 'mcp-replay-fixture'
      chain.after(
        makeCall(rupees(5)),
        makeResponse({}, makeBilling('500'), { idempotencyKey: key }),
        context,
      )
      chain.after(
        makeCall(rupees(5)),
        makeResponse({}, makeBilling('500'), { idempotencyKey: key, replayed: true }),
        context,
      )
      expect(session.spentMinor).toBe(500)
    })

    it('counts a replay of a call whose first answer was never seen', () => {
      const { context, session } = production()
      // The first attempt ended in OUTCOME_UNCERTAIN, so `after` never ran for it; the retry's replay is the first sight.
      createGuardChain().after(
        makeCall(rupees(5)),
        makeResponse({}, makeBilling('500'), { idempotencyKey: 'mcp-unseen', replayed: true }),
        context,
      )
      expect(session.spentMinor).toBe(500)
    })

    it('lets the next call be refused once the totals reach the cap', async () => {
      const { context } = production()
      const chain = createGuardChain()
      for (let i = 0; i < 20; i += 1) {
        chain.after(makeCall(rupees(5)), makeResponse({}, makeBilling('500')), context)
      }
      expect(context.session.spentMinor).toBe(10_000)
      expect((await chain.before(makeCall(rupees(1)), context)).kind).toBe('refuse')
    })
  })
})

describe('formatRupees', () => {
  it('prints whole paise as rupees without going through a float', () => {
    expect(formatRupees(0)).toBe('₹0.00')
    expect(formatRupees(5)).toBe('₹0.05')
    expect(formatRupees(1250)).toBe('₹12.50')
    expect(formatRupees('10000')).toBe('₹100.00')
    expect(formatRupees('0005')).toBe('₹0.05')
    expect(formatRupees('900719925474099300')).toBe('₹9007199254740993.00')
  })

  it('prints a question mark for anything that is not whole paise', () => {
    expect(formatRupees(-1)).toBe('₹?')
    expect(formatRupees(1.5)).toBe('₹?')
    expect(formatRupees('12.50')).toBe('₹?')
    expect(formatRupees('')).toBe('₹?')
  })
})
