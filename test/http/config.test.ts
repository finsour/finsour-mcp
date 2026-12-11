// Remote mode's configuration: the environment into an `HttpServerConfig`, the refusals that stop a misconfigured
// server from starting, and the command-line rule that `--http` stands alone.

import { FAMILIES } from '@finsour/sdk'
import { describe, expect, it } from 'vitest'
import { CONFIG_DEFAULTS, HTTP_CONFIG_DEFAULTS, StartupRefused } from '../../src/contract'
import { chooseMode, httpUsage, parseHttpConfig } from '../../src/http'

function refusal(env: NodeJS.ProcessEnv): string {
  try {
    parseHttpConfig(env)
  } catch (err) {
    expect(err).toBeInstanceOf(StartupRefused)
    return (err as StartupRefused).message
  }
  throw new Error('parseHttpConfig accepted an environment that should have been refused')
}

describe('parseHttpConfig: defaults', () => {
  it('an empty environment gives the frozen defaults, and the safe ones', () => {
    const config = parseHttpConfig({})

    expect(config.host).toBe(HTTP_CONFIG_DEFAULTS.host)
    expect(config.port).toBe(HTTP_CONFIG_DEFAULTS.port)
    expect(config.path).toBe('/mcp')
    expect(config.allowedOrigins.size).toBe(0)
    expect(config.maxSessions).toBe(HTTP_CONFIG_DEFAULTS.maxSessions)
    expect(config.sessionIdleMs).toBe(HTTP_CONFIG_DEFAULTS.sessionIdleMs)
    expect(config.maxBodyBytes).toBe(HTTP_CONFIG_DEFAULTS.maxBodyBytes)
    expect(config.rateLimitPerMinute).toBe(HTTP_CONFIG_DEFAULTS.rateLimitPerMinute)
    expect(config.shutdownGraceMs).toBe(HTTP_CONFIG_DEFAULTS.shutdownGraceMs)
    expect(config.maxSessionsPerKey).toBe(HTTP_CONFIG_DEFAULTS.maxSessionsPerKey)
    expect(config.rejectedKeyTtlMs).toBe(HTTP_CONFIG_DEFAULTS.rejectedKeyTtlMs)
    expect(config.baseUrl).toBeNull()
    expect(config.allowProduction).toBe(false)
    expect(config.maxSpendMinor).toBe(CONFIG_DEFAULTS.maxSpendMinor)
    expect(config.confirmAboveMinor).toBe(CONFIG_DEFAULTS.confirmAboveMinor)
    expect(config.enabled.size).toBe(0)
    expect(config.toolsets).toBeNull()
    expect(config.dynamic).toBe(false)
  })

  it('treats a blank variable as unset, and does not read FINSOUR_API_KEY at all', () => {
    const config = parseHttpConfig({
      FINSOUR_MCP_HOST: '  ',
      PORT: '',
      FINSOUR_MCP_MAX_SESSIONS: ' ',
      FINSOUR_API_KEY: 'not-even-a-key',
    })
    expect(config.host).toBe(HTTP_CONFIG_DEFAULTS.host)
    expect(config.port).toBe(HTTP_CONFIG_DEFAULTS.port)
    expect(config.maxSessions).toBe(HTTP_CONFIG_DEFAULTS.maxSessions)
  })

  it('is frozen, so nothing downstream can widen it', () => {
    expect(Object.isFrozen(parseHttpConfig({}))).toBe(true)
  })
})

describe('parseHttpConfig: every variable', () => {
  it('reads each one, turning seconds into milliseconds and rupees into paise', () => {
    const [first, second] = FAMILIES
    const config = parseHttpConfig({
      FINSOUR_MCP_HOST: '0.0.0.0',
      FINSOUR_MCP_PORT: '9100',
      FINSOUR_MCP_ALLOWED_ORIGINS: 'https://app.example.com, http://localhost:3000',
      FINSOUR_MCP_MAX_SESSIONS: '25',
      FINSOUR_MCP_SESSION_IDLE_SECONDS: '90',
      FINSOUR_MCP_MAX_BODY_BYTES: '2048',
      FINSOUR_MCP_RATE_LIMIT_PER_MINUTE: '30',
      FINSOUR_BASE_URL: 'https://api.example.com',
      FINSOUR_MCP_ALLOW_PRODUCTION: 'true',
      FINSOUR_MCP_MAX_SPEND_RUPEES: '12.50',
      FINSOUR_MCP_CONFIRM_ABOVE_RUPEES: '3',
      FINSOUR_MCP_ENABLE: 'penny-drop',
      FINSOUR_MCP_TOOLSETS: `${first},${second}`,
      FINSOUR_MCP_DYNAMIC: 'TRUE',
      FINSOUR_MCP_SHUTDOWN_GRACE_SECONDS: '5',
      FINSOUR_MCP_MAX_SESSIONS_PER_KEY: '3',
      FINSOUR_MCP_REJECTED_KEY_SECONDS: '45',
    })

    expect(config.host).toBe('0.0.0.0')
    expect(config.port).toBe(9100)
    expect([...config.allowedOrigins]).toEqual(['https://app.example.com', 'http://localhost:3000'])
    expect(config.maxSessions).toBe(25)
    expect(config.sessionIdleMs).toBe(90_000)
    expect(config.maxBodyBytes).toBe(2048)
    expect(config.rateLimitPerMinute).toBe(30)
    expect(config.baseUrl).toBe('https://api.example.com')
    expect(config.allowProduction).toBe(true)
    expect(config.maxSpendMinor).toBe(1250)
    expect(config.confirmAboveMinor).toBe(300)
    expect([...config.enabled]).toEqual(['penny-drop'])
    expect([...(config.toolsets ?? [])]).toEqual([first, second])
    expect(config.dynamic).toBe(true)
    expect(config.shutdownGraceMs).toBe(5_000)
    expect(config.maxSessionsPerKey).toBe(3)
    expect(config.rejectedKeyTtlMs).toBe(45_000)
  })

  it('FINSOUR_MCP_PORT wins over the platform’s PORT, and PORT alone is read', () => {
    expect(parseHttpConfig({ PORT: '9000' }).port).toBe(9000)
    expect(parseHttpConfig({ PORT: '9000', FINSOUR_MCP_PORT: '9001' }).port).toBe(9001)
    expect(parseHttpConfig({ PORT: '0' }).port).toBe(0)
  })

  it('accepts http for a localhost API host only', () => {
    expect(parseHttpConfig({ FINSOUR_BASE_URL: 'http://localhost:4000' }).baseUrl).toBe(
      'http://localhost:4000',
    )
  })

  it('a grace period of zero is allowed: stop at once', () => {
    expect(parseHttpConfig({ FINSOUR_MCP_SHUTDOWN_GRACE_SECONDS: '0' }).shutdownGraceMs).toBe(0)
  })

  it('a rejected-key lifetime of zero is allowed: it turns the memory off', () => {
    expect(parseHttpConfig({ FINSOUR_MCP_REJECTED_KEY_SECONDS: '0' }).rejectedKeyTtlMs).toBe(0)
  })
})

describe('parseHttpConfig: refusals', () => {
  // Each case names the variable in the message; none repeats the value it was refused for.
  const cases: [string, NodeJS.ProcessEnv][] = [
    ['PORT', { PORT: 'eighty' }],
    ['PORT', { PORT: '70000' }],
    ['PORT', { PORT: '-1' }],
    ['FINSOUR_MCP_PORT', { FINSOUR_MCP_PORT: '80a' }],
    ['FINSOUR_MCP_HOST', { FINSOUR_MCP_HOST: 'not a host!' }],
    ['FINSOUR_MCP_MAX_SESSIONS', { FINSOUR_MCP_MAX_SESSIONS: '0' }],
    ['FINSOUR_MCP_SESSION_IDLE_SECONDS', { FINSOUR_MCP_SESSION_IDLE_SECONDS: '0' }],
    ['FINSOUR_MCP_SESSION_IDLE_SECONDS', { FINSOUR_MCP_SESSION_IDLE_SECONDS: '99999999' }],
    ['FINSOUR_MCP_MAX_BODY_BYTES', { FINSOUR_MCP_MAX_BODY_BYTES: '0' }],
    ['FINSOUR_MCP_RATE_LIMIT_PER_MINUTE', { FINSOUR_MCP_RATE_LIMIT_PER_MINUTE: 'many' }],
    ['FINSOUR_MCP_ALLOW_PRODUCTION', { FINSOUR_MCP_ALLOW_PRODUCTION: 'yes' }],
    ['FINSOUR_MCP_DYNAMIC', { FINSOUR_MCP_DYNAMIC: 'ture' }],
    ['FINSOUR_MCP_MAX_SPEND_RUPEES', { FINSOUR_MCP_MAX_SPEND_RUPEES: '1.234' }],
    ['FINSOUR_MCP_CONFIRM_ABOVE_RUPEES', { FINSOUR_MCP_CONFIRM_ABOVE_RUPEES: 'ten' }],
    ['FINSOUR_MCP_ENABLE', { FINSOUR_MCP_ENABLE: 'file-access' }],
    ['FINSOUR_MCP_TOOLSETS', { FINSOUR_MCP_TOOLSETS: 'astrology' }],
    ['FINSOUR_MCP_TOOLSETS', { FINSOUR_MCP_TOOLSETS: ',,' }],
    ['FINSOUR_MCP_SHUTDOWN_GRACE_SECONDS', { FINSOUR_MCP_SHUTDOWN_GRACE_SECONDS: '-5' }],
    ['FINSOUR_MCP_MAX_SESSIONS_PER_KEY', { FINSOUR_MCP_MAX_SESSIONS_PER_KEY: '0' }],
    ['FINSOUR_MCP_MAX_SESSIONS_PER_KEY', { FINSOUR_MCP_MAX_SESSIONS_PER_KEY: 'few' }],
    ['FINSOUR_MCP_REJECTED_KEY_SECONDS', { FINSOUR_MCP_REJECTED_KEY_SECONDS: '-1' }],
    ['FINSOUR_MCP_REJECTED_KEY_SECONDS', { FINSOUR_MCP_REJECTED_KEY_SECONDS: '9999999' }],
    ['FINSOUR_BASE_URL', { FINSOUR_BASE_URL: 'http://api.example.com' }],
    ['FINSOUR_BASE_URL', { FINSOUR_BASE_URL: 'not a url' }],
    ['FINSOUR_MCP_ALLOWED_ORIGINS', { FINSOUR_MCP_ALLOWED_ORIGINS: '*' }],
    ['FINSOUR_MCP_ALLOWED_ORIGINS', { FINSOUR_MCP_ALLOWED_ORIGINS: 'https://app.example.com/' }],
    ['FINSOUR_MCP_ALLOWED_ORIGINS', { FINSOUR_MCP_ALLOWED_ORIGINS: 'app.example.com' }],
    ['FINSOUR_MCP_ALLOWED_ORIGINS', { FINSOUR_MCP_ALLOWED_ORIGINS: 'https://APP.example.com' }],
    ['FINSOUR_MCP_ALLOWED_ORIGINS', { FINSOUR_MCP_ALLOWED_ORIGINS: 'https://app.example.com:443' }],
    ['FINSOUR_MCP_ALLOWED_ORIGINS', { FINSOUR_MCP_ALLOWED_ORIGINS: ' , ' }],
  ]

  it.each(cases)('refuses a bad %s and names it', (variable, env) => {
    expect(refusal(env)).toContain(variable)
  })

  it('a refused value that looks like a key is never repeated, wherever it was pasted', () => {
    const key = `fs_live_${'a'.repeat(18)}_${'b'.repeat(43)}`
    for (const variable of [
      'FINSOUR_MCP_TOOLSETS',
      'FINSOUR_MCP_ENABLE',
      'FINSOUR_MCP_ALLOWED_ORIGINS',
      'FINSOUR_MCP_MAX_SPEND_RUPEES',
      'FINSOUR_MCP_MAX_SESSIONS',
      'FINSOUR_MCP_HOST',
      'FINSOUR_BASE_URL',
      'PORT',
    ]) {
      expect(refusal({ [variable]: key })).not.toContain(key)
    }
  })
})

describe('chooseMode: --http stands alone', () => {
  it('no arguments, or stdio flags, is stdio mode', () => {
    expect(chooseMode([])).toEqual({ kind: 'stdio' })
    expect(chooseMode(['--allow-production', '--max-spend', '50'])).toEqual({ kind: 'stdio' })
  })

  it('--http as the only argument is remote mode', () => {
    expect(chooseMode(['--http'])).toEqual({ kind: 'http' })
  })

  it.each([
    [['--http', '--allow-production']],
    [['--dynamic', '--http']],
    [['--http', '--max-spend', '50']],
    [['--http=true']],
    [['--http', '--http']],
  ])('refuses --http beside anything else: %j', (argv) => {
    const mode = chooseMode(argv)
    expect(mode.kind).toBe('refuse')
    expect(mode.kind === 'refuse' ? mode.message : '').toContain('--http must be the only argument')
  })

  it('--help is help, with or without --http', () => {
    expect(chooseMode(['--help'])).toEqual({ kind: 'help' })
    expect(chooseMode(['-h'])).toEqual({ kind: 'help' })
    expect(chooseMode(['--http', '--help'])).toEqual({ kind: 'help' })
  })
})

describe('httpUsage', () => {
  it('names every environment variable the server reads', () => {
    const text = httpUsage()
    for (const name of [
      'FINSOUR_MCP_HOST',
      'FINSOUR_MCP_PORT',
      'PORT',
      'FINSOUR_MCP_ALLOWED_ORIGINS',
      'FINSOUR_MCP_MAX_SESSIONS',
      'FINSOUR_MCP_SESSION_IDLE_SECONDS',
      'FINSOUR_MCP_MAX_BODY_BYTES',
      'FINSOUR_MCP_RATE_LIMIT_PER_MINUTE',
      'FINSOUR_BASE_URL',
      'FINSOUR_MCP_ALLOW_PRODUCTION',
      'FINSOUR_MCP_MAX_SPEND_RUPEES',
      'FINSOUR_MCP_CONFIRM_ABOVE_RUPEES',
      'FINSOUR_MCP_ENABLE',
      'FINSOUR_MCP_TOOLSETS',
      'FINSOUR_MCP_DYNAMIC',
      'FINSOUR_MCP_SHUTDOWN_GRACE_SECONDS',
      'FINSOUR_MCP_MAX_SESSIONS_PER_KEY',
      'FINSOUR_MCP_REJECTED_KEY_SECONDS',
    ]) {
      expect(text).toContain(name)
    }
    expect(text).toContain('--http')
  })
})
