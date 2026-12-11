# Changelog

All notable changes to `@finsour/mcp` are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Until 1.0, a minor version may change a tool's name or input.

## [1.0.0] - 2026-12-11

The first stable release. Brought up to the current public API (spec `development` 304701b8, API version `2026-11-01`; SDK 81 APIs).

### Added

- Tools for the new lookups: `vehicle_rc_advance`; `identity_driving_licence_advance`, `identity_pan_advance`, `identity_pan_profile`, `identity_voter_id`, `identity_digital_age`; `business_gstin_lite`, `business_gstin_advance`, `business_gstin_by_pan`, `business_udyam_advance`, `business_fssai`; `banking_ifsc`. The consent-bound ones go through the consent guard like the others.
- Document tools for 19 of the 22 readers (was 3). Offered only with `--files-root`, as before.
- Redaction for the new answers (gender, contact blocks, signatories, account holders, pincodes) and, for documents, an allowlist: a field of a document is withheld unless it is a masked number or is named as not being about a person.

### Changed

- Document results are the lean job result (`status`, `documentType`, `confidence`, `fields`, `fieldsToReview`); `needs_review` is reported with the fields to check. `finsour_get_job` returns that result, redacted.
- The default API host is `https://gateway.finsour.io`.

### Removed

- `vehicle_rc_by_chassis` and `vehicle_rc_by_engine` (gone from the API).

### Release

- Licence: Apache-2.0 (`LICENSE`). The package is public on npm as `@finsour/mcp`, and `@finsour/sdk` is a normal registry dependency (`^1.0.0`), not a `file:` link.
- The registry entry (`server.json`) lists the npm package only. The hosted staging endpoint is no longer listed: staging is not for a stable release, and a production endpoint is listed when there is one.
- The client configurations in `configs/` start the server with `npx -y @finsour/mcp`.
- The npm publish uses trusted publishing without `--provenance` (npm adds the provenance record itself when the repository is public).

### Not offered (new decisions M8 and M9)

- `vehicle_owner_mobile` and `vehicle_rc_by_mobile` (not in the public documentation), DigiLocker consent links, the email code pair, Aadhaar eSign, image-input APIs, three document readers whose useful output would be withheld, and all nine composites.

## [0.1.0-beta.0] - not published

The first beta. It was never published; its notes are kept for the record.

### Added

- **A stdio MCP server** over the FinSour verification API, built on `@finsour/sdk`. At start it asks FinSour which APIs the key's organisation can call and offers one tool for each (vehicle, identity, business, logistics, banking and document families), plus five meta tools: `finsour_list_apis`, `finsour_get_balance`, `finsour_get_job`, `finsour_get_request` and `finsour_retry_request`.
- **A guard chain** that every API call passes through, in a fixed order, each with a refusal test that fails by name if the guard is removed:
  - _production_: a `fs_live_` key is refused at start unless `--allow-production` is given.
  - _penny drop_: the one API that deposits money is hidden and refused unless `--enable penny-drop` is given.
  - _files_: the document tools exist only with `--files-root`, and read only inside that folder (links resolved, a missing file and an outside file answer alike).
  - _consent_: the model never supplies consent. The person is asked through MCP elicitation for each consent-bound call; without elicitation those tools are hidden unless the operator starts the server with `--operator-attests-consent`.
  - _spend_: in production, a session spend cap (`--max-spend`, default ₹100) and a price confirmation (`--confirm-above`, default ₹10).
  - _redaction_: names, dates of birth, addresses, photos, mobile numbers, emails and OCR full text are replaced by `[redacted]` before the model sees a result. There is no switch to turn it off.
- **Uncertain outcomes handled safely.** `finsour_retry_request` re-sends a recent call's exact body under its original idempotency key, the only follow-up to `OUTCOME_UNCERTAIN`.
- **Dynamic mode** (`--dynamic`): a small fixed set of tools (list, describe, call) for clients that cope badly with many tools.
- **Three prompts**: `verify_vehicle`, `check_business` and `read_pan_card`.
- **A tool-selection eval** (`npm run eval`): offline and free by default, and a live mode that asks real models to choose a tool for each natural request.
- **Remote mode** (`finsour-mcp --http`): one process serving many MCP sessions over Streamable HTTP at `/mcp`, with `/healthz` and `/readyz`. Each session brings its own key (`Authorization: Bearer` or `X-Api-Key`) and gets its own server, so one customer's key, spend and recent calls never meet another's. Settings come from `FINSOUR_MCP_*` environment variables, with an origin allow-list, a session cap and idle timeout, a cap on the sessions one key may hold (`FINSOUR_MCP_MAX_SESSIONS_PER_KEY`, default 20, `429` beyond it), a body-size limit, a per-key rate limit, a short memory of keys the FinSour API has rejected so a revoked or invented key costs one lookup and not one per request (`FINSOUR_MCP_REJECTED_KEY_SECONDS`, default 300, `0` turns it off), and a graceful shutdown. Remote sessions never read files and never accept the operator consent flag.
- **A container image** (`Dockerfile`): multi-stage, non-root, read-only-root friendly, with a health check, running remote mode by default.
- **A staging deployment** (`deploy/`): a compose file, the settings example, the host Caddy site and a runbook for `https://mcp.staging.finsour.io/mcp` in `ap-south-1`.
- **A Claude Desktop extension** (`manifest.json`, `npm run pack:mcpb`): the API key is a secret setting; a documents folder, API families and a production switch (off) are optional.
- **A listing for the MCP Registry** (`server.json`): the npm package (stdio) and the remote endpoint (marked as staging).
- **Release tooling** (`scripts/`): `release:prepare` to switch the SDK dependency from the link to the published version, `release:check` to check that the six files naming a version agree and to refuse a private, unlicensed or `file:`-linked package (as the SDK's check does), and CI and release workflows in `.github/workflows/`.
- **Configuration examples** for Claude Desktop, Claude Code, VS Code and Cursor (`configs/`).

### Security

- The API key is read from `FINSOUR_API_KEY` only, never from a flag, and is never logged or placed in a tool result. In remote mode the key header is never logged and sessions are keyed by a SHA-256 of the key.
- See `SECURITY.md` for what is and is not logged, and how to report a vulnerability.

[Unreleased]: https://github.com/finsour/finsour-mcp/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/finsour/finsour-mcp/releases/tag/v1.0.0
[0.1.0-beta.0]: https://github.com/finsour/finsour-mcp/releases/tag/v0.1.0-beta.0
