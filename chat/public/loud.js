"use strict";

// Long & Loud (see loud.html). This page is NOT end-to-end encrypted: media
// is relayed by Cloudflare's global media network (SFU at each end of the
// route) so calls between far-apart parties feel close. The URL fragment
// holds the meeting id (#m=...), which is the only shared state; it is
// never sent to interpartes.lo.fi — only to Cloudflare, inside the SDK's
// token (the fragment id is part of the token's claims, see /chat/loudmint).
//
// Nicknames are client-side only (meeting.self.setName): they never touch
// the interpartes server and are not part of the minted token.

const t = IPI18N.t;
const $ = (id) => document.getElementById(id);
IPI18N.apply(); // static data-i18n text on this page (see loud.html)

// Registry of the SDK's peer connections for the RTT pill (rtt.js). Wrapped
// before RealtimeKitClient.init below, so every connection the SDK creates
// lands here. Local getStats only; nothing leaves the page.
globalThis.__pcs = [];
{
  const NativePC = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends NativePC {
    constructor(...a) {
      const pc = Reflect.construct(NativePC, a, new.target);
      globalThis.__pcs.push(pc);
      pc.addEventListener("connectionstatechange", () => {
        if (pc.connectionState === "closed") {
          const i = globalThis.__pcs.indexOf(pc);
          if (i !== -1) globalThis.__pcs.splice(i, 1);
        }
      });
      return pc;
    }
  };
}

// #m=<meeting id> — the join link. It stays in the address bar: the bar is
// how people actually share a session (copy-paste), and a link without the
// id strands every joiner on the "needs a call link" page. The id is an
// opaque UUID — no name, no key; each joiner's real secret is their minted
// token, which the id alone cannot produce (loudmint always mints fresh).
let invite = null;
const LINK = parseHashOnce();

function parseHashOnce() {
  const p = new URLSearchParams(location.hash.slice(1));
  const mid = p.get("m");
  if (mid && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(mid)) {
    invite = location.href;
    // Visible to the Copy link button and to tests; never persisted.
    globalThis.invite = invite;
    return mid;
  }
  return null;
}

function cleanName(s) {
  return String(s || "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 40);
}

// The participant id is minted inside the token by the relay (see
// server.ts loudmint); the client never sends one.
const NAME_KEY = "interpartes-loud-name";

// Nickname: handed over from the home page (sessionStorage, same-tab only)
// or remembered from this page's join form. The creator's minted token is
// handed over the same way and consumed on first read.
function initialName() {
  const handoff = sessionStorage.getItem("interpartes-loud-name-handoff");
  if (handoff) {
    sessionStorage.removeItem("interpartes-loud-name-handoff");
    return cleanName(handoff);
  }
  return cleanName(sessionStorage.getItem(NAME_KEY));
}
function creatorHandoff() {
  const tok = sessionStorage.getItem("interpartes-loud-handoff");
  if (tok) {
    sessionStorage.removeItem("interpartes-loud-handoff");
    return tok;
  }
  return null;
}

async function mint(mid) {
  // Our server only forwards the mint request to Cloudflare; it stores and
  // logs nothing (see server.ts loudmint). The token it returns embeds the
  // meeting id; the meeting id itself rides only in the URL fragment.
  const handoff = creatorHandoff();
  if (handoff) return handoff;
  const r = await fetch("/chat/loudmint", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ m: mid }),
  });
  if (r.status === 429) throw new Slow();
  if (!r.ok) throw new Error("mint " + r.status);
  const data = await r.json();
  if (typeof data.token !== "string" || !data.token) throw new Error("mint body");
  return data.token;
}

class Slow extends Error {}

// ---------- UI ----------

const grid = $("grid");

function setGrid(n) {
  // n tiles: one column per tile up to 2, then rows. Compute what we
  // control (tile count) and let CSS do the layout — no measuring.
  const cols = n <= 2 ? n : Math.ceil(Math.sqrt(n));
  const rows = Math.ceil(n / cols);
  grid.style.gridTemplateColumns = `repeat(${cols}, 1fr)`;
  grid.style.gridTemplateRows = `repeat(${rows}, 1fr)`;
}

function tile(id, name, mirrored) {
  const el = document.createElement("div");
  el.className = "tile" + (mirrored ? " mirrored" : "");
  el.dataset.peer = id;
  const video = document.createElement("video");
  video.autoplay = true;
  video.playsInline = true;
  video.muted = mirrored; // self-view must not echo
  video.setAttribute("aria-hidden", "true");
  const label = document.createElement("span");
  label.className = "name";
  label.textContent = name;
  el.append(video, label);
  grid.append(el);
  setGrid(grid.children.length);
  return video;
}

function dropTile(id) {
  const el = grid.querySelector(`[data-peer="${CSS.escape(id)}"]`);
  if (el) {
    el.remove();
    setGrid(grid.children.length);
  }
}

function renameTile(id, name) {
  const el = grid.querySelector(`[data-peer="${CSS.escape(id)}"]`);
  if (el) el.querySelector(".name").textContent = name;
}

function setState(text) {
  $("status").textContent = text;
}

function showRisks(list) {
  const box = $("risks");
  const codes = (window.IPNC?.clean || ((x) => x))(list);
  if (!codes.length) return;
  const ul = document.createElement("ul");
  for (const r of codes) {
    const li = document.createElement("li");
    li.textContent = window.IPNC?.describe(r) || r;
    ul.append(li);
  }
  box.replaceChildren(ul);
  box.hidden = false;
}

// ---------- Call ----------

let meeting = null;
let speakFade = 0;

async function join(name) {
  const token = await mint(LINK);
  meeting = await RealtimeKitClient.init({
    authToken: token,
    defaults: { audio: true, video: true },
  });
  // The Core SDK's events live on self, on the joined map (ParticipantMap
  // events) and on participants itself (viewMode, activeSpeaker) — see the
  // vendored SDK's index.d.ts. None are on the client object.
  meeting.self.on("roomJoined", () => setState(""));
  meeting.self.on("roomLeft", () => location.assign("/"));
  meeting.participants.joined.on("participantJoined", addRemote);
  meeting.participants.joined.on("participantLeft", (p) => dropTile(p.id));
  // Names arrive async (setName travels in the roster update): resync all
  // labels whenever the roster updates.
  meeting.participants.joined.on("participantsUpdate", () => {
    for (const p of meeting.participants.joined.values()) renameRemote(p);
  });
  meeting.participants.on("activeSpeaker", (e) => {
    // Volume-glow the speaking tile (see loud.css .tile.speaking). The self
    // tile is keyed "self", so match it by the SDK's own id. The event may
    // not fire on silence, so the glow decays instead of sticking.
    const selfId = meeting.self.id;
    for (const el of grid.children) {
      const glow = el.dataset.peer === e.peerId || (el.dataset.peer === "self" && e.peerId === selfId);
      el.classList.toggle("speaking", glow);
    }
    clearTimeout(speakFade);
    speakFade = setTimeout(() => {
      for (const el of grid.children) el.classList.remove("speaking");
    }, 1500);
  });
  meeting.self.setName(name);
  startRttPong();
  const selfVideo = tile("self", name, true);
  meeting.self.registerVideoElement(selfVideo);
  // Our own camera-off shows the labeled dark tile, same as for remotes.
  const selfTile = selfVideo.parentElement;
  const syncSelf = () => selfTile.classList.toggle("off", !meeting.self.videoEnabled);
  meeting.self.on("videoUpdate", syncSelf);
  syncSelf();
  // Anyone already in the meeting when we arrive.
  for (const p of meeting.participants.joined.values()) addRemote(p);
  await meeting.join();
  // Same realm as everything else on the page; lets the call test
  // introspect participants and stats. Never persisted.
  globalThis.__meeting = meeting;
  // Remotes who joined before us may attach audio slightly later; the
  // roster event covers late attachments without extra timers.
  meeting.participants.joined.on("participantsUpdate", applyAudioFloor);
  bindControls();
  // RTT pill (rtt.js): end-to-end — we push nonce ping/pong measurements
  // (above); transport stats are only the fallback.
  if (window.IPRTT) {
    window.IPRTT.attach($("rtt-slot"));
    $("rtt-slot").title = t("rttTitleLoud");
  }
}

const remotes = new Map(); // participant id -> {p, video}
function addRemote(p) {
  if (remotes.has(p.id)) return;
  const name = p.name || t("guest");
  const video = tile(p.id, name, false);
  p.registerVideoElement(video);
  remotes.set(p.id, p);
  if (!p.videoEnabled) video.parentElement.classList.add("off");
  p.on("videoUpdate", () => {
    const off = !p.videoEnabled;
    video.parentElement.classList.toggle("off", off);
  });
  // Audio playout floor: applied to the remote's receiver once its audio
  // track lands (it may arrive after this call — see audioUpdate re-apply,
  // also covering new tracks created by mic toggles).
  applyAudioFloor();
  p.on("audioUpdate", () => applyAudioFloor());
}

// 65 ms playout floor on every inbound audio receiver. jitterBufferTarget
// is a floor, not a cap — the browser still grows the buffer past 65 ms
// when loss demands, but never below: remote voice rides over Wi-Fi spikes
// instead of stuttering through them. Costs 65 ms one-way buffer time on
// every call (operator's call, 2026-12-08: "there's always gonna be packet
// loss, 65 is the minimum").
const AUDIO_FLOOR_MS = 65;
function applyAudioFloor() {
  for (const pc of globalThis.__pcs) {
    for (const tr of pc.getTransceivers?.() || []) {
      const recv = tr.receiver;
      if (!recv || recv.track?.kind !== "audio" || !("jitterBufferTarget" in recv)) continue;
      try {
        recv.jitterBufferTarget = AUDIO_FLOOR_MS;
      } catch {}
    }
  }
}

// ---------- End-to-end RTT (ping/pong over the SDK's room broadcast) ----------
// The pill's transport stats only see this browser's leg to its nearest
// edge. Real call latency includes the other party's leg and the crossing
// between edges, so we measure it: broadcast a nonce ping, the other
// browser echoes a pong, and the local monotonic clock times the round
// trip. No cross-browser clock comparison is ever done.
const RTT_MSG = "ip-rtt";
const RTT_INTERVAL_MS = 3000;
let rttTimer = 0;
let rttJoined = false;
const rttPending = new Map(); // nonce -> send time (performance.now())

function startRttPong() {
  // Answer everyone's pings — including peers who joined before us: their
  // first ping may already be in flight when our roster lands.
  meeting.participants.on("broadcastedMessage", ({ type, payload, peerId }) => {
    if (type !== RTT_MSG || !payload) return;
    const n = payload.n;
    if (typeof n !== "string" || n.length > 64) return;
    if (peerId === meeting.self.id) return;
    if (payload.pong) {
      // Their pong for our ping: close the loop with our own clock.
      const sent = rttPending.get(n);
      if (sent != null) {
        rttPending.delete(n);
        window.IPRTT?.push?.(performance.now() - sent);
      }
      return;
    }
    // Their ping: echo back to them alone (targeted, not the whole room).
    // Only answer once we've joined — broadcastMessage throws before that.
    if (rttJoined) {
      meeting.participants
        .broadcastMessage(RTT_MSG, { n, pong: true }, { participantIds: [peerId] })
        .catch(() => {});
    }
  });
  rttTimer = setInterval(sendPing, RTT_INTERVAL_MS);
  // broadcastMessage throws before the room is joined; the first ping rides
  // the roomJoined event, the interval takes over from there.
  meeting.self.on("roomJoined", () => {
    rttJoined = true;
    sendPing();
  });
}

function sendPing() {
  // Also guards the interval ticks that can land before roomJoined.
  if (!rttJoined || !meeting || rttPending.size > 8) return; // backstop: never queue a storm
  const n = crypto.randomUUID();
  rttPending.set(n, performance.now());
  // Purge pings that never came back (peer left, socket hiccup).
  const cut = performance.now() - 4 * RTT_INTERVAL_MS;
  for (const [k, v] of rttPending) if (v < cut) rttPending.delete(k);
  meeting.participants.broadcastMessage(RTT_MSG, { n }, undefined).catch(() => {});
}

function stopRttPings() {
  clearInterval(rttTimer);
  rttTimer = 0;
  rttJoined = false;
  rttPending.clear();
}

function renameRemote(p) {
  const el = grid.querySelector(`[data-peer="${CSS.escape(p.id)}"]`);
  if (el) el.querySelector(".name").textContent = p.name || t("guest");
}

function bindControls() {
  const mic = $("mic");
  const cam = $("cam");
  $("hang").onclick = () => leave();
  $("copy").onclick = () => navigator.clipboard.writeText(invite || location.href);
  mic.onclick = async () => {
    const on = mic.getAttribute("aria-pressed") !== "false";
    mic.setAttribute("aria-pressed", on ? "false" : "true");
    try {
      if (on) await meeting.self.disableAudio();
      else await meeting.self.enableAudio();
    } catch {
      mic.setAttribute("aria-pressed", on ? "true" : "false");
    }
  };
  cam.onclick = async () => {
    const on = cam.getAttribute("aria-pressed") !== "false";
    cam.setAttribute("aria-pressed", on ? "false" : "true");
    try {
      if (on) await meeting.self.disableVideo();
      else await meeting.self.enableVideo();
    } catch {
      cam.setAttribute("aria-pressed", on ? "true" : "false");
    }
  };
}

function leave() {
  stopRttPings();
  try {
    meeting?.leave();
  } catch {}
  location.assign("/");
}

// ---------- Entry ----------

if (LINK) {
  $("join").hidden = false;
  const name = initialName();
  if (name) {
    $("name").value = name;
    start(name).catch(showFatal);
  } else {
    $("name").focus();
  }
  $("join-form").onsubmit = (e) => {
    e.preventDefault();
    const n = cleanName($("name").value);
    if (!n) {
      $("name").reportValidity?.();
      return;
    }
    start(n).catch(showFatal);
  };
} else {
  // No meeting id: the home page's Loud button mints one. Opening the page
  // bare gets the honest explanation instead of a silent failure.
  document.body.replaceChildren();
  const p = document.createElement("p");
  p.className = "hint";
  p.style.margin = "40px auto";
  p.style.maxWidth = "40ch";
  p.textContent = t("loudNoMeeting");
  document.body.append(p);
}

async function start(name) {
  $("join").hidden = true;
  $("call").hidden = false;
  setState(t("connecting"));
  await join(name);
  // The interpartes connection check runs on this page too: the same
  // warnings that apply to chats apply to a Loud call's microphone.
  showRisks(await IPNC.result);
}

function showFatal(err) {
  $("call").hidden = true;
  $("join").hidden = false;
  const note = $("loud-err");
  note.textContent = err instanceof Slow ? t("loudSlow") : t("loudError");
  note.hidden = false;
  const input = $("name");
  input.focus();
  console.warn(String(err));
}
