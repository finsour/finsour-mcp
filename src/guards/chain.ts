// The guard chain: the six guards, run in the order the contract fixes, behind one object.
//
// WHY one chain: every tool that touches the API or a file goes through the same six checks, and a check that one
// path forgets is a bypass. B4's `runApiCall` and this lane's document tool both call this object and nothing else.
//
// WHY the order is GUARD_ORDER and not the order written below: cheap refusals come first and the questions to a human
// come last, so nobody is asked to confirm a call that would be refused anyway (consent is asked before money). The
// list is sorted into that order once, here, so reshuffling `ALL_GUARDS` cannot change what runs first.
//
// WHY a guard that throws is NOT turned into a refusal: it propagates, and the call fails closed because no `allow` was
// ever produced. Turning it into a polite refusal would hide a defect in a guard, and a test of "this is refused" would
// pass for the wrong reason.
//
// Deleting a guard from `ALL_GUARDS` makes that guard's own refusal test fail by name (each is called "refuses when the
// <name> guard is in the chain"). `CHAIN_GUARDS` is exported so a test can also check that none is missing.

import { GUARD_ORDER, type Guard, type GuardChain, type GuardDecision } from '../contract'
import { consentGuard } from './consent'
import { filesGuard } from './files'
import { pennyDropGuard } from './penny-drop'
import { productionGuard } from './production'
import { redactGuard } from './redact'
import { spendGuard } from './spend'

const ALL_GUARDS: readonly Guard[] = [
  productionGuard,
  pennyDropGuard,
  filesGuard,
  consentGuard,
  spendGuard,
  redactGuard,
]

/** The guards in `GUARD_ORDER`. A guard missing from `ALL_GUARDS` is missing here, and its refusal test fails. */
export const CHAIN_GUARDS: readonly Guard[] = GUARD_ORDER.flatMap((name) =>
  ALL_GUARDS.filter((guard) => guard.name === name),
)

export function createGuardChain(): GuardChain {
  return {
    onStart(config, environment) {
      for (const guard of CHAIN_GUARDS) guard.onStart?.(config, environment)
    },

    visible(tool, config, canElicit) {
      return CHAIN_GUARDS.every((guard) => guard.visible?.(tool, config, canElicit) ?? true)
    },

    async before(call, context) {
      let consent: Extract<GuardDecision, { kind: 'allow' }>['consent']
      for (const guard of CHAIN_GUARDS) {
        if (guard.before === undefined) continue
        // Sequential on purpose: the guards run in order and the first refusal stops the rest.
        // eslint-disable-next-line no-await-in-loop
        const decision = await guard.before(call, context)
        if (decision.kind === 'refuse') return decision
        // Only the consent guard may vouch for consent; no other guard's record is believed.
        if (guard.name === 'consent' && decision.consent !== undefined) consent = decision.consent
      }
      return consent === undefined ? { kind: 'allow' } : { kind: 'allow', consent }
    },

    after(call, response, context) {
      // Every `after` first (spend reads the charge off the response), then every `transform` over the data.
      for (const guard of CHAIN_GUARDS) guard.after?.(call, response, context)
      let data: unknown = response.data
      for (const guard of CHAIN_GUARDS) {
        if (guard.transform !== undefined) data = guard.transform(call, data)
      }
      return data
    },
  }
}
