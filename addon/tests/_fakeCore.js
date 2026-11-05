"use strict";

const nodeCrypto = require("node:crypto");

// A JuraCore daemon in memory, speaking the part of API v1 the extension uses (api/openapi.yaml in
// the JuraCore repository): /v1/info with its kind lists, the access request and its poll, the
// proof, YouTube sources, sessions with a need and named views and their sync with a per-view
// cursor diff, the enrichment registration, POST /v1/actions/anki.mine with operation records,
// the deck, the models and the media. It is a fetch() for background.js's sandbox. Every request
// is recorded in `calls`; a test changes the fields below to play another daemon. Like the
// daemon, it refuses a request body with a field it does not know.

const ALL_CAPABILITIES = [
  "clients", "settings", "sessions", "transcription", "events", "deck", "anki.status",
  "anki.templates", "anki.sync", "anki.enrichment", "mining.create", "mining.attach", "media.clip", "media.frame", "models", "ui",
];
const KIND_LISTS = { source_kinds: ["youtube", "file", "upload"], view_kinds: ["cues", "words", "align"], needs: ["around", "spans", "all"], actions: ["anki.mine"] };
const TAG = "0123456789abcdef";
const sourceOf = (videoId) => `src_${nodeCrypto.createHash("sha256").update(JSON.stringify({ id: videoId, kind: "youtube" })).digest("hex").slice(0, 32)}`;
const SOURCE = sourceOf("abcdef1234");
const RESULT = `${SOURCE}.${TAG}`;
const cueItem = (n, start, end, text, result = RESULT) => ({ id: `${result.slice(-16)}:${n}`, start, end, text, result });

// A view's order (api-v1.md, "Views"): start, then end, then id.
const byPlace = (a, b) => a.start - b.start || a.end - b.end || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

// What a view answers, as the daemon does: `held` is the list as of the last cursor issued for the
// view (null for none), `now` the list now. A cursor other than the last one issued gets `full`;
// otherwise the ids gone or changed are removed and the new or changed added, in the view's order.
function viewDiff(lastCursor, held, sentCursor, now, nextCursor) {
  const items = now.slice().sort(byPlace);
  if (sentCursor === null || sentCursor !== lastCursor || !held) return { cursor: nextCursor, full: true, remove: [], add: items };
  const before = new Map(held.map((item) => [item.id, JSON.stringify(item)]));
  const after = new Map(items.map((item) => [item.id, JSON.stringify(item)]));
  const remove = [...before.keys()].filter((id) => after.get(id) !== before.get(id));
  const add = items.filter((item) => before.get(item.id) !== after.get(item.id));
  return { cursor: nextCursor, full: false, remove, add };
}

// The keys of a body the daemon takes; anything else is 400 bad_request naming the field.
function unknownField(body, allowed) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "body";
  return Object.keys(body).find((key) => !allowed.includes(key)) || null;
}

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
    info: { service: "juracore", version: "0.1.0", contract: "1.0", capabilities: ALL_CAPABILITIES.slice(), ...structuredClone(KIND_LISTS) },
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
    sessions: new Map(), // id -> {source, model, need, views, last: {view -> {cursor, held}}, anki}
    sources: new Set(), // the source ids resolved
    results: { [RESULT]: { model: "large-v3", weights: "w1", revision: 1, language: "ja" } },
    cues: [cueItem(1, 0, 3, "これはテスト字幕です")],
    status: { state: "ready", done: true, working: false, error: null },
    // The mine's answer, given the body and how often this operation id was asked: {status, body}.
    mineAnswer: (body) => ({ status: 200, body: { operation_id: body.operation_id, kind: body.kind, state: "done", outcome: "attached", note_id: 404, fields: ["Picture", "SentenceAudio"], media: [], error: null, repeat: false } }),
    operations: new Map(), // operation id -> times asked
    deck: { token: "d.1", status: "ok", deck: "Mining", automatic: true, full: true, notes: [[1, "テスト", "", "new", "heiban"]], removed: [] },
    models: { default: "large-v3", models: [{ name: "large-v3", state: "loaded", held: 1, progress: null, error: null, downloaded: true }] },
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
      const requestId = u.searchParams.get("request");
      const nonce = u.searchParams.get("nonce");
      const port = Number(u.port || 80);
      const unknown = [...u.searchParams.keys()].find((k) => !["grant", "request", "nonce"].includes(k));
      if (unknown || (grant === null) === (requestId === null)) return error(400, "bad_request", "name exactly one of grant and request", { details: { field: unknown || "grant" } });
      if (core.squat) return response(200, { ...(grant ? { grant } : { request: requestId }), port, mac: "0".repeat(64) });
      if (!/^[A-Za-z0-9_-]{32,128}$/.test(nonce || "")) return error(400, "bad_request", "bad nonce", { details: { field: "nonce" } });
      // A pending request, proved by its secret's hash (trust.md): any id the poll still answers.
      if (requestId !== null) {
        const request = core.requests.get(requestId);
        if (!request) return error(404, "not_found", "no such request");
        core.requestProofs = (core.requestProofs || 0) + 1;
        return response(200, { request: requestId, port: core.proofPort || port, mac: core.proofMac(request.secret, requestId, nonce, core.proofPort || port) });
      }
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
    const bad = (field) => error(400, "bad_request", `unknown or bad field ${field}`, { details: { field } });
    if (path === "/v1/sources" && method === "POST") {
      const field = unknownField(body, ["kind", "id"]);
      if (field) return bad(field);
      if (body.kind !== "youtube") return error(400, "bad_request", "no such source kind", { details: { field: "kind", kinds: core.info.source_kinds } });
      if (!/^[A-Za-z0-9_-]{6,20}$/.test(String(body.id))) return bad("id");
      const id = sourceOf(body.id);
      core.sources.add(id);
      return response(200, { id, kind: "youtube", origin: { kind: "youtube", id: body.id }, meta: { frames: true } });
    }
    if (path === "/v1/sessions" && method === "POST") {
      const field = unknownField(body, ["source", "language", "model", "track", "need", "priority", "views"]);
      if (field) return bad(field);
      let resolved = null;
      let source = body.source;
      if (source && typeof source === "object") {
        // A descriptor, resolved here as POST /v1/sources does.
        if (unknownField(body.source, ["kind", "id"]) || body.source.kind !== "youtube" || !/^[A-Za-z0-9_-]{6,20}$/.test(String(body.source.id))) return bad("source");
        const id = sourceOf(body.source.id);
        core.sources.add(id);
        resolved = { id, kind: "youtube", origin: { kind: "youtube", id: body.source.id }, meta: { frames: true } };
        source = id;
      }
      if (!core.sources.has(source)) return error(404, "not_found", "no such source for this client");
      if (core.refuseModel && body.model === core.refuseModel) return error(400, "bad_request", `unknown model ${body.model}`, { details: { field: "model" } });
      if (body.need && unknownField(body.need, ["around", "paused"])) return bad("need");
      for (const [name, spec] of Object.entries(body.views || {})) {
        if (!/^[A-Za-z0-9_-]{1,32}$/.test(name) || !spec || !core.info.view_kinds.includes(spec.kind)) return bad("views");
      }
      const id = `s_${hex(32, ++counter)}`;
      core.sessions.set(id, { source, model: body.model, need: body.need || null, views: body.views || {}, last: {}, anki: null });
      return response(201, { id, source, language: "ja", accepted: [{ model: "large-v3", weights: null }], track: 0,
        need: body.need || null, priority: "now", views: body.views || {}, created_at: 0, ...(resolved ? { resolved } : {}) });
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
      const field = unknownField(body, ["need", "priority", "views"]);
      if (field) return bad(field);
      if (body.need) {
        if (unknownField(body.need, ["around", "paused"]) || !Number.isFinite(body.need.around)) return bad("need");
        s.need = body.need;
      }
      const views = {};
      for (const [name, sent] of Object.entries(body.views || {})) {
        if (!(name in s.views)) return bad("views");
        const last = s.last[name] || { cursor: null, held: null };
        const cursor = `c_${++counter}`;
        views[name] = viewDiff(last.cursor, last.held, sent, core.cues, cursor);
        s.last[name] = { cursor, held: core.cues.map((item) => ({ ...item })) };
      }
      return response(200, {
        session: session[1], status: core.status, progress: { covered: 3600, total: 3600 }, need: s.need, priority: "now",
        source: { title: null, duration: 3600, live: false }, language: { heard: null, paused: false }, busy: false, results: core.results,
        coverage: [{ span: [0, 3600], result: RESULT, model: "large-v3" }], failed: [], speech: [], notices: [],
        ...(s.anki ? { enrichment: { active: true, expires_in: 60 } } : {}),
        views,
      });
    }
    if (path === "/v1/actions/anki.mine" && method === "POST") {
      const field = unknownField(body, ["operation_id", "kind", "selection", "create", "attach", "picture", "audio"]);
      if (field) return bad(field);
      const sel = body.selection || {};
      const selField = unknownField(sel, ["source", "session", "view", "item", "range", "text"]);
      if (selField) return bad(`selection.${selField}`);
      if (["source", "view", "item", "range", "text"].some((k) => !(k in sel))) return bad("selection");
      if (!core.sources.has(sel.source)) return error(404, "not_found", "no such source for this client");
      // The anchor (api-v1.md, "Selection"): a live session given is read as it is; one gone falls
      // back to the view's definition, and a view named by a session that is gone is 404.
      const live = sel.session ? core.sessions.get(sel.session) : null;
      if (typeof sel.view === "string") {
        if (!sel.session) return bad("selection.view");
        if (!live) return error(404, "not_found", "no such session");
        if (!(sel.view in live.views)) return bad("selection.view");
      } else if (!sel.view || !core.info.view_kinds.includes(sel.view.kind)) {
        return bad("selection.view");
      }
      if (!core.cues.some((item) => item.id === sel.item)) return error(409, "stale_item", `item ${sel.item} is no longer in its view`, { details: { item: sel.item } });
      if (body.kind === "attach") {
        const attach = body.attach || {};
        if (unknownField(attach, ["note_id", "newest", "fields"])) return bad("attach");
        const registered = [...core.sessions.values()].some((x) => x.source === sel.source && x.anki);
        if (!attach.fields && !registered) return bad("attach.fields");
        if (attach.fields && unknownField(attach.fields, ["word", "sentence", "sentence_audio", "picture"])) return bad("attach.fields");
      }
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
    const media = path.match(/^\/v1\/sources\/(src_[0-9a-f]{32})\/(clip|frame)$/);
    if (media) {
      if (!core.sources.has(media[1])) return error(404, "not_found", "no such source for this client");
      if (media[2] === "clip") return response(200, "CLIP", u.searchParams.get("format") === "wav" ? "audio/wav" : "audio/mpeg");
      return response(200, "FRAME", "image/jpeg");
    }
    return error(404, "not_found", "no such route");
  };
  return core;
}

module.exports = { fakeCore, ALL_CAPABILITIES, KIND_LISTS, RESULT, SOURCE, TAG, cueItem, sourceOf, viewDiff };
