import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { HelpRequested, parseConfig, rupeesToPaise, usage } from '../../src/config'
import { CONFIG_DEFAULTS, StartupRefused } from '../../src/contract'

const KEY = `fs_test_${'a'.repeat(18)}_${'b'.repeat(43)}`
const ENV = { FINSOUR_API_KEY: KEY }

function parse(argv: string[], env: NodeJS.ProcessEnv = ENV) {
  return parseConfig(argv, env)
}

function refusal(argv: string[], env: NodeJS.ProcessEnv = ENV): string {
  try {
    parseConfig(argv, env)
  } catch (err) {
    expect(err).toBeInstanceOf(StartupRefused)
    return (err as Error).message
  }
  throw new Error('expected parseConfig to refuse')
}

describe('parseConfig: defaults', () => {
  it('takes the key from the environment and the safe defaults for everything else', () => {
    const config = parse([])
    expect(config.apiKey).toBe(KEY)
    expect(config.baseUrl).toBeNull()
    expect(config.allowProduction).toBe(false)
    expect(config.maxSpendMinor).toBe(CONFIG_DEFAULTS.maxSpendMinor)
    expect(config.maxSpendMinor).toBe(10_000)
    expect(config.confirmAboveMinor).toBe(1_000)
    expect(config.operatorAttestsConsent).toBe(false)
    expect(config.operatorConsentPurpose).toBe('verification')
    expect([...config.enabled]).toEqual([])
    expect(config.filesRoot).toBeNull()
    expect(config.toolsets).toBeNull()
    expect(config.dynamic).toBe(false)
  })
})

describe('parseConfig: the API key', () => {
  it('refuses to start without FINSOUR_API_KEY and says where to set it', () => {
    expect(refusal([], {})).toContain('FINSOUR_API_KEY')
    expect(refusal([], { FINSOUR_API_KEY: '   ' })).toContain('FINSOUR_API_KEY')
  })

  it('refuses a key given as a flag, in every spelling, and never repeats the value', () => {
    for (const argv of [
      ['--api-key', KEY],
      [`--api-key=${KEY}`],
      ['--apikey', KEY],
      ['--key', KEY],
      ['--token=abc'],
    ]) {
      const message = refusal(argv)
      expect(message).toContain('FINSOUR_API_KEY')
      expect(message).not.toContain(KEY)
      expect(message).not.toContain('abc')
    }
  })

  it('refuses a value that is not a FinSour key, without echoing it', () => {
    const message = refusal([], { FINSOUR_API_KEY: 'sk-not-ours-1234567890' })
    expect(message).toContain('fs_test_')
    expect(message).not.toContain('sk-not-ours')
  })

  it('refuses a stray positional argument without echoing it', () => {
    const message = refusal([KEY])
    expect(message).not.toContain(KEY)
  })
})

describe('parseConfig: rupees become paise', () => {
  it.each([
    ['250', 25_000],
    ['100', 10_000],
    ['12.5', 1_250],
    ['12.50', 1_250],
    ['0.05', 5],
    ['0', 0],
    ['7.25', 725],
  ])('--max-spend %s → %i paise', (rupees, paise) => {
    expect(parse(['--max-spend', rupees]).maxSpendMinor).toBe(paise)
    expect(parse([`--max-spend=${rupees}`]).maxSpendMinor).toBe(paise)
  })

  it('applies to --confirm-above too', () => {
    expect(parse(['--confirm-above', '7.25']).confirmAboveMinor).toBe(725)
  })

  it.each(['abc', '1.234', '-5', '1e3', '', '₹10', '1,000', '10.'])('refuses %j', (text) => {
    expect(refusal(['--max-spend', text])).toContain('--max-spend')
  })

  it('rupeesToPaise never goes through a float', () => {
    // 0.07 * 100 is 7.000000000000001 in floating point.
    expect(rupeesToPaise('--max-spend', '0.07')).toBe(7)
    expect(rupeesToPaise('--max-spend', '19.99')).toBe(1_999)
  })
})

describe('parseConfig: the consent purpose', () => {
  it('accepts 1 to 64 characters', () => {
    expect(parse(['--consent-purpose', 'loan onboarding']).operatorConsentPurpose).toBe(
      'loan onboarding',
    )
    expect(parse(['--consent-purpose', 'x']).operatorConsentPurpose).toBe('x')
    expect(parse(['--consent-purpose', 'y'.repeat(64)]).operatorConsentPurpose).toHaveLength(64)
  })

  it('refuses an empty or over-long purpose', () => {
    expect(refusal(['--consent-purpose', '   '])).toContain('--consent-purpose')
    expect(refusal(['--consent-purpose', 'y'.repeat(65)])).toContain('64')
  })

  it('refuses a purpose with a control character', () => {
    expect(refusal(['--consent-purpose', 'a\nb'])).toContain('--consent-purpose')
  })
})

describe('parseConfig: features, families, switches', () => {
  it('--enable takes penny-drop, repeated or comma-separated, and nothing else', () => {
    expect([...parse(['--enable', 'penny-drop']).enabled]).toEqual(['penny-drop'])
    expect([...parse(['--enable=penny-drop,penny-drop']).enabled]).toEqual(['penny-drop'])
    expect([...parse(['--enable', 'penny-drop', '--enable', 'penny-drop']).enabled]).toEqual([
      'penny-drop',
    ])
    expect(refusal(['--enable', 'full-data'])).toContain('penny-drop')
  })

  it('--toolsets takes known families only', () => {
    expect([...(parse(['--toolsets', 'vehicle,banking']).toolsets ?? [])].sort()).toEqual([
      'banking',
      'vehicle',
    ])
    expect(refusal(['--toolsets', 'vehicle,weather'])).toContain('weather')
    expect(refusal(['--toolsets', ','])).toContain('--toolsets')
  })

  it('the three switches default off and turn on by name', () => {
    const config = parse(['--allow-production', '--operator-attests-consent', '--dynamic'])
    expect(config.allowProduction).toBe(true)
    expect(config.operatorAttestsConsent).toBe(true)
    expect(config.dynamic).toBe(true)
  })

  it('a switch takes no value', () => {
    expect(refusal(['--dynamic=yes'])).toContain('--dynamic')
  })
})

describe('parseConfig: --files-root and --base-url', () => {
  it('makes the files root absolute', () => {
    expect(parse(['--files-root', 'some/dir']).filesRoot).toBe(resolve('some/dir'))
    expect(parse(['--files-root', resolve('/abs/dir')]).filesRoot).toBe(resolve('/abs/dir'))
  })

  it('takes an https base URL from the flag or the environment, the flag winning', () => {
    expect(parse(['--base-url', 'https://gateway.example.test']).baseUrl).toBe(
      'https://gateway.example.test',
    )
    expect(parse([], { ...ENV, FINSOUR_BASE_URL: 'https://env.example.test' }).baseUrl).toBe(
      'https://env.example.test',
    )
    expect(
      parse(['--base-url', 'https://flag.example.test'], {
        ...ENV,
        FINSOUR_BASE_URL: 'https://env.example.test',
      }).baseUrl,
    ).toBe('https://flag.example.test')
  })

  it('refuses plain http except to localhost, so the key never travels in clear text', () => {
    expect(refusal(['--base-url', 'http://gateway.example.test'])).toContain('https')
    expect(parse(['--base-url', 'http://localhost:8080']).baseUrl).toBe('http://localhost:8080')
    expect(parse(['--base-url', 'http://127.0.0.1:8080']).baseUrl).toBe('http://127.0.0.1:8080')
    expect(refusal(['--base-url', 'not a url'])).toContain('--base-url')
    expect(refusal([], { ...ENV, FINSOUR_BASE_URL: 'ftp://x.example.test' })).toContain(
      'FINSOUR_BASE_URL',
    )
  })
})

describe('parseConfig: refusals and help', () => {
  it('refuses an unknown flag, so a typo cannot leave a default cap in force unnoticed', () => {
    expect(refusal(['--max-spnd', '5000'])).toContain('--max-spnd')
  })

  it('refuses a missing value, a value that is the next flag, and a repeated scalar flag', () => {
    expect(refusal(['--max-spend'])).toContain('needs a value')
    expect(refusal(['--max-spend', '--dynamic'])).toContain('needs a value')
    expect(refusal(['--max-spend', '5', '--max-spend', '6'])).toContain('more than once')
  })

  it('--help throws HelpRequested before it asks for a key, and the usage names every flag', () => {
    expect(() => parseConfig(['--help'], {})).toThrow(HelpRequested)
    expect(() => parseConfig(['-h'], {})).toThrow(HelpRequested)
    const text = usage()
    for (const flag of [
      '--allow-production',
      '--max-spend',
      '--confirm-above',
      '--operator-attests-consent',
      '--consent-purpose',
      '--enable',
      '--files-root',
      '--toolsets',
      '--dynamic',
      '--base-url',
      'FINSOUR_API_KEY',
    ]) {
      expect(text).toContain(flag)
    }
  })
})
