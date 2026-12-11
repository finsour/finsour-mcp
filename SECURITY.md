# Security policy

`@finsour/mcp` puts a language model in front of an API that handles other people's identity details and your money. The rules that make that safe are enforced by the server in code, not by asking the model to behave. A way around one of them is the most valuable kind of report.

## Reporting a vulnerability

Email **security@finsour.io**. Do not open a public issue for a vulnerability.

Include the version (`finsour-mcp --help` or `package.json`), how you start the server (stdio, or remote mode), the steps to reproduce, and what an attacker gains. **Do not put a real API key, a real person's details or a production result in a report.** Use a sandbox key (`fs_test_...`) and FinSour's published sandbox test values, which are enough to show every issue below.

We acknowledge a report within three working days and tell you what we will do about it. Please give us a reasonable time to fix a problem before you publish it.

## Supported versions

This is a beta. Only the latest `0.1.x` release receives fixes.

## What is in scope

The guards, and anything that lets a model, or text a model reads, do what only the person at the keyboard or the operator may decide:

- **Consent.** A call that uses another person's details going out without the person being asked, or consent being written by the model (the tools have no consent field, and a call that tries to smuggle one in is refused).
- **Production and money.** A `fs_live_` key starting without `--allow-production` (or, in remote mode, without `FINSOUR_MCP_ALLOW_PRODUCTION`); a production call going past the session spend cap or the price confirmation; the cap being raised by a client.
- **Penny drop.** The API that deposits money being reachable without being switched on, by any route, `finsour_call_api` included.
- **Files.** A document tool reading a file outside `--files-root`, by a path, a link or a race. (Remote mode has no files root and reads no files at all.)
- **Redaction.** A name, date of birth, address, photo, signature, mobile number, email address or OCR full text reaching the model in a result.
- **Keys.** The API key appearing in a log, an error, a tool result or a prompt, or being accepted as a command-line flag.
- **Remote mode.** One session reaching another's key, spend or recent calls; a session id being usable without the key that created it; the origin check, the session cap, the body limit or the per-key rate limit being bypassed; the key being logged.

Out of scope here: a vulnerability in the FinSour API itself (report it to the same address and we will route it), and in a dependency (report it to that project; we will update).

## What the server never logs

Everything the server says about itself goes to **stderr**, never to stdout (stdout is the protocol). What it writes:

- start-up refusals, warnings, and the **class and code** of an unexpected error.
- in remote mode, one JSON line per event: the event name, a status, a short reason, a session id, and a `keyRef`, which is the first 12 characters of the key's SHA-256. A `keyRef` says "the same key as before" and cannot be used as a key. A string that looks like a key is replaced before any line is written, as a last line of defence.

What it never writes:

- **the API key**, in any mode. In stdio mode it is read from `FINSOUR_API_KEY` and nowhere else. In remote mode it arrives in a request header (`Authorization: Bearer` or `X-Api-Key`), is held in memory for that session, and is never logged; sessions are keyed by a SHA-256 of the key, not by the key.
- **the input of a call** (a PAN, a GSTIN, an account number you asked about) and **the data that came back**.
- **an error's message**, because a parser's message can quote the text it choked on.

The proxy in front of the hosted server deletes `Authorization`, `X-Api-Key` and `Cookie` from its access log (`deploy/Caddyfile.snippet`). Where stderr ends up is your client's or your host's choice, and many save it to a file: treat that file as you would any log.

## Keys

- **Start with a sandbox key.** A `fs_test_` key spends test credit and only answers for FinSour's published test values.
- **The key is never a flag.** A flag lands in shell history and in process listings, so `--api-key` and its cousins are refused outright.
- **Keep a production key out of shared files.** Do not put a `fs_live_` key in a file that is committed, shared or synced to a repository, such as a project's `.mcp.json` or `.cursor/mcp.json`. Put it in your own environment or a private, user-level client configuration, start with a low `--max-spend`, and add `--allow-production` deliberately.
- **Rotate a key you think leaked.** Revoke it in the FinSour console; calls made with it, from a hosted session or from your machine, are then refused.
- **The hosted server has no key of its own.** Every session brings its own, so there is no shared secret on the host to steal.

## Data residency and redaction

The platform's rule is that verification data stays in India. The hosted server runs in `ap-south-1` and nowhere else. But a result is sent to the AI assistant that asked for it, and that assistant's host may be outside India. So:

- **Redaction is always on.** Names, dates of birth, addresses, photos, signatures, mobile numbers, email addresses, relatives' names and the full text of a scanned document are removed before a result reaches the model, and shown as `[redacted]` so the model knows a value exists and does not go looking for it another way.
- **It is chosen by field name, and wide on purpose.** A field added to an API later is withheld until someone decides it is safe.
- **There is no switch to turn it off in v1.** A full-data mode needs a legal check first.
- **It covers what comes back from FinSour.** What you type into the chat is already with the assistant's host.

## Remote mode, specifically

- **Authentication is a bearer API key**, which the customer already holds and can revoke in the console. OAuth 2.1 (the MCP authorization specification) is not offered in v1, because the platform has no customer OAuth server.
- **The origin check** refuses a request whose `Origin` header is present and not in the operator's list (403): the DNS-rebinding defence the MCP transport requires. The list is empty by default.
- **The operator's settings are a ceiling.** A client cannot raise the spend cap, switch on production, enable penny drop or widen the tool list.
- **TLS ends at the host's Caddy.** The server listens on the host's loopback address only, and nothing but the proxy reaches it.
- **Calls to the FinSour API come from the host's address.** A key with an IP allowlist in the console must allow that address for the hosted server to work.

## Known limits

- Calls made at the same moment can overshoot the spend cap by the calls in flight.
- Every limit in remote mode is per API key (requests a minute, sessions held, a memory of rejected keys). A caller who invents a new key for each request is not slowed by them; limiting by client address belongs at the reverse proxy, and is not in place on the staging endpoint (`deploy/RUNBOOK.md`, Part 4.6).
- Redaction is by field name: a harmless field may be withheld, and that is the safe direction to be wrong in.
- The hosted endpoint on `staging.finsour.io` is a staging service. Use it with sandbox keys only.
