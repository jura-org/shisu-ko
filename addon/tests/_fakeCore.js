"use strict";

const nodeCrypto = require("node:crypto");

// A JuraCore daemon in memory, speaking the part of API v1 the extension uses (api/openapi.yaml in
// the JuraCore repository): /v1/info, the access request and its poll, sessions and their sync
// with a cursor diff, the enrichment registration, /v1/mine with operation records, the deck,
// the models and the media. It is a fetch() for background.js's sandbox. Every request is
// recorded in `calls`; a test changes the fields below to play another daemon.

const ALL_CAPABILITIES = [
  "clients", "settings", "sessions", "sources.youtube", "transcription", "events", "deck", "anki.status",
  "anki.templates", "anki.sync", "anki.enrichment", "mining.create", "mining.attach", "media.clip", "media.frame", "models", "ui",
];
const RESULT = "youtube_abcdef1234.0123456789abcdef";

function hex(n, counter) {
  return String(counter).padStart(n, "0");
}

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

function error(status, code, message, extra = {}) {
  return response(status, { error: { code, message, ...extra } });
}

function fakeCore(overrides = {}) {
  let counter = 0;
  const core = {
    online: true,
    info: { service: "juracore", version: "0.1.0", contract: "1.0", capabilities: ALL_CAPABILITIES.slice() },
    // "approve": the first poll finds the request approved; "pending": it stays pending until a
    // test calls decide(); "deny": the first poll finds it denied.
    decision: "approve",
    grantScopes: null, // null grants every scope asked for
    grantKind: "always",
    requests: new Map(), // id -> {secret, status, scopes, tokenGiven}
    tokens: new Set(),
    grants: new Map(), // grant id -> token: what the proof is made from
    // A squatter on the port: it answers the proof with a MAC it cannot make, and records every
    // Authorization header it is sent (`calls`).
    squat: false,
    sessions: new Map(), // id -> {source, model, cursor, anki}
    results: { [RESULT]: { model: "large-v3", weights: "w1", revision: 1, language: "ja" } },
    cues: [{ result: RESULT, id: 1, start: 0, end: 3, text: "これはテスト字幕です" }],
    // The mine's answer, given the body and how often this operation id was asked: {status, body}.
    mineAnswer: (body) => ({ status: 200, body: { operation_id: body.operation_id, kind: body.kind, state: "done", outcome: "attached", note_id: 404, fields: ["Picture", "SentenceAudio"], media: [], error: null, repeat: false } }),
    operations: new Map(), // operation id -> times asked
    deck: { token: "d.1", status: "ok", deck: "Mining", automatic: true, full: true, notes: [[1, "テスト", "", "new", "heiban"]], removed: [] },
    models: { default: "large-v3", models: [{ name: "large-v3", state: "loaded", pinned: true, progress: null, error: null }] },
    calls: [],
    ...overrides,
  };

  core.decide = (status) => {
    for (const request of core.requests.values()) if (request.status === "pending") request.status = status;
  };
  core.revokeAll = () => {
    core.tokens.clear();
    core.grants.clear();
    core.sessions.clear();
  };
  core.addGrant = (grant, token) => {
    core.tokens.add(token);
    core.grants.set(grant, token);
  };
  // trust.md, "Proving the server": HMAC-SHA256(key = SHA-256(token), label, grant, nonce, port).
  core.proofMac = (token, grant, nonce, port) => {
    const key = nodeCrypto.createHash("sha256").update(token).digest();
    return nodeCrypto.createHmac("sha256", key).update(`juracore-proof-v1\n${grant}\n${nonce}\n${port}`).digest("hex");
  };
  core.of = (path) => core.calls.filter((c) => c.path === path || (path instanceof RegExp && path.test(c.path)));

  core.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || "GET";
    const auth = init.headers && init.headers.Authorization ? init.headers.Authorization.replace(/^Bearer /, "") : null;
    const body = init.body ? JSON.parse(init.body) : undefined;
    const path = u.pathname;
    core.calls.push({ method, path, query: Object.fromEntries(u.searchParams), body, auth, base: `${u.protocol}//${u.host}` });
    if (!core.online) throw new TypeError("NetworkError when attempting to fetch resource.");
    if (path === "/v1/info") return response(200, core.info);
    if (path === "/v1/proof") {
      const grant = u.searchParams.get("grant");
      const nonce = u.searchParams.get("nonce");
      const port = Number(u.port || 80);
      if (core.squat) return response(200, { grant, port, mac: "0".repeat(64) });
      if (!/^[A-Za-z0-9_-]{32,128}$/.test(nonce || "")) return error(400, "bad_request", "bad nonce", { details: { field: "nonce" } });
      const token = core.grants.get(grant);
      if (!token) return error(404, "not_found", "no such grant");
      return response(200, { grant, port: core.proofPort || port, mac: core.proofMac(token, grant, nonce, core.proofPort || port) });
    }
    if (path === "/v1/clients/request" && method === "POST") {
      if (core.limited) return error(429, "rate_limited", "denied recently; ask again later", { retry_after: core.limited });
      const id = `r_${hex(32, ++counter)}`;
      const secret = `jcr_${hex(64, counter)}`;
      core.requests.set(id, { secret, status: "pending", scopes: body.scopes, decideOnPoll: core.decision });
      return response(202, { id, secret, status: "pending", expires_in: 600 });
    }
    const poll = path.match(/^\/v1\/clients\/request\/(r_[0-9a-f]{32})$/);
    if (poll) {
      const request = core.requests.get(poll[1]);
      if (!request || auth !== request.secret) return error(404, "not_found", "no such request");
      if (request.status === "pending" && request.decideOnPoll === "approve") request.status = "approved";
      if (request.status === "pending" && request.decideOnPoll === "deny") request.status = "denied";
      if (request.status !== "approved") return response(200, { id: poll[1], status: request.status, expires_in: 500 });
      const answer = { id: poll[1], status: "approved" };
      if (!request.tokenGiven) {
        request.tokenGiven = true;
        const token = `jct_${hex(64, ++counter)}`;
        const grantId = `g_${hex(32, counter)}`;
        core.addGrant(grantId, token);
        answer.token = token;
        answer.grant = { id: grantId, name: "Shisu-ko", kind: core.grantKind, origin: { kind: "firefox_extension", origin: "moz-extension://test", label: "x" },
          scopes: core.grantScopes || request.scopes, created_at: 0, last_used_at: null };
      }
      return response(200, answer);
    }
    if (core.squat) return error(500, "internal", "a squatter answers anything");
    if (!auth || !core.tokens.has(auth)) return error(401, "unauthorized", "no token, or one that was revoked");
    if (path === "/v1/sessions" && method === "POST") {
      if (core.refuseModel && body.model === core.refuseModel) return error(400, "bad_request", `unknown model ${body.model}`, { details: { field: "model" } });
      const id = `s_${hex(32, ++counter)}`;
      core.sessions.set(id, { source: body.source, model: body.model, cursor: 0, anki: null });
      return response(201, { id, source: body.source, language: "ja", accepted: [{ model: "large-v3", weights: null }], words: false, created_at: 0 });
    }
    const session = path.match(/^\/v1\/sessions\/(s_[0-9a-f]{32})(\/sync|\/anki)?$/);
    if (session) {
      const s = core.sessions.get(session[1]);
      if (!s) return error(404, "not_found", "no such session");
      if (!session[2] && method === "DELETE") {
        core.sessions.delete(session[1]);
        return response(204);
      }
      if (session[2] === "/anki") {
        if (method === "DELETE") {
          s.anki = null;
          return response(204);
        }
        if (core.refuseAnki) return error(400, "bad_request", core.refuseAnki, { details: { field: "fields.picture" } });
        s.anki = body;
        return response(200, { registration: body, active: true, expires_in: 60 });
      }
      // The sync: a cursor other than the last one issued gets the full set (api-v1.md).
      const full = body.cursor === null || body.cursor !== s.cursor;
      s.cursor += 1;
      return response(200, {
        session: session[1], status: "ready", error: null, source: { title: null, duration: 3600, live: false },
        language: { heard: null, paused: false }, busy: false, results: core.results,
        cues: { cursor: s.cursor, full, drop_results: [], remove: [], add: full ? core.cues : [] },
        coverage: [{ span: [0, 3600], result: RESULT, model: "large-v3" }], failed: [], speech: [], notices: [],
        ...(s.anki ? { enrichment: { active: true, expires_in: 60 } } : {}),
      });
    }
    if (path === "/v1/mine" && method === "POST") {
      const times = (core.operations.get(body.operation_id) || 0) + 1;
      core.operations.set(body.operation_id, times);
      const answer = core.mineAnswer(body, times);
      return response(answer.status, answer.body);
    }
    if (path === "/v1/deck") {
      if (u.searchParams.get("since") === core.deck.token) return response(200, { token: core.deck.token, unchanged: true });
      return response(200, core.deck);
    }
    if (path === "/v1/models") return response(200, core.models);
    const media = path.match(/^\/v1\/sources\/(youtube:[A-Za-z0-9_-]{6,20})\/(clip|frame)$/);
    if (media) {
      if (media[2] === "clip") return response(200, "CLIP", u.searchParams.get("format") === "wav" ? "audio/wav" : "audio/mpeg");
      return response(200, "FRAME", "image/jpeg");
    }
    return error(404, "not_found", "no such route");
  };
  return core;
}

module.exports = { fakeCore, ALL_CAPABILITIES, RESULT };
