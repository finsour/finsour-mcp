// Fake data only: every name, address, number and date below is invented and resembles no real record or person.

import { describe, expect, it } from 'vitest'
import { createGuardChain } from '../../src/guards/chain'
import { redactData } from '../../src/guards/redact'
import { makeCall, makeContext, makeResponse } from './helpers'

const R = '[redacted]'

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const inner of Object.values(value)) deepFreeze(inner)
    Object.freeze(value)
  }
  return value
}

const rcLike = {
  found: true,
  status: 'ACTIVE',
  registrationNumber: 'TEST-REG-0001',
  registeredOn: '2020-01-15',
  validUntil: '2035-01-14',
  ownerName: 'Test Person One',
  owner: {
    name: 'Test Person One',
    fatherName: 'Test Father One',
    maskedMobile: 'XXXXXX0000',
    mobile: '0000000000',
    address: { line: '1 Example Street', city: 'Testville', pincode: '000000' },
  },
  permanentAddress: '1 Example Street, Testville',
  financierName: 'Example Finance',
}

describe('redact guard', () => {
  // The red-proof: take redactGuard out of the chain and this test fails by name.
  it('refuses when the redact guard is in the chain', () => {
    const { context } = makeContext()
    const call = makeCall()
    const response = makeResponse(rcLike)
    const seen = createGuardChain().after(call, response, context)
    expect(JSON.stringify(seen)).not.toContain('Test Person One')
    expect(JSON.stringify(seen)).not.toContain('Example Street')
    expect(JSON.stringify(seen)).not.toContain('0000000000')
    expect(seen).toMatchObject({ found: true, ownerName: R })
  })

  it('keeps outcomes and masked numbers and withholds the person, in an RC-like answer', () => {
    expect(redactData('vehicle.rc', rcLike)).toEqual({
      found: true,
      status: 'ACTIVE',
      registrationNumber: 'TEST-REG-0001',
      registeredOn: '2020-01-15',
      validUntil: '2035-01-14',
      ownerName: R,
      owner: {
        name: R,
        fatherName: R,
        maskedMobile: 'XXXXXX0000',
        mobile: R,
        // An object under a withheld key goes whole, so its parts cannot survive on their own.
        address: R,
      },
      permanentAddress: R,
      financierName: R,
    })
  })

  it('keeps a business name and withholds the director, in a GSTIN-like answer', () => {
    const gstinLike = {
      found: true,
      gstin: 'TEST-GSTIN-0001',
      status: 'Active',
      legalName: 'Example Traders Private Limited',
      tradeName: 'Example Traders',
      registeredOn: '2018-04-01',
      registeredAddress: '2 Example Road, Testville',
      directors: [
        { name: 'Test Director One', din: '00000001', maskedMobile: 'XXXXXX1111' },
        { name: 'Test Director Two', din: '00000002', maskedMobile: null },
      ],
    }
    expect(redactData('business.gstin', gstinLike)).toEqual({
      found: true,
      gstin: 'TEST-GSTIN-0001',
      status: 'Active',
      legalName: 'Example Traders Private Limited',
      tradeName: 'Example Traders',
      registeredOn: '2018-04-01',
      registeredAddress: R,
      directors: [
        { name: R, din: '00000001', maskedMobile: 'XXXXXX1111' },
        { name: R, din: '00000002', maskedMobile: null },
      ],
    })
  })

  it('withholds OCR fields but keeps the masked number and its confidence, and drops the full text', () => {
    const maskedNumber = { value: 'XXXXXX000X', confidence: 0.98, bbox: [1, 2, 3, 4], page: 1 }
    const ocr = {
      documentType: 'PAN_CARD',
      confidence: 0.95,
      fields: {
        maskedNumber,
        name: { value: 'TEST PERSON', confidence: 0.9, bbox: [1, 2, 3, 4], page: 1 },
        fatherName: { value: 'TEST FATHER', confidence: 0.9, bbox: [1, 2, 3, 4], page: 1 },
        dob: { value: '01/01/1990', confidence: 0.9, bbox: [1, 2, 3, 4], page: 1 },
      },
      fullText: 'TEST PERSON 01/01/1990',
    }
    expect(redactData('documents.panCard', ocr)).toEqual({
      documentType: 'PAN_CARD',
      confidence: 0.95,
      fields: { maskedNumber, name: R, fatherName: R, dob: R },
      fullText: R,
    })
  })

  it('withholds a document field nobody named as safe, whatever its key, and keeps masked numbers', () => {
    const lean = {
      jobId: 'job-0001',
      status: 'needs_review',
      documentType: 'BANK_STATEMENT',
      confidence: 0.9,
      fields: {
        maskedAccountNumber: 'XXXXXX0000',
        ifsc: 'ZZSB0SANDBX',
        accountNumber: '10000000001',
        openingBalance: '1234.00',
        transactions: [{ narration: 'TEST', amount: '1.00' }],
        somethingAddedLater: 'TEST VALUE',
        nothing: null,
      },
      fieldsToReview: ['openingBalance'],
    }
    expect(redactData('documents.bankStatement', lean)).toEqual({
      ...lean,
      fields: {
        maskedAccountNumber: 'XXXXXX0000',
        ifsc: 'ZZSB0SANDBX',
        accountNumber: R,
        openingBalance: R,
        transactions: R,
        somethingAddedLater: R,
        nothing: null,
      },
    })
  })

  it('treats any value with fieldsToReview as a document result, even for an unknown operation', () => {
    const seen = redactData('unknown', { fields: { whoever: 'TEST VALUE' }, fieldsToReview: [] })
    expect(seen).toEqual({ fields: { whoever: R }, fieldsToReview: [] })
  })

  it('withholds the new profile fields: gender, contact blocks, signatories, an account holder', () => {
    const seen = redactData('identity.panProfile', {
      found: true,
      maskedPan: 'XXXXXX000X',
      gender: 'F',
      contact: { phone: '0000000000' },
      authorizedSignatories: [{ designation: 'Director', name: 'Test Person' }],
      accountHolder: 'Test Person',
      pincode: '000000',
      maskedAadhaarNumber: 'XXXXXXXX0000',
      aadhaarLinked: true,
    })
    expect(seen).toEqual({
      found: true,
      maskedPan: 'XXXXXX000X',
      gender: R,
      contact: R,
      authorizedSignatories: R,
      accountHolder: R,
      pincode: R,
      maskedAadhaarNumber: 'XXXXXXXX0000',
      aadhaarLinked: true,
    })
  })

  it('reaches into nested arrays and arrays of arrays', () => {
    const data = {
      transactions: [
        { tollPlazaName: 'Example Plaza', ownerName: 'Test Person One', date: '2026-01-02' },
        { plazaName: 'Other Plaza', amountMinor: '4500' },
      ],
      rows: [[{ name: 'Test Person Two', status: 'OK' }], 'plain text', 3, null],
    }
    expect(redactData('vehicle.fastagTransactions', data)).toEqual({
      transactions: [
        { tollPlazaName: 'Example Plaza', ownerName: R, date: '2026-01-02' },
        { plazaName: 'Other Plaza', amountMinor: '4500' },
      ],
      rows: [[{ name: R, status: 'OK' }], 'plain text', 3, null],
    })
  })

  it('replaces a withheld array whole', () => {
    expect(redactData('x', { phoneNumbers: ['0000000001', '0000000002'], found: true })).toEqual({
      phoneNumbers: R,
      found: true,
    })
  })

  it('leaves null values as null, withheld key or not', () => {
    const data = { name: null, dob: null, address: null, mobile: null, found: false, note: null }
    expect(redactData('x', data)).toEqual(data)
  })

  it('does not change its input', () => {
    const input = deepFreeze(structuredClone(rcLike))
    const before = structuredClone(input)
    expect(() => redactData('vehicle.rc', input)).not.toThrow()
    expect(input).toEqual(before)
  })

  it('passes through a value that is not an object', () => {
    expect(redactData('x', 'plain')).toBe('plain')
    expect(redactData('x', 7)).toBe(7)
    expect(redactData('x', null)).toBeNull()
    expect(redactData('x', undefined)).toBeUndefined()
    expect(redactData('x', [{ name: 'Test Person' }, 1])).toEqual([{ name: R }, 1])
  })

  it('keeps a key spelled __proto__ as a plain key and does not change any prototype', () => {
    const parsed: unknown = JSON.parse('{"__proto__":{"name":"Test Person"},"found":true}')
    const result = redactData('x', parsed) as Record<string, unknown>
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype)
    expect(Object.getOwnPropertyDescriptor(result, '__proto__')?.value).toEqual({ name: R })
    expect(result['found']).toBe(true)
  })

  it('withholds everything below an absurd depth rather than walking it', () => {
    let deep: Record<string, unknown> = { leaf: 'still-visible-text' }
    for (let i = 0; i < 200; i += 1) deep = { next: deep }
    expect(JSON.stringify(redactData('x', deep))).not.toContain('still-visible-text')
  })

  describe('which keys are withheld', () => {
    it.each([
      'name',
      'NAME',
      'ownerName',
      'fatherName',
      'motherName',
      'holderName',
      'relativeName',
      'spouseName',
      'guardianName',
      'nameAtBank',
      'nameOnPan',
      'owner_name',
      'permanentAddress',
      'presentAddress',
      'address',
      'dob',
      'DOB',
      'dateOfBirth',
      'placeOfBirth',
      'birthDate',
      'photo',
      'photoUrl',
      'imageBase64',
      'signature',
      'mobile',
      'ownerMobile',
      'phoneNumber',
      'email',
      'emailAddress',
      'father',
      'mother',
      'spouse',
      'guardian',
      'fullText',
      'rawText',
      'careOf',
    ])('withholds %s', (key) => {
      expect(redactData('x', { [key]: 'Test Value' })).toEqual({ [key]: R })
    })

    it.each([
      'found',
      'status',
      'verified',
      'matches',
      'confidence',
      'registrationNumber',
      'registeredOn',
      'validFrom',
      'validUntil',
      'issuedOn',
      'maskedNumber',
      'maskedMobile',
      'maskedAccountNumber',
      'maskedPan',
      'legalName',
      'tradeName',
      'companyName',
      'tollPlazaName',
      'plazaName',
      'bankName',
      'branchName',
      'LEGALNAME',
      'ifsc',
      'amountMinor',
    ])('keeps %s', (key) => {
      expect(redactData('x', { [key]: 'Test Value' })).toEqual({ [key]: 'Test Value' })
    })
  })
})
