// Helpers the tool files share: money, the price line, and logging that cannot leak. Nothing here calls the API.
//
// Money is held in paise, as integers or as the decimal strings the API sends. It goes through `BigInt`, never a
// float, so a balance of ₹1,00,000.10 reads back exactly.

import type { Environment } from '@finsour/sdk'

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`
}

function toBigInt(minor: number | string | bigint): bigint | null {
  if (typeof minor === 'bigint') return minor
  if (typeof minor === 'number') return Number.isSafeInteger(minor) ? BigInt(minor) : null
  const match = /^(-?\d+)(?:\.0+)?$/.exec(minor.trim())
  return match?.[1] === undefined ? null : BigInt(match[1])
}

/** Paise → "₹12.50". Always two decimals. A value that is not a whole number of paise reads "an unknown amount". */
export function formatRupees(minor: number | string | bigint): string {
  const value = toBigInt(minor)
  if (value === null) return 'an unknown amount'
  const negative = value < 0n
  const absolute = negative ? -value : value
  const rupees = (absolute / 100n).toString()
  const paise = (absolute % 100n).toString().padStart(2, '0')
  return `${negative ? '-' : ''}₹${rupees}.${paise}`
}

/**
 * The price as the model should read it. Sandbox money is test credit and says so (decision 15); a production price
 * says whose money it is.
 */
export function priceText(
  priceMinor: number | null,
  billable: boolean,
  environment: Environment,
): string {
  if (!billable || priceMinor === null) return 'no charge (this API is not billed)'
  const amount = formatRupees(priceMinor)
  return environment === 'sandbox'
    ? `${amount} per call, sandbox test credit`
    : `${amount} per call, charged to your production wallet`
}

export function writeStderr(line: string): void {
  // Stdout belongs to the protocol; a stray byte there corrupts the stream.
  process.stderr.write(`finsour-mcp: ${line}\n`)
}

/**
 * What may be logged about an unexpected error: its class, its code if it has one, and where it came from. NEVER its
 * message. A message from a parser or a library can quote the text it choked on, and that text is the call's input.
 */
export function describeErrorForLog(err: unknown): string {
  if (!(err instanceof Error)) return typeof err
  const parts: string[] = [err.name]
  const code = (err as { code?: unknown }).code
  if (typeof code === 'string') parts.push(code)
  const frames = (err.stack ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('at '))
    .slice(0, 3)
  parts.push(...frames)
  return parts.join(' | ')
}
