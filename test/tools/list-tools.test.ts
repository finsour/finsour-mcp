// What `tools/list` shows: one tool per entitled lookup, never DigiLocker or documents, filtered by products, toolsets
// and the guards' `visible`; plus the dynamic set. Most cases use a stub chain (everything visible) so they test this
// lane's filtering alone; the last block asks the REAL chain's `visible` too.

import { operations } from '@finsour/sdk'
import { afterEach, describe, expect, it } from 'vitest'
import { toolNameFor } from '../../src/contract'
import { MCP_EXCLUDED_OPERATIONS } from '../../src/tools/api-tools'
import { createGuardChain } from '../../src/guards/chain'
import {
  listNames,
  makeClient,
  opById,
  productFor,
  recordingChain,
  startServer,
  stopAll,
} from './harness'

afterEach(stopAll)

const META_TOOLS = [
  'finsour_list_apis',
  'finsour_get_balance',
  'finsour_get_job',
  'finsour_get_request',
  'finsour_retry_request',
]
const DYNAMIC_ONLY = ['finsour_describe_api', 'finsour_call_api']

const syncOps = operations.filter(
  (op) =>
    op.mode === 'sync' &&
    (op.id as string) !== 'internal.pinLookup' &&
    !MCP_EXCLUDED_OPERATIONS.includes(op.id),
)

describe('tools/list: which APIs become tools', () => {
  it('lists one tool per sync operation the key has a product for, named by toolNameFor', async () => {
    const running = await startServer({ chain: recordingChain() })
    const names = await listNames(running)
    expect(names).toContain('vehicle_rc')
    for (const op of syncOps) expect(names).toContain(toolNameFor(op.id))
    expect(names.filter((name) => !name.startsWith('finsour_')).length).toBe(syncOps.length)
  })

  it('never lists DigiLocker, document or internal operations, even when a product exists for them', async () => {
    const running = await startServer({ chain: recordingChain() })
    const names = await listNames(running)
    for (const op of operations.filter((candidate) => candidate.mode !== 'sync')) {
      expect(names).not.toContain(toolNameFor(op.id))
    }
    expect(names.some((name) => name.includes('digilocker'))).toBe(false)
    expect(names.some((name) => name.startsWith('documents_'))).toBe(false)
    expect(names.some((name) => name.includes('pin_lookup'))).toBe(false)
  })

  it.each(MCP_EXCLUDED_OPERATIONS)(
    'never lists %s (decision M8), even with a product for it',
    async (id) => {
      const running = await startServer({ chain: recordingChain() })
      expect(await listNames(running)).not.toContain(toolNameFor(id))
    },
  )

  it('hides every consent-bound tool, the new ones included, from a client that cannot be asked', async () => {
    const running = await startServer({ chain: createGuardChain() })
    const names = await listNames(running)
    const bound = syncOps.filter((op) => op.consentRequired)
    expect(bound.length).toBeGreaterThan(7)
    for (const op of bound) expect(names).not.toContain(toolNameFor(op.id))
    expect(names).toContain('identity_driving_licence_advance')
    expect(names).not.toContain('identity_voter_id')
    expect(names).not.toContain('identity_pan_advance')
  })

  it('exposes no composite, no DigiLocker consent link and no eSign (decisions M8 and M9)', async () => {
    const running = await startServer({ chain: createGuardChain(), elicitation: {} })
    const names = await listNames(running)
    expect(names.filter((name) => name.startsWith('composite_'))).toEqual([])
    expect(
      names.filter((name) => /digilocker|esign|email_|face_|_basic_link|dl_digilocker/.test(name)),
    ).toEqual([])
    expect(names.filter((name) => name.startsWith('legal_'))).toEqual([])
  })

  it('leaves out a tool whose product is missing, deprecated or priced unreadably', async () => {
    const rc = opById('vehicle.rc')
    const gstin = opById('business.gstin')
    const challans = opById('vehicle.challans')
    const client = makeClient({
      products: [
        productFor(rc.slug),
        productFor(gstin.slug, { status: 'DEPRECATED' }),
        productFor(challans.slug, { unitPriceMinor: 'not-a-number' }),
      ],
    })
    const names = await listNames(await startServer({ client, chain: recordingChain() }))
    expect(names).toContain('vehicle_rc')
    expect(names).not.toContain(toolNameFor(gstin.id))
    expect(names).not.toContain(toolNameFor(challans.id))
    expect(names.filter((name) => !name.startsWith('finsour_'))).toEqual(['vehicle_rc'])
  })

  it('--toolsets keeps only the named families', async () => {
    const running = await startServer({
      config: { toolsets: new Set(['vehicle']) },
      chain: recordingChain(),
    })
    const apiNames = (await listNames(running)).filter((name) => !name.startsWith('finsour_'))
    const expected = syncOps.filter((op) => op.family === 'vehicle').map((op) => toolNameFor(op.id))
    expect(apiNames.sort()).toEqual(expected.sort())
    expect(apiNames.length).toBeGreaterThan(0)
  })
})

describe('tools/list: each tool as the model sees it', () => {
  it('carries the API schema exactly, the price, the annotations, and no outputSchema', async () => {
    const running = await startServer({ chain: recordingChain() })
    const { tools } = await running.mcp.listTools()
    const rc = tools.find((tool) => tool.name === 'vehicle_rc')
    const op = opById('vehicle.rc')
    expect(rc).toBeDefined()
    expect(rc?.title).toBe(op.summary)
    expect(rc?.inputSchema).toEqual({ ...op.inputSchema, type: 'object' })
    expect(rc?.description).toContain(op.description.trim())
    expect(rc?.description).toContain('₹12.50 per call, sandbox test credit')
    expect(rc?.annotations?.readOnlyHint).toBe(true)
    expect(rc?.annotations?.openWorldHint).toBe(true)
    for (const tool of tools) expect(tool).not.toHaveProperty('outputSchema')
  })

  it('never lets the model write consent or options: no API schema declares them', async () => {
    const running = await startServer({ chain: recordingChain() })
    const { tools } = await running.mcp.listTools()
    for (const tool of tools.filter((candidate) => !candidate.name.startsWith('finsour_'))) {
      const properties = Object.keys(
        (tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {},
      )
      expect(properties).not.toContain('options')
      expect(properties).not.toContain('consent')
    }
  })

  it('says production money is the production wallet, and test credit in the sandbox', async () => {
    const production = await startServer({
      client: makeClient({ environment: 'production' }),
      config: { allowProduction: true },
      chain: recordingChain(),
    })
    const { tools } = await production.mcp.listTools()
    expect(tools.find((tool) => tool.name === 'vehicle_rc')?.description).toContain(
      '₹12.50 per call, charged to your production wallet',
    )
  })

  it('marks a consent-bound tool, and only penny drop as not read-only', async () => {
    const running = await startServer({ chain: recordingChain() })
    const { tools } = await running.mcp.listTools()
    const pan = tools.find((tool) => tool.name === toolNameFor('identity.pan'))
    expect(pan?.description).toContain("confirm the person's consent")
    const notReadOnly = tools
      .filter((tool) => tool.annotations?.readOnlyHint === false)
      .map((tool) => tool.name)
    expect(notReadOnly).toEqual([toolNameFor('banking.bankAccountPennyDrop')])
  })

  it('describes operator-attested consent differently from a question to the person', async () => {
    const running = await startServer({
      config: { operatorAttestsConsent: true },
      chain: recordingChain(),
    })
    const { tools } = await running.mcp.listTools()
    const pan = tools.find((tool) => tool.name === toolNameFor('identity.pan'))
    expect(pan?.description).toContain('operator who started this server attests')
  })

  it('tells the model, in the instructions, the four things it must know', async () => {
    const running = await startServer({ chain: recordingChain() })
    const instructions = running.mcp.getInstructions() ?? ''
    expect(instructions).toContain('finsour_retry_request')
    expect(instructions).toMatch(/consent/i)
    expect(instructions).toMatch(/real money/i)
    expect(instructions).toContain('[redacted]')
    expect(instructions).toMatch(/never call the API again with new arguments/i)
  })
})

describe('tools/list: --dynamic', () => {
  it('lists the meta tools only, no per-API tool', async () => {
    const running = await startServer({ config: { dynamic: true }, chain: recordingChain() })
    const names = await listNames(running)
    expect(names.sort()).toEqual([...META_TOOLS, ...DYNAMIC_ONLY].sort())
  })

  it('without --dynamic the meta tools are the five, with no describe/call', async () => {
    const running = await startServer({ chain: recordingChain() })
    const names = await listNames(running)
    for (const name of META_TOOLS) expect(names).toContain(name)
    for (const name of DYNAMIC_ONLY) expect(names).not.toContain(name)
  })

  it('gives every meta tool a JSON Schema object and a read-only, open-world annotation', async () => {
    const running = await startServer({ config: { dynamic: true }, chain: recordingChain() })
    const { tools } = await running.mcp.listTools()
    for (const tool of tools) {
      expect(tool.inputSchema.type).toBe('object')
      expect(tool.annotations?.readOnlyHint).toBe(true)
      expect(tool.annotations?.openWorldHint).toBe(true)
    }
  })

  it('does not call a meta tool read-only when penny drop is switched on and it could reach it', async () => {
    const running = await startServer({
      config: { dynamic: true, enabled: new Set(['penny-drop']) },
      chain: recordingChain(),
    })
    const { tools } = await running.mcp.listTools()
    const byName = new Map(tools.map((tool) => [tool.name, tool]))
    expect(byName.get('finsour_call_api')?.annotations?.readOnlyHint).toBe(false)
    expect(byName.get('finsour_retry_request')?.annotations?.readOnlyHint).toBe(false)
    expect(byName.get('finsour_list_apis')?.annotations?.readOnlyHint).toBe(true)
  })
})

describe('tools/list: through the real guard chain', () => {
  it('hides consent-bound tools and penny drop from a client that cannot ask', async () => {
    const running = await startServer({ chain: createGuardChain() })
    const names = await listNames(running)
    expect(names).toContain('vehicle_rc')
    expect(names).not.toContain(toolNameFor('identity.pan'))
    expect(names).not.toContain(toolNameFor('banking.bankAccountPennyDrop'))
  })

  it.each(['empty', 'form'] as const)(
    'shows consent-bound tools to a client that declared elicitation as %s',
    async (capability) => {
      const running = await startServer({ chain: createGuardChain(), elicitation: { capability } })
      const names = await listNames(running)
      expect(names).toContain(toolNameFor('identity.pan'))
      expect(names).not.toContain(toolNameFor('banking.bankAccountPennyDrop'))
    },
  )

  it('shows consent-bound tools when the operator attests, and penny drop once it is enabled', async () => {
    const attested = await startServer({
      chain: createGuardChain(),
      config: { operatorAttestsConsent: true, enabled: new Set(['penny-drop']) },
    })
    const names = await listNames(attested)
    expect(names).toContain(toolNameFor('identity.pan'))
    expect(names).toContain(toolNameFor('banking.bankAccountPennyDrop'))
  })

  it('an unlisted tool is not callable by name either', async () => {
    const running = await startServer({ chain: createGuardChain() })
    const result = await running.mcp.callTool({
      name: toolNameFor('identity.pan'),
      arguments: {},
    })
    expect(result.isError).toBe(true)
    expect(running.client.calls).toHaveLength(0)
  })
})
