// The penny-drop guard: bank account penny drop is off unless the operator turned it on.
//
// WHY: penny drop proves a bank account exists by depositing ₹1 into it. Every other API here only reads; this one
// changes something in the outside world, in an account that may belong to a stranger, and the deposit cannot be taken
// back. A model that reads "verify this account" loosely must not be able to cause one, so the operator opts in with
// `--enable penny-drop` and nobody else can.
//
// WHY two places: `visible` hides the tool so the model never plans around it. That is a convenience, not a lock,
// because `call_api` (the `--dynamic` meta-tool) can name any operation by id without it ever being listed. `before`
// is the lock: it refuses the operation wherever the call came from.

import type { Guard, GuardDecision } from '../contract'

export const PENNY_DROP_OPERATION = 'banking.bankAccountPennyDrop'

const ALLOW: GuardDecision = { kind: 'allow' }

const REFUSED: GuardDecision = {
  kind: 'refuse',
  reason:
    'Bank account penny drop deposits ₹1 into the account it checks, so it is switched off. The person who runs this server can turn it on with --enable penny-drop. Nothing was sent.',
}

export const pennyDropGuard: Guard = {
  name: 'penny-drop',
  visible(tool, config) {
    return tool.operationId !== PENNY_DROP_OPERATION || config.enabled.has('penny-drop')
  },
  async before(call, context) {
    if (call.operationId !== PENNY_DROP_OPERATION) return ALLOW
    return context.config.enabled.has('penny-drop') ? ALLOW : REFUSED
  },
}
