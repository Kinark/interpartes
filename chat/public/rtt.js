"use strict";

// Live round-trip time badge for calls. Two sources, by priority:
// 1. push(ms) — end-to-end measurements handed in by the call page: a nonce
//    broadcast through the call and echoed back by the other browser (loud.js
//    does this). The only number that sees past this browser's own leg.
// 2. Transport stats — the selected ICE pair's currentRoundTripTime: this
//    browser's leg to its nearest edge ONLY. Used by Element Call pages
//    (whose media is E2EE, not ours to instrument) and as fallback when no
//    fresh pushed measurement exists. Plain polling every 3 s; getStats is
//    cheap and this stays off the media path.

(function () {
  const PILL_STYLE = `
#ip-rtt{padding:2px 10px;border-radius:999px;border:1px solid var(--line,#3c3f44);
  background:rgba(16,19,23,0.72);color:var(--text,#ebeef2);
  font:600 12px/1.6 Inter,system-ui,sans-serif;white-space:nowrap;
  font-variant-numeric:tabular-nums;letter-spacing:.03em}
#ip-rtt.ip-rtt-warn{border-color:#f7b500;color:#ffd166}
#ip-rtt.ip-rtt-bad{border-color:#ff5c5c;color:#ff8a93}
`;

  function fmt(ms, t) {
    // 60 fps = 16.7 ms per frame; a call feels instant well under ~100 ms.
    if (ms == null) return "…";
    return Math.round(ms) + " " + t("rttUnit"); // color tells severity
  }

  function bandClass(ms) {
    if (ms == null) return "";
    if (ms >= 250) return " ip-rtt-bad";
    if (ms >= 150) return " ip-rtt-warn";
    return "";
  }

  let timer = 0;
  let el = null;
  let place = null;
  let lastMs = null;

  // Freshness window for pushed (end-to-end) measurements. The loud page
  // pushes one every 3 s; after 10 s without any, we've lost the remote
  // echo (they left, socket hiccup) and fall back to transport stats.
  const PUSH_TTL_MS = 10000;
  let pushed = { ms: null, at: 0 };

  function freshPush(now) {
    if (pushed.ms == null) return null;
    if (now - pushed.at > PUSH_TTL_MS) {
      pushed.ms = null;
      return null;
    }
    return pushed.ms;
  }

  // Find the RTCPeerConnection(s) the app created. The pages give us their
  // own registry if they have one (loud.js keeps window.__pcs for tests);
  // otherwise the newest non-closed connection is the call.
  function pcs() {
    if (Array.isArray(window.__pcs) && window.__pcs.length) return window.__pcs.filter((p) => p.connectionState !== "closed");
    return [];
  }

  async function sample() {
    // Prefer a fresh pushed measurement: it's the only number that includes
    // the other party's leg. Transport stats below are fallback + EC pages.
    const now = performance.now();
    const p = freshPush(now);
    if (p != null) return p;
    let ms = null;
    for (const pc of pcs()) {
      try {
        const s = await pc.getStats();
        const by = new Map([...s.values()].map((x) => [x.id, x]));
        const tr = [...s.values()].find((x) => x.type === "transport" && x.selectedCandidatePairId);
        const pair = tr && by.get(tr.selectedCandidatePairId);
        if (pair && pair.state === "succeeded" && pair.currentRoundTripTime != null) {
          const v = pair.currentRoundTripTime * 1000;
          if (ms == null || v < ms) ms = v; // the call's pair, not stray probes
        }
      } catch {}
    }
    return ms;
  }

  async function tick() {
    const ms = await sample();
    if (ms !== lastMs || ms == null) {
      lastMs = ms;
      const t = window.IPI18N?.t || ((k) => k);
      el.textContent = fmt(ms, t);
      el.className = bandClass(ms).trim();
    }
  }

  window.IPRTT = {
    // push(ms): record an end-to-end round trip measured by the call page
    // (nonce echoed by the other browser). Takes precedence over transport
    // stats for PUSH_TTL_MS; the 3 s poll paints it.
    push(ms) {
      if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return;
      pushed = { ms, at: performance.now() };
      if (timer) tick(); // paint immediately, don't wait for the next poll
    },
    // attach(parent): mount the pill into the given element and start
    // polling. Safe to call again — re-attaches without double timers.
    attach(parent) {
      if (!el) {
        el = document.createElement("span");
        el.id = "ip-rtt";
        const style = document.createElement("style");
        style.textContent = PILL_STYLE;
        document.head.append(style);
      }
      if (place !== parent) {
        place = parent;
        parent.append(el);
      }
      if (!timer) {
        tick();
        timer = setInterval(tick, 3000);
      }
    },
    stop() {
      clearInterval(timer);
      timer = 0;
    },
  };
})();
