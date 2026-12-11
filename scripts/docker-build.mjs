// Builds the container image the way deploy/RUNBOOK.md and the release workflow build it.
//
// THE BUILD CONTEXT IS THIS FOLDER (see ../Dockerfile and ../Dockerfile.dockerignore). By hand:
//
//   docker build -t finsour-mcp:<version> .
//
// This script runs that command with the version and the commit filled in. Arguments after the script name go to
// `docker build` unchanged, for example `--platform linux/arm64` or `--no-cache`.

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))

function commit() {
  const gitArgs = ['-C', root, 'rev-parse', '--short=12', 'HEAD']
  try {
    const out = execFileSync('git', gitArgs, { encoding: 'utf8' })
    return out.trim()
  } catch {
    return 'unknown'
  }
}

const tag = `finsour-mcp:${pkg.version}`
const dockerArgs = [
  'build',
  '--file',
  resolve(root, 'Dockerfile'),
  '--tag',
  tag,
  '--build-arg',
  `VERSION=${pkg.version}`,
  '--build-arg',
  `GIT_SHA=${commit()}`,
  ...process.argv.slice(2),
  root,
]

try {
  execFileSync('docker', dockerArgs, { stdio: 'inherit' })
} catch (error) {
  const reason = error instanceof Error ? error.message : String(error)
  console.error(`docker build failed: ${reason}`)
  process.exit(1)
}

console.log(`built ${tag}`)
