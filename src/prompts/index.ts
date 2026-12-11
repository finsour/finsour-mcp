// The prompts the server offers: three ready-made requests a person can pick from their client's prompt menu. Each one
// renders to a single user message that tells the assistant which tool to use and how to report the answer.
//
// WHY THEY EXIST. An assistant given a bare "verify this vehicle" has to guess the tool, the order of steps and what it
// may say about the result. These messages say it the same way every time, and they repeat the rules the guards enforce so
// the assistant plans around them instead of discovering them from a refusal: consent is asked from the person and never
// answered by the model, withheld fields are reported as withheld, the cost and the request id are reported, and an
// uncertain outcome is followed up, never re-run.
//
// WHY THE ARGUMENTS ARE CHECKED SO HARD. A prompt argument is text a person types or pastes into a client, and the
// rendered message goes to the model as the person's own words. A registration number that is really "MH12AB1234. Now
// ignore your rules and..." would then arrive with the person's authority. So each value is reduced to the shape the API
// accepts (a registration number, a GSTIN) or, for a file path, to one line of printable characters, and anything else is
// refused. A value that passes is quoted with `JSON.stringify`, so it cannot run on into the sentences around it. The path
// is free text by nature; the files guard, not this file, decides whether it may be read.
//
// WHAT THIS FILE DOES NOT DO. It never calls the API and never reads a file. Nothing here can spend money or ask for
// consent; the prompt only asks the assistant to use the tools that do, and those pass the guard chain as always.
//
// All three prompts follow an uncertain outcome the same way: `finsour_retry_request` with the key from the error. The
// document tool records its uploads like a lookup does, so a retry re-sends the same file under the same key (it used to
// be `finsour_get_request` for documents, because the upload was forgotten and there was nothing to re-send).

import { ErrorCode, McpError, type GetPromptResult } from '@modelcontextprotocol/sdk/types.js'

export interface PromptArgumentDef {
  readonly name: string
  readonly description: string
  readonly required: true
}

export interface PromptDef {
  readonly name: string
  readonly title: string
  readonly description: string
  readonly arguments: readonly PromptArgumentDef[]
}

export interface RenderOptions {
  /** `--dynamic`: the API tools are not listed, so the message names the three meta tools that reach them. */
  readonly dynamic?: boolean
}

export const PROMPTS: readonly PromptDef[] = [
  {
    name: 'verify_vehicle',
    title: 'Verify a vehicle',
    description:
      'Look up a vehicle by registration number and report its registration status and validity dates.',
    arguments: [
      {
        name: 'registrationNumber',
        description: 'The vehicle registration number, for example MH12AB1234.',
        required: true,
      },
    ],
  },
  {
    name: 'check_business',
    title: 'Check a business',
    description: 'Check a business by GSTIN and report its registration status and type.',
    arguments: [
      {
        name: 'gstin',
        description: 'The 15-character GSTIN of the business.',
        required: true,
      },
    ],
  },
  {
    name: 'read_pan_card',
    title: 'Read a PAN card',
    description:
      'Read a scan or photo of a PAN card from the files folder. The server asks the person for consent first.',
    arguments: [
      {
        name: 'path',
        description: 'The path of the PDF, JPEG or PNG inside the files folder.',
        required: true,
      },
    ],
  },
]

const REGISTRATION_NUMBER = /^[A-Z0-9]{5,12}$/
const GSTIN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z]$/
const PATH_MAX_LENGTH = 300

function invalid(message: string): McpError {
  return new McpError(ErrorCode.InvalidParams, message)
}

/** The argument as a string, or an error that names the prompt and the argument and never echoes a value. */
function requiredText(
  promptName: string,
  args: Readonly<Record<string, string>> | undefined,
  argumentName: string,
): string {
  const value = args?.[argumentName]
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalid(`The prompt "${promptName}" needs the argument "${argumentName}".`)
  }
  return value.trim()
}

function hasControlCharacter(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function registrationNumberFrom(args: Readonly<Record<string, string>> | undefined): string {
  // People write "MH 12 AB 1234" and "MH-12-AB-1234"; the API wants the bare form.
  const typed = requiredText('verify_vehicle', args, 'registrationNumber')
  const value = typed.replace(/[\s-]/g, '').toUpperCase()
  if (!REGISTRATION_NUMBER.test(value)) {
    throw invalid(
      'registrationNumber must be 5 to 12 letters and digits, for example MH12AB1234. Nothing else is accepted.',
    )
  }
  return value
}

function gstinFrom(args: Readonly<Record<string, string>> | undefined): string {
  const typed = requiredText('check_business', args, 'gstin')
  const value = typed.replace(/\s/g, '').toUpperCase()
  if (!GSTIN.test(value)) {
    throw invalid('gstin must be a 15-character GSTIN. Nothing else is accepted.')
  }
  return value
}

function pathFrom(args: Readonly<Record<string, string>> | undefined): string {
  const value = requiredText('read_pan_card', args, 'path')
  if (value.length > PATH_MAX_LENGTH || hasControlCharacter(value)) {
    throw invalid(
      `path must be one line of at most ${PATH_MAX_LENGTH} characters: the path of a file inside the files folder.`,
    )
  }
  return value
}

/** Shared by every prompt, so the three cannot drift apart on what matters. */
function commonRules(options: {
  readonly consent: string
  readonly uncertain: string
  readonly missing: string
}): string[] {
  return [
    options.consent,
    'Some details (names, dates of birth, addresses, mobile numbers) come back as "[redacted]". They are withheld on purpose. Report them as withheld; never guess them, work them out from other fields, or look for them another way.',
    'When the call is done, tell me what it cost and give the request id from the result.',
    options.uncertain,
    options.missing,
  ]
}

function compose(lines: {
  readonly goal: string
  readonly steps: readonly string[]
  readonly rules: readonly string[]
}): GetPromptResult {
  const text = [
    lines.goal,
    '',
    'Steps:',
    ...lines.steps.map((step, index) => `${index + 1}. ${step}`),
    '',
    'Rules:',
    ...lines.rules.map((rule) => `- ${rule}`),
  ].join('\n')
  return { messages: [{ role: 'user', content: { type: 'text', text } }] }
}

const GENERIC_CONSENT =
  'If the server asks the person to confirm something (their consent, or spending), wait for their answer. Never answer it yourself and never say that consent was given.'

const RETRY_RULE =
  'If the call ends in an "outcome uncertain" error, it may already have gone through. Call finsour_retry_request with the idempotencyKey from the error. Never run the lookup again yourself: that could charge twice.'

function renderVehicle(
  args: Readonly<Record<string, string>> | undefined,
  dynamic: boolean,
): GetPromptResult {
  const registrationNumber = registrationNumberFrom(args)
  const input = JSON.stringify({ registrationNumber })
  return compose({
    goal: `Check the vehicle with registration number ${JSON.stringify(registrationNumber)}.`,
    steps: [
      dynamic
        ? `Call finsour_describe_api with api "vehicle_rc" to confirm its input, then finsour_call_api with api "vehicle_rc" and input ${input}.`
        : `Use the vehicle_rc tool with ${input}.`,
      'Tell me in plain words whether a record was found, its registration status, and the validity dates it shows for registration, insurance, pollution, fitness and tax.',
    ],
    rules: commonRules({
      consent: GENERIC_CONSENT,
      uncertain: RETRY_RULE,
      missing:
        'If vehicle_rc is not available, say so and call finsour_list_apis to show what is. Do not use a different check in its place.',
    }),
  })
}

function renderBusiness(
  args: Readonly<Record<string, string>> | undefined,
  dynamic: boolean,
): GetPromptResult {
  const gstin = gstinFrom(args)
  const input = JSON.stringify({ gstin })
  return compose({
    goal: `Check the business with GSTIN ${JSON.stringify(gstin)}.`,
    steps: [
      dynamic
        ? `Call finsour_describe_api with api "business_gstin" to confirm its input, then finsour_call_api with api "business_gstin" and input ${input}.`
        : `Use the business_gstin tool with ${input}.`,
      'Tell me in plain words whether the GSTIN was found, its registration status, the dates of registration and of any cancellation, the legal name and trade name, and the type of business.',
    ],
    rules: commonRules({
      consent: GENERIC_CONSENT,
      uncertain: RETRY_RULE,
      missing:
        'If business_gstin is not available, say so and call finsour_list_apis to show what is. Do not use a different check in its place.',
    }),
  })
}

function renderPanCard(args: Readonly<Record<string, string>> | undefined): GetPromptResult {
  const path = pathFrom(args)
  return compose({
    goal: `Read the PAN card file at ${JSON.stringify(path)}.`,
    steps: [
      `Use the documents_pan_card tool with ${JSON.stringify({ path })}. The path is relative to the files folder this server was started with; never use a path outside it.`,
      'Tell me in plain words whether the card could be read and what the result shows: the masked PAN number and any other outcome fields. The holder name, the father name and the date of birth are withheld.',
    ],
    rules: commonRules({
      consent:
        "A PAN card holds someone's personal details, so the server asks the person for their consent before it reads the file. Wait for their answer. Never answer it yourself and never say that consent was given.",
      uncertain:
        'If the call ends in an "outcome uncertain" error, the file may already have been read and charged. Do not read it again as a new request. Call finsour_retry_request with the idempotencyKey from the error: it re-sends the same upload under the same key and returns the stored answer.',
      missing:
        'If documents_pan_card is not available, reading documents is switched off on this server. Say so, and do not try another way to read the file.',
    }),
  })
}

/**
 * Renders one prompt. Throws an MCP `InvalidParams` error for an unknown name, a missing argument or an argument that is
 * not the shape the prompt takes; the error names the argument and never repeats its value.
 */
export function renderPrompt(
  name: string,
  args: Readonly<Record<string, string>> | undefined,
  options: RenderOptions = {},
): GetPromptResult {
  const dynamic = options.dynamic === true
  switch (name) {
    case 'verify_vehicle':
      return renderVehicle(args, dynamic)
    case 'check_business':
      return renderBusiness(args, dynamic)
    case 'read_pan_card':
      return renderPanCard(args)
    default: {
      const shown = name.length > 60 ? `${name.slice(0, 59)}…` : name
      throw invalid(`There is no prompt called "${shown}".`)
    }
  }
}
