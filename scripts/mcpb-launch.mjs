// The launcher inside the Claude Desktop extension (MCPB). `scripts/pack-mcpb.mjs` copies this file into the bundle as
// `launch.mjs`, next to `dist/` and `node_modules/`, and `manifest.json` runs it.
//
// WHY A LAUNCHER AND NOT `dist/cli.js` DIRECTLY. The server takes its options as flags, and an extension can only fill
// `args` with values the user typed. Two things follow, and neither is safe to leave to the host:
//
//   - A flag with no value is a flag you cannot make optional. `--allow-production` takes no value, so a boolean setting
//     cannot be written as `"--allow-production", "${user_config.allow_production}"`: the server refuses a stray argument.
//   - The manifest spec does not say what an optional setting the user left empty becomes when it is substituted: nothing,
//     an empty string, or the placeholder text itself. `--files-root ""` is refused by the server, and `--files-root` followed
//     by placeholder text would name a folder that does not exist.
//
// So the manifest hands the three optional settings over as environment variables, and this file turns each one that is
// really set into the flag, and ignores each one that is not. Anything empty, or still containing a placeholder, is
// unset. The API key is not handled here: the manifest maps it straight to FINSOUR_API_KEY, which is the only place the
// server reads it from.
//
// STDOUT BELONGS TO THE PROTOCOL. This file prints nothing.

import { fileURLToPath } from 'node:url'

function setting(name) {
  const raw = process.env[name]
  delete process.env[name]
  if (raw === undefined) return null
  const text = raw.trim()
  if (text === '' || text.includes('${')) return null
  return text
}

const args = []

const filesRoot = setting('FINSOUR_MCPB_FILES_ROOT')
if (filesRoot !== null) args.push('--files-root', filesRoot)

const toolsets = setting('FINSOUR_MCPB_TOOLSETS')
if (toolsets !== null) args.push('--toolsets', toolsets)

const allowProduction = setting('FINSOUR_MCPB_ALLOW_PRODUCTION')
if (allowProduction !== null && allowProduction.toLowerCase() === 'true') {
  args.push('--allow-production')
}

const cli = fileURLToPath(new URL('./dist/cli.js', import.meta.url))
process.argv = [process.argv[0] ?? 'node', cli, ...args]

await import('./dist/cli.js')
