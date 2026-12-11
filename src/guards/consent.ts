// The consent guard: only a human, or the operator who started the server, can say that a person agreed.
//
// WHY: some checks use the personal details of someone who is not in the conversation (a PAN, a mobile number, a
// UPI address, a scanned card). The platform requires a consent record for them, and `consent.obtained: true` is a
// statement of fact that somebody must stand behind. A language model cannot stand behind it: it would write `true` to
// make the call go through. So this guard NEVER reads the model's tool arguments. The tools' input schemas do not even
// carry `options`, and this guard would ignore a `consent` object that arrived anyway.
//
// The two sources it accepts:
//   1. The human, by MCP elicitation, asked every time. They confirm and give a purpose (1 to 64 characters). When the
//      client can ask, it asks even if the operator also started the server with the flag, because the answer of the
//      person at the keyboard is stronger than a switch set once at launch.
//   2. The operator, by `--operator-attests-consent`, for clients that cannot ask. They are declaring that every
//      consent-bound call this server makes has the person's consent, and they supply the purpose
//      (`--consent-purpose`). Without elicitation and without the flag the tools are hidden, and refused if reached
//      by id.
//
// Anything but a clear "yes" from the human is a refusal: decline, cancel, an unticked box, a missing or over-long
// purpose, and an elicitation that fails. A failed question is not consent, and falling back to the operator's flag
// after the human was asked and did not answer would turn "no answer" into "yes".

import { CONSENT_PURPOSE_MAX_LENGTH } from '@finsour/sdk'
import type { ElicitRequest, ElicitResult, Guard, GuardDecision, ToolDef } from '../contract'

const ALLOW: GuardDecision = { kind: 'allow' }

function refuse(reason: string): GuardDecision {
  return { kind: 'refuse', reason }
}

const NOT_CONFIRMED = refuse(
  'Consent was not confirmed, so nothing was sent and nothing was charged.',
)

const CANNOT_ASK = refuse(
  'This check uses the personal details of someone else and needs their consent, and this client cannot ask for it. The person who runs the server can start it with --operator-attests-consent if they have that consent. Nothing was sent.',
)

/** A purpose is 1 to 64 characters once trimmed; anything else is not a purpose. */
function purposeFrom(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const purpose = value.trim()
  return purpose.length >= 1 && purpose.length <= CONSENT_PURPOSE_MAX_LENGTH ? purpose : null
}

function consentQuestion(tool: ToolDef): ElicitRequest {
  return {
    message: `This check (${tool.title}) uses the personal details of someone else. Confirm that they agreed to it, and say what for.`,
    requestedSchema: {
      type: 'object',
      properties: {
        confirmed: { type: 'boolean', title: 'The person agreed to this check' },
        purpose: {
          type: 'string',
          title: 'Purpose',
          minLength: 1,
          maxLength: CONSENT_PURPOSE_MAX_LENGTH,
          default: 'verification',
        },
      },
      required: ['confirmed', 'purpose'],
    },
  }
}

export const consentGuard: Guard = {
  name: 'consent',
  visible(tool, config, canElicit) {
    return !tool.consentRequired || canElicit || config.operatorAttestsConsent
  },
  async before(call, context) {
    if (!call.tool.consentRequired) return ALLOW

    if (context.canElicit) {
      let answer: ElicitResult
      try {
        answer = await context.elicit(consentQuestion(call.tool))
      } catch {
        return NOT_CONFIRMED
      }
      const purpose = purposeFrom(answer.content?.['purpose'])
      if (
        answer.action === 'accept' &&
        answer.content?.['confirmed'] === true &&
        purpose !== null
      ) {
        return { kind: 'allow', consent: { obtained: true, purpose, at: new Date().toISOString() } }
      }
      return NOT_CONFIRMED
    }

    if (context.config.operatorAttestsConsent) {
      const purpose = purposeFrom(context.config.operatorConsentPurpose)
      if (purpose === null) {
        return refuse(
          `The consent purpose this server was started with is not valid (it must be 1 to ${CONSENT_PURPOSE_MAX_LENGTH} characters), so nothing was sent.`,
        )
      }
      return { kind: 'allow', consent: { obtained: true, purpose, at: new Date().toISOString() } }
    }

    return CANNOT_ASK
  },
}
