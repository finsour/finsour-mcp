# FinSour MCP server

`@finsour/mcp` lets an AI assistant (Claude Desktop, Claude Code, VS Code, Cursor, or any client that speaks MCP) run FinSour verification checks: look up a vehicle, check a GSTIN, check a bank account, read a PAN card scan. It runs on your machine, started by the assistant, and talks to the FinSour API with your API key. (It can also run as a hosted service that many assistants connect to; see [Remote mode (hosted)](#remote-mode-hosted).)

It is version 1.0.0. It is built to be safe to put in front of a language model, and most of this guide explains how.

- [What it does](#what-it-does)
- [The safety model](#the-safety-model)
- [Install](#install)
- [Configure your client](#configure-your-client)
- [Every flag](#every-flag)
- [The tools](#the-tools)
- [When the outcome is uncertain](#when-the-outcome-is-uncertain)
- [Remote mode (hosted)](#remote-mode-hosted)
- [Docker](#docker)
- [Claude Desktop extension](#claude-desktop-extension)
- [MCP Registry](#mcp-registry)
- [Troubleshooting](#troubleshooting)
- [Privacy and logs](#privacy-and-logs)
- [Checking that models pick the right tool](#checking-that-models-pick-the-right-tool)

## What it does

When it starts, the server asks FinSour which APIs your key's organisation can call, and offers one tool for each. An API your organisation cannot call gets no tool, so the assistant is never offered something that would only answer "not allowed".

- **Sandbox by default.** A `fs_test_` key uses test credit and the sandbox, which only answers for FinSour's published test values. Nothing real is spent and no real person's data is read.
- **Production is opt-in.** A `fs_live_` key is refused at start unless you pass `--allow-production`. Every call then spends real money.
- **Stdio by default.** The assistant starts the server and talks to it over standard input and output. It listens on no port. (A hosted mode that does listen is described under [Remote mode (hosted)](#remote-mode-hosted); everything in this guide before that section is about the local, stdio server.)

Quick start:

1. Build it (see [Install](#install)).
2. Put the example for your client from `configs/` in place, with the real path and a sandbox key (see [Configure your client](#configure-your-client)).
3. Restart the client and ask it: "List the FinSour APIs I can use."

## The safety model

A language model is now in front of an API that handles other people's identity details, and your money. The rules below are enforced by the server in code. None of them depends on the model behaving well.

### Consent is asked from the person, every time

Some checks use the personal details of someone who is not in the conversation: a PAN, a mobile number, a UPI address, a scanned card. FinSour requires a record that the person agreed. That record is a statement of fact that somebody has to stand behind, and a language model cannot: it would write "yes" to make the call go through.

So the model never supplies consent. The tools have no consent field, and a call that tries to smuggle one in is refused. Instead:

- Before each consent-bound call the server asks the person at the keyboard, through MCP elicitation. They confirm that the person agreed and say what for (a purpose of 1 to 64 characters). It is asked every time and never assumed.
- A decline, a cancel, an unticked box, a missing purpose, or a question that fails is a refusal. Nothing is sent and nothing is charged.
- If your client cannot ask questions, the consent-bound tools are hidden. `--operator-attests-consent` brings them back. With it, you, the person who started the server, declare that every consent-bound call made through it has the person's consent, and `--consent-purpose` sets the purpose that is recorded. Use it only if that is true. When the client can ask, it still asks, whatever the flag says.

### Money: a cap, and a confirmation

These apply in production only. Sandbox credit is test money, and asking you to confirm it would only teach you to click through the question that matters.

- **A spend cap.** `--max-spend` (default ₹100) is the most this server session may spend. The total is counted from what FinSour actually charged. A call that would take the session past the cap is refused, and only restarting the server with a higher cap lifts it. The model cannot raise it. Calls made at the same moment can overshoot the cap by the calls in flight.
- **A price confirmation.** A call priced above `--confirm-above` (default ₹10) asks the person first, each time. If the client cannot ask, the call is refused, because nobody being there to say no is not permission.

### Redaction is always on

Results go to the assistant, and the assistant's host may be outside India. The platform's rule is that verification data stays in India. A model almost never needs a name or an address to do its job, so those are removed before it sees a result.

- **Withheld:** people's names (holder, owner, the name held at a bank), dates of birth, addresses, photos and images, signatures, mobile numbers, email addresses, relatives' names, and the full text of a scanned document.
- **Shown as `[redacted]`**, not removed, so the assistant knows a value exists and is withheld, instead of going looking for it another way. It is told to report such fields as withheld and never to guess them.
- **Kept:** the outcome (`found`, statuses, matches), masked numbers (a field that starts with `masked` is already reduced to what is safe), registration and validity dates, business names (legal name, trade name, company name), and bank, branch and toll plaza names.
- **Chosen by field name, and wide on purpose.** A field added to an API later is withheld until someone decides it is safe. A few harmless fields are withheld too.
- **No switch in v1.** There is no full-data mode. Adding one needs a legal check first.

Redaction covers what comes back from FinSour. What you type into the chat, such as a PAN or an account number you ask about, is already with the assistant's host.

### Documents are read only from `--files-root`

The document tools take a file path, and the path comes from a language model. A model can be talked into asking for any file you can read. So:

- There is no default folder. Without `--files-root <folder>` the document tools do not exist.
- Only files inside that folder are read (the tools expect a PDF, JPEG or PNG), up to a size limit.
- The path is resolved before it is checked, links included, so a link inside the folder cannot lead outside it.
- A missing file and an outside file get the same answer, so the assistant cannot use the tool to find out which files exist elsewhere on your machine.

Point `--files-root` at a folder that holds only the documents you mean to share. Not your home folder, and not Downloads.

### Penny drop is off by default

Bank account penny drop proves an account exists by depositing ₹1 into it. Every other API only reads. This one changes something in the world, in an account that may belong to a stranger, and a deposit cannot be taken back. It is hidden unless you start the server with `--enable penny-drop`, and it is refused even if called by name through `finsour_call_api`. The ordinary bank account check (`banking_bank_account`) moves no money and is on.

### DigiLocker is not in v1

There are no DigiLocker tools. Internal APIs are not offered either.

### A production key stays out of shared files

The examples in `configs/` use a sandbox key. Do not put a production key (`fs_live_...`) in a file that is shared, committed, or synced to a repository. Set it in your own environment or in a private, user-level client configuration, start with a low `--max-spend`, and add `--allow-production` deliberately. The key can only be given as the `FINSOUR_API_KEY` environment variable. A flag such as `--api-key` is refused, because a flag ends up in shell history and process listings.

## Install

Node 20 or newer is required.

**From npm (the usual way).** Nothing to install ahead of time: your client starts the server with `npx`, which downloads it the first time.

```bash
npx -y @finsour/mcp --help
```

The help text goes to stderr, which is where all of this server's messages go. The command your client runs is `npx -y @finsour/mcp` plus any flags, with your key in the `FINSOUR_API_KEY` environment variable. To keep it installed instead, `npm install --global @finsour/mcp` puts a `finsour-mcp` command on your path.

**From source.** To work on the server, or run a checkout:

```bash
git clone https://github.com/finsour/finsour-mcp
cd finsour-mcp
npm ci
npm run build
node dist/cli.js --help
```

Then the command your client runs is `node /path/to/finsour-mcp/dist/cli.js` plus any flags. Use the real absolute path.

## Configure your client

Each file in `configs/` is a starting point. They start the server with `npx -y @finsour/mcp` (from a source checkout, use `node /path/to/finsour-mcp/dist/cli.js` instead). Replace `/path/to/documents` with your files folder (or delete the `--files-root` pair), and `fs_test_...` with your sandbox key.

- **Claude Desktop:** `configs/claude-desktop.json`. Merge the `finsour` entry into `claude_desktop_config.json` (macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`; Windows: `%APPDATA%\Claude\claude_desktop_config.json`), then restart Claude Desktop. That file lives on your machine; keep it private.
- **Claude Code:** `configs/claude-code.md`. It uses `claude mcp add`, and shows how to load the key from a file so it never lands in your shell history.
- **VS Code:** `configs/vscode-mcp.json`, saved as `.vscode/mcp.json` in your workspace. VS Code prompts for the key when the server starts, so the file holds no secret.
- **Cursor:** `configs/cursor-mcp.json`, saved as `~/.cursor/mcp.json` in your home folder. Do not put the key in a project's `.cursor/mcp.json`; that file is usually committed.
- **Any other MCP client:** the command is `npx`, the arguments are `-y @finsour/mcp`, and the key goes in the `FINSOUR_API_KEY` environment variable.

Whether the consent-bound tools appear depends on your client supporting MCP elicitation. If `identity_pan` is missing from the tool list, it does not (see [Troubleshooting](#troubleshooting)).

## Every flag

The API key is not a flag. It is read from the `FINSOUR_API_KEY` environment variable and nowhere else. An unknown flag, a flag given twice, or a stray argument stops the server instead of being ignored, so a typo such as `--max-spnd` cannot leave a default in force while you believe you changed it.

- `--allow-production` (default: off). Lets a `fs_live_` key start. Without it a live key is refused.
- `--max-spend <rupees>` (default: `100`). Production spend cap for the session. Up to two decimal places, for example `12.50`.
- `--confirm-above <rupees>` (default: `10`). A production call priced above this asks the person first.
- `--operator-attests-consent` (default: off). For clients that cannot ask questions. You declare that every consent-bound call has the person's consent.
- `--consent-purpose <text>` (default: `verification`). The purpose recorded with that consent, 1 to 64 characters.
- `--enable <feature>` (default: none). Switches on an off-by-default feature. The only one is `penny-drop`. Repeatable, or comma-separated.
- `--files-root <dir>` (default: none, so document tools are off). Allows reading documents, from files under this folder only.
- `--toolsets <a,b,...>` (default: every family). Offers only these API families: `vehicle`, `identity`, `business`, `logistics`, `banking`, `documents`. The document tools belong to `documents`, so include it if you narrow the list and still want them.
- `--dynamic` (default: off). Offers a small fixed set of tools instead of one per API. See [Dynamic mode](#dynamic-mode).
- `--base-url <url>` (default: FinSour's API host). Also read from `FINSOUR_BASE_URL`. Must be `https`; `http` is accepted only for localhost.
- `--help`. Prints the usage text.

Environment variables:

- `FINSOUR_API_KEY` (required). `fs_test_...` for the sandbox, `fs_live_...` for production.
- `FINSOUR_BASE_URL` (optional). The same as `--base-url`; the flag wins.

## The tools

### API tools

One tool per API, named after the API: `vehicle_rc`, `business_gstin`, `banking_bank_account`. Each tool's description comes from the API's own, plus its price, plus, for a consent-bound API, how consent is obtained. The tool's input is exactly the API's input and nothing else. The model has no place to write consent, a reference, or a webhook.

The APIs, by family (a tool exists only if your organisation can call that API; "consent" marks those that ask the person first):

- **vehicle:** `vehicle_rc`, `vehicle_rc_advance` (consent), `vehicle_owner`, `vehicle_challans`, `vehicle_fastag_details`, `vehicle_fastag_transactions`.
- **identity:** `identity_driving_licence`, `identity_driving_licence_advance`, `identity_pan` (consent), `identity_pan_advance` (consent), `identity_pan_profile` (consent), `identity_voter_id` (consent), `identity_digital_age` (consent).
- **business:** `business_gstin`, `business_gstin_lite`, `business_gstin_advance`, `business_gstin_by_pan`, `business_company_profile`, `business_company_directors`, `business_director_profile`, `business_udyam`, `business_udyam_advance`, `business_fssai`.
- **logistics:** `logistics_toll_plaza_rates`, `logistics_eway_bill`.
- **banking:** `banking_ifsc`, `banking_bank_account`, `banking_bank_account_by_mobile` (consent), `banking_vpa` (consent), `banking_vpa_by_mobile` (consent), `banking_pan_bank_link` (consent), and `banking_bank_account_penny_drop` (off unless `--enable penny-drop`).
- **documents** (only with `--files-root`): 19 of the 22 document readers, for example `documents_pan_card` (consent), `documents_aadhaar_card` (consent), `documents_vehicle_rc`, `documents_driving_licence` (consent), `documents_voter_id` (consent), `documents_bank_statement` (consent), `documents_invoice`, `documents_gst_certificate`. `documents_text`, `documents_pdf_tables` and `documents_blood_test_report` are not offered. Each takes `{ path }`, a file inside the files folder, uploads it, waits for the reading to finish (with progress updates), and returns the redacted result.

The list follows FinSour's API list and can change; `finsour_list_apis` is the live answer.

**Not offered in v1** (decisions M8 and M9 in `DECISIONS.md`): DigiLocker, including the PAN and driving-licence consent-link APIs; the email one-time-code pair, Aadhaar eSign and its status; the APIs that take an image as base64 (face match, ID-card fields, face crop, cheque image); `vehicle.ownerMobile` and `vehicle.rcByMobile` (not in the public documentation; the input is a person's mobile number); the nine composite verifications; and `internal/pin-lookup`. A document's `fields` are withheld unless they are a masked number or a field named as not about a person.

A tool is hidden from the list, and refused if called by name, when it needs consent and the client cannot ask (without `--operator-attests-consent`), when it is penny drop and the feature is off, or when it is a document tool and there is no `--files-root`.

### Meta tools

These are always there:

- `finsour_list_apis`: the APIs available right now, with price and whether each needs consent.
- `finsour_get_balance`: the wallet balance. Sandbox test credit for a test key, the production wallet for a live key. It changes nothing.
- `finsour_get_job`: the status of a document-reading job by its job id, and its result (redacted) once it has finished.
- `finsour_get_request`: the stored outcome (redacted) of an earlier request, by its request id.
- `finsour_retry_request`: the one safe follow-up to an uncertain outcome. See [When the outcome is uncertain](#when-the-outcome-is-uncertain).

### Dynamic mode

Some clients cope badly with thirty tools. With `--dynamic` the server offers only the meta tools above plus two more:

- `finsour_describe_api`: one API's description, price, whether it needs consent, and its exact input schema.
- `finsour_call_api`: calls one API by name with its input.

The assistant calls `finsour_list_apis`, then `finsour_describe_api`, then `finsour_call_api`. The same guards apply on that path: consent, spend, penny drop and redaction work exactly as for a dedicated tool, and an API that would be hidden stays unreachable. The document tools are not offered in dynamic mode.

### Prompts

The server also offers three prompts, which clients show as ready-made requests. Each one tells the assistant which tool to use, that consent will be asked from the person, to report withheld fields as withheld, to report the cost and the request id, and what to do if the outcome is uncertain.

- `verify_vehicle` (argument: `registrationNumber`)
- `check_business` (argument: `gstin`)
- `read_pan_card` (argument: `path`)

An argument that is not the shape the API takes is refused, so a prompt cannot be used to carry instructions in the argument's place.

## When the outcome is uncertain

Sometimes an answer is lost: a timeout, a dropped connection, or a platform that cannot say whether a call ran. The error then says the outcome is uncertain, and the charge for the call may be held. Running the call again as a new request could run it a second time and charge twice.

So the assistant is told never to do that. The error carries an `idempotencyKey`, and the right follow-up is `finsour_retry_request` with that key. It re-sends the earlier call exactly as it was, under its original key, and FinSour answers with the stored result instead of running it again. A replayed answer says so, and nothing new is charged.

Limits to know about:

- It can re-send only calls made through this server since it started (the latest 200). A key from another session is not remembered; look the request up in the FinSour console.
- It refuses a call older than about 23 hours, because FinSour keeps its record for 24 hours and past that the same key would run the request again.
- The guards run again on a retry, so consent is asked once more and the spend cap still applies.
- A document read is re-sent the same way: `finsour_retry_request` uploads the same file again under the same key through the same guards (it needs `--files-root`), and if that upload had already finished it returns the stored result, redacted, instead of an error.

## Remote mode (hosted)

`finsour-mcp --http` runs the server as a service instead of a child process of one assistant. One process serves many MCP sessions over Streamable HTTP at `/mcp`. Every session brings its own API key and gets its own server, so one customer's key, spend and recent calls never meet another's.

The staging deployment is at `https://mcp.staging.finsour.io/mcp`. It is a staging service in `ap-south-1` and takes **sandbox keys only**. The sitting that deploys it is [`deploy/RUNBOOK.md`](deploy/RUNBOOK.md). Remote mode is configured entirely by environment variables; no other flag applies to it, and `--http` is not combined with the flags in [Every flag](#every-flag).

### Connect a client

Send the key as a bearer token (`Authorization: Bearer fs_test_...`) or in an `X-Api-Key` header. Use a client that lets you set a request header on a remote server. Claude Code, from a shell where the key is in `FINSOUR_API_KEY` (see `configs/claude-code.md` for loading it from a private file):

```bash
claude mcp add --transport http finsour https://mcp.staging.finsour.io/mcp --header "Authorization: Bearer $FINSOUR_API_KEY"
```

VS Code, saved as `.vscode/mcp.json`. It asks for the key when the server starts, so the file holds no secret:

```json
{
  "inputs": [
    {
      "type": "promptString",
      "id": "finsour-key",
      "description": "FinSour sandbox API key (starts with fs_test_)",
      "password": true
    }
  ],
  "servers": {
    "finsour": {
      "type": "http",
      "url": "https://mcp.staging.finsour.io/mcp",
      "headers": {
        "Authorization": "Bearer ${input:finsour-key}"
      }
    }
  }
}
```

A client that offers only OAuth for a remote server cannot use this endpoint: OAuth 2.1 (the MCP authorization specification) is not offered in v1, because the platform has no customer OAuth server and the key a customer already holds, and can revoke in the console, is the interim. Those clients can use the local server, or the [Claude Desktop extension](#claude-desktop-extension).

Do not put a key in a project file that is committed. Claude Code expands `${FINSOUR_API_KEY}` in a `.mcp.json` header, which keeps the key out of the file.

### The settings

The operator's settings are the ceiling every session runs under, and a client cannot raise them. Anything not set takes its default. A value the server cannot read stops it at start, with the reason on stderr, instead of being quietly repaired. `deploy/.env.example` is this table as a file to copy.

| Variable                             | Default                                          | What it does                                                                                                                          |
| ------------------------------------ | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `FINSOUR_MCP_HOST`                   | `127.0.0.1`                                      | The address to listen on. The container image sets `0.0.0.0`; the compose file publishes the port on the host's loopback only.        |
| `PORT` or `FINSOUR_MCP_PORT`         | `8787`                                           | The port to listen on.                                                                                                                |
| `FINSOUR_MCP_ALLOWED_ORIGINS`        | empty                                            | Comma-separated `Origin` values a browser client may use, matched exactly. See [the origin rule](#the-origin-rule).                   |
| `FINSOUR_MCP_MAX_SESSIONS`           | `500`                                            | Most sessions open at once. A new one beyond it is refused `503` with a `Retry-After`.                                                |
| `FINSOUR_MCP_MAX_SESSIONS_PER_KEY`   | `20`                                             | Most sessions one API key may hold open, so one key cannot fill the table. A new one beyond it is refused `429` with a `Retry-After`. |
| `FINSOUR_MCP_SESSION_IDLE_SECONDS`   | `1800`                                           | An idle session is closed and its server released.                                                                                    |
| `FINSOUR_MCP_MAX_BODY_BYTES`         | `1048576`                                        | Largest request body (1 MiB). A larger one is refused `413` before it is parsed.                                                      |
| `FINSOUR_MCP_RATE_LIMIT_PER_MINUTE`  | `120`                                            | Requests a minute for one API key, across all of that key's sessions. Over it, `429` with a `Retry-After`.                            |
| `FINSOUR_MCP_REJECTED_KEY_SECONDS`   | `300`                                            | How long a key the FinSour API rejected when its session was opened is answered `401` without another lookup. `0` turns it off.       |
| `FINSOUR_BASE_URL`                   | the SDK's default (`https://gateway.finsour.io`) | The FinSour API host. Must be `https`.                                                                                                |
| `FINSOUR_MCP_ALLOW_PRODUCTION`       | `false`                                          | `true` lets a session use a `fs_live_` key. Otherwise a request with such a key is refused `403`.                                     |
| `FINSOUR_MCP_MAX_SPEND_RUPEES`       | `100`                                            | Production only: the most one session may spend, in rupees.                                                                           |
| `FINSOUR_MCP_CONFIRM_ABOVE_RUPEES`   | `10`                                             | Production only: a call priced above this many rupees asks the person first.                                                          |
| `FINSOUR_MCP_ENABLE`                 | empty                                            | Off-by-default features to switch on, comma-separated. The only valid one is `penny-drop`.                                            |
| `FINSOUR_MCP_TOOLSETS`               | every family                                     | API families to offer, comma-separated.                                                                                               |
| `FINSOUR_MCP_DYNAMIC`                | `false`                                          | `true` offers the small fixed tool set instead of one tool per API.                                                                   |
| `FINSOUR_MCP_SHUTDOWN_GRACE_SECONDS` | `20`                                             | On SIGTERM: stop accepting, let requests in flight finish, then close.                                                                |

There is no `FINSOUR_API_KEY` for the server itself. A key set on the host would be one identity shared by every caller.

### The key

- It arrives in a request header (`Authorization: Bearer ...` or `X-Api-Key: ...`; the same key in both is fine, two different keys are refused `400`), is held in memory for that session, and is never logged. No key, or one that is not shaped like a FinSour key, is `401`. A key the FinSour API does not accept, when the session is opened, is also `401`.
- Sessions are keyed by a SHA-256 of the key. A request that names a session created by a different key is answered `404`, as an unknown session is, so a session id is no use without the key that made it.
- A `fs_live_` key is refused (`403`) unless the operator set `FINSOUR_MCP_ALLOW_PRODUCTION`. The spend cap and the price confirmation then apply per session, exactly as in [Money: a cap, and a confirmation](#money-a-cap-and-a-confirmation).
- Revoke a key in the FinSour console and calls made with it are refused, here as anywhere.
- The hosted server calls the FinSour API from its own address. A key restricted to certain addresses in the console (`AUTH_IP_NOT_ALLOWED`) must allow the host's address to work through it; until it does, opening a session answers `403` and says so.
- The server's log lines (JSON, on stderr) carry an event name, a status, a short reason, a session id and a `keyRef`, which is the first 12 characters of the key's SHA-256: enough to say "the same key as before", not usable as a key. Never the key, a header, a call's input or a result.

### The origin rule

A browser can be talked into calling a server on `localhost` or on a private address (DNS rebinding), so the MCP transport requires the server to check where a request claims to come from. A request whose `Origin` header is present and not in `FINSOUR_MCP_ALLOWED_ORIGINS` is refused `403`. A request with no `Origin` header, which is what a desktop or server-side client sends, is allowed. The check is the first one made on `/mcp`, so a page that was not named does not even learn whether its key is good. The list is empty by default and the match is exact: each entry is written as a browser sends it (`https://host` or `https://host:port`, lower case, no path, no trailing slash), there is no wildcard, and an entry that is not a plain origin stops the server at start. Add an origin only for a browser client you operate; for one that is named, the server answers the browser's preflight and sends the headers it needs.

### Limits

Each limit is the operator's, set in the table above, and each answers with a status a client can act on: too many sessions is `503` with `Retry-After`, a body over the limit is `413` before it is parsed, and a key over its per-minute budget is `429` with `Retry-After`, counted across all of its sessions. One key cannot take the whole session table either: a new session beyond `FINSOUR_MCP_MAX_SESSIONS_PER_KEY` is `429` with `Retry-After`. A key the FinSour API rejects when a session is opened is remembered for `FINSOUR_MCP_REJECTED_KEY_SECONDS` and answered `401` without another lookup, so a revoked or invented key costs one upstream call, not one per request. An idle session is closed after `FINSOUR_MCP_SESSION_IDLE_SECONDS`.

All of these are per key. A caller who invents a new key for every request is not slowed by any of them, so limiting `/mcp` per client address belongs at the reverse proxy in front of the server (see `deploy/RUNBOOK.md`, Part 4.6).

### What is off remotely

- **Documents.** A hosted server has no customer files, so there is no `--files-root` and no `documents_*` tools in remote mode.
- **The operator consent flag.** A hosted operator cannot attest for a customer's data subjects, so `--operator-attests-consent` does not exist remotely. A consent-bound tool (for example `identity_pan`) is offered only to a client that can be asked, through elicitation, and it asks the person each time.
- **Production,** unless the operator turns it on, and **penny drop,** unless the operator enables it.

Redaction is on, with no off switch, exactly as locally: a result reaches the assistant with names, dates of birth, addresses and mobile numbers shown as `[redacted]`.

### Health checks and shutdown

`GET /healthz` answers `200` while the process runs. `GET /readyz` answers `200` while it is accepting requests and `503` while it is draining. On SIGTERM or SIGINT the server fails readiness first, so a proxy stops sending, lets requests finish within `FINSOUR_MCP_SHUTDOWN_GRACE_SECONDS`, closes every session, and exits `0`.

### Where it runs

The hosted server runs on the staging host in `ap-south-1`, behind the host's Caddy, which ends TLS and forwards only `/mcp`, `/healthz` and `/readyz` (`deploy/Caddyfile.snippet`). It listens on the host's loopback address only. Nothing in this repository runs it anywhere else.

## Docker

The [`Dockerfile`](Dockerfile) builds remote mode into a small image: multi-stage (the compiler stays behind), the unprivileged `node` user, port 8787, and a health check on `/healthz`. The image's command is `--http`.

The build context is this folder alone (`@finsour/sdk` is installed from the npm registry). `Dockerfile.dockerignore` keeps `node_modules`, `dist` and the tests out.

```bash
docker build -t finsour-mcp:1.0.0 .
```

or `npm run docker:build`, which runs the same command with the version and commit filled in.

Try it locally. The key is the client's, so the container takes none:

```bash
docker run --rm -p 127.0.0.1:8787:8787 --read-only --tmpfs /tmp finsour-mcp:1.0.0
curl -i http://127.0.0.1:8787/healthz
```

Every setting in the table above is an environment variable (`-e FINSOUR_MCP_MAX_SESSIONS=50`). Publish the port on `127.0.0.1` only: the server has no TLS of its own and sits behind a proxy that has. `deploy/compose.yaml` adds a read-only root filesystem, dropped capabilities, resource limits and log rotation, and `deploy/.env.example` is its settings file.

## Claude Desktop extension

`manifest.json` describes the server as a Claude Desktop extension (an MCPB bundle, the format formerly called DXT). Installing it runs the same local, stdio server as the [configuration examples](#configure-your-client), without editing a JSON file. Claude Desktop asks for:

- **FinSour API key** (required, secret). Stored in the system's secure storage. Start with a sandbox key.
- **Documents folder** (optional). The one folder documents may be read from. Empty turns document reading off.
- **API families** (optional). Narrow the tools, for example to `vehicle,business`. Empty offers every family.
- **Allow production keys** (optional, off). The same switch as `--allow-production`; the spend cap and the price confirmation still apply.

Build it with `npm run build`, then `npm run pack:mcpb`. That writes `release/finsour-mcp-<version>.mcpb` and prints its SHA-256. It needs the SDK to be published first, because a bundle cannot carry a link to a folder on your machine (`RELEASING.md`). Open the file with Claude Desktop to install it. The release workflow attaches the bundle to the GitHub release.

## MCP Registry

`server.json` is this server's entry for the official MCP Registry, under the name `io.finsour/finsour-mcp`. It lists two ways to use it: the npm package `@finsour/mcp` (stdio, with `FINSOUR_API_KEY` as a secret environment variable) and the remote endpoint (Streamable HTTP, with the key in an `Authorization` header). The remote entry is the staging endpoint and is marked as staging in the entry's metadata; a stable listing replaces it with a production one.

It is not published. Publishing waits for the npm package, for the licence decision and for the owner's yes; `RELEASING.md` has the order and the commands (`mcp-publisher validate`, then `publish`).

## Troubleshooting

When the server refuses to start it exits with status 78 and the reason is on stderr. Most clients keep a server's stderr in a log file (Claude Desktop names it `mcp-server-finsour.log`), so look there if the client only says the server failed.

Start-up messages:

- `FINSOUR_API_KEY is not set`: put the key in the `env` block of your client's entry for the server, or in the environment the client runs in.
- `FINSOUR_API_KEY does not look like a FinSour key`: it must start with `fs_test_` or `fs_live_`. Check for a stray quote, space or line break from copying.
- `The API key cannot be given as a flag`: remove `--api-key` or similar. Use the environment variable.
- `This is a production key (fs_live_). Start with --allow-production`: this is the production guard. Add the flag only if you mean to spend real money.
- `Unknown option`, `Unexpected argument`, `needs a value`, `was given more than once`: a mistake in the arguments. Run with `--help`.
- `takes an amount in rupees with at most two decimal places`: `--max-spend` and `--confirm-above` take a number such as `100` or `12.50`.
- `Unknown family ... for --toolsets` and `Unknown feature ... for --enable`: the message lists the valid names.
- `must be an https URL`: `--base-url` and `FINSOUR_BASE_URL` need `https`, except for localhost.
- `Reading the list of APIs available to this key failed (CODE)`: for `AUTH_KEY_INVALID`, `AUTH_KEY_REVOKED` or `AUTH_KEY_EXPIRED`, the key is wrong, revoked or expired. For `CONNECTION_FAILED` or `CLIENT_TIMEOUT`, check the network and the API host. For `AUTH_IP_NOT_ALLOWED`, the key works only from the addresses allowed for it in the FinSour console.

An exit status of 1 means something unexpected happened; the details are on stderr.

While it runs:

- **A tool I expected is missing.** If it is a consent-bound API, your client does not support elicitation: update it, or use `--operator-attests-consent` if you hold the consent. If it is a document tool, there is no `--files-root` (or you used `--dynamic`, or `--toolsets` without `documents`). If it is penny drop, add `--enable penny-drop`. If it is any other API, your organisation may not have it; ask `finsour_list_apis`.
- **`SANDBOX_FIXTURE_MISSING`.** The sandbox only answers for its published test values, and the input is not one of them. Use a documented sandbox test value for that API from the FinSour docs. Real data needs a production key.
- **"Consent was not confirmed".** The person declined, cancelled, left the box unticked, or did not answer. Nothing was sent or charged. Ask again if they meant to agree.
- **"would take this session past its spending cap".** Restart the server with a higher `--max-spend`.
- **"this client cannot ask you".** The price is above `--confirm-above` and the client cannot show the question. Raise `--confirm-above` to at least the price, or use a client that supports elicitation.
- **`INSUFFICIENT_BALANCE`.** The wallet needs a top-up in the FinSour console. This server cannot add funds.
- **`RATE_LIMITED`.** Wait the time the message gives and try again.
- **"That file was not found inside the files folder".** The path is wrong, or it points outside the files folder. Both get the same answer on purpose.
- **A field reads `[redacted]`.** That is redaction working. It cannot be turned off.

## Privacy and logs

- **Stdout is the protocol.** Everything the server says about itself goes to stderr, never to stdout.
- **What is logged:** start-up refusals, warnings, and the class and code of an unexpected error. Not the message of an error, because a parser's message can quote the text it choked on.
- **What is never logged:** the API key, the input of a call, and the data that came back. The key is also never in a tool result or an error.
- **Where stderr goes** is up to your client, and many save it to a file. Treat that file as you would any log.
- **What the assistant's host sees:** your conversation, the inputs it sends to a tool, and the redacted results. Redaction is why a name or an address in a result is never among them. See [Redaction is always on](#redaction-is-always-on).

## Checking that models pick the right tool

`eval/` holds a small tool-selection check: natural requests ("Who is the registered owner of vehicle MH12AB1234?") and the tool each should lead to.

- `npm run eval` runs offline and free. It builds the real server with a fake client, lists its tools, and checks that every task names a tool that exists and that the expected arguments satisfy the tool's input schema. It needs the server built first (`npm run build`).
- `node eval/run.mjs --live --yes` asks real models to choose a tool for each task and scores them. It costs money, so it refuses to start without `--yes` and prints the number of requests first. It authenticates with the `ANTHROPIC_API_KEY` environment variable or an `ant auth login` profile, never with a flag. It never calls FinSour: the chosen tool call is only scored, never run.
