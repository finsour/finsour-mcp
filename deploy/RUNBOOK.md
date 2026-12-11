# FinSour MCP server — deploying remote mode to the staging host

The sitting that puts `finsour-mcp --http` on the staging host as `https://mcp.staging.finsour.io/mcp`. It is **additive**: one new
container, one new Caddy site, one new DNS record. It stops nothing, migrates nothing and changes nothing in the platform's stack, its
database or its `.env`. Paste one block at a time, and paste each block's output back to the session that is guiding you — never a
password, never a key, never a token. The server holds no key of its own, so **no secret is typed anywhere in this sitting**; the one
key used (Part 7) is a sandbox key from the customer console, and it stays on the laptop.

Everything runs in `ap-south-1`: the host is `finsour-staging` (account `891447916678`), and nothing here starts the server anywhere
else. The hosted server sees verification results on their way to an AI assistant that may be outside India, which is why redaction is
always on and has no off switch (README, "The safety model"); the host's region does not change that, and it is the reason the
production switch below stays off.

The order is the part that matters:

1. Fetch the code and build the image while everything else runs (Parts 1–2). Nothing built changes a running container.
2. Start the container on the host's loopback and prove it from the host (Part 3).
3. Put the Caddy site in place, validated before it is reloaded (Part 4), then the DNS record (Part 5). **Caddy first, DNS second,** as
   the platform's own sittings do: Caddy gets the certificate by DNS-01 and needs no A record to do it, and a name that points at the
   host before its site exists answers with a certificate error.
4. Prove it from outside (Part 6), then connect a real client (Part 7).

**Status.** Written 13 October 2026 against `src/contract.ts` ("Remote (Streamable HTTP) mode", which freezes every variable, default,
route and rule used below), checked against `src/http/config.ts`, `auth.ts` and `server.ts` as they stood that day, and against the
platform's `deploy/README.md` and `infra/caddy/Caddyfile.staging`. **It has not run anywhere:** the first run of Part 3 is also the first
run of remote mode on a host. Every step says what correct looks like; where it says _stop and send the output_, stop.

## 0. Before the sitting

None of these is a command on the host.

1. **The tree.** `npm run verify` is green in `finsour-mcp` on the commit you will deploy, and the `@finsour/sdk` version it
   depends on is published on npm. Note the commit id: Part 10 records it.
2. **Disk.** The host has been tight before (6.1 GiB free at the Beta 0.5 sitting). The build needs about 1.5 GiB of layers, most of it
   freed again by the prune in Part 2. Part 2's first block prints the figure; **stop below 3 GiB free.**
3. **How the host reaches the two repositories.** `~/finsour-platform` was cloned somehow (a deploy key or a token you hold). Clone
   `finsour-mcp` the same way. This runbook never sees that credential, and neither may a pasted output: if a
   remote's URL carries a token, do not paste it.
4. **A sandbox key,** from the customer console (Keys page) of an organisation that can call a few APIs, for Part 7. Not a `fs_live_`
   key.
5. **The Route53 console** for the zone `staging.finsour.io`, for Part 5.
6. **Know what the hosted server sees of the platform:** it calls the gateway **from the host's Elastic IP** (`13.204.148.144`). A
   customer key restricted to certain addresses in the console (`AUTH_IP_NOT_ALLOWED`) will not work through the hosted server until
   that address is allowed on the key. Tell anyone who tries it.

## Unknowns to settle before the sitting

Each is something the repository cannot answer. None blocks Parts 1–2.

- **Whether remote mode, as built, behaves as the code reads.** The image's command is `node dist/cli.js --http`. If the build in Part 2
  succeeds but Part 3's container exits, `docker compose logs` has the reason; a refusal to start prints one and exits 78.
- **The order of the checks on `/mcp`,** which Part 6 relies on: the origin first (`403`), then the method, then whether the server is
  draining, then the key (`401` for none or a malformed one, `403` for a `fs_live_` key while production is off), then the per-key rate
  limit (`429`), and when a new session is opened, the per-key session limit (`FINSOUR_MCP_MAX_SESSIONS_PER_KEY`, `429`) and the
  remembered rejections (`FINSOUR_MCP_REJECTED_KEY_SECONDS`, `401`). It is read from `src/http/server.ts`; a different order in the code you deploy changes which status Part 6 sees first.
- **Whether the container can reach the gateway through the host's own public address.** From inside the host's VPC to its own Elastic
  IP should work. Part 3 proves it before Caddy is touched; if it fails, stop: the hosted server cannot work until it does.
- **Whether the host's Caddy accepts this site.** Part 4 answers it before anything is reloaded.
- **Whether the platform's next deploy removes the import line.** It will (Part 4 says why and what to re-run).

## 1. Session and code

**1.1 Session.** Through Session Manager (opens as `ssm-user`):

```bash
sudo su - ubuntu
```

```bash
mkdir -p ~/finsour-mcp-build
cd ~/finsour-mcp-build
unset PGPASSWORD PGPASSFILE
```

**1.2 The code.** The image installs `@finsour/sdk` from the npm registry, so only this repository is needed. Clone it once, the way `~/finsour-platform` was cloned:

```bash
ls -d finsour-mcp
```

If it is missing, clone it now (use the same remote form and credential as the platform checkout), then continue. When it exists:

```bash
export MCP_REF=origin/main
git -C finsour-mcp status --short
git -C finsour-mcp fetch --tags origin
git -C finsour-mcp checkout --detach "$MCP_REF"
git -C finsour-mcp log --oneline -1
```

Expect no `status --short` output (a clean tree) and one commit line. Use the release tag (for example `v1.0.0`) as `MCP_REF` for a
tagged release. Output from `status --short` means someone edited
the checkout on the host: stop and send it.

**1.3 Prove the pieces are in this checkout.** Each prints what its comment says; anything else, stop.

```bash
cd ~/finsour-mcp-build/finsour-mcp
test -f Dockerfile && echo 1
test -f Dockerfile.dockerignore && echo 1
test -f deploy/compose.yaml && echo 1
test -f deploy/Caddyfile.snippet && echo 1
test -f src/http/server.ts && echo 1
grep -c 'startHttpServer' src/contract.ts
git rev-parse --short=12 HEAD
```

Expect `1` five times, then a count (1 or more), then the commit id.

## 2. Build the image

**2.1 Disk first.**

```bash
df -h / | tail -1
docker system df
```

The `Avail` column of `df` must show **3 GiB or more**. Less: stop and send the output (`docker builder prune -f` frees build cache,
but not before it has been read).

**2.2 Build.** The Dockerfile is built from the repository folder, which is `compose.yaml`'s context. This is the long step, a few minutes
on the Arm host: three `npm ci` runs and two compiles.

```bash
cd ~/finsour-mcp-build/finsour-mcp
export GIT_SHA="$(git rev-parse --short=12 HEAD)"
docker compose -f deploy/compose.yaml build
```

It must end with the image tagged and no error. A failure in `npm ci` that mentions `@finsour/sdk` means that version is not on the registry (or the lockfile was not regenerated after it was published). A failure in `COPY` means `Dockerfile.dockerignore` left it
out or it is missing from the checkout: stop and send the output.

**2.3 The image is what it should be.**

```bash
docker image ls finsour-mcp
docker run --rm --entrypoint id finsour-mcp:1.0.0
docker run --rm --entrypoint sh finsour-mcp:1.0.0 -c 'ls /app/finsour-mcp /app/finsour-mcp/node_modules/.bin 2>&1 | head -20'
```

Expect one image row for the tag; `uid=1000(node) gid=1000(node)`; and the second listing to show `dist`, `node_modules` and
`package.json` and **no** `src`, `tsconfig.json` or compiler binaries (`tsc`, `tsup`). A tag other than `1.0.0` means the
version moved: use it in place of that string in this part, or `export FINSOUR_MCP_TAG=<tag>` and rebuild.

**2.4 Free the build cache.** Optional, and safe: it removes build layers, not images or volumes.

```bash
docker builder prune -f
df -h / | tail -1
```

## 3. Configure and start the container

**3.1 The settings.** No secret, no edit needed for staging: the example's defaults are the staging values.

```bash
cd ~/finsour-mcp-build/finsour-mcp
cp -n deploy/.env.example deploy/.env
chmod 600 deploy/.env
grep -cxF 'FINSOUR_BASE_URL=https://gateway.staging.finsour.io' deploy/.env
grep -cxF 'FINSOUR_MCP_ALLOW_PRODUCTION=false' deploy/.env
grep -cE '^(FINSOUR_API_KEY|FINSOUR_MCP_ENABLE|FINSOUR_MCP_ALLOWED_ORIGINS)=' deploy/.env
docker compose -f deploy/compose.yaml config -q && echo config-ok
```

Expect `1`, `1`, `0` and `config-ok`. A `0` on either of the first two is an `.env` that was edited, or an example that changed: send
the two lines (they hold no secret). A `1` or more on the third means a key, a feature switch or an origin was set: remove the line
unless the owner meant it (Part 9 says why they should not be there).

**3.2 Start.**

```bash
docker compose -f deploy/compose.yaml up -d
docker compose -f deploy/compose.yaml ps
```

Wait about 20 seconds (the image's health check starts after 10, then runs every 15), then:

```bash
docker compose -f deploy/compose.yaml ps
```

`STATUS` must read `Up … (healthy)`. `(health: starting)` after a minute, `Restarting` or `Exited` means the server did not start:
`docker compose -f deploy/compose.yaml logs --tail 40 finsour-mcp` has the reason (a setting it refused, with exit status 78). Send
that output; it holds no key. A healthy start logs one JSON line per event, the first of them the listening address:

```bash
docker compose -f deploy/compose.yaml logs --no-color --tail 5 finsour-mcp
```

Expect a line containing `"event":"listening"` and `"url":"http://localhost:8787/mcp"`.

**3.3 It answers on the host, and only on the host.**

```bash
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8787/healthz
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8787/readyz
sudo ss -ltn 'sport = :8787'
```

Expect `200`, `200` (the bodies are `{"status":"ok"}` and `{"status":"ready"}`), and one listener whose local address is
**`127.0.0.1:8787`**. A listener on `0.0.0.0:8787` or `*:8787` means the
port is published on every interface: stop, `docker compose -f deploy/compose.yaml down`, and send the output.

**3.4 The container can reach the FinSour API, from this host.** This is the unknown the introduction names: a call from inside the
host to its own public address.

```bash
docker compose -f deploy/compose.yaml exec finsour-mcp node -e "fetch(process.env.FINSOUR_BASE_URL+'/health').then((r)=>console.log('gateway',r.status),(e)=>console.log('FAILED',e.cause&&e.cause.code||e.message))"
```

Expect `gateway 200`. `FAILED ETIMEDOUT` or `ECONNREFUSED` means the host cannot reach its own Elastic IP from the container: stop and
send the output; nothing after this is worth doing until it answers.

## 4. The host's Caddy

The host runs one Caddy (the platform's, with the Route53 DNS-01 setup). This part adds one site to it by a file of its own and one
`import` line. **Nothing else in `/etc/caddy/Caddyfile` is touched.**

**4.1 Put the site in place.** The dated copy is the way back.

```bash
cd ~/finsour-mcp-build/finsour-mcp
sudo mkdir -p /etc/caddy/conf.d
[ -e /etc/caddy/Caddyfile.pre-mcp ] || sudo cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.pre-mcp
sudo cp deploy/Caddyfile.snippet /etc/caddy/conf.d/mcp.caddy
```

**4.2 The import line.** It goes at the **end** of the file, and it must be there once. The platform's runbooks `cp` their own
`Caddyfile.staging` over `/etc/caddy/Caddyfile`, which removes this line: **after any platform deploy that installs a new Caddyfile,
run this block again,** then 4.3 and 4.4. (The lasting fix is one line in the platform's `infra/caddy/Caddyfile.staging`, and that
file belongs to the platform lane.)

```bash
grep -qxF 'import /etc/caddy/conf.d/*.caddy' /etc/caddy/Caddyfile || printf '\nimport /etc/caddy/conf.d/*.caddy\n' | sudo tee -a /etc/caddy/Caddyfile > /dev/null
grep -cxF 'import /etc/caddy/conf.d/*.caddy' /etc/caddy/Caddyfile
```

Expect `1`.

**4.3 Validate before any reload.** This is the snippet's first parse by a Caddy binary.

```bash
sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
```

It must say `Valid configuration`. If it does not: **do not reload.** Put the file back and stop:

```bash
sudo rm -f /etc/caddy/conf.d/mcp.caddy
sudo cp /etc/caddy/Caddyfile.pre-mcp /etc/caddy/Caddyfile
```

Send the validate output. (`module not registered: dns.providers.route53` means the wrong `caddy` binary ran; send that too.)

**4.4 Reload and read the certificate.** A reload is graceful; the platform's seven names keep serving.

```bash
sudo systemctl reload caddy
sleep 20
sudo journalctl -u caddy --since '3 minutes ago' --no-pager | grep -i 'mcp.staging' | tail -20
```

Expect lines naming `mcp.staging.finsour.io` and a certificate obtained for it. DNS-01 can take a minute; run the last command again.
`error` lines for this name, or no certificate after five minutes, mean Route53 refused the challenge record: send the lines.

**4.5 The platform did not notice.** Run from the host:

```bash
curl -s -o /dev/null -w '%{http_code}\n' --resolve gateway.staging.finsour.io:443:127.0.0.1 https://gateway.staging.finsour.io/health
curl -s -o /dev/null -w '%{http_code}\n' --resolve app.staging.finsour.io:443:127.0.0.1 https://app.staging.finsour.io/
```

Expect `200` and `200`. Anything else: Part 8's way back first, then send the output.

**4.6 What the server cannot limit, and the proxy must: requests per client address.** Every limit in the server is keyed by the API
key: the per-minute budget (`FINSOUR_MCP_RATE_LIMIT_PER_MINUTE`), the sessions one key may hold open
(`FINSOUR_MCP_MAX_SESSIONS_PER_KEY`, `429` beyond it), and the memory of a key the FinSour API has already rejected
(`FINSOUR_MCP_REJECTED_KEY_SECONDS`, answered `401` without another lookup). An attacker who sends a different invented key on every
request meets none of them: each is a new key, each costs a shape check, and each key that is well-formed and new costs one lookup against
the FinSour API from this host's address. So a limit per client IP on `/mcp` belongs in front of the server, and **standard Caddy has no
rate-limit module,** so this snippet does not carry one. It is the owner's choice, and neither is in place after this sitting:

- **A Caddy build with a rate-limit plugin,** added the way the `route53` DNS plugin was (the platform's `Caddyfile.staging` header has the
  procedure and the `apt-mark hold` that keeps an upgrade from putting the plain binary back). A per-IP `rate_limit` block then goes in
  the `@served`-matched `handle` of `deploy/Caddyfile.snippet`. This changes the host's one Caddy binary for every name it serves, so it is
  a platform decision as much as an MCP one.
- **AWS WAF in front of the host,** with a rate-based rule on the `mcp.staging.finsour.io` host. That puts a load balancer or CloudFront
  distribution in the path of a host that today takes traffic straight to its Elastic IP, so it is also a change to the platform's
  network, in `ap-south-1`, and out of scope for this sitting.

Until one is chosen, the exposure is bounded but real: a flood of invented keys is capped by the host's own CPU and by whatever the FinSour API does
with that volume from the host's address, not by anything per attacker. Note it in the record (Part 10) and keep the staging endpoint to sandbox
use.

## 5. The DNS record

Route53 console → hosted zones → `staging.finsour.io` → create record:

| Field  | Value            |
| ------ | ---------------- |
| Name   | `mcp`            |
| Type   | `A`              |
| Value  | `13.204.148.144` |
| TTL    | `60`             |
| Policy | Simple           |

Then, from your own machine (not the host):

```bash
nslookup mcp.staging.finsour.io
```

Expect `13.204.148.144`. A cached negative answer can last a few minutes; the record's TTL is 60.

## 6. Prove it from outside

From the laptop, not the host. The first four are the server's own routes; the rest are the proxy's denials, which can only be Caddy's
because the server would answer something else.

```bash
H=mcp.staging.finsour.io
probe() { echo "$(curl -s -o /dev/null -w '%{http_code}' "https://$H$1") $1"; }
probe /healthz
probe /readyz
probe /
probe /metrics
probe /internal/v1/ops/canary-gate
probe /mcp
```

Expect, in order: `200 /healthz`, `200 /readyz`, `404 /`, `404 /metrics`, `404 /internal/v1/ops/canary-gate`, then `/mcp` with **no key**:
expect `401` (the server asks for a key and says how to send one). Any other `4xx` is worth reporting; a `200` or a `5xx` is a stop.

The security headers and the origin rule:

```bash
curl -sI "https://$H/healthz" | grep -i -E 'strict-transport-security|x-content-type-options'
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'Origin: https://evil.example' -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' --data '{}' "https://$H/mcp"
```

Expect both headers to print, then `403`: the origin is not in the empty allowed set, and the origin is the first check, before the key is
even read. A `401` here would mean the code you deployed checks the key first, which is also safe; what must never happen is a `200`.

## 7. Connect a client

On the laptop. The key goes through a file and an environment variable so it is never typed on a command line or left in shell history
(the same habit as `configs/claude-code.md`).

```bash
FINSOUR_API_KEY="$(cat ~/.config/finsour/test-key)"
export FINSOUR_API_KEY
claude mcp add --transport http finsour https://mcp.staging.finsour.io/mcp --header "Authorization: Bearer $FINSOUR_API_KEY"
```

The shell expands the variable, so Claude Code stores the header in its own settings file in your home folder; it is private to you,
and `claude mcp remove finsour` deletes it. **Do not add `--scope project`** to a command carrying a key: that writes `.mcp.json` into a
repository. A project-scoped entry may name the variable instead (Claude Code expands `${FINSOUR_API_KEY}` in a `.mcp.json` header),
which keeps the key out of the file.

Then, in Claude Code:

1. `/mcp` must show `finsour` connected.
2. Ask: _List the FinSour APIs I can use._ It should answer with the APIs the key's organisation can call, each with a price.
3. Ask for one lookup the sandbox knows, using a published sandbox test value for that API. The result comes back with names, dates of
   birth, addresses and mobile numbers shown as `[redacted]`.
4. Ask for a consent-bound lookup (for example a PAN check). A client that can ask questions asks you for consent and a purpose; one
   that cannot sees no such tool, because a hosted server never accepts the operator's consent flag.

From the host, after that, the logs must hold no key and no input:

```bash
cd ~/finsour-mcp-build/finsour-mcp
docker compose -f deploy/compose.yaml logs --no-color | grep -c -E 'fs_(test|live)_'
sudo journalctl -u caddy --since '30 minutes ago' --no-pager | grep -c -E 'fs_(test|live)_'
```

Expect `0` and `0`. Anything else is a defect in the server or the proxy's log filter: **rotate the key in the console, stop, and send the
line with the key replaced by `fs_REDACTED`.**

Optional: a production key must be refused at the door, spending nothing. Connect with a `fs_live_` key from a throwaway organisation;
the first request must be refused `403` before anything reaches the FinSour API (`FINSOUR_MCP_ALLOW_PRODUCTION` is `false`). Remove the entry afterwards.

## 8. The way back, and the next deploy

**An upgrade,** from a new commit or tag. Keep the running image as `previous` first:

```bash
cd ~/finsour-mcp-build/finsour-mcp
docker tag finsour-mcp:1.0.0 finsour-mcp:previous
git fetch --tags origin
# check out the new refs as in Part 1.2, set FINSOUR_MCP_TAG if the version changed, then:
export GIT_SHA="$(git rev-parse --short=12 HEAD)"
docker compose -f deploy/compose.yaml build
docker compose -f deploy/compose.yaml up -d
```

**Back to the previous image,** which is code alone:

```bash
FINSOUR_MCP_TAG=previous docker compose -f deploy/compose.yaml up -d --no-build
docker compose -f deploy/compose.yaml ps
```

**Switch the hosted server off,** leaving the platform exactly as it was. In this order:

```bash
cd ~/finsour-mcp-build/finsour-mcp
docker compose -f deploy/compose.yaml down
grep -vxF 'import /etc/caddy/conf.d/*.caddy' /etc/caddy/Caddyfile | sudo tee /etc/caddy/Caddyfile.nomcp > /dev/null
sudo rm -f /etc/caddy/conf.d/mcp.caddy
sudo caddy validate --config /etc/caddy/Caddyfile.nomcp --adapter caddyfile
```

If that says `Valid configuration`:

```bash
sudo cp /etc/caddy/Caddyfile.nomcp /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

Then delete the `mcp` A record in Route53 and re-run Part 4.5's two probes. (Restoring `/etc/caddy/Caddyfile.pre-mcp` instead would
also undo any platform Caddyfile change made since the sitting; prefer removing the one line.)

## 9. What not to enable on staging

Each of these is a setting in `deploy/.env`, and each is off.

- **`FINSOUR_MCP_ALLOW_PRODUCTION`.** Do not set it to `true` on staging. With it, a session using a `fs_live_` key reaches the
  PRODUCTION environment of the platform through a hosted AI path: real vendor calls on real people's data, with results travelling
  to an assistant that may be outside India. Staging is for sandbox keys. When the switch is ever turned on (a production deploy, by
  the owner), the per-session spend cap (`FINSOUR_MCP_MAX_SPEND_RUPEES`, ₹100) and the price confirmation
  (`FINSOUR_MCP_CONFIRM_ABOVE_RUPEES`, ₹10) apply and cannot be raised by a client.
- **`FINSOUR_MCP_ENABLE=penny-drop`.** It deposits ₹1 into a bank account that may belong to a stranger, and a deposit cannot be taken
  back. It is hidden and refused unless this is set.
- **`FINSOUR_MCP_ALLOWED_ORIGINS` with a wildcard,** or with an origin you do not control. The check is an exact match against an
  empty set; it is the DNS-rebinding defence the transport requires. Add an origin only for a browser client you operate.
- **A key of the server's own** (`FINSOUR_API_KEY` in the `.env` or the compose file). One shared identity for every caller would
  defeat per-session spend, the rate limit per key and the revocation the customer already has in the console.
- **A published port on any address but `127.0.0.1`,** or a security group rule for 8787. The host's Caddy is the only client.
- **`trusted_proxies`,** in the snippet or in the global options of the host's Caddy. The platform's gate forbids it for the same
  reason: with it, a caller could choose the address the services see.
- **`encode` in the Caddy site.** Compression buffers the event stream; tool progress stops arriving until the response ends.
- **The server anywhere but `ap-south-1`.** No other region, host or platform serves this endpoint.

## 10. Write it down

Tell the session guiding you, and it will be kept: the two commit ids (Part 1.2), the image id (`docker image ls finsour-mcp`), what
Part 3.4 and Part 6 printed (in particular the status of `/mcp` with no key), whether the platform's two probes in Part 4.5 stayed
`200`, and which per-IP limit, if any, Part 4.6 settled on. The platform's own register of the host is `deploy/staging-deployment-log.md` in the `finsour` repository; an entry there is a
commit in that repository, not in this one.
