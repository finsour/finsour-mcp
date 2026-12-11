// Start-up and the plumbing between the MCP SDK and the tools: the refusals, the elicitation wrapper, progress, and the
// one thing that must never reach the model: the API key.

import { AuthenticationError, ConnectionError } from '@finsour/sdk'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, describe, expect, it } from 'vitest'
import { StartupRefused, type CallContext } from '../../src/contract'
import { createServer } from '../../src/server'
import {
  LIVE_KEY,
  RC_INPUT,
  SANDBOX_KEY,
  callTool,
  listNames,
  makeClient,
  makeConfig,
  recordingChain,
  startServer,
  stopAll,
} from '../tools/harness'

afterEach(stopAll)

describe('start-up refusals', () => {
  // RED-PROOF: remove productionGuard from ALL_GUARDS in src/guards/chain.ts and this fails by name. B5's production
  // test proves the guard alone; this proves `createServer` runs the chain's `onStart` and does it before the network.
  it('refuses to start with a live key and no --allow-production, before any request leaves', async () => {
    const client = makeClient({ environment: 'production' })

    await expect(
      createServer({ config: makeConfig({ apiKey: LIVE_KEY }), client }),
    ).rejects.toBeInstanceOf(StartupRefused)
    await expect(
      createServer({ config: makeConfig({ apiKey: LIVE_KEY }), client }),
    ).rejects.toThrow('--allow-production')
    expect(client.state.productsListed).toBe(0)
  })

  it('starts with a live key once --allow-production says so', async () => {
    const running = await startServer({
      client: makeClient({ environment: 'production' }),
      config: { apiKey: LIVE_KEY, allowProduction: true },
    })
    const { tools } = await running.mcp.listTools()
    expect(tools.find((tool) => tool.name === 'vehicle_rc')?.description).toContain(
      'production wallet',
    )
  })

  it('a rejected key at the product list is a refusal that names the code and points at the key setting', async () => {
    const client = makeClient({
      productsError: new AuthenticationError('AUTH_KEY_INVALID', 'The key is not valid.', {
        status: 401,
      }),
    })
    const attempt = createServer({ config: makeConfig(), client })
    await expect(attempt).rejects.toBeInstanceOf(StartupRefused)
    await expect(attempt).rejects.toThrow(/AUTH_KEY_INVALID/)
    await expect(attempt).rejects.toThrow(/FINSOUR_API_KEY/)
  })

  it('an unreachable host is a refusal that points at the network and the base URL', async () => {
    const client = makeClient({
      productsError: new ConnectionError('CONNECTION_FAILED', 'Could not connect.'),
    })
    await expect(createServer({ config: makeConfig(), client })).rejects.toThrow(/--base-url/)
  })

  it('an unexpected failure is a refusal too, with no stack trace in the message', async () => {
    const client = makeClient({ productsError: new Error('socket hang up at 10.0.0.1') })
    const attempt = createServer({ config: makeConfig(), client })
    await expect(attempt).rejects.toBeInstanceOf(StartupRefused)
    await expect(attempt).rejects.not.toThrow(/10\.0\.0\.1/)
  })
})

describe('elicitation', () => {
  /** A chain whose `before` asks a question and keeps what came back, so the wrapper is tested on its own. */
  function asking() {
    const seen: { canElicit: boolean; answer?: unknown; failure?: string }[] = []
    const chain = recordingChain({
      before: async (_call, context: CallContext) => {
        const record: { canElicit: boolean; answer?: unknown; failure?: string } = {
          canElicit: context.canElicit,
        }
        seen.push(record)
        try {
          record.answer = await context.elicit({
            message: 'Go ahead?',
            requestedSchema: {
              type: 'object',
              properties: { confirm: { type: 'boolean', title: 'Go ahead' } },
              required: ['confirm'],
            },
          })
        } catch (err) {
          record.failure = err instanceof Error ? err.message : 'unknown'
        }
        return { kind: 'allow' }
      },
    })
    return { chain, seen }
  }

  it.each(['empty', 'form'] as const)(
    'passes the question to a client that declared elicitation as %s, and the answer back',
    async (capability) => {
      const { chain, seen } = asking()
      const running = await startServer({
        chain,
        elicitation: {
          capability,
          answer: () => ({ action: 'accept', content: { confirm: true } }),
        },
      })

      await callTool(running, 'vehicle_rc', RC_INPUT)

      expect(running.asked).toHaveLength(1)
      expect((running.asked[0] as { message: string }).message).toBe('Go ahead?')
      expect(seen[0]?.canElicit).toBe(true)
      expect(seen[0]?.answer).toEqual({ action: 'accept', content: { confirm: true } })
    },
  )

  it('returns a decline as a decline, without content', async () => {
    const { chain, seen } = asking()
    const running = await startServer({
      chain,
      elicitation: { answer: () => ({ action: 'decline' }) },
    })
    await callTool(running, 'vehicle_rc', RC_INPUT)
    expect(seen[0]?.answer).toEqual({ action: 'decline' })
  })

  it('rejects a question to a client that cannot be asked, and says so in canElicit', async () => {
    const { chain, seen } = asking()
    const running = await startServer({ chain })

    await callTool(running, 'vehicle_rc', RC_INPUT)

    expect(seen[0]?.canElicit).toBe(false)
    expect(seen[0]?.failure).toContain('does not support elicitation')
    expect(running.asked).toHaveLength(0)
  })
})

describe('progress', () => {
  it('sends progress notifications to a caller that asked for them, and is a no-op for one that did not', async () => {
    const chain = recordingChain({
      before: async (_call, context: CallContext) => {
        await context.progress(1, 2, 'working')
        return { kind: 'allow' }
      },
    })
    const running = await startServer({ chain })

    const updates: {
      progress: number
      total?: number | undefined
      message?: string | undefined
    }[] = []
    await running.mcp.callTool({ name: 'vehicle_rc', arguments: RC_INPUT }, CallToolResultSchema, {
      onprogress: (update) => updates.push(update),
    })
    expect(updates).toEqual([{ progress: 1, total: 2, message: 'working' }])

    const quiet = await callTool(running, 'vehicle_rc', RC_INPUT)
    expect(quiet.isError).toBe(false)
  })
})

describe('the API key never reaches the model', () => {
  it('is in no tool description, instruction, result or error', async () => {
    const running = await startServer({ chain: recordingChain() })

    const seen: string[] = []
    seen.push(JSON.stringify((await running.mcp.listTools()).tools))
    seen.push(running.mcp.getInstructions() ?? '')
    seen.push(JSON.stringify(await callTool(running, 'vehicle_rc', RC_INPUT)))
    seen.push(JSON.stringify(await callTool(running, 'finsour_get_balance')))
    seen.push(JSON.stringify(await callTool(running, 'nope')))

    for (const text of seen) {
      expect(text).not.toContain(SANDBOX_KEY)
    }
    expect(await listNames(running)).toContain('vehicle_rc')
  })

  it('an unexpected exception that names the key is not repeated to the model', async () => {
    const running = await startServer({
      client: makeClient({
        onCall: async () => {
          throw new Error(`boom ${SANDBOX_KEY}`)
        },
      }),
      chain: recordingChain(),
    })
    const result = await callTool(running, 'vehicle_rc', RC_INPUT)
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result)).not.toContain(SANDBOX_KEY)
  })
})
