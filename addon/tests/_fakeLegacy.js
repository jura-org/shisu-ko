"use strict";

// BRIDGE TO THE SHISU-KO SERVER: the old server (server/server.py, 0.27.2's API) in memory, for
// legacy-server.js's tests. /health, /sync (cues by index with `since`/`next`, its session token,
// the mining log behind `mined_since`, the word colours' `deck`), /clip and /update. A test
// changes the fields to play another server; every request is recorded in `calls`. Delete with
// the bridge.

function response(status, body, type = "application/json") {
  const text = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => (name.toLowerCase() === "content-type" ? type : null) },
    text: async () => text,
    arrayBuffer: async () => new Uint8Array(Buffer.from(text)).buffer,
  };
}

function fakeLegacy(overrides = {}) {
  const server = {
    online: true,
    base: "http://127.0.0.1:8790",
    health: { ok: true, version: "0.27.2", model: "large-v3", default_model: "large-v3", model_loading: null, model_error: null,
      models: ["large-v3", "small"], device: "cuda", compute_type: "float16", engine: "whisper", language: "ja", launcher: true, latest: null,
      anki_sync: { state: "off" } },
    session: "a1b2c3d4e5f6",
    status: "ready",
    error: null,
    cues: [{ id: 0, start: 0, end: 3, text: "これはテスト字幕です", seg: 0 }],
    covered: [[0, 30]],
    duration: 600,
    live: false,
    languagePaused: false,
    heard: null,
    modelLoading: null,
    modelError: null,
    mined: [], // the log: {seq, nonce, ok, status, message, note}
    // What a mine does when it is queued: an event pushed to the log, or null for none yet.
    mineOutcome: (mine) => ({ nonce: mine.nonce, ok: true, status: "attached", message: "Added Picture + SentenceAudio to the newest card", note: 7 }),
    mines: [], // every mine queued, once per nonce
    deck: { token: "t1", status: "ok", deck: "Mining", automatic: true, full: true, notes: [[1, "字幕", "じまく", "learned", null]], removed: [] },
    ankiDecks: { ok: true, decks: ["Mining", "Default"], seen: "Mining", offline: false },
    calls: [],
    ...overrides,
  };
  server.of = (path) => server.calls.filter((c) => c.path === path);
  server.record = (event) => server.mined.push({ seq: server.mined.length, ...event });

  server.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const path = u.pathname;
    const body = init.body ? JSON.parse(init.body) : undefined;
    server.calls.push({ method: init.method || "GET", path, query: Object.fromEntries(u.searchParams), body, base: `${u.protocol}//${u.host}` });
    if (!server.online) throw new TypeError("NetworkError when attempting to fetch resource.");
    if (path === "/health") {
      const out = { ...server.health };
      if (u.searchParams.get("decks") === "1") out.anki_decks = server.ankiDecks;
      return response(200, out);
    }
    if (path === "/sync") {
      const since = Math.max(0, Math.min(Number(body.since) || 0, server.cues.length));
      const out = {
        ok: true, session: server.session, status: server.status, error: server.error, duration: server.duration, title: "", live: server.live,
        covered: server.covered, speech: [], cues: server.cues.slice(since), next: server.cues.length, busy: false,
        heard: server.heard, language_paused: server.languagePaused, model_loading: server.modelLoading, model_error: server.modelError,
      };
      if (body.anki !== undefined || body.mined_since !== undefined && body.mined_since !== null) {
        const from = body.mined_since === null || body.mined_since === undefined ? null : body.mined_since;
        out.mined = from === null ? [] : server.mined.filter((e) => e.seq >= from);
        out.mined_next = server.mined.length;
      }
      if (body.mine && !server.mines.some((m) => m.nonce === body.mine.nonce)) {
        server.mines.push(body.mine);
        const event = server.mineOutcome(body.mine);
        if (event) server.record(event);
      }
      if (body.deck && body.deck.since !== server.deck.token) out.deck = server.deck;
      return response(200, out);
    }
    if (path === "/clip") return response(200, "CLIP", u.searchParams.get("format") === "wav" ? "audio/wav" : "audio/mpeg");
    if (path === "/update") return response(200, { ok: true, restarting: true });
    return response(404, { ok: false, error: "not found" });
  };
  return server;
}

// One fetch for the two servers: the old one at its base, JuraCore (or nothing) everywhere else.
function bothServers(legacy, core) {
  return async (url, init) => {
    if (legacy && String(url).startsWith(legacy.base)) return legacy.fetch(url, init);
    if (core) return core.fetch(url, init);
    throw new TypeError("NetworkError when attempting to fetch resource.");
  };
}

module.exports = { fakeLegacy, bothServers };
