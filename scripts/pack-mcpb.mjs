// Packs the Claude Desktop extension (an MCPB bundle) from the built server.
//
//   npm run build && npm run pack:mcpb            writes release/finsour-mcp-<version>.mcpb
//   node scripts/pack-mcpb.mjs --out <file>       writes the bundle there instead
//   node scripts/pack-mcpb.mjs --stage-only       stages release/stage and stops, to look at what would be packed
//
// WHAT THE BUNDLE HOLDS. manifest.json, the launcher (scripts/mcpb-launch.mjs, as launch.mjs), dist/ and the PRODUCTION
// node_modules, installed fresh by `npm ci --omit=dev` in a staging folder. Packing the repository folder itself would
// bundle every dev dependency, and the `file:` link to the sibling SDK folder would be a symlink to a path that exists
// only on this machine. For that reason this script REFUSES while the SDK dependency is a `file:` link: publish the SDK,
// run `npm run release:prepare`, refresh the lockfile (RELEASING.md), then pack.
//
// `release/` is git-ignored by a .gitignore this script writes inside it, so no root .gitignore entry is needed and the
// folder is not in the npm package (package.json "files" does not list it). Nothing here is run by `npm run verify`.
//
// The packer is pinned: the command is `npm exec --yes @anthropic-ai/mcpb@<pinned> -- pack <dir> <file>`. Check
// https://github.com/anthropics/mcpb before changing the pin, and do not use an unpinned `npx` in a release.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const MCPB_CLI = '@anthropic-ai/mcpb@2.1.2'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const releaseDir = resolve(root, 'release')
const stage = resolve(releaseDir, 'stage')

const args = process.argv.slice(2)
const stageOnly = args.includes('--stage-only')
const outFlag = args.indexOf('--out')

function fail(message) {
  console.error(`pack-mcpb: ${message}`)
  process.exit(1)
}

function readJson(name) {
  return JSON.parse(readFileSync(resolve(root, name), 'utf8'))
}

// Runs npm without a shell when this script was started by npm (the usual case), and through npm.cmd on Windows
// otherwise. The arguments are fixed strings and paths, never user text.
function runNpm(npmArgs, cwd) {
  const npmCli = process.env.npm_execpath
  if (npmCli && /\.c?js$/.test(npmCli)) {
    execFileSync(process.execPath, [npmCli, ...npmArgs], { cwd, stdio: 'inherit' })
    return
  }
  const win = process.platform === 'win32'
  execFileSync(win ? 'npm.cmd' : 'npm', npmArgs, { cwd, stdio: 'inherit', shell: win })
}

const pkg = readJson('package.json')
const manifest = readJson('manifest.json')

if (manifest.version !== pkg.version) {
  fail(`manifest.json is ${manifest.version} but package.json is ${pkg.version}`)
}
const sdkDependency = pkg.dependencies?.['@finsour/sdk']
if (typeof sdkDependency === 'string' && sdkDependency.startsWith('file:')) {
  const message = `@finsour/sdk is ${sdkDependency}, a link to this machine: run release:prepare`
  fail(message)
}
if (!existsSync(resolve(root, 'dist', 'cli.js'))) fail('dist/cli.js is missing: run npm run build')

const defaultOut = resolve(releaseDir, `finsour-mcp-${pkg.version}.mcpb`)
const out = outFlag === -1 ? defaultOut : resolve(args[outFlag + 1] ?? defaultOut)

rmSync(stage, { recursive: true, force: true })
mkdirSync(stage, { recursive: true })
writeFileSync(resolve(releaseDir, '.gitignore'), '*\n')

cpSync(resolve(root, 'manifest.json'), resolve(stage, 'manifest.json'))
cpSync(resolve(root, 'package.json'), resolve(stage, 'package.json'))
cpSync(resolve(root, 'scripts', 'mcpb-launch.mjs'), resolve(stage, 'launch.mjs'))
cpSync(resolve(root, 'dist'), resolve(stage, 'dist'), { recursive: true })
if (existsSync(resolve(root, 'package-lock.json'))) {
  cpSync(resolve(root, 'package-lock.json'), resolve(stage, 'package-lock.json'))
}

runNpm(['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], stage)

if (stageOnly) {
  console.log(`staged ${stage}`)
  process.exit(0)
}

mkdirSync(dirname(out), { recursive: true })
runNpm(['exec', '--yes', MCPB_CLI, '--', 'pack', stage, out], root)
rmSync(stage, { recursive: true, force: true })

const hash = createHash('sha256')
hash.update(readFileSync(out))
console.log(`packed ${out}`)
console.log(`sha256 ${hash.digest('hex')}`)
