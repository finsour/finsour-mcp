// `finsour_retry_request` on a document upload, through a real `createServer` and an in-memory MCP client.
//
// WHY THIS FILE EXISTS. The document tool used to forget its uploads, so after an uncertain outcome the model had no
// safe "same key" follow-up and the prompts sent it to `finsour_get_request`. The tool now records each upload (the
// unit cases are in document-read.test.ts) and the retry tool re-sends it. These cases prove the second half end to end.
//
// RED-PROOF (F26: a component with a passing unit test that the running process never reaches). Each case fails BY NAME
// if its line is deleted:
// - remove the `async-document` branch from `retryRequest` in src/tools/meta-tools.ts, and "re-uploads the same file
//   under the SAME key" fails (the retry would look for a lookup tool, find none and refuse);
// - remove `chain.before` from `runDocumentCall`, and "the re-upload reaches the guard chain before the SDK" fails;
// - remove the `chain.visible` check from that branch, and "refuses, and uploads nothing, when the document tool is not
//   offered" fails;
// - remove `rememberCall` from `runDocumentCall`, and every case here fails at the retry, which finds no recent call.
// Fake data only: the "document" is a few bytes of text and every extracted field is invented.

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DocumentError, OutcomeUncertainError, operations, type JobHandle } from '@finsour/sdk'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ToolFactoryContext } from '../../src/contract'
import { createGuardChain } from '../../src/guards/chain'
import { metaTools } from '../../src/tools/meta-tools'
import { makeContext } from '../guards/helpers'
import {
  acceptEverything,
  callTool,
  makeClient,
  okResponse,
  readResponse,
  recordingChain,
  startServer,
  stopAll,
  type FakeClient,
} from '../tools/harness'

afterEach(stopAll)

type Upload = ReturnType<typeof makeUpload>

function makeUpload() {
  return vi.fn((..._args: unknown[]): Promise<JobHandle> =>
    Promise.reject(new Error('upload was not stubbed')),
  )
}

/** The idempotency key the SDK was handed, from the `options` argument of an `upload` call. */
function keyOf(options: unknown): string {
  return (options as { idempotencyKey: string }).idempotencyKey
}

function sentKey(upload: Upload, call: number): string {
  return keyOf(upload.mock.calls[call]?.[2])
}

/** The first send ends uncertain, carrying the key it was sent with, as the real transport's error does. */
function uncertainOnce(upload: Upload): void {
  upload.mockImplementationOnce((...args: unknown[]) =>
    Promise.reject(
      new OutcomeUncertainError('OUTCOME_UNCERTAIN', 'The outcome is not known.', {
        requestId: 'req_01UNSURE',
        idempotencyKey: keyOf(args[2]),
      }),
    ),
  )
}

/** A finished job whose answer is `data`. */
function jobAnswering(data: unknown): JobHandle {
  const response = okResponse('documents.vehicleRc', data)
  return {
    jobId: '01JFAKEJOB000000000000000',
    operationId: 'documents.vehicleRc',
    requestId: response.requestId,
    idempotencyKey: 'unused',
    accepted: {},
    get: vi.fn(),
    wait: vi.fn(async () => response),
  } as unknown as JobHandle
}

/** A fake client whose uploads are `upload` and whose stored request is `stored`. */
function clientWith(upload: Upload, stored: unknown = {}): FakeClient {
  const base = makeClient({ onRequestGet: async () => readResponse(stored) })
  return { ...base, documents: { upload } as unknown as FakeClient['documents'] }
}

const VEHICLE_RC_ANSWER = { documentType: 'VEHICLE_RC', registrationNumber: 'MH12AB1234' }

describe('finsour_retry_request on a document upload', () => {
  let sandbox = ''
  let root = ''
  let resolvedCard = ''

  beforeAll(async () => {
    sandbox = await mkdtemp(join(tmpdir(), 'finsour-mcp-retry-'))
    root = join(sandbox, 'files')
    await mkdir(root, { recursive: true })
    await writeFile(join(root, 'card.pdf'), 'fake pdf bytes')
    resolvedCard = await realpath(join(root, 'card.pdf'))
  })

  afterAll(async () => {
    if (sandbox !== '') await rm(sandbox, { recursive: true, force: true })
  })

  it('re-uploads the same file under the SAME key, through the guard chain', async () => {
    const upload = makeUpload()
    uncertainOnce(upload)
    upload.mockResolvedValueOnce(jobAnswering(VEHICLE_RC_ANSWER))
    const chain = recordingChain()
    const running = await startServer({
      client: clientWith(upload),
      chain,
      config: { filesRoot: root },
    })

    const first = await callTool(running, 'documents_vehicle_rc', { path: 'card.pdf' })
    expect(first.isError).toBe(true)
    const key = sentKey(upload, 0)
    // The follow-up the model is given is the retry tool, with the key the session now remembers.
    expect(first.text).toContain('finsour_retry_request')
    expect(first.text).toContain(`idempotencyKey "${key}"`)

    const retry = await callTool(running, 'finsour_retry_request', { idempotencyKey: key })

    expect(retry.isError).toBe(false)
    expect(upload).toHaveBeenCalledTimes(2)
    expect(upload.mock.calls[1]?.[0]).toBe('documents.vehicleRc')
    // The resolved path the first send used, and the first send's key.
    expect(upload.mock.calls[1]?.[1]).toEqual({ path: resolvedCard })
    expect(sentKey(upload, 1)).toBe(key)
    // The guards ran again on the re-send, as a document call, and then redacted the answer.
    expect(chain.befores).toHaveLength(2)
    expect(chain.befores[1]?.tool.name).toBe('documents_vehicle_rc')
    expect(chain.befores[1]?.tool.kind).toBe('document')
    expect(chain.afters).toHaveLength(1)
    expect(retry.structured.idempotencyKey).toBe(key)
    expect(retry.structured.data).toEqual(VEHICLE_RC_ANSWER)
    // A document is not a lookup: nothing went through `client.call`.
    expect(running.client.calls).toHaveLength(0)
  })

  it('the re-upload reaches the guard chain before the SDK', async () => {
    const upload = makeUpload()
    uncertainOnce(upload)
    upload.mockResolvedValueOnce(jobAnswering(VEHICLE_RC_ANSWER))
    let allowed = 0
    const chain = recordingChain({
      // The first send is allowed (so there is something to retry); every later one is refused.
      before: async () => {
        allowed += 1
        return allowed === 1
          ? { kind: 'allow' }
          : { kind: 'refuse', reason: 'refused by the wiring test' }
      },
    })
    const running = await startServer({
      client: clientWith(upload),
      chain,
      config: { filesRoot: root },
    })
    await callTool(running, 'documents_vehicle_rc', { path: 'card.pdf' })
    const key = sentKey(upload, 0)

    const retry = await callTool(running, 'finsour_retry_request', { idempotencyKey: key })

    expect(retry.isError).toBe(true)
    expect(retry.structured.error).toMatchObject({ code: 'REFUSED' })
    expect(chain.befores).toHaveLength(2)
    expect(upload).toHaveBeenCalledTimes(1)
  })

  it('refuses, and uploads nothing, when the document tool is not offered', async () => {
    const upload = makeUpload()
    uncertainOnce(upload)
    let offered = true
    const chain = recordingChain({ visible: (tool) => tool.kind !== 'document' || offered })
    const running = await startServer({
      client: clientWith(upload),
      chain,
      config: { filesRoot: root },
    })
    await callTool(running, 'documents_vehicle_rc', { path: 'card.pdf' })
    const key = sentKey(upload, 0)

    offered = false
    const retry = await callTool(running, 'finsour_retry_request', { idempotencyKey: key })

    expect(retry.isError).toBe(true)
    expect(retry.text).toContain('not available')
    expect(retry.text).toContain('--files-root')
    // The only safe answer is "no", and it must not tell the model to upload the file as a new request.
    expect(retry.text).toContain('Do not upload the file as a new request')
    expect(upload).toHaveBeenCalledTimes(1)
    expect(chain.befores).toHaveLength(1)
  })

  it('refuses a document key when the server has no files folder', async () => {
    // Built by hand: a server without a files folder never makes a document call, so the key cannot come from one.
    const { context, upload, session } = makeContext()
    const key = 'mcp-00000000-aaaa-bbbb-cccc-000000000000'
    session.recentCalls.set(key, {
      operationId: 'documents.vehicleRc',
      input: { path: resolvedCard },
      consentPurpose: null,
      at: Date.now(),
    })
    const factory: ToolFactoryContext = {
      config: context.config,
      environment: 'sandbox',
      chain: createGuardChain(),
      products: new Map(operations.map((op) => [op.slug, { priceMinor: 500, billable: true }])),
    }
    const retry = metaTools(factory).find((tool) => tool.def.name === 'finsour_retry_request')
    expect(retry).toBeDefined()

    const result = await retry?.run({ idempotencyKey: key }, context)

    expect(result?.isError).toBe(true)
    expect(result?.text).toContain('--files-root')
    expect(result?.text).toContain('Do not upload the file as a new request')
    expect(upload).not.toHaveBeenCalled()
  })

  it('returns the stored result, redacted, when the upload had already finished', async () => {
    const upload = makeUpload()
    uncertainOnce(upload)
    upload.mockImplementationOnce((...args: unknown[]) =>
      Promise.reject(
        new DocumentError('UPLOAD_ALREADY_COMPLETED', 'The upload already finished.', {
          requestId: 'req_01DONE',
          idempotencyKey: keyOf(args[2]),
        }),
      ),
    )
    const stored = {
      documentType: 'VEHICLE_RC',
      fields: { registrationNumber: { value: 'MH12AB1234' }, name: { value: 'TEST PERSON' } },
    }
    // The recording chain hands data back untouched: the stored result is redacted without it.
    const running = await startServer({
      client: clientWith(upload, stored),
      chain: recordingChain(),
      config: { filesRoot: root },
    })
    await callTool(running, 'documents_vehicle_rc', { path: 'card.pdf' })
    const key = sentKey(upload, 0)

    const retry = await callTool(running, 'finsour_retry_request', { idempotencyKey: key })

    // Not an error, and not a second invitation to retry: the answer is here.
    expect(retry.isError).toBe(false)
    expect(upload).toHaveBeenCalledTimes(2)
    expect(retry.text).toContain('stored result')
    expect(retry.structured.requestId).toBe('req_01DONE')
    expect(retry.structured.data).toEqual({
      documentType: 'VEHICLE_RC',
      fields: { registrationNumber: { value: 'MH12AB1234' }, name: '[redacted]' },
    })
    expect(retry.text + (retry.json ?? '')).not.toContain('TEST PERSON')
    expect(retry.text).not.toContain('finsour_retry_request')
  })

  it('asks the person for consent again, and sends the fresh consent with the re-upload', async () => {
    let questions = 0
    const upload = makeUpload()
    uncertainOnce(upload)
    upload.mockResolvedValueOnce(jobAnswering(VEHICLE_RC_ANSWER))
    const running = await startServer({
      client: clientWith(upload),
      chain: createGuardChain(),
      config: { filesRoot: root },
      elicitation: {
        answer: (params) => {
          questions += 1
          return acceptEverything(params)
        },
      },
    })

    const first = await callTool(running, 'documents_pan_card', { path: 'card.pdf' })
    expect(first.isError).toBe(true)
    expect(questions).toBe(1)
    const key = sentKey(upload, 0)

    const retry = await callTool(running, 'finsour_retry_request', { idempotencyKey: key })

    expect(retry.isError).toBe(false)
    expect(questions).toBe(2)
    expect(upload.mock.calls[1]?.[0]).toBe('documents.panCard')
    expect(sentKey(upload, 1)).toBe(key)
    expect(upload.mock.calls[1]?.[2]).toMatchObject({ consent: { obtained: true } })
  })

  it('does not upload again when the person declines the second time', async () => {
    let questions = 0
    const upload = makeUpload()
    uncertainOnce(upload)
    const running = await startServer({
      client: clientWith(upload),
      chain: createGuardChain(),
      config: { filesRoot: root },
      elicitation: {
        answer: (params) => {
          questions += 1
          return questions === 1 ? acceptEverything(params) : { action: 'decline' }
        },
      },
    })
    await callTool(running, 'documents_pan_card', { path: 'card.pdf' })
    const key = sentKey(upload, 0)

    const retry = await callTool(running, 'finsour_retry_request', { idempotencyKey: key })

    expect(retry.isError).toBe(true)
    expect(upload).toHaveBeenCalledTimes(1)
  })
})
