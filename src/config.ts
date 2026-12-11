// Turns argv and the environment into a `ServerConfig`, or refuses to start with a message a person can act on.
//
// Two rules shape this file:
//
// 1. THE KEY IS NEVER A FLAG. A flag lands in shell history, in `ps` output and in the MCP client's own config file next
//    to values people paste into issues. So `--api-key` (and its cousins) is refused outright, and the refusal never
//    repeats the value that came after it. The only source is `FINSOUR_API_KEY`.
// 2. THE DEFAULTS ARE THE SAFE ONES (decision 9): no `--allow-production`, a ₹100 session cap, a ₹10 confirmation line,
//    no penny drop, no file access. A flag can only widen what the server does, never narrow a refusal the guards own.
//
// Rejected: silently ignoring an unknown flag. A typo such as `--max-spnd 5000` would then leave the default cap in
// force while the operator believed they had raised it. Every unknown flag, a repeated scalar flag and a stray
// positional argument stop the server instead.

import { resolve } from 'node:path'
import { CONSENT_PURPOSE_MAX_LENGTH, FAMILIES, type Family } from '@finsour/sdk'
import {
  CONFIG_DEFAULTS,
  StartupRefused,
  type EnableableFeature,
  type ServerConfig,
} from './contract'

/** Thrown for `--help`, so `parseConfig` keeps its single return type. The CLI prints `usage()` and exits 0. */
export class HelpRequested extends Error {
  override readonly name = 'HelpRequested'
}

const BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
  '--allow-production',
  '--operator-attests-consent',
  '--dynamic',
])

const VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--max-spend',
  '--confirm-above',
  '--consent-purpose',
  '--enable',
  '--files-root',
  '--toolsets',
  '--base-url',
])

/** The flags that may be given more than once; every other value flag may appear once. */
const REPEATABLE_FLAGS: ReadonlySet<string> = new Set(['--enable', '--toolsets'])

/** Spellings of "the key as a flag" that people reach for. The value after one of them is never echoed. */
const API_KEY_FLAG = /^--(?:api[-_]?key|key|token|secret)$/i

const ENABLEABLE_FEATURES: readonly EnableableFeature[] = ['penny-drop']

export function usage(): string {
  return [
    'finsour-mcp: the FinSour verification APIs as tools for AI assistants (MCP, stdio).',
    '',
    'The API key is read from the FINSOUR_API_KEY environment variable and from nowhere else.',
    '',
    'Usage: finsour-mcp [options]',
    '',
    'Options:',
    '  --allow-production           Let a fs_live_ key start. Without it a live key is refused.',
    `  --max-spend <rupees>         Production spend cap for this session (default ${rupeesText(CONFIG_DEFAULTS.maxSpendMinor)}).`,
    `  --confirm-above <rupees>     Ask the person before a production call priced above this (default ${rupeesText(CONFIG_DEFAULTS.confirmAboveMinor)}).`,
    "  --operator-attests-consent   For clients that cannot ask questions: you declare that every consent-bound call has the person's consent.",
    `  --consent-purpose <text>     The purpose recorded with that consent, 1 to ${CONSENT_PURPOSE_MAX_LENGTH} characters (default "${CONFIG_DEFAULTS.operatorConsentPurpose}").`,
    `  --enable <feature>           Switch on an off-by-default feature. Valid: ${ENABLEABLE_FEATURES.join(', ')}. Repeatable, or comma-separated.`,
    '  --files-root <dir>           Allow reading documents, from files under this folder only. Without it, document tools are off.',
    `  --toolsets <a,b,...>         Offer only these API families. Valid: ${FAMILIES.join(', ')}.`,
    '  --dynamic                    Offer a small fixed set of tools (list, describe, call) instead of one tool per API.',
    '  --base-url <url>             The API host. Also FINSOUR_BASE_URL. Must be https (http only for localhost).',
    '  --help                       Print this text.',
    '',
    'Exit status 78 means the server refused to start; the reason is on stderr.',
  ].join('\n')
}

function rupeesText(minor: number): string {
  const rupees = Math.floor(minor / 100)
  const paise = minor % 100
  return paise === 0 ? `₹${rupees}` : `₹${rupees}.${String(paise).padStart(2, '0')}`
}

interface Tokens {
  readonly flags: Set<string>
  readonly values: Map<string, string[]>
}

/** A flag name safe to put in a message: a mistyped value that is really a key must not be echoed back. */
function printable(name: string): string {
  return name.length > 40 || /fs_(?:live|test)_/.test(name) ? '(an unrecognised option)' : name
}

function tokenise(argv: readonly string[]): Tokens {
  const flags = new Set<string>()
  const values = new Map<string, string[]>()
  let index = 0
  while (index < argv.length) {
    const arg = argv[index] ?? ''
    index += 1
    if (!arg.startsWith('--')) {
      // Not echoed: a positional argument is most often the key pasted where it does not belong.
      throw new StartupRefused(
        'Unexpected argument. finsour-mcp takes options only (see --help); its API key comes from the FINSOUR_API_KEY environment variable.',
      )
    }
    const equals = arg.indexOf('=')
    const name = equals === -1 ? arg : arg.slice(0, equals)
    const inline = equals === -1 ? undefined : arg.slice(equals + 1)

    if (API_KEY_FLAG.test(name)) {
      throw new StartupRefused(
        `The API key cannot be given as a flag (${name}): a flag ends up in shell history and process listings. Set the FINSOUR_API_KEY environment variable instead, for example in the "env" block of your MCP client's server entry.`,
      )
    }
    if (BOOLEAN_FLAGS.has(name)) {
      if (inline !== undefined) throw new StartupRefused(`${name} does not take a value.`)
      flags.add(name)
      continue
    }
    if (!VALUE_FLAGS.has(name)) {
      throw new StartupRefused(
        `Unknown option ${printable(name)}. Run finsour-mcp --help for the list.`,
      )
    }

    let value = inline
    if (value === undefined) {
      const next = argv[index]
      if (next === undefined || next.startsWith('--')) {
        throw new StartupRefused(`${name} needs a value.`)
      }
      value = next
      index += 1
    }
    const seen = values.get(name)
    if (seen === undefined) {
      values.set(name, [value])
    } else if (REPEATABLE_FLAGS.has(name)) {
      seen.push(value)
    } else {
      throw new StartupRefused(`${name} was given more than once.`)
    }
  }
  return { flags, values }
}

/** "12.50" → 1250. A decimal with at most two places; a float would drift on money. */
export function rupeesToPaise(flag: string, text: string): number {
  const match = /^(\d{1,12})(?:\.(\d{1,2}))?$/.exec(text.trim())
  if (match === null) {
    throw new StartupRefused(
      `${flag} takes an amount in rupees with at most two decimal places, for example 100 or 12.50.`,
    )
  }
  const whole = match[1] ?? '0'
  const fraction = (match[2] ?? '').padEnd(2, '0')
  return Number(whole) * 100 + Number(fraction)
}

function readApiKey(env: NodeJS.ProcessEnv): string {
  const key = env.FINSOUR_API_KEY?.trim() ?? ''
  if (key.length === 0) {
    throw new StartupRefused(
      'FINSOUR_API_KEY is not set. Put your key (fs_test_... for the sandbox) in that environment variable, for example in the "env" block of your MCP client\'s server entry. It is deliberately not a command-line option.',
    )
  }
  if (!/^fs_(?:test|live)_/.test(key)) {
    // The value is not echoed, whatever it is.
    throw new StartupRefused(
      'FINSOUR_API_KEY does not look like a FinSour key: it should start with fs_test_ (sandbox) or fs_live_ (production).',
    )
  }
  return key
}

function parseBaseUrl(source: string, text: string): string {
  let url: URL
  try {
    url = new URL(text)
  } catch {
    throw new StartupRefused(`${source} is not a valid URL.`)
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    // The key travels in a header on every request; never in clear text over a network.
    throw new StartupRefused(
      `${source} must be an https URL (http is accepted only for localhost).`,
    )
  }
  return text
}

function splitList(flag: string, raw: readonly string[]): string[] {
  const items = raw
    .flatMap((entry) => entry.split(','))
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
  if (items.length === 0) throw new StartupRefused(`${flag} needs at least one value.`)
  return items
}

function hasControlCharacter(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

export function parseConfig(argv: readonly string[], env: NodeJS.ProcessEnv): ServerConfig {
  if (argv.some((arg) => arg === '--help' || arg === '-h')) {
    throw new HelpRequested('help requested')
  }
  const { flags, values } = tokenise(argv)
  const apiKey = readApiKey(env)

  const first = (name: string): string | undefined => values.get(name)?.[0]

  const maxSpend = first('--max-spend')
  const confirmAbove = first('--confirm-above')

  let operatorConsentPurpose: string = CONFIG_DEFAULTS.operatorConsentPurpose
  const purpose = first('--consent-purpose')
  if (purpose !== undefined) {
    const trimmed = purpose.trim()
    if (
      trimmed.length < 1 ||
      trimmed.length > CONSENT_PURPOSE_MAX_LENGTH ||
      hasControlCharacter(trimmed)
    ) {
      throw new StartupRefused(
        `--consent-purpose must be 1 to ${CONSENT_PURPOSE_MAX_LENGTH} characters of plain text.`,
      )
    }
    operatorConsentPurpose = trimmed
  }

  const enabled = new Set<EnableableFeature>()
  const enableRaw = values.get('--enable')
  if (enableRaw !== undefined) {
    for (const name of splitList('--enable', enableRaw)) {
      const feature = ENABLEABLE_FEATURES.find((candidate) => candidate === name)
      if (feature === undefined) {
        throw new StartupRefused(
          `Unknown feature "${name}" for --enable. Valid: ${ENABLEABLE_FEATURES.join(', ')}.`,
        )
      }
      enabled.add(feature)
    }
  }

  let toolsets: Set<Family> | null = null
  const toolsetsRaw = values.get('--toolsets')
  if (toolsetsRaw !== undefined) {
    toolsets = new Set<Family>()
    for (const name of splitList('--toolsets', toolsetsRaw)) {
      const family = FAMILIES.find((candidate) => candidate === name)
      if (family === undefined) {
        throw new StartupRefused(
          `Unknown family "${name}" for --toolsets. Valid: ${FAMILIES.join(', ')}.`,
        )
      }
      toolsets.add(family)
    }
  }

  const baseFlag = first('--base-url')
  const baseEnv = env.FINSOUR_BASE_URL?.trim() ?? ''
  let baseUrl: string | null = null
  if (baseFlag !== undefined) baseUrl = parseBaseUrl('--base-url', baseFlag.trim())
  else if (baseEnv.length > 0) baseUrl = parseBaseUrl('FINSOUR_BASE_URL', baseEnv)

  const filesRoot = first('--files-root')
  if (filesRoot !== undefined && filesRoot.trim().length === 0) {
    throw new StartupRefused('--files-root needs a folder.')
  }

  return Object.freeze({
    apiKey,
    baseUrl,
    allowProduction: flags.has('--allow-production'),
    maxSpendMinor:
      maxSpend === undefined
        ? CONFIG_DEFAULTS.maxSpendMinor
        : rupeesToPaise('--max-spend', maxSpend),
    confirmAboveMinor:
      confirmAbove === undefined
        ? CONFIG_DEFAULTS.confirmAboveMinor
        : rupeesToPaise('--confirm-above', confirmAbove),
    operatorAttestsConsent: flags.has('--operator-attests-consent'),
    operatorConsentPurpose,
    enabled,
    filesRoot: filesRoot === undefined ? null : resolve(filesRoot.trim()),
    toolsets,
    dynamic: flags.has('--dynamic'),
  })
}
