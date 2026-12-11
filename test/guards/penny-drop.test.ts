import { describe, expect, it } from 'vitest'
import type { EnableableFeature } from '../../src/contract'
import { createGuardChain } from '../../src/guards/chain'
import { makeCall, makeConfig, makeContext, makePennyDropTool, makeTool } from './helpers'

describe('penny-drop guard', () => {
  // The red-proof: take pennyDropGuard out of the chain and this test fails by name.
  it('refuses when the penny-drop guard is in the chain', async () => {
    const chain = createGuardChain()
    const { context, call } = makeContext()
    const tool = makePennyDropTool()

    // Hidden from the list...
    expect(chain.visible(tool, makeConfig(), true)).toBe(false)
    // ...and refused by id, which is how `call_api` could reach it.
    const decision = await chain.before(makeCall(tool), context)
    expect(decision.kind).toBe('refuse')
    if (decision.kind === 'refuse') expect(decision.reason).toContain('--enable penny-drop')
    expect(call).not.toHaveBeenCalled()
  })

  it('shows and allows it once --enable penny-drop is set', async () => {
    const chain = createGuardChain()
    const enabled = new Set<EnableableFeature>(['penny-drop'])
    const { context } = makeContext({ config: { enabled } })
    expect(chain.visible(makePennyDropTool(), makeConfig({ enabled }), true)).toBe(true)
    expect((await chain.before(makeCall(makePennyDropTool()), context)).kind).toBe('allow')
  })

  it('leaves every other API alone', async () => {
    const chain = createGuardChain()
    const bankAccount = makeTool({ operationId: 'banking.bankAccount', family: 'banking' })
    expect(chain.visible(bankAccount, makeConfig(), true)).toBe(true)
    const { context } = makeContext()
    expect((await chain.before(makeCall(bankAccount), context)).kind).toBe('allow')
  })
})
