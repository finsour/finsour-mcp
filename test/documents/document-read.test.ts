// The document tools, run through the REAL guard chain with a fake client whose `upload` returns a fake job.
// Fake data only: the "document" is a few bytes of text and every extracted field is invented.

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ConnectionError,
  DocumentError,
  InvalidRequestError,
  OutcomeUncertainError,
  operations,
  type Environment,
  type Family,
  type FinsourClientCore,
  type FinsourResponse,
  type JobHandle,
  type JobStatus,
  type WaitOptions,
} from '@finsour/sdk'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { RegisteredTool, ServerConfig, ToolFactoryContext } from '../../src/contract'
import { createGuardChain } from '../../src/guards/chain'
import { documentTools, runDocumentCall } from '../../src/tools/document-read'
import { RECENT_CALLS_MAX, withChain } from '../../src/tools/run-api-call'
import {
  makeBilling,
  makeConfig,
  makeContext,
  makeResponse,
  type ContextOptions,
} from '../guards/helpers'

type ProductMap = Map<string, { priceMinor: number; billable: boolean }>

function makeProducts(): ProductMap {
  const products: ProductMap = new Map()
  for (const op of operations) {
    if (op.mode === 'async-document') products.set(op.slug, { priceMinor: 500, billable: true })
  }
  return products
}

function factory(
  config: Partial<ServerConfig>,
  environment: Environment = 'sandbox',
  products: ProductMap = makeProducts(),
): ToolFactoryContext {
  return { config: makeConfig(config), environment, chain: createGuardChain(), products }
}

function pick(tools: readonly RegisteredTool[], name: string): RegisteredTool {
  const found = tools.find((tool) => tool.def.name === name)
  if (found === undefined) throw new Error(`no tool named ${name}`)
  return found
}

const processing: JobStatus = {
  jobId: '01JFAKEJOB000000000000000',
  status: 'processing',
  documentType: null,
  confidence: null,
  fields: {},
  fieldsToReview: [],
}

function fakeJob(response: FinsourResponse<unknown>, statuses: readonly JobStatus[] = []) {
  const wait = vi.fn(async (options?: WaitOptions) => {
    for (const status of statuses) options?.onProgress?.(status)
    return response
  })
  const job = {
    jobId: '01JFAKEJOB000000000000000',
    operationId: 'documents.panCard',
    requestId: response.requestId,
    idempotencyKey: 'unused',
    accepted: {},
    get: vi.fn(),
    wait,
  } as unknown as JobHandle
  return { job, wait }
}

const extracted = {
  jobId: '01JFAKEJOB000000000000000',
  status: 'completed',
  documentType: 'PAN_CARD',
  confidence: 0.95,
  fields: {
    maskedNumber: 'XXXXXX000X',
    name: 'TEST PERSON',
    dob: '01/01/1990',
    holderNumber: '1234567890',
  },
  fieldsToReview: [],
}

/** A path to a failure's `error` object, typed for the assertions below. */
function errorOf(result: { structuredContent: Record<string, unknown> }) {
  return result.structuredContent['error'] as {
    code: string
    message: string
    requestId?: string | null
    idempotencyKey?: string | null
  }
}

/**
 * The same context with a `requests.get` the test controls (the shared helpers' client throws if a guard reaches for it).
 * `answer` returns the stored `data`, or throws to make the read fail.
 */
function readingStored(base: ReturnType<typeof makeContext>, answer: () => unknown) {
  const get = vi.fn(async (_requestId: string) => ({ data: answer() }))
  const client = { ...base.client, requests: { get } } as unknown as FinsourClientCore
  return { ...base, client, get, context: { ...base.context, client } }
}

/** The error the SDK raises for an upload re-sent under its key after the job finished. */
function alreadyDone(requestId: string | null = 'req_01DONE'): DocumentError {
  return new DocumentError('UPLOAD_ALREADY_COMPLETED', 'The upload already finished.', {
    requestId,
    idempotencyKey: 'mcp-done-key',
    operationId: 'documents.panCard',
  })
}

describe('documentTools', () => {
  let sandbox = ''
  let root = ''
  let outside = ''
  let resolvedCard = ''

  beforeAll(async () => {
    sandbox = await mkdtemp(join(tmpdir(), 'finsour-mcp-docs-'))
    root = join(sandbox, 'files')
    outside = join(sandbox, 'outside')
    await mkdir(root, { recursive: true })
    await mkdir(outside, { recursive: true })
    await writeFile(join(root, 'card.pdf'), 'fake pdf bytes')
    await writeFile(join(outside, 'secret.pdf'), 'fake secret bytes')
    resolvedCard = await realpath(join(root, 'card.pdf'))
  })

  afterAll(async () => {
    if (sandbox !== '') await rm(sandbox, { recursive: true, force: true })
  })

  /** A context that can read from `root`, for one of the tests below. */
  const inRoot = (options: ContextOptions = {}) =>
    makeContext({ ...options, config: { filesRoot: root, ...options.config } })

  describe('what is offered', () => {
    it('offers no document tools without a files root', () => {
      expect(documentTools(factory({ filesRoot: null }))).toEqual([])
      expect(documentTools(factory({ filesRoot: '' }))).toEqual([])
    })

    it('offers one tool per document API, each taking only a path', () => {
      const tools = documentTools(factory({ filesRoot: root }))
      const names = tools.map((tool) => tool.def.name)
      expect(names).toHaveLength(19)
      expect(names).toEqual(
        expect.arrayContaining([
          'documents_aadhaar_card',
          'documents_pan_card',
          'documents_vehicle_rc',
        ]),
      )
      // M8: raw text, tables and health data have nothing the model may be given.
      for (const left of [
        'documents_text',
        'documents_pdf_tables',
        'documents_blood_test_report',
      ]) {
        expect(names).not.toContain(left)
      }
      for (const { def } of tools) {
        expect(def.kind).toBe('document')
        expect(def.family).toBe('documents')
        expect(def.annotations).toEqual({ readOnlyHint: true, openWorldHint: true })
        expect(def.inputSchema).toEqual({
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description: 'Path of a PDF, JPEG or PNG inside the files folder',
            },
          },
          required: ['path'],
          additionalProperties: false,
        })
        expect(def.billable).toBe(true)
        expect(def.priceMinor).toBe(500)
        expect(def.description).toContain('Reads a file from the configured files folder.')
        expect(def.description).toContain('₹5.00')
        // The spec's HTTP instructions (multipart, options.consent) are for API callers, not for a model with a path.
        expect(def.description).not.toMatch(/multipart|options\.consent/i)
      }
    })

    it('marks the consent-bound document APIs, and says how consent is given', () => {
      const tools = documentTools(factory({ filesRoot: root }))
      expect(pick(tools, 'documents_pan_card').def.consentRequired).toBe(true)
      expect(pick(tools, 'documents_aadhaar_card').def.consentRequired).toBe(true)
      expect(pick(tools, 'documents_vehicle_rc').def.consentRequired).toBe(false)
      expect(pick(tools, 'documents_pan_card').def.description).toContain('you cannot supply it')
      expect(pick(tools, 'documents_vehicle_rc').def.description).not.toContain('consent')
    })

    it('follows --toolsets', () => {
      expect(
        documentTools(factory({ filesRoot: root, toolsets: new Set<Family>(['vehicle']) })),
      ).toEqual([])
      expect(
        documentTools(factory({ filesRoot: root, toolsets: new Set<Family>(['documents']) })),
      ).toHaveLength(19)
    })

    it('leaves out an API the organisation cannot call', () => {
      const products = makeProducts()
      const pan = operations.find((op) => op.id === 'documents.panCard')
      expect(pan).toBeDefined()
      products.delete(pan?.slug ?? '')
      const names = documentTools(factory({ filesRoot: root }, 'sandbox', products)).map(
        (tool) => tool.def.name,
      )
      expect(names).not.toContain('documents_pan_card')
      expect(names).toHaveLength(18)
    })

    it('says a free API is free and a production API costs wallet money', () => {
      const free = makeProducts()
      for (const key of free.keys()) free.set(key, { priceMinor: 0, billable: false })
      const freeTools = documentTools(factory({ filesRoot: root }, 'sandbox', free))
      expect(pick(freeTools, 'documents_vehicle_rc').def.description).toContain('Free to call.')
      expect(pick(freeTools, 'documents_vehicle_rc').def.priceMinor).toBeNull()

      const live = documentTools(factory({ filesRoot: root }, 'production'))
      expect(pick(live, 'documents_vehicle_rc').def.description).toContain('production wallet')
    })
  })

  describe('refusals', () => {
    it('refuses a path outside the files folder, asks no one, and never uploads', async () => {
      const { context, upload, elicit } = inRoot({
        canElicit: true,
        answer: { action: 'accept', content: { confirmed: true, purpose: 'kyc' } },
      })
      const pan = pick(documentTools(factory({ filesRoot: root })), 'documents_pan_card')

      const requests = [
        join('..', 'outside', 'secret.pdf'),
        join(outside, 'secret.pdf'),
        'no-such-file.pdf',
      ]
      const results = await Promise.all(
        requests.map((requested) => pan.run({ path: requested }, context)),
      )
      for (const result of results) {
        expect(result.isError).toBe(true)
        expect(errorOf(result).code).toBe('FILE_NOT_ALLOWED')
        expect(result.text).not.toContain(outside)
        expect(result.text).not.toContain('secret.pdf')
      }
      expect(upload).not.toHaveBeenCalled()
      expect(elicit).not.toHaveBeenCalled()
    })

    it('refuses through the files guard when the running config has no files root', async () => {
      // The tool was built with a root, but the context it runs in has none: the chain must still refuse.
      const { context, upload } = makeContext({ config: { filesRoot: null } })
      const vehicleRc = pick(documentTools(factory({ filesRoot: root })), 'documents_vehicle_rc')
      const result = await vehicleRc.run({ path: 'card.pdf' }, context)
      expect(result.isError).toBe(true)
      expect(errorOf(result).code).toBe('REFUSED')
      expect(errorOf(result).message).toContain('--files-root')
      expect(upload).not.toHaveBeenCalled()
    })

    it('refuses a missing or blank path argument', async () => {
      const { context, upload } = inRoot()
      const vehicleRc = pick(documentTools(factory({ filesRoot: root })), 'documents_vehicle_rc')
      const attempts: Array<Record<string, unknown>> = [
        {},
        { path: '' },
        { path: '   ' },
        { path: 7 },
      ]
      const results = await Promise.all(attempts.map((args) => vehicleRc.run(args, context)))
      for (const result of results) {
        expect(result.isError).toBe(true)
        expect(errorOf(result).code).toBe('INVALID_INPUT')
      }
      expect(upload).not.toHaveBeenCalled()
    })

    it('refuses a consent-bound document when no one can give consent', async () => {
      const { context, upload } = inRoot({ canElicit: false })
      const pan = pick(documentTools(factory({ filesRoot: root })), 'documents_pan_card')
      const result = await pan.run({ path: 'card.pdf' }, context)
      expect(result.isError).toBe(true)
      expect(errorOf(result).code).toBe('REFUSED')
      expect(upload).not.toHaveBeenCalled()
    })

    it('refuses when the human declines consent', async () => {
      const { context, upload, elicit } = inRoot({ canElicit: true, answer: { action: 'decline' } })
      const pan = pick(documentTools(factory({ filesRoot: root })), 'documents_pan_card')
      const result = await pan.run({ path: 'card.pdf' }, context)
      expect(result.isError).toBe(true)
      expect(result.text).toMatch(/nothing was sent and nothing was charged/)
      expect(elicit).toHaveBeenCalledTimes(1)
      expect(upload).not.toHaveBeenCalled()
    })

    it('refuses in production once the spending cap would be passed', async () => {
      const { context, upload } = inRoot({
        environment: 'production',
        config: { allowProduction: true },
        spentMinor: 9_800,
      })
      const tools = documentTools(factory({ filesRoot: root, allowProduction: true }, 'production'))
      const result = await pick(tools, 'documents_vehicle_rc').run({ path: 'card.pdf' }, context)
      expect(result.isError).toBe(true)
      expect(errorOf(result).message).toContain('--max-spend')
      expect(upload).not.toHaveBeenCalled()
    })
  })

  describe('reading a document', () => {
    it('uploads the real path, waits with progress, and returns the redacted answer', async () => {
      const { context, upload, progress } = inRoot({
        config: { operatorAttestsConsent: true, operatorConsentPurpose: 'loan servicing' },
      })
      const { job, wait } = fakeJob(makeResponse(extracted, makeBilling('500')), [
        processing,
        processing,
      ])
      upload.mockResolvedValueOnce(job)
      const pan = pick(documentTools(factory({ filesRoot: root })), 'documents_pan_card')

      const result = await pan.run({ path: 'card.pdf' }, context)

      expect(result.isError).toBeUndefined()
      // The SDK is handed the proven real path, a fresh idempotency key and the consent the guard produced.
      expect(upload).toHaveBeenCalledTimes(1)
      const [operationId, file, options] = upload.mock.calls[0] as [
        string,
        { path: string },
        { idempotencyKey: string; consent?: { obtained: boolean; purpose: string; at: string } },
      ]
      expect(operationId).toBe('documents.panCard')
      expect(file).toEqual({ path: resolvedCard })
      expect(options.idempotencyKey).toMatch(/^mcp-[0-9a-f-]{36}$/)
      expect(options.consent).toMatchObject({ obtained: true, purpose: 'loan servicing' })
      expect(Date.parse(options.consent?.at ?? '')).not.toBeNaN()

      // job.wait gets the timeout, the abort signal and a progress callback; each poll is a notification.
      expect(wait).toHaveBeenCalledTimes(1)
      expect(wait.mock.calls[0]?.[0]).toMatchObject({ timeoutMs: 120_000, signal: context.signal })
      expect(progress.mock.calls.map((args) => args[0])).toEqual([1, 2, 3])

      // The model gets outcomes and masked numbers; the person's details are gone.
      expect(result.structuredContent).toEqual({
        data: {
          jobId: '01JFAKEJOB000000000000000',
          status: 'completed',
          documentType: 'PAN_CARD',
          confidence: 0.95,
          fields: {
            maskedNumber: 'XXXXXX000X',
            name: '[redacted]',
            dob: '[redacted]',
            holderNumber: '[redacted]',
          },
          fieldsToReview: [],
        },
        requestId: 'req_01FAKE',
        idempotencyKey: options.idempotencyKey,
        jobId: '01JFAKEJOB000000000000000',
        charged: { chargedMinor: '500', currency: 'INR', billable: true },
      })
      expect(result.text).toContain('Charged ₹5.00 of test credit.')
      expect(JSON.stringify(result)).not.toContain('TEST PERSON')
    })

    it('sends no consent for an API that needs none', async () => {
      const { context, upload } = inRoot()
      const { job } = fakeJob(makeResponse({ documentType: 'VEHICLE_RC' }))
      upload.mockResolvedValueOnce(job)
      const vehicleRc = pick(documentTools(factory({ filesRoot: root })), 'documents_vehicle_rc')

      const result = await vehicleRc.run({ path: join(root, 'card.pdf') }, context)

      expect(result.isError).toBeUndefined()
      const options = upload.mock.calls[0]?.[2]
      expect(options).not.toHaveProperty('consent')
      // A response with no billing says nothing about a charge.
      expect(result.structuredContent['charged']).toBeNull()
    })

    it('puts the human purpose in the consent record when the client can ask', async () => {
      const { context, upload } = inRoot({
        canElicit: true,
        answer: { action: 'accept', content: { confirmed: true, purpose: 'fraud review' } },
        config: { operatorAttestsConsent: true, operatorConsentPurpose: 'loan servicing' },
      })
      const { job } = fakeJob(makeResponse(extracted))
      upload.mockResolvedValueOnce(job)
      const pan = pick(documentTools(factory({ filesRoot: root })), 'documents_pan_card')

      await pan.run({ path: 'card.pdf' }, context)

      const options = upload.mock.calls[0]?.[2] as { consent?: { purpose: string } }
      expect(options.consent?.purpose).toBe('fraud review')
    })

    it('counts the production charge against the session', async () => {
      const { context, upload, session } = inRoot({
        environment: 'production',
        config: { allowProduction: true },
      })
      const { job } = fakeJob(makeResponse({ documentType: 'VEHICLE_RC' }, makeBilling('500')))
      upload.mockResolvedValueOnce(job)
      const tools = documentTools(factory({ filesRoot: root, allowProduction: true }, 'production'))

      const result = await pick(tools, 'documents_vehicle_rc').run({ path: 'card.pdf' }, context)

      expect(session.spentMinor).toBe(500)
      expect(result.text).toContain('Charged ₹5.00.')
      expect(result.text).not.toContain('test credit')
    })

    it('reports a pending charge as pending', async () => {
      const { context, upload } = inRoot()
      const pending = makeBilling('0', { pending: true })
      const { job } = fakeJob(makeResponse({ documentType: 'VEHICLE_RC' }, pending))
      upload.mockResolvedValueOnce(job)
      const vehicleRc = pick(documentTools(factory({ filesRoot: root })), 'documents_vehicle_rc')

      const result = await vehicleRc.run({ path: 'card.pdf' }, context)

      expect(result.text).toContain('still pending')
      expect(result.structuredContent['charged']).toMatchObject({
        chargedMinor: '0',
        pending: true,
      })
    })

    it('does not fail the read when the host cannot take progress notifications', async () => {
      const { context, upload, progress } = inRoot()
      progress.mockRejectedValue(new Error('no progress token'))
      const { job } = fakeJob(makeResponse({ documentType: 'VEHICLE_RC' }), [processing])
      upload.mockResolvedValueOnce(job)
      const vehicleRc = pick(documentTools(factory({ filesRoot: root })), 'documents_vehicle_rc')

      const result = await vehicleRc.run({ path: 'card.pdf' }, context)

      expect(result.isError).toBeUndefined()
    })
  })

  describe('when the platform or the SDK fails', () => {
    const attested = { operatorAttestsConsent: true } as const

    it('returns the platform code with a message that names no path', async () => {
      const { context, upload } = inRoot({ config: attested })
      const failure = new DocumentError(
        'OCR_UNREADABLE',
        `The document at ${resolvedCard} (in ${root}) could not be read.`,
        { requestId: 'req_01FAILED', idempotencyKey: 'mcp-failed-key' },
      )
      const { job, wait } = fakeJob(makeResponse({}))
      wait.mockRejectedValueOnce(failure)
      upload.mockResolvedValueOnce(job)
      const pan = pick(documentTools(factory({ filesRoot: root })), 'documents_pan_card')

      const result = await pan.run({ path: 'card.pdf' }, context)

      expect(result.isError).toBe(true)
      const error = errorOf(result)
      expect(error.code).toBe('OCR_UNREADABLE')
      expect(error.message).toContain('could not be read')
      expect(error.message).not.toContain(resolvedCard)
      expect(error.message).not.toContain(root)
      expect(error.requestId).toBe('req_01FAILED')
      expect(error.idempotencyKey).toBe('mcp-failed-key')
    })

    it('tells the model not to upload again after an uncertain outcome, and to retry with the key', async () => {
      const { context, upload, session } = inRoot({ config: attested })
      // The SDK puts the key it was handed on the error, as the real transport does.
      upload.mockImplementationOnce((...args: unknown[]) => {
        const options = args[2] as { idempotencyKey: string }
        return Promise.reject(
          new OutcomeUncertainError('OUTCOME_UNCERTAIN', 'The outcome is not known.', {
            requestId: 'req_01UNSURE',
            idempotencyKey: options.idempotencyKey,
          }),
        )
      })
      const pan = pick(documentTools(factory({ filesRoot: root })), 'documents_pan_card')

      const result = await pan.run({ path: 'card.pdf' }, context)

      expect(result.isError).toBe(true)
      expect(errorOf(result).code).toBe('OUTCOME_UNCERTAIN')
      const key = errorOf(result).idempotencyKey ?? ''
      expect(key).toMatch(/^mcp-[0-9a-f-]{36}$/)
      expect(result.text).toContain('Do not upload this file again')
      // The follow-up is the retry tool, and the key it names is one the session remembers.
      expect(result.text).toContain('finsour_retry_request')
      expect(result.text).toContain(`idempotencyKey "${key}"`)
      expect(result.text).not.toContain('finsour_get_request')
      expect(session.recentCalls.has(key)).toBe(true)
      expect(result.structuredContent['error']).toMatchObject({
        retryWith: { tool: 'finsour_retry_request', idempotencyKey: key },
      })
    })

    it.each([
      new ConnectionError('CLIENT_TIMEOUT', 'No answer in time.'),
      new ConnectionError('CONNECTION_FAILED', 'The connection dropped.'),
    ])('gives a lost answer ($code) the same follow-up', async (lost) => {
      const { context, upload } = inRoot({ config: attested })
      upload.mockRejectedValueOnce(lost)
      const vehicleRc = pick(documentTools(factory({ filesRoot: root })), 'documents_vehicle_rc')

      const result = await vehicleRc.run({ path: 'card.pdf' }, context)

      expect(result.isError).toBe(true)
      expect(result.text).toContain('finsour_retry_request')
    })

    it('does not send the retry advice for a failure that is final', async () => {
      const { context, upload } = inRoot({ config: attested })
      upload.mockRejectedValueOnce(new DocumentError('OCR_UNREADABLE', 'The document is blurred.'))
      const pan = pick(documentTools(factory({ filesRoot: root })), 'documents_pan_card')

      const result = await pan.run({ path: 'card.pdf' }, context)

      expect(result.isError).toBe(true)
      expect(result.text).not.toContain('finsour_retry_request')
    })

    it('replaces an error that is not the platform’s with a fixed sentence', async () => {
      const { context, upload } = inRoot()
      upload.mockRejectedValueOnce(
        new Error(`ENOENT: no such file or directory, open '${resolvedCard}'`),
      )
      const vehicleRc = pick(documentTools(factory({ filesRoot: root })), 'documents_vehicle_rc')

      const result = await vehicleRc.run({ path: 'card.pdf' }, context)

      expect(result.isError).toBe(true)
      expect(errorOf(result).code).toBe('DOCUMENT_READ_FAILED')
      // Compared as plain text: JSON.stringify doubles a Windows path's backslashes and would hide a leak.
      expect(result.text).not.toContain(resolvedCard)
      expect(errorOf(result).message).not.toContain(resolvedCard)
    })
  })

  // `finsour_retry_request` can only re-send what the session remembers. These cases are the document half of that:
  // the tool records its upload under the key it sends (the retry tool's own cases are in document-retry.test.ts).
  describe('remembering the upload, so it can be re-sent', () => {
    it('records the call under the key it sends: the resolved path and the consent purpose', async () => {
      const { context, upload, session } = inRoot({
        config: { operatorAttestsConsent: true, operatorConsentPurpose: 'loan servicing' },
      })
      const { job } = fakeJob(makeResponse(extracted, makeBilling('500')))
      upload.mockResolvedValueOnce(job)
      const pan = pick(documentTools(factory({ filesRoot: root })), 'documents_pan_card')

      const before = Date.now()
      await pan.run({ path: 'card.pdf' }, context)

      const key =
        (upload.mock.calls[0]?.[2] as { idempotencyKey?: string } | undefined)?.idempotencyKey ?? ''
      expect([...session.recentCalls.keys()]).toEqual([key])
      const recorded = session.recentCalls.get(key)
      // The RESOLVED path, not "card.pdf": a retry reads the file the first send read.
      expect(recorded).toMatchObject({
        operationId: 'documents.panCard',
        input: { path: resolvedCard },
        consentPurpose: 'loan servicing',
      })
      expect(recorded?.at).toBeGreaterThanOrEqual(before)
    })

    it('records a call that sends no consent with a null purpose', async () => {
      const { context, upload, session } = inRoot()
      const { job } = fakeJob(makeResponse({ documentType: 'VEHICLE_RC' }))
      upload.mockResolvedValueOnce(job)
      const vehicleRc = pick(documentTools(factory({ filesRoot: root })), 'documents_vehicle_rc')

      await vehicleRc.run({ path: 'card.pdf' }, context)

      expect([...session.recentCalls.values()]).toMatchObject([
        { operationId: 'documents.vehicleRc', consentPurpose: null },
      ])
    })

    it('records nothing when a guard refuses, because nothing was sent', async () => {
      const { context, upload, session } = inRoot({
        canElicit: true,
        answer: { action: 'decline' },
      })
      const pan = pick(documentTools(factory({ filesRoot: root })), 'documents_pan_card')

      const result = await pan.run({ path: 'card.pdf' }, context)

      expect(result.isError).toBe(true)
      expect(upload).not.toHaveBeenCalled()
      expect(session.recentCalls.size).toBe(0)
    })

    it('forgets a key the SDK refused before sending, which can never be used', async () => {
      const { context, upload, session } = inRoot()
      upload.mockRejectedValueOnce(
        new InvalidRequestError('INVALID_INPUT', 'The document is empty.'),
      )
      const vehicleRc = pick(documentTools(factory({ filesRoot: root })), 'documents_vehicle_rc')

      const result = await vehicleRc.run({ path: 'card.pdf' }, context)

      expect(result.isError).toBe(true)
      expect(errorOf(result).code).toBe('INVALID_INPUT')
      expect(session.recentCalls.size).toBe(0)
    })

    it('keeps the lookups’ cap: 200 entries, the oldest dropped first', async () => {
      const { context, upload, session } = inRoot()
      for (let index = 0; index < RECENT_CALLS_MAX; index += 1) {
        session.recentCalls.set(`older-${index}`, {
          operationId: 'vehicle.rc',
          input: {},
          consentPurpose: null,
          at: 1,
        })
      }
      const { job } = fakeJob(makeResponse({ documentType: 'VEHICLE_RC' }))
      upload.mockResolvedValueOnce(job)
      const vehicleRc = pick(documentTools(factory({ filesRoot: root })), 'documents_vehicle_rc')

      await vehicleRc.run({ path: 'card.pdf' }, context)

      const key =
        (upload.mock.calls[0]?.[2] as { idempotencyKey?: string } | undefined)?.idempotencyKey ?? ''
      expect(session.recentCalls.size).toBe(RECENT_CALLS_MAX)
      expect(session.recentCalls.has('older-0')).toBe(false)
      expect(session.recentCalls.has('older-1')).toBe(true)
      expect(session.recentCalls.has(key)).toBe(true)
    })

    it('re-sends under the key it is given and keeps the entry it came from', async () => {
      const { context, upload, session } = inRoot()
      const retryKey = 'mcp-00000000-1111-2222-3333-444444444444'
      session.recentCalls.set(retryKey, {
        operationId: 'documents.vehicleRc',
        input: { path: resolvedCard },
        consentPurpose: null,
        at: 1234,
      })
      const { job } = fakeJob(makeResponse({ documentType: 'VEHICLE_RC' }))
      upload.mockResolvedValueOnce(job)
      const tools = documentTools(factory({ filesRoot: root }))
      const vehicleRc = pick(tools, 'documents_vehicle_rc')

      const result = await runDocumentCall(
        vehicleRc.def,
        'documents.vehicleRc',
        { path: resolvedCard },
        withChain(context, createGuardChain()),
        retryKey,
      )

      expect(result.isError).toBeUndefined()
      expect(upload.mock.calls[0]?.[0]).toBe('documents.vehicleRc')
      expect(upload.mock.calls[0]?.[1]).toEqual({ path: resolvedCard })
      expect(upload.mock.calls[0]?.[2]).toMatchObject({ idempotencyKey: retryKey })
      expect(result.structuredContent['idempotencyKey']).toBe(retryKey)
      // Its time still dates the platform's 24-hour record: a retry does not make the call newer.
      expect(session.recentCalls.get(retryKey)?.at).toBe(1234)
      expect(session.recentCalls.size).toBe(1)
    })

    it('refuses an operation that is not a document API, and sends nothing', async () => {
      const { context, upload } = inRoot()
      const vehicleRc = pick(documentTools(factory({ filesRoot: root })), 'documents_vehicle_rc')

      const result = await runDocumentCall(
        vehicleRc.def,
        'vehicle.rc',
        { path: 'card.pdf' },
        withChain(context, createGuardChain()),
      )

      expect(result.isError).toBe(true)
      expect(errorOf(result).code).toBe('INVALID_INPUT')
      expect(upload).not.toHaveBeenCalled()
    })
  })

  // An upload re-sent under its key after the job finished is answered with the stored FINAL result, so the SDK raises
  // UPLOAD_ALREADY_COMPLETED. Reporting it as an error sent the model round a retry loop; it is the answer instead.
  describe('an upload that had already finished', () => {
    const attested = { operatorAttestsConsent: true } as const

    it('returns the stored result, redacted, as a normal answer', async () => {
      const { context, upload, get } = readingStored(inRoot({ config: attested }), () => extracted)
      upload.mockRejectedValueOnce(alreadyDone())
      const pan = pick(documentTools(factory({ filesRoot: root })), 'documents_pan_card')

      const result = await pan.run({ path: 'card.pdf' }, context)

      expect(result.isError).toBeUndefined()
      expect(upload).toHaveBeenCalledTimes(1)
      expect(get).toHaveBeenCalledTimes(1)
      expect(get).toHaveBeenCalledWith('req_01DONE')
      expect(result.structuredContent).toMatchObject({
        requestId: 'req_01DONE',
        replayed: true,
        data: {
          jobId: '01JFAKEJOB000000000000000',
          status: 'completed',
          documentType: 'PAN_CARD',
          confidence: 0.95,
          fields: {
            maskedNumber: 'XXXXXX000X',
            name: '[redacted]',
            dob: '[redacted]',
            holderNumber: '[redacted]',
          },
          fieldsToReview: [],
        },
      })
      expect(result.text).toContain('stored result of the earlier upload')
      expect(result.text).toContain('req_01DONE')
      expect(result.text).toContain('Nothing new was charged')
      expect(JSON.stringify(result)).not.toContain('TEST PERSON')
      expect(JSON.stringify(result)).not.toContain('01/01/1990')
    })

    it('redacts the stored result itself, whatever the guard chain does with an answer', async () => {
      const { context, upload } = readingStored(inRoot({ config: attested }), () => extracted)
      upload.mockRejectedValueOnce(alreadyDone())
      // A chain whose `after` hands the data back untouched: the stored result must not depend on it.
      const lenient: ToolFactoryContext = {
        ...factory({ filesRoot: root }),
        chain: { ...createGuardChain(), after: (_call, response) => response.data },
      }
      const pan = pick(documentTools(lenient), 'documents_pan_card')

      const result = await pan.run({ path: 'card.pdf' }, context)

      expect(result.isError).toBeUndefined()
      const data = result.structuredContent['data'] as { fields: { name: unknown } }
      expect(data.fields.name).toBe('[redacted]')
      expect(JSON.stringify(result)).not.toContain('TEST PERSON')
    })

    it('names the request id and says NOT to upload again when the stored result cannot be read', async () => {
      const { context, upload } = readingStored(inRoot({ config: attested }), () => {
        throw new ConnectionError('CONNECTION_FAILED', 'Could not reach the platform.')
      })
      upload.mockRejectedValueOnce(alreadyDone())
      const pan = pick(documentTools(factory({ filesRoot: root })), 'documents_pan_card')

      const result = await pan.run({ path: 'card.pdf' }, context)

      expect(result.isError).toBe(true)
      expect(upload).toHaveBeenCalledTimes(1)
      expect(errorOf(result).requestId).toBe('req_01DONE')
      expect(result.text).toContain('req_01DONE')
      expect(result.text).toContain('Do NOT upload the file again')
      expect(result.text).toContain('finsour_get_request')
      // The retry tool would only replay the same answer; it must not be offered.
      expect(result.text).not.toContain('finsour_retry_request')
      expect(result.structuredContent['error']).not.toHaveProperty('retryWith')
    })

    it('shows a stored failure as the earlier upload’s own outcome, with no path in it', async () => {
      const { context, upload } = readingStored(inRoot({ config: attested }), () => {
        throw new DocumentError(
          'OCR_UNREADABLE',
          `The document at ${resolvedCard} could not be read.`,
        )
      })
      upload.mockRejectedValueOnce(alreadyDone())
      const pan = pick(documentTools(factory({ filesRoot: root })), 'documents_pan_card')

      const result = await pan.run({ path: 'card.pdf' }, context)

      expect(result.isError).toBe(true)
      expect(errorOf(result).code).toBe('OCR_UNREADABLE')
      expect(result.text).toContain('already finished')
      expect(result.text).toContain('Do NOT upload the file again')
      expect(result.text).not.toContain(resolvedCard)
      expect(result.text).not.toContain('finsour_retry_request')
    })

    it('replaces an unexpected read failure with a fixed sentence', async () => {
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
      try {
        const { context, upload } = readingStored(inRoot({ config: attested }), () => {
          throw new Error(`EACCES: ${resolvedCard}`)
        })
        upload.mockRejectedValueOnce(alreadyDone())
        const pan = pick(documentTools(factory({ filesRoot: root })), 'documents_pan_card')

        const result = await pan.run({ path: 'card.pdf' }, context)

        expect(result.isError).toBe(true)
        expect(errorOf(result).code).toBe('STORED_RESULT_UNAVAILABLE')
        expect(result.text).toContain('req_01DONE')
        expect(result.text).toContain('Do NOT upload the file again')
        expect(result.text).not.toContain(resolvedCard)
        // Stderr gets the error's class only, never its message.
        expect(JSON.stringify(stderr.mock.calls)).not.toContain(resolvedCard)
      } finally {
        stderr.mockRestore()
      }
    })

    it('says so, and still not to upload again, when the platform gave no request id', async () => {
      const { context, upload, get } = readingStored(inRoot({ config: attested }), () => extracted)
      upload.mockRejectedValueOnce(alreadyDone(null))
      const pan = pick(documentTools(factory({ filesRoot: root })), 'documents_pan_card')

      const result = await pan.run({ path: 'card.pdf' }, context)

      expect(result.isError).toBe(true)
      expect(get).not.toHaveBeenCalled()
      expect(result.text).toContain('Do NOT upload the file again')
      expect(result.text).toContain('FinSour console')
    })
  })
})
