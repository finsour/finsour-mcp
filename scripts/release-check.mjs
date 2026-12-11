// Refuses a release that is not ready. Run as `npm run release:check`; the release workflow runs it first.
//
//   node scripts/release-check.mjs [--tag v<version>]
//
// It prints every problem it finds, plainly, and exits 1 if there is one. It exits 2 when it is called wrongly. It reads
// files only: no build, no test, no network call. It mirrors finsour-sdk/scripts/release-check.mjs and
// finsour-python/scripts/release_check.py, so the three packages refuse for the same reasons and report them alike.
//
// WHAT IT REFUSES, AND WHY EACH ONE IS A RULE AND NOT A REMINDER
//   - `"private": true`. The owner removes it together with the licence decision; until then nothing may be published,
//     by the release workflow or by hand.
//   - No LICENSE file or no `license` field. A package on a public registry without a licence grants its users nothing.
//   - `@finsour/sdk` still a `file:` link. A tarball with that dependency installs to a link to a folder that exists on
//     one machine; `npm run release:prepare` writes the published version in its place (RELEASING.md).
//   - The version differing between the six places that name it: package.json, the SERVER_VERSION the server reports to
//     a client (src/contract.ts), server.json (the entry and the npm package it lists), manifest.json and CHANGELOG.md.
//   - A registry entry, an extension or a deployment file that does not match this package (see the checks below).
//   - A tag that is not `v` plus the version, when `--tag` is given (the workflow gives it on a tag).
//
// `--publish` is still accepted and does nothing. While this check could pass on a private package the workflow used it to
// turn warnings into errors; now every run refuses. For a development check that passes, use `npm run verify`.
//
// When GITHUB_OUTPUT is set it appends version=, private= and sdk_linked= lines for the workflow, refusal or not.

import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const problems = []

function fail(message) {
  problems.push(message)
}

function check(condition, message) {
  if (!condition) fail(message)
}

function readText(name) {
  try {
    return readFileSync(resolve(root, name), 'utf8')
  } catch {
    fail(`${name} is missing or unreadable.`)
    return ''
  }
}

function readJson(name) {
  const text = readText(name)
  try {
    return JSON.parse(text)
  } catch {
    if (text !== '') fail(`${name} is not valid JSON.`)
    return {}
  }
}

function parseTag(argv) {
  const index = argv.findIndex((arg) => arg === '--tag' || arg.startsWith('--tag='))
  if (index === -1) return null
  const arg = argv[index]
  const value = arg.startsWith('--tag=') ? arg.slice('--tag='.length) : argv[index + 1]
  if (!value || value.startsWith('--')) {
    console.error('release-check: --tag needs a value, for example --tag v1.0.0')
    process.exit(2)
  }
  return value
}

const pkg = readJson('package.json')
const server = readJson('server.json')
const manifest = readJson('manifest.json')
const contractMatch = /SERVER_VERSION\s*=\s*'([^']+)'/.exec(readText('src/contract.ts'))
const contractVersion = contractMatch === null ? null : contractMatch[1]
const changelog = readText('CHANGELOG.md')

const version = pkg.version
const npmPackage = (server.packages ?? []).find((entry) => entry.registryType === 'npm')
const remote = (server.remotes ?? [])[0]
const apiKey = manifest.user_config?.api_key
const sdkDependency = pkg.dependencies?.['@finsour/sdk']
const sdkLinked = typeof sdkDependency === 'string' && sdkDependency.startsWith('file:')

// Not publishable yet: the licence is undecided, and the SDK is not on the registry.
if (pkg.private === true) {
  fail('package.json has "private": true. Remove it when the licence is chosen (RELEASING.md).')
}

const licenceFiles = ['LICENSE', 'LICENCE'].flatMap((n) => [n, `${n}.md`, `${n}.txt`])
if (!licenceFiles.some((name) => existsSync(join(root, name)))) {
  fail('There is no LICENSE file. Add one when the licence is chosen (RELEASING.md).')
}
if (typeof pkg.license !== 'string' || pkg.license.trim() === '') {
  fail('package.json has no "license" field. Add the licence identifier (RELEASING.md).')
}

if (sdkLinked) {
  fail(`@finsour/sdk is ${sdkDependency}. Publish the SDK, then run npm run release:prepare.`)
}

// One version, six places.
check(typeof version === 'string', 'package.json has no version')
check(contractVersion === version, `src/contract.ts SERVER_VERSION is ${contractVersion}`)
check(server.version === version, `server.json version is ${server.version}`)
check(npmPackage?.version === version, `server.json npm package version is ${npmPackage?.version}`)
check(manifest.version === version, `manifest.json version is ${manifest.version}`)
check(changelog.includes(`## [${version}]`), `CHANGELOG.md has no "## [${version}]" heading`)

// The registry entry names this package, and the package names the entry.
check(npmPackage?.identifier === pkg.name, `server.json lists ${npmPackage?.identifier}`)
check(pkg.mcpName === server.name, `package.json mcpName is ${pkg.mcpName}, not server.json name`)
check(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/.test(server.name ?? ''), 'server.json name is malformed')
check((server.description ?? '').length <= 100, 'server.json description is over 100 characters')
// A stable release lists no hosted endpoint (the hosted one is staging); if a remote is listed it must be https.
check(
  remote === undefined || (remote.url ?? '').startsWith('https://'),
  'server.json remotes[0].url is not an https URL',
)

// The extension: the key is secret and required, and the launcher it runs exists.
check(apiKey?.sensitive === true && apiKey?.required === true, 'manifest api_key must be secret')
check(manifest.server?.entry_point === 'launch.mjs', 'manifest entry_point is not launch.mjs')
check(existsSync(resolve(root, 'scripts', 'mcpb-launch.mjs')), 'scripts/mcpb-launch.mjs is missing')

const shipped = ['Dockerfile', 'Dockerfile.dockerignore', 'deploy/compose.yaml', 'SECURITY.md']
for (const name of shipped) {
  check(existsSync(resolve(root, name)), `${name} is missing`)
}

const tag = parseTag(process.argv.slice(2))
if (tag !== null && tag !== `v${version}`) {
  fail(`The tag is ${tag} but package.json says ${version}. The tag must be v${version}.`)
}

if (problems.length > 0) {
  console.error(`release-check: ${problems.length} problem(s) stop this release:`)
  for (const problem of problems) console.error(`  - ${problem}`)
} else {
  console.log(`release-check: ok (${pkg.name} ${version})`)
}

const outputPath = process.env.GITHUB_OUTPUT
if (outputPath) {
  const lines = [`version=${version}`, `private=${pkg.private === true}`, `sdk_linked=${sdkLinked}`]
  appendFileSync(outputPath, `${lines.join('\n')}\n`)
}

process.exit(problems.length === 0 ? 0 : 1)
