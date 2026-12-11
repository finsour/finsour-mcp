// The spend guard: a session in production cannot spend more than its cap, and big calls are confirmed by a human.
//
// WHY: in production every billable call takes real money from the wallet, and a model can call tools in a loop,
// retry, or fan out. Two limits stand between it and the balance:
//   - `--max-spend` (default ₹100) is a hard cap on what this session may capture. A call that would take the total
//     past it is refused, and only restarting the server with a higher cap lifts it. The model cannot raise it.
//   - `--confirm-above` (default ₹10) is the price over which a human must say yes to each call. If the client cannot
//     ask, the call is refused rather than allowed: "nobody was there to say no" is not permission.
// The cap is checked first. There is no point asking a person to confirm a call that would be refused anyway.
//
// WHY sandbox is skipped: sandbox credit is test credit. Nothing real is spent, and asking a person to confirm test
// money would only teach them to click through the question that matters in production.
//
// WHY the total is counted from the response (`meta.billing.chargedMinor`) and not from the price list: the response is
// what the platform actually captured, including a price that changed since the products were listed.
//
// Known limits, stated so nobody assumes more than is here:
//   - Calls in flight are not reserved. Two parallel calls can both pass the cap check before either is counted, so the
//     cap can be overshot by the calls in flight. Reserving would need a hook for a call that fails, and `after` only
//     runs on success, so a failed call would leak its reservation and lock the session. The platform's own balance
//     check still applies.
//   - A response marked `pending` has captured nothing yet and adds "0". It is counted when it is settled.
//   - A response with no billing metadata (the platform's `edge.response.includeBillingMeta` setting can turn it off)
//     counts the tool's listed price when the tool is billable, because the actual charge cannot be read.
//
// Rejected: counting a replay twice. A replay (the same idempotency key sent again, as `finsour_retry_request` does)
// carries the original charge, and that money left the wallet once. A replay is counted only if its key has not been
// counted in this session, which is the case when the first answer was lost to an `OUTCOME_UNCERTAIN`.

import type { BillingMeta } from '@finsour/sdk'
import type { ElicitResult, Guard, GuardDecision, SessionState } from '../contract'

const ALLOW: GuardDecision = { kind: 'allow' }

function refuse(reason: string): GuardDecision {
  return { kind: 'refuse', reason }
}

const DIGITS = /^\d+$/

/**
 * `1250` → `₹12.50`. Money here is whole paise held as a number or a decimal string; this never goes through a float.
 * A value that is not a whole non-negative number prints as `₹?` rather than as a wrong figure.
 */
export function formatRupees(minor: number | string): string {
  let digits: string | null = null
  if (typeof minor === 'number') {
    if (Number.isSafeInteger(minor) && minor >= 0) digits = String(minor)
  } else if (DIGITS.test(minor)) {
    digits = minor
  }
  if (digits === null) return '₹?'
  const padded = digits.replace(/^0+(?=\d)/, '').padStart(3, '0')
  return `₹${padded.slice(0, -2)}.${padded.slice(-2)}`
}

const NOT_CONFIRMED = refuse(
  'Spending was not confirmed, so nothing was sent and nothing was charged.',
)

/** Idempotency keys already counted, per session, so a replay of a counted call adds nothing. */
const countedKeys = new WeakMap<SessionState, Set<string>>()
const COUNTED_KEYS_LIMIT = 5000

function alreadyCounted(session: SessionState, key: string, replayed: boolean): boolean {
  let keys = countedKeys.get(session)
  if (keys === undefined) {
    keys = new Set<string>()
    countedKeys.set(session, keys)
  }
  const seen = keys.has(key)
  keys.add(key)
  if (keys.size > COUNTED_KEYS_LIMIT) {
    const oldest = keys.values().next()
    if (!oldest.done) keys.delete(oldest.value)
  }
  return replayed && seen
}

/**
 * What a response added to the session's total. An unreadable amount counts the listed price, or nothing if there is
 * none: when we cannot tell what was captured, the cap should lean towards having spent more.
 */
function chargedMinorOf(billing: BillingMeta, listedPriceMinor: number | null): number {
  const raw: unknown = billing.chargedMinor
  if (typeof raw === 'string' && DIGITS.test(raw)) return Number(raw)
  return listedPriceMinor ?? 0
}

export const spendGuard: Guard = {
  name: 'spend',
  async before(call, context) {
    if (context.environment !== 'production') return ALLOW
    if (!call.tool.billable) return ALLOW

    const price = call.tool.priceMinor
    if (price === null) {
      return refuse(
        `The price of ${call.tool.title} is not known, so it cannot be checked against the spending cap. Nothing was sent.`,
      )
    }

    const { maxSpendMinor, confirmAboveMinor } = context.config
    const spent = context.session.spentMinor
    if (spent + price > maxSpendMinor) {
      return refuse(
        `This call costs ${formatRupees(price)} and would take this session past its spending cap of ${formatRupees(maxSpendMinor)} (${formatRupees(spent)} spent so far). Nothing was sent. To go on, restart the server with a higher --max-spend <rupees>.`,
      )
    }

    if (price > confirmAboveMinor) {
      if (!context.canElicit) {
        return refuse(
          `This call costs ${formatRupees(price)}, which is above the ${formatRupees(confirmAboveMinor)} this server confirms first, and this client cannot ask you. Nothing was sent. To allow calls this size without asking, restart the server with --confirm-above <rupees> set at or above ${formatRupees(price)}.`,
        )
      }
      let answer: ElicitResult
      try {
        answer = await context.elicit({
          message: `This call costs ${formatRupees(price)} from your production wallet. Go ahead?`,
          requestedSchema: {
            type: 'object',
            properties: { confirm: { type: 'boolean', title: 'Go ahead and spend this' } },
            required: ['confirm'],
          },
        })
      } catch {
        return NOT_CONFIRMED
      }
      if (answer.action !== 'accept' || answer.content?.['confirm'] !== true) return NOT_CONFIRMED
    }

    return ALLOW
  },
  after(call, response, context) {
    if (context.environment !== 'production') return
    const billing = response.meta?.billing
    if (billing === undefined) {
      // The platform may send no billing metadata (`edge.response.includeBillingMeta` off). Counting nothing then would
      // leave the cap blind to every call, so a billable tool counts its listed price (or "0" if it has none).
      if (!call.tool.billable) return
      if (alreadyCounted(context.session, response.idempotencyKey, response.replayed)) return
      context.session.spentMinor += call.tool.priceMinor ?? 0
      return
    }
    // Skip only when both the product list and the platform say nothing was billable.
    if (!billing.billable && !call.tool.billable) return
    if (alreadyCounted(context.session, response.idempotencyKey, response.replayed)) return
    context.session.spentMinor += chargedMinorOf(billing, call.tool.priceMinor)
  },
}
