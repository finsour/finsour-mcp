// End-to-end run of the built MCP server (stdio and remote) against a LOCAL FAKE of the platform's API.
//
//   node scripts/e2e-local.mjs
//
// It needs `npm run build` here and in ../finsour-sdk first (it runs `dist/cli.js` and the mock imports the SDK's
// `dist`). It starts `../finsour-sdk/scripts/mock-edge.mjs` itself (port 18081), makes a FAKE sandbox key at run time,
// and talks to the server with the official MCP client. No platform, no real key and no network beyond loopback are
// involved; the mock is a contract-level fake, NOT the platform (see its header for the failures it injects).
//
// WHAT IT PROVES
//   stdio          the tool list (every lookup but penny drop, the meta tools, no DigiLocker or document tools without
//                  a files root), redaction of names and addresses with masked values kept, consent asked by
//                  elicitation and passed on (and a refusal when declined), the uncertain-outcome path
//                  (`finsour_retry_request` with the key from the error), the SDK's own retry inside a tool, the
//                  balance, the stored-request tool, the prompts, and that the key never reaches stderr.
//   stdio + files  a document read (job waited, result redacted), the same document key re-sent through
//                  `finsour_retry_request` (stored result, still redacted), consent for a document, and the files
//                  root keeping `../` and missing files out.
//   remote         `--http` with a bearer key: the same tool checks, a session id is no use with another key (404),
//                  no key is 401, and a graceful stop (SIGTERM where the platform can deliver it).
//
// WHAT IT PRINTS: one PASS / FAIL / SKIP line per check and a summary. Never the key (only `fs_test_` and its last four
// characters) and never a result's `data`, except the one or two fields a check reads (a redaction marker, a count).
// Exit status: 0 when nothing failed, 1 otherwise, 2 if it could not start.

import { spawn } from 'node:child_process'
import { randomInt } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { operations } from '@finsour/sdk'
import { parseHttpConfig, startHttpServer, toolNameFor } from '../dist/index.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLI = resolve(HERE, '..', 'dist', 'cli.js')
const MOCK =
  process.env.FINSOUR_MOCK_EDGE ??
  resolve(HERE, '..', '..', 'finsour-sdk', 'scripts', 'mock-edge.mjs')
const MOCK_PORT = 18081
const MOCK_URL = `http://localhost:${MOCK_PORT}`
const MCP_PORT = 18787
const MCP_URL = `http://127.0.0.1:${MCP_PORT}/mcp`
const WATCHDOG_MS = 240_000

/** A 1x1 PNG: the document tools sniff the first bytes, and the mock does too. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

/** What the mock returns as personal data; none of it may reach a tool result. */
const FAKE_PII = ['TEST OWNER NAME', '1 TEST ROAD', 'TEST HOLDER', 'TEST NAME', 'TEST FULL TEXT']

const META_TOOLS = [
  'finsour_list_apis',
  'finsour_get_balance',
  'finsour_get_job',
  'finsour_get_request',
  'finsour_retry_request',
]

// ---------------------------------------------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------------------------------------------

const secrets = new Set()
const tally = { pass: 0, fail: 0, skip: 0 }

/** No secret ever reaches the output, whatever a message happens to contain. */
function scrub(text) {
  let clean = String(text)
  for (const secret of secrets) clean = clean.split(secret).join('[key]')
  return clean.replace(/fs_(?:test|live)_[A-Za-z0-9_]{20,}/g, '[key]')
}

function report(status, name, detail) {
  tally[status] += 1
  const label = status.toUpperCase()
  console.log(
    scrub(`${label}  ${name}${detail === undefined || detail === '' ? '' : `  ${detail}`}`),
  )
}

function check(name, ok, detail) {
  report(ok ? 'pass' : 'fail', name, detail)
  return ok
}

// ---------------------------------------------------------------------------------------------------------------
// Fake key, child processes
// ---------------------------------------------------------------------------------------------------------------

const BASE62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
function randomBase62(length) {
  let out = ''
  for (let i = 0; i < length; i += 1) out += BASE62[randomInt(BASE62.length)]
  return out
}

/** `fs_test_` + 18 + `_` + 43 base62 characters, made now and good for nothing but this run. */
function makeFakeKey() {
  const key = `fs_test_${randomBase62(18)}_${randomBase62(43)}`
  secrets.add(key)
  return key
}

function shown(key) {
  return `fs_test_…${key.slice(-4)}`
}

const children = new Set()
function startChild(args, env) {
  const child = spawn(process.execPath, args, {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const output = { stdout: '', stderr: '' }
  child.stdout.on('data', (chunk) => (output.stdout += String(chunk)))
  child.stderr.on('data', (chunk) => (output.stderr += String(chunk)))
  const exited = new Promise((resolveExit) => {
    child.once('exit', (code, signal) => resolveExit({ code, signal }))
  })
  children.add(child)
  child.once('exit', () => children.delete(child))
  return { child, output, exited }
}

function killChildren() {
  for (const child of children) child.kill('SIGKILL')
  children.clear()
}

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))

async function waitForOk(url, ms) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    try {
      // oxlint-disable-next-line no-await-in-loop
      const response = await fetch(url)
      if (response.status === 200) return true
    } catch {
      // not listening yet
    }
    // oxlint-disable-next-line no-await-in-loop
    await sleep(150)
  }
  return false
}

// ---------------------------------------------------------------------------------------------------------------
// The mock's log, and small readers over tool results
// ---------------------------------------------------------------------------------------------------------------

async function mockPosts(path) {
  const response = await fetch(`${MOCK_URL}/__mock/log`)
  const { requests } = await response.json()
  return requests.filter((entry) => entry.method === 'POST' && entry.path === path)
}

const structured = (result) => result.structuredContent ?? {}
const textOf = (result) => (result.content ?? []).map((block) => block.text ?? '').join('\n')
const leaksOf = (result) => {
  const everything = JSON.stringify(result)
  return FAKE_PII.filter((value) => everything.includes(value))
}

/** The consent-and-spend answers a person at the keyboard would give. `mode.action` flips to refuse. */
function installPerson(client) {
  const person = { asked: [], mode: { action: 'accept' } }
  client.setRequestHandler(ElicitRequestSchema, async (request) => {
    const fields = Object.keys(request.params.requestedSchema?.properties ?? {})
    person.asked.push(fields)
    if (person.mode.action !== 'accept') return { action: person.mode.action }
    if (fields.includes('confirmed')) {
      return { action: 'accept', content: { confirmed: true, purpose: 'e2e test' } }
    }
    if (fields.includes('confirm')) return { action: 'accept', content: { confirm: true } }
    return { action: 'decline' }
  })
  return person
}

async function callTool(client, name, args) {
  return client.callTool({ name, arguments: args }, undefined, { timeout: 90_000 })
}

function clientFor(name, { elicitation = true } = {}) {
  return new Client(
    { name, version: '0.0.0' },
    { capabilities: elicitation ? { elicitation: {} } : {} },
  )
}

// ---------------------------------------------------------------------------------------------------------------
// Checks shared by the stdio and remote runs
// ---------------------------------------------------------------------------------------------------------------

// The sync operations the server does not turn into tools (decision M8; src/tools/api-tools.ts MCP_EXCLUDED_OPERATIONS).
const NOT_TOOLS = new Set([
  'banking.bankAccountPennyDrop',
  'identity.panBasicLink',
  'identity.panBasic',
  'identity.dlDigilockerLink',
  'identity.dlDigilocker',
  'identity.emailStart',
  'identity.emailVerifyOtp',
  'legal.aadhaarEsign',
  'legal.aadhaarEsignStatus',
  'identity.faceMatch',
  'identity.idCardFields',
  'identity.faceCrop',
  'banking.cheque',
  'vehicle.ownerMobile',
  'vehicle.rcByMobile',
])

const SYNC_LOOKUPS = operations.filter(
  (operation) => operation.mode === 'sync' && !NOT_TOOLS.has(operation.id),
)

async function checkToolList(label, client, { documents }) {
  const { tools } = await client.listTools()
  const names = tools.map((tool) => tool.name)
  const wanted = SYNC_LOOKUPS.map((operation) => toolNameFor(operation.id))
  const missing = wanted.filter((name) => !names.includes(name))
  check(
    `${label} tools/list has every lookup (${wanted.length} = the sync APIs less penny drop and the M8 exclusions)`,
    missing.length === 0,
    `listed=${names.length} missing=${missing.length}`,
  )
  check(
    `${label} tools/list has the meta tools`,
    META_TOOLS.every((name) => names.includes(name)),
  )
  check(
    `${label} tools/list has no penny drop, DigiLocker, composite or eSign tool`,
    !names.includes('banking_bank_account_penny_drop') &&
      !names.some((name) => /digilocker/.test(name)) &&
      !names.some((name) => name.startsWith('composite_') || name.startsWith('legal_')),
  )
  const documentNames = names.filter((name) => name.startsWith('documents_'))
  check(
    documents
      ? `${label} tools/list has the document tools (files root set, 19 of the 22: decision M8)`
      : `${label} tools/list has no document tools (no files root)`,
    documents ? documentNames.length === 19 : documentNames.length === 0,
    `documentTools=${documentNames.length}`,
  )
  check(
    `${label} total tool count`,
    names.length === wanted.length + META_TOOLS.length + (documents ? 19 : 0),
    `total=${names.length}`,
  )
  return names
}

async function checkRedactedLookup(label, client) {
  const result = await callTool(client, 'vehicle_rc', { registrationNumber: 'MH12AB1234' })
  const data = structured(result).data ?? {}
  check(
    `${label} vehicle_rc succeeds`,
    result.isError !== true &&
      data.found === true &&
      (structured(result).idempotencyKey ?? '').startsWith('mcp-'),
  )
  check(
    `${label} vehicle_rc: owner.name and owner.address are [redacted], maskedMobile kept`,
    data.owner?.name === '[redacted]' &&
      data.owner?.address === '[redacted]' &&
      data.maskedMobile === 'XXXXXX1234',
    `owner.name=${JSON.stringify(data.owner?.name)} maskedMobile=${JSON.stringify(data.maskedMobile)}`,
  )
  check(
    `${label} vehicle_rc: no fake personal data anywhere in the result`,
    leaksOf(result).length === 0,
    `leaks=${leaksOf(result).length}`,
  )
  return structured(result).requestId
}

async function checkConsent(label, client, person) {
  const before = person.asked.length
  const posts = (await mockPosts('/v1/identity/pan')).length
  const result = await callTool(client, 'identity_pan', { pan: 'ABCDE1234F' })
  const asked = person.asked.slice(before)
  check(
    `${label} identity_pan: the person was asked for consent (confirmed + purpose), then the call succeeded`,
    asked.length === 1 &&
      asked[0].includes('confirmed') &&
      asked[0].includes('purpose') &&
      result.isError !== true &&
      structured(result).data?.found === true,
    `asked=${asked.length} isError=${result.isError === true}`,
  )
  const log = await mockPosts('/v1/identity/pan')
  check(
    `${label} identity_pan: the platform received the purpose the person typed`,
    log.length === posts + 1 && log[log.length - 1].consentPurpose === 'e2e test',
    `purpose=${JSON.stringify(log[log.length - 1]?.consentPurpose)}`,
  )
}

// ---------------------------------------------------------------------------------------------------------------
// Group 1: stdio, no files root
// ---------------------------------------------------------------------------------------------------------------

async function stdioGroup(key) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI],
    env: { FINSOUR_API_KEY: key, FINSOUR_BASE_URL: MOCK_URL },
    stderr: 'pipe',
  })
  let serverStderr = ''
  transport.stderr?.on('data', (chunk) => (serverStderr += String(chunk)))
  const client = clientFor('finsour-e2e-stdio')
  const person = installPerson(client)
  await client.connect(transport)
  try {
    check(
      'stdio initialize: server is "finsour"',
      client.getServerVersion()?.name === 'finsour',
      `server=${client.getServerVersion()?.name}`,
    )
    await checkToolList('stdio', client, { documents: false })
    const firstRequestId = await checkRedactedLookup('stdio', client)
    await checkConsent('stdio', client, person)

    // Declined consent: refused, and nothing reaches the platform.
    person.mode.action = 'decline'
    const sent = (await mockPosts('/v1/identity/pan')).length
    const declined = await callTool(client, 'identity_pan', { pan: 'ABCDE1234F' })
    person.mode.action = 'accept'
    check(
      'stdio identity_pan: a declined consent is refused and nothing is sent',
      declined.isError === true &&
        /Consent was not confirmed/.test(textOf(declined)) &&
        (await mockPosts('/v1/identity/pan')).length === sent,
    )

    // The model cannot smuggle a consent record in.
    const forged = await callTool(client, 'vehicle_rc', {
      registrationNumber: 'MH12AB1234',
      options: { consent: { obtained: true, purpose: 'x' } },
    })
    check(
      'stdio vehicle_rc: an "options" field from the model is refused',
      forged.isError === true && /can only be set by the server/.test(textOf(forged)),
    )

    // An uncertain outcome: the error names the key, finsour_retry_request settles it.
    const uncertain = await callTool(client, 'vehicle_rc', { registrationNumber: 'ZZUNCERTAIN1' })
    const uncertainError = structured(uncertain).error ?? {}
    const key1 = uncertainError.idempotencyKey
    check(
      'stdio vehicle_rc ZZUNCERTAIN1: error says to use finsour_retry_request with an idempotency key',
      uncertain.isError === true &&
        uncertainError.outcomeUncertain === true &&
        typeof key1 === 'string' &&
        textOf(uncertain).includes('finsour_retry_request') &&
        textOf(uncertain).includes(key1),
      `code=${uncertainError.code} hasKey=${typeof key1 === 'string'}`,
    )
    const attempts = (await mockPosts('/v1/vehicle/rc')).filter(
      (entry) => entry.idempotencyKey === key1,
    ).length
    check(
      'stdio vehicle_rc ZZUNCERTAIN1: sent once, not retried by the SDK',
      attempts === 1,
      `sent=${attempts}`,
    )

    let settled = null
    const stepCodes = []
    for (let attempt = 1; attempt <= 5 && settled === null; attempt += 1) {
      // oxlint-disable-next-line no-await-in-loop
      const retried = await callTool(client, 'finsour_retry_request', { idempotencyKey: key1 })
      if (retried.isError === true) stepCodes.push(structured(retried).error?.code ?? 'error')
      else settled = { retried, attempt }
    }
    check(
      'stdio finsour_retry_request: eventually the stored success, replayed',
      settled !== null &&
        structured(settled.retried).data?.found === true &&
        structured(settled.retried).replayed === true,
      `attempts=${settled?.attempt} before=${stepCodes.join('/')}`,
    )
    check(
      'stdio finsour_retry_request: the stored success is still redacted',
      settled !== null &&
        structured(settled.retried).data?.owner?.name === '[redacted]' &&
        leaksOf(settled.retried).length === 0,
    )

    // The SDK's own same-key retry inside a tool call, and the "released" error for a new-key case.
    const slow = Date.now()
    const rated = await callTool(client, 'vehicle_rc', { registrationNumber: 'ZZRATE0001' })
    check(
      'stdio vehicle_rc ZZRATE0001: the SDK retried after Retry-After and the tool succeeded',
      rated.isError !== true && structured(rated).data?.found === true && Date.now() - slow >= 900,
      `ms=${Date.now() - slow}`,
    )
    const notFound = await callTool(client, 'vehicle_rc', { registrationNumber: 'ZZNOTFOUND1' })
    check(
      'stdio vehicle_rc ZZNOTFOUND1: "No record found." and not an error',
      notFound.isError !== true && /No record found/.test(textOf(notFound)),
    )
    const upstream = await callTool(client, 'vehicle_rc', { registrationNumber: 'ZZUPSTREAM1' })
    const again = await callTool(client, 'vehicle_rc', { registrationNumber: 'ZZUPSTREAM1' })
    check(
      'stdio vehicle_rc ZZUPSTREAM1: first call an error saying nothing was charged, a second call succeeds',
      upstream.isError === true &&
        /Nothing was charged/.test(textOf(upstream)) &&
        again.isError !== true &&
        structured(again).data?.found === true,
      `code=${structured(upstream).error?.code}`,
    )

    const balance = await callTool(client, 'finsour_get_balance', {})
    check(
      'stdio finsour_get_balance works',
      balance.isError !== true &&
        /^\d+$/.test(structured(balance).availableMinor ?? '') &&
        structured(balance).environment === 'sandbox',
      `available=${structured(balance).availableMinor}`,
    )
    const listing = await callTool(client, 'finsour_list_apis', {})
    check(
      'stdio finsour_list_apis lists the same lookups',
      (structured(listing).apis ?? []).length === SYNC_LOOKUPS.length,
      `apis=${(structured(listing).apis ?? []).length}`,
    )
    const stored = await callTool(client, 'finsour_get_request', { requestId: firstRequestId })
    check(
      'stdio finsour_get_request: the stored request is redacted',
      stored.isError !== true &&
        structured(stored).request?.owner?.name === '[redacted]' &&
        leaksOf(stored).length === 0,
    )
    const hidden = await callTool(client, 'documents_vehicle_rc', { path: 'x.png' })
    check(
      'stdio documents_vehicle_rc is not callable without a files root',
      hidden.isError === true &&
        ['UNKNOWN_TOOL', 'TOOL_NOT_AVAILABLE'].includes(structured(hidden).error?.code),
      `code=${structured(hidden).error?.code}`,
    )

    const { prompts } = await client.listPrompts()
    check(
      'stdio prompts/list has the 3 prompts',
      prompts.length === 3 &&
        ['verify_vehicle', 'check_business', 'read_pan_card'].every((name) =>
          prompts.some((prompt) => prompt.name === name),
        ),
      `prompts=${prompts.map((prompt) => prompt.name).join(',')}`,
    )
  } finally {
    await client.close().catch(() => undefined)
  }
  check(
    "stdio: the API key never appears on the server's stderr",
    !serverStderr.includes(key),
    `stderrBytes=${serverStderr.length}`,
  )
}

// ---------------------------------------------------------------------------------------------------------------
// Group 2: stdio with a files root
// ---------------------------------------------------------------------------------------------------------------

async function filesGroup(key) {
  const root = mkdtempSync(join(tmpdir(), 'finsour-e2e-files-'))
  try {
    mkdirSync(join(root, 'docs'))
    writeFileSync(join(root, 'docs', 'rc.png'), PNG)
    writeFileSync(join(root, 'docs', 'pan.png'), PNG)
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [CLI, '--files-root', join(root, 'docs')],
      env: { FINSOUR_API_KEY: key, FINSOUR_BASE_URL: MOCK_URL },
      stderr: 'pipe',
    })
    let serverStderr = ''
    transport.stderr?.on('data', (chunk) => (serverStderr += String(chunk)))
    const client = clientFor('finsour-e2e-files')
    const person = installPerson(client)
    await client.connect(transport)
    try {
      await checkToolList('files', client, { documents: true })

      const read = await callTool(client, 'documents_vehicle_rc', { path: 'rc.png' })
      const data = structured(read).data ?? {}
      const docKey = structured(read).idempotencyKey
      check(
        'files documents_vehicle_rc: the job was waited and the result came back',
        read.isError !== true &&
          typeof structured(read).jobId === 'string' &&
          data.status === 'completed',
        `isError=${read.isError === true}`,
      )
      check(
        'files documents_vehicle_rc: fields.name is [redacted], the masked number is kept',
        data.fields?.name === '[redacted]' &&
          data.fields?.maskedNumber === 'XXXXX1234X' &&
          leaksOf(read).length === 0,
        `fields.name=${JSON.stringify(data.fields?.name)}`,
      )

      const retried = await callTool(client, 'finsour_retry_request', { idempotencyKey: docKey })
      const retriedData = structured(retried).data ?? {}
      check(
        'files finsour_retry_request on the finished document key returns the result, still redacted',
        retried.isError !== true &&
          retriedData.fields?.name === '[redacted]' &&
          leaksOf(retried).length === 0,
        `isError=${retried.isError === true} fields.name=${JSON.stringify(retriedData.fields?.name)}`,
      )
      check(
        'files finsour_retry_request took the stored-result path (the upload was answered UPLOAD_ALREADY_COMPLETED)',
        structured(retried).replayed === true,
        `replayed=${structured(retried).replayed}`,
      )

      const before = person.asked.length
      const pan = await callTool(client, 'documents_pan_card', { path: 'pan.png' })
      const asked = person.asked.slice(before)
      const panPosts = await mockPosts('/v1/documents/pan-card')
      check(
        'files documents_pan_card: the person was asked for consent and the platform received the purpose',
        pan.isError !== true &&
          asked.length === 1 &&
          asked[0].includes('confirmed') &&
          panPosts.length >= 1 &&
          panPosts[0].consentPurpose === 'e2e test' &&
          structured(pan).data?.fields?.name === '[redacted]',
        `asked=${asked.length} isError=${pan.isError === true}`,
      )

      const outside = await callTool(client, 'documents_vehicle_rc', { path: '../outside.png' })
      const missing = await callTool(client, 'documents_vehicle_rc', { path: 'missing.png' })
      check(
        'files documents_vehicle_rc: a path outside the root and a missing file get the same refusal',
        outside.isError === true &&
          missing.isError === true &&
          structured(outside).error?.code === 'FILE_NOT_ALLOWED' &&
          textOf(outside) === textOf(missing),
        `code=${structured(outside).error?.code}`,
      )
    } finally {
      await client.close().catch(() => undefined)
    }
    check("files: the API key never appears on the server's stderr", !serverStderr.includes(key))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Group 3: remote (Streamable HTTP)
// ---------------------------------------------------------------------------------------------------------------

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'finsour-e2e-raw', version: '0.0.0' },
  },
}

function rawPost(headers, body) {
  return fetch(MCP_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(body),
  })
}

async function remoteGroup(key, otherKey) {
  const env = {}
  for (const [name, value] of Object.entries(process.env)) {
    // The hosted server takes no key of its own, and no stray FINSOUR_* or PORT may steer it.
    if (!name.startsWith('FINSOUR_') && name !== 'PORT' && value !== undefined) env[name] = value
  }
  env.FINSOUR_MCP_PORT = String(MCP_PORT)
  env.FINSOUR_MCP_HOST = '127.0.0.1'
  env.FINSOUR_BASE_URL = MOCK_URL
  const server = startChild([CLI, '--http'], env)
  try {
    const ready = await waitForOk(`http://127.0.0.1:${MCP_PORT}/readyz`, 20_000)
    check(
      'remote: /readyz answers 200',
      ready,
      ready ? '' : scrub(server.output.stderr.slice(0, 300)),
    )
    if (!ready) return
    const healthy = await fetch(`http://127.0.0.1:${MCP_PORT}/healthz`)
    check('remote: /healthz answers 200', healthy.status === 200)

    const noKey = await rawPost({}, INITIALIZE)
    check('remote: no key is 401', noKey.status === 401, `status=${noKey.status}`)
    const wrongOrigin = await rawPost(
      { authorization: `Bearer ${key}`, origin: 'https://evil.example' },
      INITIALIZE,
    )
    check(
      'remote: a request with an Origin that was not named is 403',
      wrongOrigin.status === 403,
      `status=${wrongOrigin.status}`,
    )

    const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), {
      requestInit: { headers: { Authorization: `Bearer ${key}` } },
    })
    const client = clientFor('finsour-e2e-remote')
    const person = installPerson(client)
    await client.connect(transport)
    const sessionId = transport.sessionId
    try {
      check(
        'remote initialize: server is "finsour" and a session id was issued',
        client.getServerVersion()?.name === 'finsour' && typeof sessionId === 'string',
      )
      await checkToolList('remote', client, { documents: false })
      await checkRedactedLookup('remote', client)
      await checkConsent('remote', client, person)

      // A session id is no use with another key; with its own key it still works.
      const probe = { jsonrpc: '2.0', id: 7, method: 'tools/list', params: {} }
      const stolen = await rawPost(
        { authorization: `Bearer ${otherKey}`, 'mcp-session-id': sessionId },
        probe,
      )
      const own = await rawPost(
        { authorization: `Bearer ${key}`, 'mcp-session-id': sessionId },
        probe,
      )
      check(
        'remote: the first session id with a DIFFERENT key is 404 (and 200 with its own key)',
        stolen.status === 404 && own.status === 200,
        `otherKey=${stolen.status} ownKey=${own.status}`,
      )
      await stolen.arrayBuffer()
      await own.arrayBuffer()

      const second = new StreamableHTTPClientTransport(new URL(MCP_URL), {
        requestInit: { headers: { Authorization: `Bearer ${otherKey}` } },
      })
      const secondClient = clientFor('finsour-e2e-remote-2')
      installPerson(secondClient)
      await secondClient.connect(second)
      check(
        'remote: a second key opens its own session',
        typeof second.sessionId === 'string' && second.sessionId !== sessionId,
      )
      await secondClient.close().catch(() => undefined)
    } finally {
      await client.close().catch(() => undefined)
    }

    // Stopping. SIGTERM can only be delivered gracefully where the platform has signals; Windows kills outright.
    if (process.platform === 'win32') {
      report(
        'skip',
        'remote: SIGTERM -> exits 0',
        'Windows cannot deliver SIGTERM to a child gracefully (kill() is a hard stop); the close path is checked in-process below',
      )
    } else {
      server.child.kill('SIGTERM')
      const outcome = await Promise.race([server.exited, sleep(15_000).then(() => null)])
      check(
        'remote: SIGTERM -> the server exits 0',
        outcome !== null && outcome.code === 0,
        `code=${outcome?.code} signal=${outcome?.signal}`,
      )
    }
  } finally {
    server.child.kill('SIGKILL')
  }
  check(
    "remote: the API key never appears in the hosted server's output",
    !server.output.stderr.includes(key) && !server.output.stdout.includes(key),
  )
}

/** The close() path the SIGTERM handler calls, in this process: readiness, then a clean stop with the port released. */
async function inProcessClose() {
  const port = MCP_PORT + 1
  const config = parseHttpConfig({
    FINSOUR_MCP_PORT: String(port),
    FINSOUR_MCP_HOST: '127.0.0.1',
    FINSOUR_BASE_URL: MOCK_URL,
  })
  const running = await startHttpServer(config)
  const ready = await fetch(`http://127.0.0.1:${port}/readyz`)
  let closed = false
  try {
    await running.close()
    closed = true
  } catch {
    closed = false
  }
  const refused = await fetch(`http://127.0.0.1:${port}/readyz`).then(
    () => false,
    () => true,
  )
  check(
    'remote (in-process): readyz 200, close() resolves, then nothing listens',
    ready.status === 200 && closed && refused,
    `ready=${ready.status} closed=${closed} portReleased=${refused}`,
  )
}

// ---------------------------------------------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------------------------------------------

async function main() {
  const key = makeFakeKey()
  const otherKey = makeFakeKey()
  console.log(`FinSour MCP local end-to-end  key=${shown(key)}  mock=${MOCK_URL}  mcp=${MCP_URL}`)
  console.log(
    'The platform is NOT involved: the API is a contract-level fake (finsour-sdk/scripts/mock-edge.mjs).',
  )

  const watchdog = setTimeout(() => {
    console.error('FAIL  watchdog: the run took too long and was stopped')
    killChildren()
    process.exit(1)
  }, WATCHDOG_MS)

  // Something already answering on the mock's port would be used by mistake, with its old state.
  const taken = await fetch(`${MOCK_URL}/health`).then(
    () => true,
    () => false,
  )
  if (taken) {
    console.error(`Port ${MOCK_PORT} is already in use. Stop whatever answers there and run again.`)
    clearTimeout(watchdog)
    process.exitCode = 2
    return
  }

  const mock = startChild([MOCK, '--port', String(MOCK_PORT)], { ...process.env })
  try {
    if (!(await waitForOk(`${MOCK_URL}/health`, 15_000))) {
      console.error(scrub(`Could not start the mock: ${mock.output.stderr.slice(0, 300)}`))
      process.exitCode = 2
      return
    }
    await fetch(`${MOCK_URL}/__mock/reset`, { method: 'POST' })

    for (const [name, run] of [
      ['stdio', () => stdioGroup(key)],
      ['files', () => filesGroup(key)],
      ['remote', () => remoteGroup(key, otherKey)],
      ['remote (in-process)', () => (process.platform === 'win32' ? inProcessClose() : undefined)],
    ]) {
      try {
        // Groups run one after another: they share the mock and its log.
        // oxlint-disable-next-line no-await-in-loop
        await run()
      } catch (error) {
        report(
          'fail',
          `${name}: the group stopped early`,
          error instanceof Error ? error.name : 'error',
        )
        console.error(scrub(error instanceof Error ? error.message : String(error)).slice(0, 400))
      }
    }
  } finally {
    clearTimeout(watchdog)
    killChildren()
  }

  console.log(`SUMMARY  ${tally.pass} PASS  ${tally.fail} FAIL  ${tally.skip} SKIP`)
  if (process.exitCode !== 2) process.exitCode = tally.fail === 0 ? 0 : 1
}

process.once('exit', killChildren)
await main()
