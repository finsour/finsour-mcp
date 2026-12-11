// The `finsour-mcp` command. Two modes:
//
//   finsour-mcp [options]   stdio: read the flags and the environment, build the server, speak MCP on stdin and stdout.
//   finsour-mcp --http      remote: serve MCP over Streamable HTTP for many sessions, each with its own API key,
//                           configured by environment variables alone (`src/http/`). `--http` is the first and only
//                           argument; anything beside it is refused (`chooseMode`).
//
// STDOUT IS THE PROTOCOL in stdio mode. Nothing in this file, or in anything it calls, may print to it; every message goes
// to stderr. (Remote mode speaks HTTP and logs JSON lines to stderr too.)
// The shebang is added by tsup's banner (see tsup.config.ts), so this source file has none.
//
// Exit status: 0 for `--help` and for a remote server that was told to stop, 78 (EX_CONFIG) when the server refuses to
// start, 1 for anything unexpected.

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { parseConfig, usage } from './config'
import { StartupRefused } from './contract'
import { chooseMode, httpUsage, parseHttpConfig, startHttpServer } from './http'
import { logEvent } from './http/log'
import { createServer } from './server'
import { describeErrorForLog, writeStderr } from './tools/format'

function exitAfterFlush(code: number): void {
  // `process.exit` straight after a write can cut the line off when stderr is a pipe.
  process.stderr.write('', () => process.exit(code))
}

function fullUsage(): string {
  return `${usage()}\n\n${httpUsage()}\n`
}

/** Remote mode: environment in, a listening server out, until SIGTERM or SIGINT. */
async function runRemote(): Promise<void> {
  const config = parseHttpConfig(process.env)
  // The stdio key has no meaning here and a hosted server holding one would be a standing credential for nothing.
  // Say so once, by name only, so an operator who set it expecting a default key learns why clients get 401.
  if ((process.env.FINSOUR_API_KEY ?? '').trim().length > 0) {
    logEvent('config.ignored', { variable: 'FINSOUR_API_KEY' })
  }
  const running = await startHttpServer(config)
  logEvent('listening', { url: running.url })

  let stopping = false
  const stop = (): void => {
    if (stopping) return
    stopping = true
    running
      .close()
      .catch(() => undefined)
      .finally(() => exitAfterFlush(0))
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}

async function runStdio(): Promise<void> {
  const config = parseConfig(process.argv.slice(2), process.env)
  const { server } = await createServer({ config })
  const shutdown = (): void => {
    void server.close().finally(() => process.exit(0))
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  // The client closed our stdin: that is how a stdio server is told to stop. The SDK's transport does not watch for it.
  process.stdin.once('end', shutdown)
  await server.connect(new StdioServerTransport())
}

async function main(): Promise<void> {
  try {
    const mode = chooseMode(process.argv.slice(2))
    if (mode.kind === 'help') {
      process.stderr.write(fullUsage())
      exitAfterFlush(0)
      return
    }
    if (mode.kind === 'refuse') {
      writeStderr(mode.message)
      process.stderr.write(fullUsage())
      exitAfterFlush(78)
      return
    }
    await (mode.kind === 'http' ? runRemote() : runStdio())
  } catch (err) {
    if (err instanceof StartupRefused) {
      writeStderr(err.message)
      exitAfterFlush(78)
      return
    }
    writeStderr(`could not start: ${describeErrorForLog(err)}`)
    exitAfterFlush(1)
  }
}

void main()
