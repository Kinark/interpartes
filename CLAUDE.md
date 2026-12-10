# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

The complete, publicly auditable deployed configuration of https://interpartes.lo.fi: a standalone Element Call (MatrixRTC) site with federation off, plus an end-to-end encrypted chat relay and browser-side privacy hardening. There is no build step, no package manager and no test suite. Every file in `chat/public/` is served exactly as committed, and `verify/verify.mjs` lets anyone prove the live site matches this repo. `README.md` is the public technical documentation and `chat/public/privacy.html` is the plain-language version. Both are user-facing: when behaviour changes, update them in the same commit (past commits do this consistently).

## Commands

```sh
node verify/verify.mjs [https://interpartes.lo.fi]   # check the live site against this repo (Node 18+, no deps)
node --check chat/public/<file>.js                  # syntax check; the only "build" there is
node chat/update-iplists.mjs                        # regenerate chat/public/iplists.txt (VPN/Tor/datacenter ranges)
docker compose up -d <service>                       # on the server, for compose/config changes; restart interpartes-chat for chat/public or server.ts changes
```

- `chat/server.ts` runs on Deno 2 inside the `interpartes-chat` container (`deno check chat/server.ts` if Deno is installed; it isn't pinned locally).
- `config/janitor.py` runs inside the Synapse image (which provides `psycopg2` and `yaml`). `.ruff_cache` is gitignored, so ruff has been used for linting.
- The stack can't run locally as-is. It needs the external `caddy` network (caddy-docker-proxy routes by container labels), the server-only `.env` and `data/synapse/` secrets, and a manually installed TLS cert.
- `chat/server.ts` reads every static file into memory once at startup. After changing anything in `chat/public/`, restart `interpartes-chat`; the `:ro` bind mount alone won't pick it up. `docker compose up -d` does **not** restart it (compose sees "running" and no-ops) — use `docker compose restart interpartes-chat` after the tar-pipe.

## Deployment (AWS, São Paulo)

The site runs on one EC2 instance in `sa-east-1` (`i-0e668cc6a2f1cdf8d`, `t3.large`, Ubuntu 24.04) at Elastic IP `54.233.74.91`. The old Oracle host (157.151.29.39) is dead; don't try to reach it. Use the AWS MCP tools for AWS work, not the `aws` CLI. The `mine-craft` instance in the same region is unrelated: leave it alone.

```sh
~/.ssh/interpartes-tunnel ubuntu@i-0e668cc6a2f1cdf8d 'cmd'   # SSH via EC2 Instance Connect endpoint eice-011fdc94d2cc4fa64 (no public port 22)
git ls-files -z | tar --null -T - -cf - . | ~/.ssh/interpartes-tunnel ubuntu@i-0e668cc6a2f1cdf8d 'tar -xf - -C /opt/interpartes'   # push tracked files
~/.ssh/interpartes-tunnel ubuntu@i-0e668cc6a2f1cdf8d 'cd /opt/interpartes && docker compose restart interpartes-chat'   # chat/public or server.ts changed (up -d alone won't: compose sees "running")
~/.ssh/interpartes-tunnel ubuntu@i-0e668cc6a2f1cdf8d 'cd /opt/interpartes && docker compose up -d'   # compose.yaml/config changed (recreate containers; Compose v5: `up` has no -q flag)
```

- **Server layout:** the repo is in `/opt/interpartes`, next to the server-only `.env` and `data/synapse/`. The secrets there were generated fresh on the server and exist nowhere else; never copy them off. `data/synapse` is owned by uid 991, and `secrets/registration_shared_secret` must stay world-readable for the janitor's read-only mount.
- **Caddy** isn't in this repo. It's a caddy-docker-proxy stack in `/opt/caddy/compose.yaml` (ports 80/443 tcp and 443/udp, `caddy` network, data dir `/opt/caddy/data`). Docker's default log driver is `none`.
- **Firewall:** security group `interpartes` (`sg-0f04660b05a8d9d8e`) opens 80, 443 tcp+udp, 7881/tcp and 7882/udp to everyone. Port 22 is reachable only from the Instance Connect endpoint group (`sg-042dbbf6de59554bf`, `interpartes-eic`), not from the internet. The admin's home IP now moves (browser egress is Cloudflare WARP), so never gate SSH on a fixed IP again; use the tunnel wrapper `~/.ssh/interpartes-tunnel`, which pushes a fresh key via `ec2-instance-connect` each run. If the instance is replaced, update the endpoint's target and the wrapper's instance id.
- **TLS:** a manual cert (expires 2027-01-13). `SSL/` locally is gitignored; `SSL/interpartes_lo_fi.pem` is the full chain and `.key` the key. On the server they live in `/opt/caddy/data/certs/interpartes.lo.fi/{fullchain,privkey}.pem`. After replacing them, run `docker restart caddy`.
- **DNS:** the `lo.fi` zone moved from DNSimple to Cloudflare (nameservers `nataly`/`nero.ns.cloudflare.com`) on 2026-11-28. Use the `cf` CLI: `cf dns records list -z lo.fi`. `interpartes.lo.fi` is an A record → the Elastic IP, **proxied (orange cloud)** since 2026-12-08 (operator's call — TLS terminates ~20 ms from Brazilian eyeballs instead of a full RTT to São Paulo). What the proxy implies:
  - Cloudflare injects one thing into every HTML response: the challenge-platform (`window.__CF$cv$params`) script that arms Managed Challenge. It cannot be disabled on proxied zones. `verify/verify.mjs` strips exactly that one script (regex `CF_INJECT`) before comparing HTML; every other byte and every non-HTML file still compares byte-exact. Keep that strip minimal — it is the only tolerated difference.
  - Zone features are ON zone-wide (operator's preference — they help the other `lo.fi` hostnames) but a **Configuration Rule** in the `http_config_settings` phase (`(http.host eq "interpartes.lo.fi")` → `set_config`) turns them off for this hostname only: Rocket Loader, Automatic HTTPS Rewrites, Email Obfuscation, Polish, Browser Check, `security_level: essentially_off`, and `disable_rum: true` — the Web Analytics beacon (`static.cloudflareinsights.com`) is a foreign-origin script the zone's RUM auto-install injects, and it both broke the page-integrity check (`page-tampered`, shown to everyone in a call) and the CSP. Search-for-Agents stays deleted zone-wide. **If a dashboard toggle is flipped, verify the carve-out still holds** (Rocket Loader survives in cached HTML): `node verify/verify.mjs`, and after any zone-feature change `purge_cache`. Speed Brain and Early Hints are not per-hostname-configurable; they stay off zone-wide — re-enabling them re-injects Early Hints headers on interpartes too. The OWASP managed ruleset runs with two anomaly rules disabled by override (HEAD-method `fbc1f0a9…`, missing-UA `0fa48ed6…`) because they blocked legitimate HEAD requests; the GraphQL firewall-events API (`firewallEventsAdaptive`) is how you find such blocks.
  - Call media still bypasses Cloudflare entirely: the browser gets LiveKit's `node_ip` (the Elastic IP) from `/livekit/sfu`, and Long & Loud media goes to Cloudflare RealtimeKit's own edge — nothing rides the orange-clouded HTTP path. Do not proxy `7881`/`7882` or put Spectrum in front without end-to-end measurement.
  - The `cf` CLI's OAuth token lives in `~/.zsh/.dotz/configs.local/cloudflare/config/default.enc`, AES-256-GCM with the key in the macOS keychain (`security find-generic-password -s cloudflare -w` → JSON `{v,key,created}`, base64 `key` field). `cf zones settings edit` cannot PATCH generic on/off settings — use the API directly for those.
  If the Elastic IP changes, update that record.
- **No accelerator in front of media.** An AWS Global Accelerator in front of LiveKit was tried and deleted: Amazon's backbone carries US→São Paulo traffic via Virginia, which measured ~2× the public route from California (~340 vs ~180 ms TLS round trip) and ~40 ms worse from northeast Brazil, while the public route is already near the speed-of-light floor. `node_ip` is the Elastic IP again. Don't re-add an overlay (Cloudflare Spectrum/Argo included) for latency without measuring it end-to-end, not just to the nearest edge.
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
| `rtt.js` | `IPRTT` | Live round-trip pill for calls, two sources by priority: (1) `push(ms)` end-to-end measurements — loud.js broadcasts a nonce ping via the SDK's `participants.broadcastMessage` every 3 s, the other browser echoes a pong, and the local monotonic clock times the true browser-to-browser round trip; (2) ICE transport stats (`currentRoundTripTime` of the selected pair — this browser's leg to its edge only) every 3 s, used by Element Call pages and as fallback when no push is fresh (10 s TTL). Mounted in the loud header by loud.js (`rttTitleLoud` tooltip) and top-right over Element Call calls by inject.js (`rttTitle`). Connections are registered in `window.__pcs` — by guard.js's `RTCPeerConnection` wrapper on EC pages, by loud.js's before `RealtimeKitClient.init`. Warn color ≥150 ms, red ≥250 ms |
| `guard.js` | `IPCallRisks` | Runs **first** on Element Call pages, before the app does: strips dangerous link params, walls storage to the tab, wraps `window.Worker` for call-key replacement, wraps `RTCPeerConnection` into `window.__pcs`, and injects `i18n.js`, `netcheck.js`, `kx.js`, `rtt.js` (see load order below) |
| `inject.js` | — | DOM additions to Element Call: home page layout, Chat/Amnesia/Loud buttons, in-call chat side panel (iframe to `/chat`), safety-code badge, connection warnings, RTT pill top-right |
| `app.js` | — | The `/chat` page itself |
| `loud.js` / `loud.html` / `loud.css` | `__meeting`, `invite` | The Long & Loud call page (see below) |

Load order:
- **Element Call** (`config/index.html`): `guard.js` is a synchronous classic script right after `<meta charset>`. It strips dangerous link params (`enableE2EE`, `homeserver`, `posthog*`, `sentry*`, `rageshakeSubmitUrl`), swaps `window.localStorage` for `sessionStorage`, hides `indexedDB`, and wraps `window.Worker`. Then it injects `i18n.js`, `netcheck.js`, `kx.js` and `rtt.js` and fires `ip-i18n-loaded` / `ip-netcheck-loaded`. `inject.js` is `defer`red and waits for `IPI18N`. Other events: `ip-call-risks`, `ip-call-keyed`.
- **`/chat`**: plain script tags `i18n.js`, `netcheck.js`, `kx.js`, `app.js`. In-call, `app.js` runs in an iframe and talks to `inject.js` via `postMessage({interpartesChat: ...}, location.origin)`.
- **`/chat/loud`**: script tags `i18n.js`, `netcheck.js`, `rtt.js`, `rtk.js` (vendored SDK), `loud.js`. The last one wraps `RTCPeerConnection` into `window.__pcs` **before** `RealtimeKitClient.init`, so the pill sees the SDK's connections.

### Long & Loud (`/chat/loud`)

Opt-in call mode for far-apart parties (measured ~65 ms vs ~105 ms mouth-to-ear California↔Paraíba): default calls stay E2EE LiveKit; this mode relays media through Cloudflare RealtimeKit's SFU edges and is **not** end-to-end encrypted — Cloudflare can decode it (privacy.html says so plainly). The home page's Loud button (`inject.js`) asks `/chat/loudmint` for a fresh meeting + 24 h join token; the token is handed to the page via sessionStorage (`interpartes-loud-handoff`, plus `-name-handoff`), never in a URL. The meeting id rides in the URL fragment (`#m=<uuid>`) and **stays in the address bar** — the bar is how people actually share a session, and stripping it stranded every joiner on the "needs a call link" page (fixed 2026-12-08 after a real incident); `globalThis.invite` mirrors it for the Copy link button and tests. Joiners without a fragment get the honest `loudNoMeeting` notice. On reload the join form reappears (handoffs are consumed once) and re-mints a participant for the **same** meeting.

Server side (`loudmint` in server.ts): the only third-party call the relay makes — `POST …/realtime/kit/<app>/meetings` then `POST …/meetings/<mid>/participants {custom_participant_id: randomUUID, preset_name: group_call_participant, token_expires_on: +24 h}`; rate limit per IP of burst 6, refill 1/min (429 `{error:slow}`, shown as a "wait a minute" message); key/account from `.env` (`LOUDMINT_KEY`/`LOUDMINT_ACCOUNT`, 503 without). Meetings are durable on Cloudflare's side (no delete API) but billing is session-time; ids are opaque UUIDs. Test-harness trap: the rate limiter 429s repeated two-browser runs from one IP — wait ~1 min between runs.

`loud.js` speaks the RealtimeKit Core SDK: `meeting.self.on("roomJoined"/"roomLeft")`, `meeting.participants.joined.on("participantJoined"/"participantLeft"/"participantsUpdate")`, `meeting.participants.on("activeSpeaker")` (speaking-glow, keyed "self" for the local tile with a 1.5 s decay), `registerVideoElement`, `setName` (nicknames never reach our server). Audio playback is automatic (SDK `AudioPlaybackManager`). Client-side sessions only: fragment meeting id, sessionStorage handoffs — nothing persisted.

**65 ms audio playout floor** (`AUDIO_FLOOR_MS` in `loud.js`): Cloudflare's SFU strips Opus RED from its SDP answers (verified against SDK, preset and raw-SFU APIs — no RED anywhere on Cloudflare), so `loud.js` sets `receiver.jitterBufferTarget = 65` on every inbound audio receiver instead. It's a floor, not a cap: the browser grows past 65 ms under real loss, but never below. Re-applied on `participantsUpdate`, `audioUpdate` and every `addRemote` because tracks can land late or be recreated by mic toggles. Default (LiveKit) calls don't need it — their SFU negotiates RED and its adaptive buffer absorbs spikes. If a RealtimeKit bump ever negotiates RED in answers, revisit the floor.

The loud page's chrome deliberately mirrors Element Call's in-call UI (measured from the live app): 48 px Compound control circles (`#101317` bg, `#3c3f44` border), red `#fd3e3c` hang-up, muted state = light `#bdc3cc` pill with swapped mic/camera-off SVG paths, 16 px-radius tiles, gradient header scrim, EC-style name pills. Control SVGs are copied from Element Call's own icons — keep them in sync on version bumps.

The RTT pill on the loud page is **end-to-end**, unlike the EC pill: loud.js broadcasts a nonce ping every 3 s over the SDK's `participants.broadcastMessage` (`type "ip-rtt"`), each remote echoes a targeted pong, and the sending browser times nonce→pong with `performance.now()` — the other party's leg included. No cross-browser clock comparison ever happens (only deltas of one clock). Pings are gated on `roomJoined` (the SDK throws before join), capped at 8 pending, purged after 12 s, and stop in `leave()`. If pongs stop arriving, rtt.js falls back to ICE transport stats after a 10 s TTL — and on EC pages the ICE-only pill remains correct as-is.

Call media encryption: the `Worker` wrapper in `guard.js` spots LiveKit's E2EE worker (`init` with `keyProviderOptions.sharedKey`), drops Element Call's own `setKey`/`ratchetRequest`, and posts keys from the `kx.js` call session instead. This depends on LiveKit's internal worker message shapes. If they change, calls fail closed (no key, no media) rather than going unencrypted.

### Relay protocol (`chat/server.ts`)

The relay is blind: it only sees a 64-hex room tag and base64 ciphertext. It stores nothing and logs nothing. Client sends `{join: tag, closable?: bool}` first (10 s timeout), then base64 frames or the literal `{"t":"close"}`. Server sends `ready`, `j` (join), `l` (leave), `m` (message), `x` (closed by), `slow`. Close codes: 4001 bad frame, 4003 full, 4004 closed. Only rooms created with `closable: true` (chat-only rooms) can be closed for everyone; call key exchanges never are. Origin must match the host for both `/ws` and `/netcheck`.

## Invariants that are easy to break

- **Adding or renaming a file in `chat/public/`** means updating the file list in `chat/server.ts` (`files`), and the list in `verify/verify.mjs` (section 3).
- **`config/index.html` is the Element Call release `index.html` plus exactly the two strings in `ADDED` in `verify/verify.mjs`.** Change one, change the other in lockstep, or verification fails. For Element Call version bumps, follow README → "Updating Element Call" (re-add the tags, update the two `sha256-` inline-script hashes in `config/security-headers.conf`).
- **`chat/public/rtk.js` is vendored, not ours**: it must stay byte-identical to `dist/browser.js` of `@cloudflare/realtimekit` on npm (2.2.0, sha256 `e5285921…78e9785a`). To bump: download the new tarball, copy the file, update the sha in README and here, and test a real Long & Loud call. `loud.js` speaks the Core SDK's API (`registerVideoElement`, `setName`, `roomJoined`/`roomLeft` on `meeting.self`, participant events on `meeting.participants.joined`, `activeSpeaker` on `meeting.participants`) — check the new `dist/index.d.ts` for changes.
- **CSP lives in two places**: `config/security-headers.conf` (Element Call) and `SECURITY_HEADERS` in `chat/server.ts` (`/chat`). `verify.mjs` regex-parses both from source, so keep their shape: one quoted `add_header Content-Security-Policy "..."` line, and concatenated string literals in the TS. `connect-src` must stay same-origin only. `/chat` has `script-src 'self'` and `style-src 'self'`: no inline `<script>`, `<style>` or `style="..."` (setting `el.style.*` from JS is fine). Element Call pages allow inline styles, which is how `inject.js` adds its `<style>` blocks.
- **`/chat/loud` has a third CSP** (`LOUD_HEADERS` in `chat/server.ts`, also regex-checked by `verify.mjs`): it alone may `connect-src` Cloudflare's RealtimeKit endpoints (`https://api.realtime.cloudflare.com` and `wss://api.realtime.cloudflare.com`) and alone has `Permissions-Policy: camera=(self), microphone=(self)`. Its `connect-src` additions are the only allowed deviation from same-origin. If RealtimeKit grows new origins, verify the actual endpoints with a real call before widening. `loudmint` in server.ts is the only third-party call the relay makes; its CF key is `LOUDMINT_KEY` in the server-only `.env` (feature 503s without it).
- **Key-derivation labels are wire format.** `interpartes-kx-v1|<scope>|<roomId>` (kx.js) and `interpartes-chat-v1|<room>` + `safety-code` (safety code, computed in **both** `app.js` and `inject.js`, which must agree so a call and its side chat show the same digits). Amnesia rooms use room id `amnesia` (`cryptoRoomId` in app.js). Changing any of these silently splits users on old and new clients into different rooms.
- **`inject.js` is coupled to Element Call's DOM**: `data-testid`s (`incall_leave`, `incall_screenshare`, `home_go`, `home_callName`, `home_displayName`), `[class*=_callList_]`, and a Compound icon path prefix used to hide the tile-menu "Profile" item. The guest-only CSS in `config/index.html` also matches `usermenu_login` and `/login` / `/register` links. It re-runs `sync()`/`showSafety()` on every DOM mutation, so those must stay idempotent and cheap.
- **Privacy is the product.** Never add server-side logging or persistence, browser storage beyond the tab, third-party origins, or anything that sends room names, nicknames or addresses to the server. New UI strings go into all six languages in `i18n.js` (English is the fallback).
- **Domain and IP are hard-coded** outside `compose.yaml`: `config/homeserver.yaml`, `config/element-call.json`, `wss://interpartes.lo.fi` in the CSP, and `node_ip` in `config/livekit.yaml` (currently the Elastic IP `54.233.74.91`). `DOMAIN` in `.env` only feeds the compose labels and env.

## Commit style

Short summaries prefixed by area, with changes separated by semicolons, e.g. `Chat: Amnesia rooms, close for all, ANONYMOUS CHAT watermark; hide Profile in video tile menu`.
