# Releasing `@finsour/mcp`

Nothing is published without the owner's yes. This is the whole path from "the code is done" to "a person can install it", written so it can be followed cold.

A release is **four artifacts and one deployment**, each with its own check:

| Artifact          | Where it goes                         | Made by                                  |
| ----------------- | ------------------------------------- | ---------------------------------------- |
| npm package       | `@finsour/mcp` on npmjs.com           | `release.yml`, job `npm`                 |
| Container image   | `ghcr.io/finsour/finsour-mcp`         | `release.yml`, job `docker`              |
| Desktop extension | the GitHub release, as a `.mcpb` file | `release.yml`, job `mcpb`                |
| Registry entry    | the official MCP Registry             | by hand, `mcp-publisher` (step 9)        |
| Hosted endpoint   | `https://mcp.staging.finsour.io/mcp`  | the owner, `deploy/RUNBOOK.md` (step 10) |

Everything that runs a server for customers runs in `ap-south-1`. GHCR only distributes the image; the container that serves customers is built and run on the staging host.

## What is still a placeholder

Each value below is a guess that the owner confirms or replaces before the first real release. All of them are plain text in the files named.

- **The GitHub organisation and repository,** `finsour/finsour-mcp` (and `finsour/finsour-sdk`): `package.json` (`repository`, `homepage`, `bugs`), `server.json`, `manifest.json`, `CHANGELOG.md`, `Dockerfile` labels, both workflows.
- **The security contact,** `security@finsour.io`, and the promise to acknowledge within three working days: `SECURITY.md`.
- **The registry namespace,** `io.finsour/finsour-mcp`: `package.json` (`mcpName`) and `server.json` (`name`) must always be identical. Using `io.finsour` means proving control of `finsour.io` (step "The registry" below); the fallback is `io.github.finsour/finsour-mcp`, proved by a GitHub login.
- **The licence.** Apache-2.0, in `LICENSE` (copyright 2026 FinSour), `package.json` `license` and `manifest.json` `license`. The owner may still change it: those three places, and nothing else, name it.
- **The extension's icon and privacy policy URL,** both optional for a manual install and expected for a directory listing: `manifest.json` (`icon`, `privacy_policies`).
- **The hosted URL.** `server.json` lists no `remotes` for 1.0.0 (the staging endpoint `mcp.staging.finsour.io` is not for a stable release). Add a production endpoint there when there is one.

## One-time setup

**npm.**

- Create the `@finsour` organisation on npmjs.com if it does not exist.
- Trusted publishing, so no npm token is ever stored: on npmjs.com, open the package `@finsour/mcp`, then Settings, then Trusted Publisher, then GitHub Actions. Organisation `finsour`, repository `finsour-mcp`, workflow filename `release.yml`, no environment. npm may refuse to configure a publisher for a package that does not exist yet. If it does, publish the first version by hand from the owner's machine, with two-factor authentication (`npm publish --access public`, after step 3 below; add `--tag beta` for a prerelease), then configure the publisher. Every later release goes through the workflow.
- `release.yml` installs npm 11.5.1, the first version that supports trusted publishing, because Node 22.17 ships an older one.

**GitHub.**

- Protect tags `v*` (Settings, Rules) so only the owner can create one. The release workflow runs on a pushed tag and holds `id-token: write` and `packages: write`.
- Allow Actions to publish packages for the organisation. The first push creates the GHCR package as private; set its visibility once the licence is decided.
- Pin the actions in both workflows by commit SHA. They are pinned by major version today, and each file says so.

**The registry.** The registry verifies who owns the namespace in `name`, not who owns the remote URL.

- For `io.finsour`: generate an Ed25519 key pair, publish the public key as a TXT record on `finsour.io` as the registry's authentication guide describes, and keep the private key in the password manager. Then `mcp-publisher login dns --domain finsour.io --private-key <key>` from the owner's machine. The exact record format is the registry's to say and changes; read it at <https://github.com/modelcontextprotocol/registry> (the authentication guide) on the day, because it could not be fetched while this was written.
- For `io.github.finsour`: `mcp-publisher login github`, as a member of the `finsour` organisation.
- Whichever is chosen, `mcpName` in `package.json` and `name` in `server.json` are changed together.

## Where the version lives

One version, six places. `npm run release:check` fails if any disagrees. It also refuses while `package.json` is private, while there is no `LICENSE` file or no `license` field, and while `@finsour/sdk` is a `file:` link, exactly as the SDK's own check does, and the release workflow runs it first.

- `package.json`, `version`.
- `src/contract.ts`, `SERVER_VERSION`. This is the version the server tells every client at connect time. It is source code, so change it with the other five, in the release commit.
- `server.json`, `version`, and again in `packages[0].version`.
- `manifest.json`, `version`.
- `CHANGELOG.md`, a `## [<version>]` heading with its date.

A prerelease (`0.1.0-beta.0`) goes to npm under the dist-tag of its prerelease name (`beta`), never `latest`, and to GHCR without the `latest` tag. npm 11 refuses to publish a prerelease without a tag.

## The release, in order

1. **Publish `@finsour/sdk` first.** This package depends on it as a normal registry dependency, `"@finsour/sdk": "^1.0.0"`. Nothing below works until `npm view @finsour/sdk@1.0.0` answers.
2. **Refresh the lockfile.** The lockfile entry for `@finsour/sdk` must point at the registry (`resolved` `https://registry.npmjs.org/@finsour/sdk/-/sdk-1.0.0.tgz`, with its `integrity`). In this folder, once the SDK is published: `npm install --package-lock-only`, `npm ci`, `npm run verify`. Run these from inside the `finsour-mcp` folder and nowhere else: a bare install from the wrong directory once added the platform repository as a dependency here. (For local development `node_modules/@finsour/sdk` may be a link to `../finsour-sdk`; that never reaches the tarball.)
3. **Bump and write the changelog.** Change the version in the six places above and set the changelog date.
4. **Licence.** `LICENSE` and the `license` fields are in place (Apache-2.0); `"private": true` is gone.
5. **Check.** `npm run release:check -- --tag v<version>` must print `release-check: ok`. (The release workflow passes `--publish` as well; the flag is accepted and does nothing.)
6. **Rehearse.** On GitHub, Actions, release, Run workflow, with `dry_run` ticked. It verifies, packs the npm tarball (`npm pack --dry-run`), builds both image architectures without pushing, and packs the extension, printing its checksum in the job summary. Fix whatever it reports.
7. **Tag.** Commit, then `git tag -s v<version>` and `git push origin v<version>`. The tag must be exactly `v` and the `package.json` version.
8. **Watch the workflow.** `verify`, then `npm`, then `docker` and `mcpb`. The npm package is published through trusted publishing (npm adds the provenance record when the repository is public); the image is pushed as `ghcr.io/finsour/finsour-mcp:<version>`; the `.mcpb` bundle is attached to the GitHub release.
9. **The registry.** After npm serves the version, from this folder: `mcp-publisher validate`, then `mcp-publisher login dns --domain finsour.io --private-key <key>` (or the GitHub login), then `mcp-publisher publish`. Check it with `curl "https://registry.modelcontextprotocol.io/v0.1/servers?search=io.finsour/finsour-mcp"`. The registry checks the npm package's `mcpName` against the entry, so this cannot run before step 8 finishes.
10. **The hosted endpoint.** Deploy the same tag to the staging host with `deploy/RUNBOOK.md`.
11. **Install it as a stranger would.** In an empty folder, `npx -y @finsour/mcp@<version> --help`. Install the `.mcpb` file in Claude Desktop. Connect a client to the hosted endpoint with a sandbox key.

## By hand, when the workflow is not an option

- **npm:** `npm ci`, `npm run build`, `npm publish --access public` (add `--tag beta` for a prerelease; `--provenance` only from a supported CI).
- **The image,** from this folder (the context is this folder alone):

  ```bash
  docker buildx build --pull --platform linux/amd64,linux/arm64 \
    --build-arg VERSION=<version> -t ghcr.io/finsour/finsour-mcp:<version> --push .
  ```

  Log in first with `docker login ghcr.io -u <user>`; the token is typed at the prompt, never on the command line. For a single local image, `npm run docker:build`.

- **The extension:** `npm run build`, then `npm run pack:mcpb`. It stages the manifest, the launcher, `dist/` and the production dependencies in `release/stage`, packs them to `release/finsour-mcp-<version>.mcpb` and prints the file's SHA-256. It refuses while the SDK dependency is still a `file:` link.

## The formats, and what could not be checked

- **`server.json`** follows the registry's schema, `https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json`, as it stood on 13 October 2026. It lists the npm package (stdio, `FINSOUR_API_KEY` as a secret environment variable) and the remote endpoint (`streamable-http`, an `Authorization: Bearer {finsour_api_key}` header built from a secret variable). The staging marking is in `_meta`, because a remote has no description field. The registry's rules in force: `description` is at most 100 characters, `name` is `namespace/name`, an npm entry's `version` is exact (never a range, never `latest`), and a remote URL can belong to only one server name. **Run `mcp-publisher validate` before every publish:** the schema changes, and this file was written without the publisher CLI to hand.
- **`manifest.json`** is MCPB `manifest_version` `0.3` (the format formerly called DXT), as the specification at <https://github.com/anthropics/mcpb> stood on 13 October 2026. Tools and prompts are not listed (`tools_generated` and `prompts_generated` are `true`) because the tool list depends on the key's organisation. Validate the staged copy, where the launcher it names exists: `node scripts/pack-mcpb.mjs --stage-only`, then `npx @anthropic-ai/mcpb@2.1.2 validate release/stage`.
- **Why the extension runs `launch.mjs` and not `dist/cli.js`.** The server takes options as flags, and an extension fills arguments only with values the user typed: a flag with no value (`--allow-production`) cannot be made optional, and the specification does not say what an optional setting the user left empty becomes. So the manifest passes the three optional settings as environment variables and `scripts/mcpb-launch.mjs` (bundled as `launch.mjs`) turns each one that is really set into a flag. The API key goes straight to `FINSOUR_API_KEY`. If a later MCPB version defines conditional arguments, the launcher can go.

## The container

- The base image is pinned by version in the `Dockerfile` (`node:22.17-alpine`). **Pin it by digest for a release** (the header says how) so a rebuild cannot change under the tag.
- Build a release with `--pull` and `--no-cache` (the workflow pulls): the `apk upgrade` layer is meant to take the day's security fixes, and a cached layer would keep an old library.
- The build context is this folder alone: `@finsour/sdk` is installed from the registry during the build, so the lockfile must already point at it.

## Taking a release back

- **npm:** `npm deprecate @finsour/mcp@<version> "<reason>"`. Unpublishing is possible only for a short window and only under npm's rules; deprecate and publish the fix.
- **The registry:** publish the next version. An old entry is not edited in place.
- **The image:** retag `<version>` to the previous good digest; the staging host rolls back by tag (`deploy/RUNBOOK.md`, Part 8).
- **The extension:** delete the asset from the GitHub release.
