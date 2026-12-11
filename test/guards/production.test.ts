import { describe, expect, it } from 'vitest'
import { StartupRefused } from '../../src/contract'
import { createGuardChain } from '../../src/guards/chain'
import { makeConfig } from './helpers'

describe('production guard', () => {
  // The red-proof: take productionGuard out of the chain and this test fails by name.
  it('refuses when the production guard is in the chain', () => {
    const chain = createGuardChain()
    expect(() => chain.onStart(makeConfig({ allowProduction: false }), 'production')).toThrow(
      StartupRefused,
    )
    expect(() => chain.onStart(makeConfig({ allowProduction: false }), 'production')).toThrow(
      /fs_live_.*--allow-production/,
    )
  })

  it('lets a production key start once the operator passed --allow-production', () => {
    expect(() =>
      createGuardChain().onStart(makeConfig({ allowProduction: true }), 'production'),
    ).not.toThrow()
  })

  it('has no objection to a sandbox key, with or without the flag', () => {
    const chain = createGuardChain()
    expect(() => chain.onStart(makeConfig({ allowProduction: false }), 'sandbox')).not.toThrow()
    expect(() => chain.onStart(makeConfig({ allowProduction: true }), 'sandbox')).not.toThrow()
  })
})
