// Tool-selection eval for @finsour/mcp: given a request a person would type, does a model pick the right tool, with the
// right arguments, from the tool list this server really offers?
//
//   node eval/run.mjs                  OFFLINE and free. Needs `npm run build` first (it imports ../dist).
//   node eval/run.mjs --live --yes     LIVE. Asks real models. Costs money. Run it yourself, on purpose.
//
// OFFLINE MODE builds the real server with a fake FinSour client (every operation the SDK knows is an ACTIVE product),
// connects an in-memory MCP client that DECLARES ELICITATION (so the consent-bound tools are listed, as they are for a
// client that can ask a person), and reads `tools/list`. Then, for each task in tasks.json, it checks that:
//   - the expected tool exists in that list, and
//   - the expected arguments satisfy the tool's inputSchema: required keys, property types, pattern, enum,
//     minLength / maxLength (and minimum / maximum, const, items, and additionalProperties: false).
// A schema keyword this file does not know is ignored, not failed. It prints a table and exits 1 on any failure. This
// proves the eval's own expectations are sound and that the tool names have not drifted; it says nothing about a model.
//
// LIVE MODE sends each task to each model in MODELS with the same tool list, and scores the first tool call it gets back.
// It never calls FinSour: the fake client refuses every call, and a tool call from the model is only compared with the
// expectation, never run. Things it deliberately does and does not do:
//   - It authenticates the way the Anthropic SDK does by itself: the ANTHROPIC_API_KEY environment variable, or the
//     profile `ant auth login` created. A key is never read from argv (a flag lands in shell history).
//   - It sends no `thinking` setting. Thinking cannot be switched off on claude-opus-5-5; leaving the field out runs it
//     adaptively, so a reply can begin with a thinking block, which is why the scorer looks for the first `tool_use` block
//     and not the first block.
//   - It does NOT force a tool (`tool_choice` `any` or `tool`): that is rejected with a 400 on claude-opus-5-5, and forcing
//     a tool would also hide the thing being measured, which is whether the model chooses the right one.
//   - It sends no `fallbacks` parameter. A fallback would silently answer with a different model, and this eval measures
//     the named model. A model that is unavailable should show up as an error in the table, not as someone else's score.
//   - A `refusal` stop is recorded as a failure, with the category the API reports.
//   - A rate limit is waited out and retried once; any other API error is recorded for that case and the run goes on.
// Exit status in live mode: 0 when every case passed, 1 when any did not, 2 for a usage error or a refusal to start.

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { operations } from '@finsour/sdk'
import { createServer, parseConfig } from '../dist/index.js'

// Exact model ids. Do not append dates.
const MODELS = ['claude-opus-5-5', 'claude-haiku-5-5']

const SYSTEM_PROMPT =
  'You help a business run verification checks with FinSour tools. Pick the single best tool for the request and call it.'

const USAGE = [
  'Usage: node eval/run.mjs [--live --yes]',
  '',
  '  (no flags)   Offline and free: check the tasks against the real tool list.',
  '  --live       Also ask real models to pick a tool for each task. Costs money.',
  '  --yes        Required with --live: confirms you accept the cost.',
  '  --help       Print this text.',
  '',
  'Live mode reads ANTHROPIC_API_KEY, or the profile that `ant auth login` created. It never takes a key as an argument.',
].join('\n')

class UsageError extends Error {}

function parseArgs(argv) {
  const flags = { live: false, yes: false, help: false }
  for (const arg of argv) {
    if (arg === '--live') {
      flags.live = true
    } else if (arg === '--yes') {
      flags.yes = true
    } else if (arg === '--help' || arg === '-h') {
      flags.help = true
    } else {
      // Not echoed: a stray argument is most often a key pasted where it does not belong.
      throw new UsageError('Unknown argument. Run with --help.')
    }
  }
  return flags
}

// ---------------------------------------------------------------------------------------------------------------
// The server, as a client would see it
// ---------------------------------------------------------------------------------------------------------------

function fakeClient() {
  const products = operations.map((op) => ({
    slug: op.slug,
    status: 'ACTIVE',
    executionKind: 'SYNC',
    billable: true,
    unitPriceMinor: '100',
    currency: 'INR',
  }))
  const neverCalled = () => {
    throw new Error('the eval never calls FinSour')
  }
  return {
    environment: 'sandbox',
    apiVersion: '2026-11-01',
    call: neverCalled,
    products: {
      list: async () => ({ data: { environment: 'sandbox', products } }),
    },
    account: { balance: neverCalled },
    requests: { get: neverCalled },
    jobs: { get: neverCalled },
    documents: { upload: neverCalled },
  }
}

async function listServerTools() {
  // A placeholder key: the fake client below means nothing is ever sent with it. The files folder only has to be set
  // for the document tools to exist; nothing is read from it.
  const config = parseConfig(['--files-root', fileURLToPath(new URL('.', import.meta.url))], {
    FINSOUR_API_KEY: 'fs_test_...',
  })
  const { server } = await createServer({ config, client: fakeClient() })
  const mcp = new Client(
    { name: 'finsour-eval', version: '0.0.0' },
    { capabilities: { elicitation: { form: {} } } },
  )
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(serverSide), mcp.connect(clientSide)])
  try {
    const { tools } = await mcp.listTools()
    return tools
  } finally {
    await mcp.close()
  }
}

// ---------------------------------------------------------------------------------------------------------------
// A small JSON Schema check: the keywords the tools' input schemas use
// ---------------------------------------------------------------------------------------------------------------

function typeOf(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number'
  return typeof value
}

function matchesType(value, type) {
  const actual = typeOf(value)
  return actual === type || (type === 'number' && actual === 'integer')
}

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function checkSchema(value, schema, path, problems) {
  if (!isObject(schema)) return

  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type]
    if (!allowed.some((type) => matchesType(value, type))) {
      problems.push(`${path}: expected ${allowed.join(' or ')}, got ${typeOf(value)}`)
      return
    }
  }
  if (
    Array.isArray(schema.enum) &&
    !schema.enum.some((option) => isDeepStrictEqual(option, value))
  ) {
    problems.push(`${path}: not one of the allowed values`)
  }
  if (schema.const !== undefined && !isDeepStrictEqual(schema.const, value)) {
    problems.push(`${path}: not the required constant`)
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      problems.push(`${path}: shorter than minLength ${schema.minLength}`)
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      problems.push(`${path}: longer than maxLength ${schema.maxLength}`)
    }
    if (typeof schema.pattern === 'string') {
      let pattern = null
      try {
        pattern = new RegExp(schema.pattern)
      } catch {
        problems.push(`${path}: the schema's pattern could not be read`)
      }
      if (pattern !== null && !pattern.test(value)) {
        problems.push(`${path}: does not match the pattern ${schema.pattern}`)
      }
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      problems.push(`${path}: below minimum ${schema.minimum}`)
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      problems.push(`${path}: above maximum ${schema.maximum}`)
    }
  }

  if (Array.isArray(value) && isObject(schema.items)) {
    value.forEach((item, index) => checkSchema(item, schema.items, `${path}[${index}]`, problems))
  }

  if (isObject(value)) {
    const properties = isObject(schema.properties) ? schema.properties : {}
    for (const key of Array.isArray(schema.required) ? schema.required : []) {
      if (!Object.hasOwn(value, key)) problems.push(`${path}: missing the required key ${key}`)
    }
    for (const [key, inner] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) {
        checkSchema(inner, properties[key], `${path}.${key}`, problems)
      } else if (schema.additionalProperties === false) {
        problems.push(`${path}: ${key} is not a property of the tool's input`)
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Offline: are the tasks sound against the real tool list?
// ---------------------------------------------------------------------------------------------------------------

function loadTasks() {
  const tasks = JSON.parse(readFileSync(new URL('./tasks.json', import.meta.url), 'utf8'))
  const problems = []
  if (!Array.isArray(tasks) || tasks.length === 0) {
    throw new Error('eval/tasks.json must be a non-empty array')
  }
  const seen = new Set()
  tasks.forEach((task, index) => {
    const label = `task ${index + 1}`
    if (typeof task.id !== 'string' || task.id === '') problems.push(`${label}: id is missing`)
    else if (seen.has(task.id)) problems.push(`${label}: id ${task.id} is used twice`)
    else seen.add(task.id)
    if (typeof task.prompt !== 'string' || task.prompt.trim() === '') {
      problems.push(`${label}: prompt is missing`)
    }
    if (typeof task.expectedTool !== 'string' || task.expectedTool === '') {
      problems.push(`${label}: expectedTool is missing`)
    }
    if (!isObject(task.expectedArgs)) problems.push(`${label}: expectedArgs must be an object`)
  })
  if (problems.length > 0) {
    throw new Error(`eval/tasks.json is malformed:\n  ${problems.join('\n  ')}`)
  }
  return tasks
}

function checkTasksOffline(tasks, tools) {
  const byName = new Map(tools.map((tool) => [tool.name, tool]))
  return tasks.map((task) => {
    const problems = []
    const tool = byName.get(task.expectedTool)
    if (tool === undefined) {
      problems.push(`no tool named ${task.expectedTool} in the list`)
    } else {
      checkSchema(task.expectedArgs, tool.inputSchema, 'expectedArgs', problems)
    }
    return { task, toolExists: tool !== undefined, problems }
  })
}

function printTable(headers, rows) {
  const widths = headers.map((header, column) =>
    Math.max(header.length, ...rows.map((row) => String(row[column]).length)),
  )
  const line = (cells) => {
    const padded = cells.map((cell, column) => String(cell).padEnd(widths[column]))
    return padded.join('  ').trimEnd()
  }
  console.log(line(headers))
  console.log(widths.map((width) => '-'.repeat(width)).join('  '))
  for (const row of rows) console.log(line(row))
}

function runOffline(tasks, tools) {
  console.log(`The server lists ${tools.length} tools to a client that can ask questions.\n`)
  const results = checkTasksOffline(tasks, tools)
  printTable(
    ['task', 'expected tool', 'tool listed', 'args valid', 'problems'],
    results.map(({ task, toolExists, problems }) => [
      task.id,
      task.expectedTool,
      toolExists ? 'yes' : 'NO',
      toolExists ? (problems.length === 0 ? 'yes' : 'NO') : '-',
      problems.join('; '),
    ]),
  )
  const failed = results.filter(({ problems }) => problems.length > 0)
  console.log(
    `\nOffline: ${results.length - failed.length} of ${results.length} tasks are sound${failed.length > 0 ? ' (FAILED)' : ''}.`,
  )
  return failed.length === 0
}

// ---------------------------------------------------------------------------------------------------------------
// Live: ask real models
// ---------------------------------------------------------------------------------------------------------------

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

/** How long to wait after a rate limit: the server's own `retry-after` if it sent one, else 30 seconds, within bounds. */
function retryDelayMs(error) {
  const header = error.headers?.get?.('retry-after')
  const seconds = Number(header)
  const chosen = Number.isFinite(seconds) && seconds > 0 ? seconds : 30
  return Math.min(Math.max(chosen, 1), 120) * 1000
}

async function askModel(anthropic, Anthropic, model, task, listedTools, attempt = 1) {
  try {
    const response = await anthropic.messages.create({
      model,
      max_tokens: 4096,
      output_config: { effort: 'low' },
      system: SYSTEM_PROMPT,
      tools: listedTools,
      tool_choice: { type: 'auto' },
      messages: [{ role: 'user', content: task.prompt }],
    })
    return { response }
  } catch (error) {
    // The most specific class first: a rate limit is an API error too.
    if (error instanceof Anthropic.RateLimitError && attempt === 1) {
      await sleep(retryDelayMs(error))
      return askModel(anthropic, Anthropic, model, task, listedTools, 2)
    }
    if (error instanceof Anthropic.APIError) {
      const status = error.status ? ` (${error.status})` : ''
      return { failure: `${error.name}${status}: ${error.message}` }
    }
    throw error
  }
}

/** Every key the task expects must be present with the same value. Extra keys the model added are not penalised. */
function argsContain(expected, actual) {
  if (!isObject(actual)) return false
  return Object.entries(expected).every(([key, value]) => isDeepStrictEqual(actual[key], value))
}

function scoreAnswer(task, answer) {
  if (answer.failure !== undefined) {
    return { toolOk: false, argsOk: false, got: '(error)', note: answer.failure }
  }
  const { response } = answer
  if (response.stop_reason === 'refusal') {
    const category = response.stop_details?.category
    return {
      toolOk: false,
      argsOk: false,
      got: '(refusal)',
      note: category ? `refused, category ${category}` : 'refused',
    }
  }
  const block = response.content.find((item) => item.type === 'tool_use')
  if (block === undefined) {
    return {
      toolOk: false,
      argsOk: false,
      got: '(no tool call)',
      note: `stop_reason ${response.stop_reason}`,
    }
  }
  const toolOk = block.name === task.expectedTool
  return {
    toolOk,
    argsOk: toolOk && argsContain(task.expectedArgs, block.input),
    got: block.name,
    note: toolOk ? '' : `expected ${task.expectedTool}`,
  }
}

async function runLive(tasks, tools, confirmed) {
  const requests = MODELS.length * tasks.length
  console.log(
    `\nLive mode: ${requests} requests (${MODELS.length} models x ${tasks.length} tasks), each listing ${tools.length} tools. This costs money.`,
  )
  if (!confirmed) {
    console.error('Not starting: pass --yes to confirm you accept the cost.')
    return 2
  }

  const { default: Anthropic } = await import('@anthropic-ai/sdk')
  // Reads ANTHROPIC_API_KEY, or the profile `ant auth login` created. Never a key from argv.
  const anthropic = new Anthropic()
  const listedTools = tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema,
  }))

  const totals = new Map(MODELS.map((model) => [model, { tool: 0, args: 0 }]))
  let failures = 0
  for (const model of MODELS) {
    console.log(`\n${model}`)
    for (const task of tasks) {
      const answer = await askModel(anthropic, Anthropic, model, task, listedTools)
      const score = scoreAnswer(task, answer)
      const total = totals.get(model)
      if (score.toolOk) total.tool += 1
      if (score.argsOk) total.args += 1
      const passed = score.toolOk && score.argsOk
      if (!passed) failures += 1
      const note = score.note === '' ? '' : `  (${score.note})`
      console.log(`  ${passed ? 'PASS' : 'FAIL'}  ${task.id}  ->  ${score.got}${note}`)
    }
  }

  console.log('\nScores')
  printTable(
    ['model', 'right tool', 'right arguments'],
    MODELS.map((model) => {
      const total = totals.get(model)
      return [model, `${total.tool}/${tasks.length}`, `${total.args}/${tasks.length}`]
    }),
  )
  return failures === 0 ? 0 : 1
}

// ---------------------------------------------------------------------------------------------------------------

async function main() {
  const flags = parseArgs(process.argv.slice(2))
  if (flags.help) {
    console.log(USAGE)
    return 0
  }

  const tasks = loadTasks()
  const tools = await listServerTools()
  const sound = runOffline(tasks, tools)
  if (!sound) return 1
  if (!flags.live) return 0
  return runLive(tasks, tools, flags.yes)
}

main().then(
  (code) => {
    process.exitCode = code
  },
  (error) => {
    if (error instanceof UsageError) {
      console.error(`${error.message}\n\n${USAGE}`)
      process.exitCode = 2
      return
    }
    // The message only: it names what is wrong (for example, that no Anthropic credentials were found), not a key.
    const reason = error instanceof Error ? error.message : String(error)
    console.error(`The eval could not run: ${reason}`)
    process.exitCode = 1
  },
)
