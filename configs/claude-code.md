# Claude Code

Claude Code adds a stdio server with `claude mcp add`. The form is:

```text
claude mcp add <name> --env KEY=value -- <command> <args...>
```

Everything after the `--` is the command that starts the server. Everything before it belongs to `claude mcp add`.

## Use a sandbox key, and keep it out of your shell history

Start with a sandbox key (`fs_test_...`). It spends test credit, never real money. Do not type the key into the command. A key typed on the command line is saved in your shell history and is visible in process listings.

Put the key in a file only you can read, and load it into the environment first. The command then holds the name of the variable, not the key.

macOS and Linux:

```bash
mkdir -p ~/.config/finsour
chmod 700 ~/.config/finsour
# Save the key into ~/.config/finsour/test-key with your editor, then:
chmod 600 ~/.config/finsour/test-key

FINSOUR_API_KEY="$(cat ~/.config/finsour/test-key)"
export FINSOUR_API_KEY

claude mcp add finsour --env FINSOUR_API_KEY="$FINSOUR_API_KEY" -- npx -y @finsour/mcp --files-root /path/to/documents
```

Windows PowerShell:

```powershell
$env:FINSOUR_API_KEY = (Get-Content "$HOME\.finsour-test-key" -Raw).Trim()

claude mcp add finsour --env "FINSOUR_API_KEY=$env:FINSOUR_API_KEY" -- npx -y @finsour/mcp --files-root C:\path\to\documents
```

Replace `--files-root` with the one folder you are willing to let the assistant read documents from. Leave `--files-root` out if you do not want document reading at all.

## Where the key ends up

`claude mcp add` saves the value you give it. By default (the `local` scope) that is Claude Code's own settings file in your home folder, which is private to you.

Do not add `--scope project` when the command carries a key. A project-scoped server is written to `.mcp.json` in the repository, and that file is meant to be committed and shared. A key in it is a key in your repository's history.

## Check that it works

```bash
claude mcp list
```

Inside Claude Code, `/mcp` shows whether the `finsour` server is connected. Then ask it something the sandbox knows, such as "List the FinSour APIs I can use."

## Production

The sandbox is the default and the right place to start. A live key (`fs_live_...`) is refused unless the server is started with `--allow-production`, and every call then spends real money. Put a production key in your own user-level setup only, never in a file that is shared or committed. See the README's safety section for the spend cap and the price confirmation.

## If a tool you expected is missing

- The APIs that use someone else's personal details (for example `identity_pan`) need consent, and the server asks the person through MCP elicitation. If your Claude Code version does not support elicitation, those tools are hidden. Update Claude Code. Or, only if you hold the consent of every person whose details you will check, add `--operator-attests-consent` to the command.
- The document tools (`documents_pan_card` and the others) exist only when `--files-root` is set.
- Bank account penny drop is off unless you add `--enable penny-drop`.
