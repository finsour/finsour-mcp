// Reading the API key from a request: which headers, what shape, what a refusal may say, and what a key becomes once it
// is accepted (a hash, and a short reference for logs).

import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { KEY_MAX_LENGTH, authenticate, hashKey, keyRefOf } from '../../src/http/auth'
import { LIVE_KEY, OTHER_KEY, SANDBOX_KEY } from './harness'

const SANDBOX_ONLY = { allowProduction: false } as const
const WITH_PRODUCTION = { allowProduction: true } as const

describe('authenticate: where the key may come from', () => {
  it('reads Authorization: Bearer, with any case for the scheme', () => {
    for (const scheme of ['Bearer', 'bearer', 'BEARER']) {
      const result = authenticate({ authorization: `${scheme} ${SANDBOX_KEY}` }, SANDBOX_ONLY)
      expect(result.ok).toBe(true)
      expect(result.ok && result.key).toBe(SANDBOX_KEY)
    }
  })

  it('reads X-Api-Key', () => {
    const result = authenticate({ 'x-api-key': SANDBOX_KEY }, SANDBOX_ONLY)
    expect(result.ok && result.key).toBe(SANDBOX_KEY)
  })

  it('accepts the same key in both headers', () => {
    const result = authenticate(
      { authorization: `Bearer ${SANDBOX_KEY}`, 'x-api-key': SANDBOX_KEY },
      SANDBOX_ONLY,
    )
    expect(result.ok).toBe(true)
  })

  it('refuses two different keys with 400 rather than picking one', () => {
    const result = authenticate(
      { authorization: `Bearer ${SANDBOX_KEY}`, 'x-api-key': OTHER_KEY },
      SANDBOX_ONLY,
    )
    expect(result.ok).toBe(false)
    expect(!result.ok && result.status).toBe(400)
  })

  it('ignores an Authorization that is not Bearer, so a proxy’s own credentials do not hide X-Api-Key', () => {
    const result = authenticate(
      { authorization: 'Basic dXNlcjpwYXNz', 'x-api-key': SANDBOX_KEY },
      SANDBOX_ONLY,
    )
    expect(result.ok && result.key).toBe(SANDBOX_KEY)
  })

  it('treats an empty X-Api-Key as absent, not as a second key', () => {
    const result = authenticate(
      { authorization: `Bearer ${SANDBOX_KEY}`, 'x-api-key': '  ' },
      SANDBOX_ONLY,
    )
    expect(result.ok).toBe(true)
  })

  it('refuses a header sent twice with 400', () => {
    const result = authenticate({ 'x-api-key': [SANDBOX_KEY, SANDBOX_KEY] }, SANDBOX_ONLY)
    expect(!result.ok && result.status).toBe(400)
  })
})

describe('authenticate: what is refused with 401, and what the message says', () => {
  const secretish = 'sk_live_this_is_somebody_elses_secret_0123456789'

  it.each([
    ['no key at all', {}],
    ['a Bearer with nothing after it', { authorization: 'Bearer ' }],
    ['a key of another product', { authorization: `Bearer ${secretish}` }],
    ['the right prefix and nothing else', { authorization: 'Bearer fs_test_' }],
    ['a key with a space inside', { 'x-api-key': 'fs_test_abc def' }],
    ['a key with a non-ASCII character', { 'x-api-key': 'fs_test_abcédef' }],
    ['a key over the length bound', { 'x-api-key': `fs_test_${'a'.repeat(KEY_MAX_LENGTH)}` }],
  ])('%s', (_name, headers) => {
    const result = authenticate(headers, WITH_PRODUCTION)
    expect(result.ok).toBe(false)
    expect(!result.ok && result.status).toBe(401)
    const message = result.ok ? '' : result.message
    expect(message.length).toBeGreaterThan(0)
    // A refusal says what shape is wanted; it never repeats what was sent.
    expect(message).not.toContain(secretish)
    expect(message).not.toContain('abc')
  })
})

describe('authenticate: production keys', () => {
  // RED-PROOF: delete the `live && !options.allowProduction` branch in src/http/auth.ts and this fails by name.
  it('refuses a fs_live_ key with 403 unless the operator enabled production', () => {
    const refused = authenticate({ authorization: `Bearer ${LIVE_KEY}` }, SANDBOX_ONLY)
    expect(refused.ok).toBe(false)
    expect(!refused.ok && refused.status).toBe(403)
    expect(!refused.ok && refused.message).toMatch(/production/i)
    expect(!refused.ok && refused.message).not.toContain(LIVE_KEY)

    const allowed = authenticate({ authorization: `Bearer ${LIVE_KEY}` }, WITH_PRODUCTION)
    expect(allowed.ok && allowed.live).toBe(true)
  })

  it('a sandbox key is never "live"', () => {
    const result = authenticate({ authorization: `Bearer ${SANDBOX_KEY}` }, SANDBOX_ONLY)
    expect(result.ok && result.live).toBe(false)
  })
})

describe('what an accepted key becomes', () => {
  it('is a SHA-256 hash and a 12-character reference, and the reference is a prefix of the hash', () => {
    const result = authenticate({ authorization: `Bearer ${SANDBOX_KEY}` }, SANDBOX_ONLY)
    const expected = createHash('sha256').update(SANDBOX_KEY).digest('hex')
    expect(result.ok && result.keyHash).toBe(expected)
    expect(result.ok && result.keyRef).toBe(expected.slice(0, 12))
    expect(hashKey(SANDBOX_KEY)).toBe(expected)
    expect(keyRefOf(expected)).toHaveLength(12)
  })

  it('different keys have different hashes', () => {
    expect(hashKey(SANDBOX_KEY)).not.toBe(hashKey(OTHER_KEY))
  })
})
