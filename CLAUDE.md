# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

The complete, publicly auditable deployed configuration of https://interpartes.lo.fi: a standalone Element Call (MatrixRTC) site with federation off, plus an end-to-end encrypted chat relay and browser-side privacy hardening. There is no build step, no package manager and no test suite. Every file in `chat/public/` is served exactly as committed, and `verify/verify.mjs` lets anyone prove the live site matches this repo. `README.md` is the public technical documentation and `chat/public/privacy.html` is the plain-language version. Both are user-facing: when behaviour changes, update them in the same commit (past commits do this consistently).

## Commands

```sh
node verify/verify.mjs [https://interpartes.lo.fi]   # check the live site against this repo (Node 18+, no deps)
node --check chat/public/<file>.js                  # syntax check; the only "build" there is
node chat/update-iplists.mjs                        # regenerate chat/public/iplists.txt (VPN/Tor/datacenter ranges)
docker compose up -d <service>                      # on the server; see note on interpartes-chat below
```

- `chat/server.ts` runs on Deno 2 inside the `interpartes-chat` container (`deno check chat/server.ts` if Deno is installed; it isn't pinned locally).
- `config/janitor.py` runs inside the Synapse image (which provides `psycopg2` and `yaml`). `.ruff_cache` is gitignored, so ruff has been used for linting.
- The stack can't run locally as-is. It needs the external `caddy` network (caddy-docker-proxy routes by container labels), the server-only `.env` and `data/synapse/` secrets, and a manually installed TLS cert.
- `chat/server.ts` reads every static file into memory once at startup. After changing anything in `chat/public/`, restart `interpartes-chat`; the `:ro` bind mount alone won't pick it up.

## Deployment (AWS, São Paulo)

The site runs on one EC2 instance in `sa-east-1` (`i-0e668cc6a2f1cdf8d`, `t3.large`, Ubuntu 24.04) at Elastic IP `54.233.74.91`. The old Oracle host (157.151.29.39) is dead; don't try to reach it. Use the AWS MCP tools for AWS work, not the `aws` CLI. The `mine-craft` instance in the same region is unrelated: leave it alone.

```sh
ssh interpartes-aws                                   # alias in ~/.ssh/config (key ~/.ssh/interpartes-aws, user ubuntu)
git ls-files -z | rsync -a --from0 --files-from=- ./ interpartes-aws:/opt/interpartes/   # push tracked files
ssh interpartes-aws 'cd /opt/interpartes && docker compose up -d'   # Compose v5: `up` has no -q flag
```

- **Server layout:** the repo is in `/opt/interpartes`, next to the server-only `.env` and `data/synapse/`. The secrets there were generated fresh on the server and exist nowhere else; never copy them off. `data/synapse` is owned by uid 991, and `secrets/registration_shared_secret` must stay world-readable for the janitor's read-only mount.
- **Caddy** isn't in this repo. It's a caddy-docker-proxy stack in `/opt/caddy/compose.yaml` (ports 80/443 tcp and 443/udp, `caddy` network, data dir `/opt/caddy/data`). Docker's default log driver is `none`.
- **Firewall:** security group `interpartes` (`sg-0f04660b05a8d9d8e`) opens 80, 443 tcp+udp, 7881/tcp and 7882/udp to everyone, and SSH only to the admin IP. If SSH times out, the admin IP has probably changed; update the rule.
- **TLS:** a manual cert (expires 2027-01-13). `SSL/` locally is gitignored; `SSL/interpartes_lo_fi.pem` is the full chain and `.key` the key. On the server they live in `/opt/caddy/data/certs/interpartes.lo.fi/{fullchain,privkey}.pem`. After replacing them, run `docker restart caddy`.
- **DNS:** the zone is at DNSimple. Use the `dnsimple` CLI: `dnsimple records list lo.fi --name interpartes`. The `A` record is id `86918470` with TTL 300. It points at the Elastic IP; if that changes, update the record.
- **Global Accelerator** `interpartes-calls` (accelerator id `6cc049d6-16da-4f9d-b42c-d57dc25afba8`; find its ARN with `ListAccelerators`; control-plane API region `us-west-2`) carries call media only: listeners UDP 7882 and TCP 7881 → the instance as an EC2 endpoint (client IP preserved, TCP health check on 7881). Static IPs `75.2.78.132` and `99.83.249.152`; `node_ip` in `config/livekit.yaml` is the first. If the instance is replaced, update both endpoint groups to the new instance id; `node_ip` stays. Measurements before setup showed roughly no latency gain from Paraíba (the AWS edge is Fortaleza, ~45 ms of backbone to São Paulo). It's kept for route stability; to drop it, set `node_ip` back to the Elastic IP, restart `interpartes-livekit`, then delete the accelerator (costs ~$18/month + per-GB).
- **Checking a new IP before DNS has propagated:** test routes with `curl --resolve interpartes.lo.fi:443:<ip>`. For `verify.mjs`, preload a module that overrides `dns.lookup` for the domain (`node --import <pin.mjs> verify/verify.mjs`).

## Architecture

Routing is done by Caddy labels in `compose.yaml`: `/` goes to Element Call (nginx), `/_matrix` etc. to Synapse, `/livekit/sfu` to LiveKit, `/livekit/jwt` to lk-jwt-service, and `/chat*` to the Deno relay (prefix stripped). Postgres is on a tmpfs, so a restart wipes all accounts and rooms. The janitor polls every 10 s and purges ended call rooms, then erases their guest users with a SQL sweep over every table that references them.

### Browser code (`chat/public/`): plain modern JS, no modules, no bundler

Files talk to each other through frozen globals and `CustomEvent`s on `window`:

| File | Global | Role |
|---|---|---|
| `i18n.js` | `IPI18N` `{lang, t, apply}` | All interpartes strings in en/pt/es/fr/de/it; `data-i18n`, `data-i18n-title`, `data-i18n-placeholder` on static HTML |
| `netcheck.js` | `IPNC` | Encrypted IP echo (`POST /chat/netcheck`), list lookup, WebRTC leak and page-integrity checks; findings are short codes only |
| `kx.js` | `IPKX.session(opts)` | Forward-secret ECDH group key exchange over the relay; shared by calls (`scope: "call"`) and chats (`scope: "chat"`) |
| `guard.js` | `IPCallRisks` | Runs **first** on Element Call pages, before the app does (see below) |
| `inject.js` | — | DOM additions to Element Call: home page layout, Chat/Amnesia buttons, in-call chat side panel (iframe to `/chat`), safety-code badge, connection warnings |
| `app.js` | — | The `/chat` page itself |

Load order:
- **Element Call** (`config/index.html`): `guard.js` is a synchronous classic script right after `<meta charset>`. It strips dangerous link params (`enableE2EE`, `homeserver`, `posthog*`, `sentry*`, `rageshakeSubmitUrl`), swaps `window.localStorage` for `sessionStorage`, hides `indexedDB`, and wraps `window.Worker`. Then it injects `i18n.js`, `netcheck.js` and `kx.js` and fires `ip-i18n-loaded` / `ip-netcheck-loaded`. `inject.js` is `defer`red and waits for `IPI18N`. Other events: `ip-call-risks`, `ip-call-keyed`.
- **`/chat`**: plain script tags `i18n.js`, `netcheck.js`, `kx.js`, `app.js`. In-call, `app.js` runs in an iframe and talks to `inject.js` via `postMessage({interpartesChat: ...}, location.origin)`.

Call media encryption: the `Worker` wrapper in `guard.js` spots LiveKit's E2EE worker (`init` with `keyProviderOptions.sharedKey`), drops Element Call's own `setKey`/`ratchetRequest`, and posts keys from the `kx.js` call session instead. This depends on LiveKit's internal worker message shapes. If they change, calls fail closed (no key, no media) rather than going unencrypted.

### Relay protocol (`chat/server.ts`)

The relay is blind: it only sees a 64-hex room tag and base64 ciphertext. It stores nothing and logs nothing. Client sends `{join: tag, closable?: bool}` first (10 s timeout), then base64 frames or the literal `{"t":"close"}`. Server sends `ready`, `j` (join), `l` (leave), `m` (message), `x` (closed by), `slow`. Close codes: 4001 bad frame, 4003 full, 4004 closed. Only rooms created with `closable: true` (chat-only rooms) can be closed for everyone; call key exchanges never are. Origin must match the host for both `/ws` and `/netcheck`.

## Invariants that are easy to break

- **Adding or renaming a file in `chat/public/`** means updating the file list in `chat/server.ts` (`files`), and the list in `verify/verify.mjs` (section 3).
- **`config/index.html` is the Element Call release `index.html` plus exactly the two strings in `ADDED` in `verify/verify.mjs`.** Change one, change the other in lockstep, or verification fails. For Element Call version bumps, follow README → "Updating Element Call" (re-add the tags, update the two `sha256-` inline-script hashes in `config/security-headers.conf`).
- **CSP lives in two places**: `config/security-headers.conf` (Element Call) and `SECURITY_HEADERS` in `chat/server.ts` (`/chat`). `verify.mjs` regex-parses both from source, so keep their shape: one quoted `add_header Content-Security-Policy "..."` line, and concatenated string literals in the TS. `connect-src` must stay same-origin only. `/chat` has `script-src 'self'` and `style-src 'self'`: no inline `<script>`, `<style>` or `style="..."` (setting `el.style.*` from JS is fine). Element Call pages allow inline styles, which is how `inject.js` adds its `<style>` blocks.
- **Key-derivation labels are wire format.** `interpartes-kx-v1|<scope>|<roomId>` (kx.js) and `interpartes-chat-v1|<room>` + `safety-code` (safety code, computed in **both** `app.js` and `inject.js`, which must agree so a call and its side chat show the same digits). Amnesia rooms use room id `amnesia` (`cryptoRoomId` in app.js). Changing any of these silently splits users on old and new clients into different rooms.
- **`inject.js` is coupled to Element Call's DOM**: `data-testid`s (`incall_leave`, `incall_screenshare`, `home_go`, `home_callName`, `home_displayName`), `[class*=_callList_]`, and a Compound icon path prefix used to hide the tile-menu "Profile" item. The guest-only CSS in `config/index.html` also matches `usermenu_login` and `/login` / `/register` links. It re-runs `sync()`/`showSafety()` on every DOM mutation, so those must stay idempotent and cheap.
- **Privacy is the product.** Never add server-side logging or persistence, browser storage beyond the tab, third-party origins, or anything that sends room names, nicknames or addresses to the server. New UI strings go into all six languages in `i18n.js` (English is the fallback).
- **Domain and IP are hard-coded** outside `compose.yaml`: `config/homeserver.yaml`, `config/element-call.json`, `wss://interpartes.lo.fi` in the CSP, and `node_ip` in `config/livekit.yaml` (currently the Global Accelerator IP `75.2.78.132`). `DOMAIN` in `.env` only feeds the compose labels and env.

## Commit style

Short summaries prefixed by area, with changes separated by semicolons, e.g. `Chat: Amnesia rooms, close for all, ANONYMOUS CHAT watermark; hide Profile in video tile menu`.
