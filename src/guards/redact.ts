// The redact guard: the model sees outcomes, not the personal details of the people behind them.
//
// WHY: an assistant host may be outside India, and the platform's rule is that verification data stays in India. A
// model almost never needs a name, a date of birth, an address, a photo or a mobile number to do its job; it needs
// "found", a status, whether two things match, a masked number, a registration or expiry date. So those are removed
// from every result before the model reads it. There is no switch to turn this off in v1: a full-data mode needs a
// legal check that nothing else waits for (decision 9, `../finsour-sdk/DECISIONS.md`).
//
// WHAT replaces a value: the string "[redacted]", not a missing key. The model can then tell "there was a name and you
// may not have it" from "there was no name", and does not go looking for it by other means. `null` is left as `null`,
// because "no value" is itself an outcome and hides nothing.
//
// HOW fields are chosen: by key name, because results come from many different APIs and OCR documents and share no
// schema. The rule is deliberately wide (every key ending or starting in "name", every key containing "address", ...)
// so that a field added to an API later is withheld until someone decides it is safe, instead of slipping through
// until someone notices. The cost is that a few harmless fields are withheld too (a financier's name, for one);
// the allowlist below holds the business names known to be safe. Rejected: a per-API list of fields to keep. It
// would fail open for any field it did not name.
//
// A redacted key whose value is an object or an array is replaced whole, so the nested parts do not survive on their
// own. A key that is not redacted is searched inside, so `owner.name` is reached through `owner`.
//
// The function is pure: it builds new objects and never changes its input.

import type { Guard } from '../contract'

const REDACTED = '[redacted]'

/** Deeper than any real answer. Past it the rest is withheld, so a hostile or broken answer cannot walk round the rules. */
const MAX_DEPTH = 64

/** Business and place names that are not about a person (lower case). They are kept even though they end in "name". */
const KEPT_NAMES: ReadonlySet<string> = new Set([
  'legalname',
  'tradename',
  'companyname',
  'tollplazaname',
  'plazaname',
  'bankname',
  'branchname',
])

/** A key containing any of these (lower case) is withheld. */
const WITHHELD_FRAGMENTS: readonly string[] = [
  'address',
  'dob',
  'dateofbirth',
  'birth',
  'photo',
  'image',
  'signature',
  'mobile',
  'phone',
  'email',
  'father',
  'mother',
  'spouse',
  'guardian',
  'fulltext',
  'rawtext',
  // The care-of line of an address: a relative's name and the relation, as written on the document.
  'careof',
  // Added with the 2026-11 API set: profile and enrichment answers (gender, contact blocks, signatories), and the
  // account holder / employee / patient / applicant of a document, whose key does not end in "name".
  'gender',
  'contact',
  'signator',
  'holder',
  'employee',
  'patient',
  'applicant',
  'surname',
  'givennames',
  'pincode',
  'pollingbooth',
]

function isWithheldKey(key: string): boolean {
  const lower = key.toLowerCase()
  // `maskedMobile`, `maskedNumber`, `maskedPan`: already reduced by the platform to what is safe to show.
  if (lower.startsWith('masked')) return false
  if (KEPT_NAMES.has(lower)) return false
  // `name`, `ownerName`, `holderName`, and the `name…` forms: `nameAtBank`, `nameOnPan`.
  if (lower.endsWith('name') || lower.startsWith('name')) return true
  return WITHHELD_FRAGMENTS.some((fragment) => lower.includes(fragment))
}

/**
 * What a document's `fields` may show the model. A document's fields are the document itself (names, numbers, balances,
 * line items, lab values), and they come under keys no rule can predict. So for them the rule is the other way round:
 * a field is withheld unless it is a masked number or is named here as not being about a person. A new field starts
 * withheld. The key rules above still apply on top of this.
 */
const KEPT_DOCUMENT_FIELDS: ReadonlySet<string> = new Set([
  'documenttype',
  'issuedate',
  'validtill',
  'dateofissue',
  'dateofexpiry',
  'mrzvalid',
  'billtype',
  'billdate',
  'duedate',
  'periodfrom',
  'periodto',
  'assessmentyear',
  'registrationdate',
  'incorporationdate',
  'registrationtype',
  'constitution',
  'enterprisetype',
  'majoractivity',
  'companytype',
  'registrar',
  'vehicleclasses',
  'fueltype',
  'chassislast5',
  'registrationnumber',
  'ifsc',
  'bankname',
  'invoicenumber',
  'invoicedate',
  'suppliergstin',
  'buyergstin',
  'merchantgstin',
  'sellergstin',
  'placeofsupply',
  'taxablevalue',
  'cgst',
  'sgst',
  'igst',
  'totalamount',
  'taxamount',
  'gstin',
  'udyamnumber',
  'cin',
  'irn',
  'qrverified',
  'documentdate',
  'documentnumber',
  'itemcount',
  'mainhsncode',
])

function keptDocumentField(key: string): boolean {
  const lower = key.toLowerCase()
  return lower.startsWith('masked') || KEPT_DOCUMENT_FIELDS.has(lower)
}

/** A lean document result (`fieldsToReview` is its mark) or an operation in the documents family. */
function isDocumentResult(operationId: string, value: object): boolean {
  return operationId.startsWith('documents.') || 'fieldsToReview' in value
}

function redactNode(value: unknown, depth: number, operationId: string): unknown {
  if (depth > MAX_DEPTH) return REDACTED
  if (Array.isArray(value)) {
    return value.map((item: unknown) => redactNode(item, depth + 1, operationId))
  }
  if (value === null || typeof value !== 'object') return value
  const document = isDocumentResult(operationId, value)
  // `Object.fromEntries` defines own properties, so a key spelled `__proto__` stays a plain key.
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]): [string, unknown] => {
      if (inner === null || inner === undefined) return [key, inner]
      if (isWithheldKey(key)) return [key, REDACTED]
      if (document && key === 'fields' && typeof inner === 'object' && !Array.isArray(inner)) {
        return [
          key,
          Object.fromEntries(
            Object.entries(inner).map(([field, fieldValue]): [string, unknown] => {
              if (fieldValue === null || fieldValue === undefined) return [field, fieldValue]
              if (!keptDocumentField(field) || isWithheldKey(field)) return [field, REDACTED]
              return [field, redactNode(fieldValue, depth + 2, operationId)]
            }),
          ),
        ]
      }
      return [key, redactNode(inner, depth + 1, operationId)]
    }),
  )
}

/**
 * Returns a copy of `data` with the personal details replaced by "[redacted]". `operationId` is part of the frozen
 * signature so a rule for one API can be added later without touching every caller; today every API gets the same
 * key rules, and a document result (an operation in the documents family, or any value that has `fieldsToReview`) also
 * has its `fields` filtered by allowlist.
 */
export function redactData(operationId: string, data: unknown): unknown {
  return redactNode(data, 0, operationId)
}

export const redactGuard: Guard = {
  name: 'redact',
  transform(call, data) {
    return redactData(call.operationId, data)
  },
}
