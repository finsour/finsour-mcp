// Which mode the command line asks for. A pure function so the rule is tested without starting a process (`cli.ts`
// cannot be imported: importing it starts a server).
//
// THE RULE: `--http` must be the FIRST AND ONLY argument. Remote mode is configured by environment variables, and a
// stdio flag beside it (`--allow-production`, `--max-spend 5000`, `--files-root ...`) would look as if it applied while
// being ignored: the operator would believe a cap or a switch was set that was not. So the pair is refused, with the
// usage, rather than half honoured. `--help` stays help whatever else is present.

export type Mode =
  | { readonly kind: 'stdio' }
  | { readonly kind: 'http' }
  | { readonly kind: 'help' }
  | { readonly kind: 'refuse'; readonly message: string }

export function chooseMode(argv: readonly string[]): Mode {
  if (argv.some((arg) => arg === '--help' || arg === '-h')) return { kind: 'help' }
  const asksForHttp = argv.some((arg) => arg === '--http' || arg.startsWith('--http='))
  if (!asksForHttp) return { kind: 'stdio' }
  if (argv.length === 1 && argv[0] === '--http') return { kind: 'http' }
  return {
    kind: 'refuse',
    message:
      '--http must be the only argument: remote mode is configured by environment variables, and no other option applies to it. Run finsour-mcp --help for the list.',
  }
}
