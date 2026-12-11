// Switches the `@finsour/sdk` dependency from the sibling-folder link to the published version, for a release.
//
//   node scripts/prepare-release.mjs [--dry-run] [--check-registry]
//   node scripts/prepare-release.mjs --undo [--dry-run]
//
// WHY. While the SDK is unpublished this package depends on `file:../finsour-sdk`, which works on a machine that has the
// folder beside this one and nowhere else: a tarball with that dependency installs to a broken link on every user's
// machine. A release must name a version the registry serves. THE ORDER (RELEASING.md): the SDK is published first, then
// this script, then this package.
//
// WHAT IT DOES. Reads the SDK's version from ../finsour-sdk/package.json and writes `^<that version>` into this
// package.json. It refuses when that version does not look published: not a plain semantic version, a 0.0.0 placeholder,
// a development or snapshot prerelease, or an SDK package.json that still says "private": true (a private package cannot
// have been published). `--check-registry` also asks the npm registry whether `@finsour/sdk@<version>` exists, which is
// the only proof; it needs the network and the npm command, and is the one check this script cannot make offline.
//
// WHAT IT DOES NOT DO. It does not touch package-lock.json: the lockfile still records the link, and `npm ci` refuses a
// package.json that disagrees with it. The next steps it prints say how to refresh it. `--undo` puts the link back.

import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SDK_NAME = '@finsour/sdk'
const SDK_LINK = 'file:../finsour-sdk'
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const UNPUBLISHED_PRERELEASE = /-(?:dev|local|snapshot|sha|wip)(?:[.-]|$)/i

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const packagePath = resolve(root, 'package.json')
const sdkPackagePath = resolve(root, '..', 'finsour-sdk', 'package.json')

const args = new Set(process.argv.slice(2))
const undo = args.has('--undo')
const dryRun = args.has('--dry-run')
const checkRegistry = args.has('--check-registry')
const verb = dryRun ? 'would set' : 'set'

function fail(message) {
  console.error(`prepare-release: ${message}`)
  process.exit(1)
}

function say(lines) {
  for (const line of lines) console.log(line)
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return fail(`cannot read ${path}: ${reason}`)
  }
}

function writePackage(pkg) {
  if (dryRun) return
  writeFileSync(packagePath, `${JSON.stringify(pkg, null, 2)}\n`)
}

function whyNotPublished(sdk) {
  const version = sdk.version
  if (typeof version !== 'string' || !SEMVER.test(version)) {
    return `its version (${String(version)}) is not a plain semantic version`
  }
  if (version.startsWith('0.0.0')) return 'its version is the 0.0.0 placeholder'
  if (UNPUBLISHED_PRERELEASE.test(version)) {
    return `its version (${version}) is a development or snapshot prerelease`
  }
  if (sdk.private === true) {
    return 'its package.json still says "private": true, so it cannot have been published'
  }
  return null
}

function existsOnRegistry(version) {
  const win = process.platform === 'win32'
  const viewArgs = ['view', `${SDK_NAME}@${version}`, 'version']
  try {
    // The version was matched against SEMVER above, so nothing in these arguments is for a shell to interpret.
    const out = execFileSync(win ? 'npm.cmd' : 'npm', viewArgs, {
      encoding: 'utf8',
      shell: win,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return out.trim() === version
  } catch {
    return false
  }
}

const pkg = readJson(packagePath)
const current = pkg.dependencies?.[SDK_NAME]
if (typeof current !== 'string') fail(`package.json has no ${SDK_NAME} dependency`)

if (undo) {
  if (current === SDK_LINK) fail(`${SDK_NAME} is already ${SDK_LINK}; nothing to undo`)
  pkg.dependencies[SDK_NAME] = SDK_LINK
  writePackage(pkg)
  say([
    `${verb} ${SDK_NAME} back to ${SDK_LINK} (was ${current})`,
    '',
    'Next, in this folder:',
    '  1. npm install --package-lock-only   (the lockfile records the link again)',
    '  2. npm ci && npm run verify',
  ])
  process.exit(0)
}

if (current !== SDK_LINK) {
  fail(`${SDK_NAME} is ${current}, not ${SDK_LINK}: already prepared. Use --undo to go back`)
}

const sdk = readJson(sdkPackagePath)
if (sdk.name !== SDK_NAME) fail(`${sdkPackagePath} is ${String(sdk.name)}, not ${SDK_NAME}`)

const reason = whyNotPublished(sdk)
if (reason !== null) {
  const message = `the SDK does not look published: ${reason}. Publish it first`
  fail(message)
}

if (checkRegistry && !existsOnRegistry(sdk.version)) {
  const message = `the registry does not serve ${SDK_NAME}@${sdk.version}. Publish it first`
  fail(message)
}

const range = `^${sdk.version}`
pkg.dependencies[SDK_NAME] = range
writePackage(pkg)

say([
  `${verb} ${SDK_NAME} to ${range} (was ${SDK_LINK})`,
  checkRegistry
    ? `The registry serves ${SDK_NAME}@${sdk.version}.`
    : `Not asked of the registry: run npm view ${SDK_NAME}@${sdk.version}`,
  '',
  'Next, in this folder:',
  '  1. npm install --package-lock-only   (the lockfile stops recording the link)',
  '  2. npm ci && npm run verify          (the SDK now comes from the registry)',
  '  3. Bump the version where RELEASING.md lists, remove "private" and add the LICENSE file and',
  '     "license" field once the licence is decided.',
  '  4. npm run release:check -- --tag v<version>   (it refuses until step 3 is done)',
  '  5. Commit, tag v<version> and push the tag.',
  '',
  'To go back to developing against the sibling folder: npm run release:prepare -- --undo',
])
