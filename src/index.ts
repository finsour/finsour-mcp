// The package's public surface: build a server in code, parse the same flags the command takes, and the shared types.
// `cli.ts` is deliberately not exported from here: importing it would start a server.
//
// Remote mode (`startHttpServer`) is exported so the hosted server can be started from code as well as from
// `finsour-mcp --http`; its config type, defaults and handle are in `./contract`.

export { createServer } from './server'
export type { CreateServerOptions } from './server'
export { HelpRequested, parseConfig, usage } from './config'
export { parseHttpConfig, startHttpServer } from './http'
export type { HttpServerDeps } from './http'
export * from './contract'
