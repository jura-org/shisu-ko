#!/usr/bin/env node

/*
 * Deterministic Chrome smoke test. It exercises the packaged extension against a
 * YouTube-shaped document and a fixture JuraCore speaking API v1; no YouTube or Anki account
 * is involved. Run after `npm run build` with Playwright available.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash, createHmac } from "node:crypto";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { chromium } from "playwright";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const extension = resolve(process.env.SHISUKO_CHROME_DIST || join(root, "dist", "chrome"));
const videoId = "smoke123";
const secondVideoId = "smoke456";
const regressionVideoId = "smoke789";

function json(res, body, status = 200) {
  res.writeHead(status, { "content-type": "application/json", "access-control-allow-origin": "*" });
  res.end(JSON.stringify(body));
}

async function listen(handler) {
  const server = createServer(handler);
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  return { server, port: server.address().port };
}

const mediaBytes = (() => {
  const sampleRate = 8000;
  const data = Buffer.alloc(44 + sampleRate * 20 * 2);
  const dataSize = data.length - 44;
  data.write("RIFF", 0); data.writeUInt32LE(36 + dataSize, 4);
  data.write("WAVEfmt ", 8); data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
  data.writeUInt32LE(sampleRate, 24); data.writeUInt32LE(sampleRate * 2, 28);
  data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34);
  data.write("data", 36); data.writeUInt32LE(dataSize, 40);
  return data;
})();
const mediaDataUrl = `data:audio/wav;base64,${mediaBytes.toString("base64")}`;
// The fixture AnkiConnect, which the extension must never call: JuraCore reads Anki for the word
// colours and writes the mined media; here the fixture JuraCore stands in for both. The stored
// settings name it under ankiUrl, the address 0.22.0 kept, so an extension that still read that
// setting would knock here.
const anki = { actions: [] };
// JuraCore names a video by an opaque source id (POST /v1/sources); the fixture's is a hash of the
// video id, as the daemon's is of the source's identity.
const sourceOf = (id) => `src_${createHash("sha256").update(`youtube:${id}`).digest("hex").slice(0, 32)}`;
const sources = new Map(); // source id -> video id, for every source resolved
const RESULT = `${sourceOf("smoke")}.0123456789abcdef`;
const item = (n, start, end, text) => ({ id: `0123456789abcdef:${n}`, start, end, text, result: RESULT });
// The deck the fixture JuraCore reads for the word colours (GET /v1/deck): the first answer every
// row, the next ones the rows changed since the token the client names, `unchanged` when current.
const deck = { asks: [], version: 1, rows: new Map([[1, [1, "テスト", "", "new", "heiban"]], [2, [2, "字幕", "", "learned", "atamadaka"]]]), changed: new Map() };
function deckAnswer(query) {
  const token = `smoke.${deck.version}`;
  if (query.since === token) return { token, unchanged: true };
  const base = /^smoke\.(\d+)$/.exec(query.since || "");
  if (!base) return { token, status: "ok", deck: "Smoke::Mining", automatic: !query.name, full: true, notes: [...deck.rows.values()], removed: [] };
  const ids = new Set();
  for (let v = Number(base[1]) + 1; v <= deck.version; v++) for (const id of deck.changed.get(v) || []) ids.add(id);
  return { token, status: "ok", deck: "Smoke::Mining", automatic: !query.name, full: false, notes: [...ids].map((id) => deck.rows.get(id)), removed: [] };
}
// The fixture JuraCore's mining: every POST /v1/actions/anki.mine body, the times each operation id was asked,
// and the enrichment registrations. `noAnki` plays a JuraCore whose AnkiConnect does not answer.
// The first ask of each operation is answered 202 pending, the way JuraCore answers a mine whose
// media is still being made: the extension must ask again with the same id.
const mining = { bodies: [], asked: new Map(), noAnki: false, clips: [], registrations: [] };
// The access the fixture JuraCore hands out: one request, approved at its first poll.
// Every token-bearing request and every proof, in order: the proof must come first.
const access = { requests: [], polls: 0, tokens: new Set(), grants: new Map(), origins: new Set(), unauthorized: 0, order: [] };
// id -> {source, views, last: {view -> {cursor, held}}, closed}; a closed one stays for the asserts.
const sessions = new Map();
async function requestBody(req) {
  let body = "";
  for await (const chunk of req) body += chunk;
  return body ? JSON.parse(body) : {};
}
async function poll(read, expected, timeout = 5000) {
  const deadline = Date.now() + timeout;
  let value;
  while (Date.now() < deadline) {
    value = await read();
    if (expected(value)) return value;
    await new Promise((resolvePoll) => setTimeout(resolvePoll, 100));
  }
  throw new Error(`Timed out waiting for browser state (last value: ${JSON.stringify(value)})`);
}
let syncCount = 0;
let infoCount = 0;
let counter = 0;
const hex = (n) => String(++counter).padStart(n, "0");
const syncSeen = new Map(); // video id -> how many syncs actually reached JuraCore
let languagePaused = false; // fixture switch for the wrong-language answer
const cuesFor = (source) => languagePaused ? [] : sources.get(source) === regressionVideoId
  ? [
    item(10, 2, 4, "前の字幕"),
    item(11, 4.5, 6, "狙った字幕"),
    item(13, 6.1, 7, "つなぎの字幕"),
    item(12, 8, 10, "次の字幕"),
  ]
  : [item(1, 0, 3600, "これはテスト字幕です")];
// A view's answer, as the daemon gives it: against the last answer issued when the client sends
// its cursor, else the whole list (api-v1.md, "Views").
function viewDiff(last, sent, now, cursor) {
  if (!last || sent !== last.cursor) return { cursor, full: true, remove: [], add: now };
  const before = new Map(last.held.map((c) => [c.id, JSON.stringify(c)]));
  const after = new Map(now.map((c) => [c.id, JSON.stringify(c)]));
  return { cursor, full: false, remove: [...before.keys()].filter((id) => after.get(id) !== before.get(id)), add: now.filter((c) => before.get(c.id) !== after.get(c.id)) };
}
// The daemon refuses a body with a field it does not know (api-v1.md, "Versions"): so does this.
const unknownField = (body, allowed) => Object.keys(body || {}).find((key) => !allowed.includes(key));
const refused = (res, field) => json(res, { error: { code: "bad_request", message: `unknown or bad field ${field}`, details: { field } } }, 400);
const api = await listen(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const path = url.pathname;
  if (req.headers.origin) access.origins.add(req.headers.origin);
  if (req.method === "OPTIONS") {
    res.writeHead(204, { "access-control-allow-origin": req.headers.origin || "*", "access-control-allow-headers": "authorization, content-type",
      "access-control-allow-methods": "GET, POST, PUT, DELETE" });
    return res.end();
  }
  if (path === "/v1/info") {
    infoCount++;
    return json(res, { service: "juracore", version: "0.0.0-smoke", contract: "1.0",
      capabilities: ["clients", "sessions", "transcription", "events", "deck", "anki.enrichment", "mining.attach", "media.clip", "media.frame", "models"],
      source_kinds: ["youtube", "file", "upload"], view_kinds: ["cues", "words"], needs: ["around", "spans", "all"], actions: ["anki.mine"] });
  }
  if (path === "/v1/clients/request" && req.method === "POST") {
    const body = await requestBody(req);
    const id = `r_${hex(32)}`;
    const secret = `jcr_${hex(64)}`;
    access.requests.push({ id, secret, body, origin: req.headers.origin || null, status: "pending" });
    return json(res, { id, secret, status: "pending", expires_in: 600 }, 202);
  }
  const pollPath = path.match(/^\/v1\/clients\/request\/(r_[0-9a-f]{32})$/);
  if (pollPath) {
    access.polls++;
    access.order.push("poll");
    const request = access.requests.find((r) => r.id === pollPath[1]);
    if (!request || req.headers.authorization !== `Bearer ${request.secret}`) return json(res, { error: { code: "not_found", message: "no such request" } }, 404);
    if (request.status !== "pending") return json(res, { id: request.id, status: request.status });
    request.status = "approved";
    const token = `jct_${hex(64)}`;
    const grantId = `g_${hex(32)}`;
    access.tokens.add(token);
    access.grants.set(grantId, token);
    return json(res, { id: request.id, status: "approved", token, grant: { id: grantId, name: "Shisu-ko", kind: "always",
      origin: { kind: "chrome_extension", origin: request.origin, label: "Chrome extension" }, scopes: request.body.scopes, created_at: Date.now(), last_used_at: null } });
  }
  if (path === "/anki") {
    const request = req.method === "POST" ? await requestBody(req) : {};
    anki.actions.push(request.action || req.method);
    return json(res, { result: null, error: "the extension must not call AnkiConnect" }, 400);
  }
  // trust.md, "Proving the server": the daemon proves it holds the grant's token hash.
  if (path === "/v1/proof") {
    const grant = url.searchParams.get("grant");
    const requestId = url.searchParams.get("request");
    const nonce = url.searchParams.get("nonce") || "";
    if ((grant === null) === (requestId === null)) return json(res, { error: { code: "bad_request", message: "name exactly one of grant and request", details: { field: "grant" } } }, 400);
    // A pending request's poll is proved by its secret's hash (trust.md).
    if (requestId !== null) {
      access.order.push("request-proof");
      const request = access.requests.find((r) => r.id === requestId);
      if (!request || !/^[A-Za-z0-9_-]{32,128}$/.test(nonce)) return json(res, { error: { code: "not_found", message: "no such request" } }, 404);
      const key = createHash("sha256").update(request.secret).digest();
      return json(res, { request: requestId, port: api.port, mac: createHmac("sha256", key).update(`juracore-proof-v1\n${requestId}\n${nonce}\n${api.port}`).digest("hex") });
    }
    access.order.push("proof");
    const held = access.grants.get(grant);
    if (!held || !/^[A-Za-z0-9_-]{32,128}$/.test(nonce)) return json(res, { error: { code: "not_found", message: "no such grant" } }, 404);
    const key = createHash("sha256").update(held).digest();
    return json(res, { grant, port: api.port, mac: createHmac("sha256", key).update(`juracore-proof-v1\n${grant}\n${nonce}\n${api.port}`).digest("hex") });
  }
  const token = (req.headers.authorization || "").replace(/^Bearer /, "");
  if (token.startsWith("jct_")) access.order.push("token");
  if (!access.tokens.has(token)) {
    access.unauthorized++;
    return json(res, { error: { code: "unauthorized", message: "no token" } }, 401);
  }
  if (path === "/v1/sources" && req.method === "POST") {
    const body = await requestBody(req);
    const field = unknownField(body, ["kind", "id"]);
    if (field || body.kind !== "youtube" || !/^[A-Za-z0-9_-]{6,20}$/.test(String(body.id))) return refused(res, field || "id");
    const id = sourceOf(body.id);
    sources.set(id, body.id);
    return json(res, { id, kind: "youtube", origin: { kind: "youtube", id: body.id }, meta: { frames: true } });
  }
  if (path === "/v1/sessions" && req.method === "POST") {
    const body = await requestBody(req);
    const field = unknownField(body, ["source", "language", "model", "track", "need", "priority", "views"]);
    if (field) return refused(res, field);
    // The source as an id the grant reached, or a descriptor resolved here and answered as `resolved`.
    let source = body.source;
    let resolved = null;
    if (source && typeof source === "object") {
      if (unknownField(source, ["kind", "id"]) || source.kind !== "youtube" || !/^[A-Za-z0-9_-]{6,20}$/.test(String(source.id))) return refused(res, "source");
      resolved = { id: sourceOf(source.id), kind: "youtube", origin: { kind: "youtube", id: source.id }, meta: { frames: true } };
      sources.set(resolved.id, source.id);
      source = resolved.id;
    }
    if (!sources.has(source)) return json(res, { error: { code: "not_found", message: "no such source" } }, 404);
    if (!body.need || typeof body.need.around !== "number" || unknownField(body.need, ["around", "paused"])) return refused(res, "need");
    const id = `s_${hex(32)}`;
    sessions.set(id, { source, views: body.views || {}, last: {} });
    return json(res, { id, source, language: "ja", accepted: [{ model: "smoke", weights: null }], track: 0, need: body.need,
      priority: "now", views: body.views || {}, created_at: Date.now(), ...(resolved ? { resolved } : {}) }, 201);
  }
  const sessionPath = path.match(/^\/v1\/sessions\/(s_[0-9a-f]{32})(\/sync|\/anki)?$/);
  if (sessionPath) {
    const session = sessions.get(sessionPath[1]);
    if (!session || session.closed) return json(res, { error: { code: "not_found", message: "no such session" } }, 404);
    if (!sessionPath[2]) {
      session.closed = true;
      res.writeHead(204, { "access-control-allow-origin": "*" });
      return res.end();
    }
    if (sessionPath[2] === "/anki") {
      if (req.method === "DELETE") {
        res.writeHead(204, { "access-control-allow-origin": "*" });
        return res.end();
      }
      const body = await requestBody(req);
      mining.registrations.push({ source: session.source, body });
      return json(res, { registration: body, active: true, expires_in: 60 });
    }
    syncCount++;
    const body = await requestBody(req);
    const field = unknownField(body, ["need", "priority", "views"]);
    if (field) return refused(res, field);
    const id = sources.get(session.source);
    syncSeen.set(id, (syncSeen.get(id) || 0) + 1);
    // Each view named answers its diff. A tab returning from standby with a reset cursor gets the
    // whole list again, and a cursor taken from a lost answer the same.
    const views = {};
    for (const [name, sent] of Object.entries(body.views || {})) {
      if (!(name in session.views)) return refused(res, "views");
      const now = cuesFor(session.source);
      views[name] = viewDiff(session.last[name], sent, now, `c_${hex(4)}`);
      session.last[name] = { cursor: views[name].cursor, held: now };
    }
    return json(res, {
      session: sessionPath[1], status: { state: "ready", done: true, working: false, error: null }, progress: { covered: 3600, total: 3600 }, need: body.need || null, priority: "now",
      source: { title: null, duration: 3600, live: false },
      language: { heard: languagePaused ? "en" : null, paused: languagePaused }, busy: false,
      results: { [RESULT]: { model: "smoke", weights: "w", revision: 3, language: "ja" } },
      coverage: [{ span: [0, 3600], result: RESULT, model: "smoke" }], failed: [], speech: [], notices: [], views,
    });
  }
  if (path === "/v1/actions/anki.mine" && req.method === "POST") {
    const body = await requestBody(req);
    mining.bodies.push(body);
    const field = unknownField(body, ["operation_id", "kind", "selection", "create", "attach", "picture", "audio"]) || unknownField(body.selection, ["source", "session", "view", "item", "range", "text"])
      || (body.attach && unknownField(body.attach, ["note_id", "newest", "fields"]));
    if (field) return refused(res, field);
    // The anchor is the source and the view's definition; a session given is optional.
    const sel = body.selection;
    if (!sources.has(sel.source)) return json(res, { error: { code: "not_found", message: "no such source" } }, 404);
    if (!sel.view || sel.view.kind !== "cues") return refused(res, "selection.view");
    if (body.kind === "attach" && !body.attach.fields) return refused(res, "attach.fields");
    if (!cuesFor(sel.source).some((c) => c.id === sel.item)) {
      return json(res, { error: { code: "stale_item", message: "the item is no longer in its view", details: { view: body.selection.view, item: body.selection.item } } }, 409);
    }
    const times = (mining.asked.get(body.operation_id) || 0) + 1;
    mining.asked.set(body.operation_id, times);
    if (mining.noAnki) return json(res, { error: { code: "anki_unavailable", message: "AnkiConnect did not answer", retry_after: 5 } }, 503);
    const op = { operation_id: body.operation_id, kind: body.kind, note_id: 404, media: [], error: null, repeat: times > 1 };
    if (times === 1) return json(res, { ...op, state: "pending", outcome: null, fields: [] }, 202);
    return json(res, { ...op, state: "done", outcome: "attached", fields: ["Picture", "SentenceAudio"] });
  }
  if (path === "/v1/deck") {
    const query = Object.fromEntries(url.searchParams);
    deck.asks.push(query);
    return json(res, deckAnswer(query));
  }
  if (path === "/v1/models") return json(res, { default: "smoke", models: [{ name: "smoke", state: "loaded", held: 1, progress: null, error: null, downloaded: true }] });
  const media = path.match(/^\/v1\/sources\/(src_[0-9a-f]{32})\/(clip|frame)$/);
  if (media && media[2] === "clip") {
    if (!sources.has(media[1])) return json(res, { error: { code: "not_found", message: "no such source" } }, 404);
    mining.clips.push({ source: media[1], ...Object.fromEntries(url.searchParams) });
    res.writeHead(200, { "content-type": "audio/wav", "access-control-allow-origin": "*" });
    return res.end(mediaBytes);
  }
  return json(res, { error: { code: "not_found", message: "no such route" } }, 404);
});
// The fixture JuraCore's event stream (WS /v1/events): the handshake with the token in the
// subprotocol list, then text frames this side sends. What the client sends (pongs, its close) is
// not read.
const events = { sockets: [], refused: 0 };
function sendFrame(socket, message) {
  const payload = Buffer.from(JSON.stringify(message));
  const head = payload.length < 126 ? Buffer.from([0x81, payload.length]) : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 255]);
  socket.write(Buffer.concat([head, payload]));
}
api.server.on("upgrade", (req, socket) => {
  socket.on("error", () => {});
  const protocols = String(req.headers["sec-websocket-protocol"] || "").split(",").map((p) => p.trim());
  const token = (protocols.find((p) => p.startsWith("juracore.token.")) || "").slice("juracore.token.".length);
  if (new URL(req.url, "http://127.0.0.1").pathname !== "/v1/events" || !protocols.includes("juracore.v1") || !access.tokens.has(token)) {
    events.refused++;
    return socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
  }
  const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: juracore.v1\r\n\r\n`);
  const entry = { socket, origin: req.headers.origin || null, protocols, seq: 0, closed: false };
  socket.on("close", () => { entry.closed = true; });
  // A client's close frame (opcode 8) ends the socket; nothing else it sends is read.
  socket.on("data", (chunk) => {
    if ((chunk[0] & 0x0f) === 8) {
      entry.closed = true;
      socket.end();
    }
  });
  events.sockets.push(entry);
  sendFrame(socket, { seq: entry.seq++, type: "hello", data: { grant: [...access.grants.keys()][0] || null, scopes: [], contract: "1.0" } });
});
const closedCore = await listen(() => {});
await new Promise((resolveClose) => closedCore.server.close(resolveClose));
const closedCoreUrl = `http://127.0.0.1:${closedCore.port}`;

// Bridge to the old Shisu-ko server (goes with server/): a fixture of 0.27.2's /health and /sync.
// The run starts on it alone, then JuraCore comes up beside it and must win. The extension's
// default old-server address is the real one's port, which the run never leaves to chance.
const legacy = { syncs: 0, healths: 0, syncsAfterCore: 0, coreOnline: false };
const legacyServer = await listen(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (url.pathname === "/health") {
    legacy.healths++;
    return json(res, { ok: true, version: "0.27.2", model: "smoke-old", default_model: "smoke-old", model_loading: null, model_error: null,
      models: [], device: "cpu", compute_type: "int8", launcher: false, latest: null });
  }
  if (url.pathname === "/sync") {
    legacy.syncs++;
    if (legacy.coreOnline) legacy.syncsAfterCore++;
    const body = await requestBody(req);
    const cues = [{ id: 0, start: 0, end: 3600, text: "古いサーバーの字幕", seg: 0 }];
    return json(res, { ok: true, session: "0123456789ab", status: "ready", error: null, duration: 3600, live: false, covered: [[0, 3600]],
      cues: cues.slice(Math.min(body.since || 0, cues.length)), next: cues.length, heard: null, language_paused: false, mined: [], mined_next: 0 });
  }
  return json(res, { ok: false, error: "not found" }, 404);
});
const legacyUrl = `http://127.0.0.1:${legacyServer.port}`;
const closedLegacy = await listen(() => {});
await new Promise((resolveClose) => closedLegacy.server.close(resolveClose));
const closedLegacyUrl = `http://127.0.0.1:${closedLegacy.port}`;

const html = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body { margin: 0; background: #111; color: white; } #movie_player { position: relative; width: 900px; height: 520px; }
video { width: 900px; height: 520px; background: #222; }
</style></head><body><div id="movie_player" class="html5-video-player"><video class="html5-main-video"></video></div></body></html>`;
let context;
try {
  const launchOptions = {
    headless: true,
    // Muted: a headless Chromium plays the fixture's media through the machine's speakers.
    // No native notifications: on Linux a headless Chromium hands chrome.notifications to the
    // desktop's notification daemon, so the run's "Shisu-ko now runs on JuraCore" popped up on the
    // machine's screen, and a click on it there opened the move page in the run (1 run in 30).
    // Chromium's own notification centre keeps them inside the browser; getAll() still sees them.
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, "--no-sandbox", "--mute-audio",
      "--disable-features=NativeNotifications"],
  };
  if (process.env.CHROMIUM_PATH) launchOptions.executablePath = process.env.CHROMIUM_PATH;
  else launchOptions.channel = "chromium";
  context = await chromium.launchPersistentContext("", launchOptions);
  // Every request the browser makes, the service worker's included (Playwright reports a worker's
  // fetches here in Chromium): the extension must make none beyond this machine.
  const requests = [];
  context.on("request", (request) => requests.push(request.url()));
  const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
  // Exercise the Windows migration path on any host running the browser smoke.
  await worker.evaluate(() => {
    browser.runtime.getPlatformInfo = async () => ({ os: "win", arch: "x86-64" });
  });
  const extensionId = new URL(worker.url()).host;
  const commands = await worker.evaluate(() => new Promise((resolve) => chrome.commands.getAll(resolve)));
  for (const [name, shortcut] of [["toggle-subtitles", "Alt+Shift+S"], ["toggle-transcript", "Alt+Shift+L"], ["mine-current", "Alt+Shift+M"]]) {
    const command = commands.find((entry) => entry.name === name);
    // Chrome spells the same shortcut in the Mac's glyphs (⌥⇧S), so compare the key, not the text.
    const mac = `⌥⇧${shortcut.slice(-1)}`;
    assert.ok(command?.shortcut === shortcut || command?.shortcut === mac,
      `Chrome command ${name} should register ${shortcut}, got ${command?.shortcut}`);
  }
  // ankiAutoSync is what 0.20.0 and 0.21.0 stored for their Anki sync, serverUrl the old server's
  // address: left in a viewer's storage, they must change nothing (no AnkiConnect `sync`, and no
  // request to the address, asserted at the end of the run).
  await worker.evaluate((stored) => new Promise((resolve) => chrome.storage.local.set(stored, resolve)),
    { settings: { coreUrl: closedCoreUrl, serverUrl: closedLegacyUrl, ankiAutoSync: true, ankiUrl: `http://127.0.0.1:${api.port}/anki` } });
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  // With both servers offline on Windows x64, the line names JuraCore.
  await poll(() => popup.locator("#server-status").textContent(), (value) => value === "JuraCore offline");
  assert.equal(await popup.locator("#coreUrl").inputValue(), closedCoreUrl);
  await popup.locator("details").last().locator("summary").click();
  // Bridge: the old server alone answers. The popup says so in 0.27.2's words, and offers
  // the migration once in the popup and in a notification.
  await popup.locator("#serverUrl").fill(legacyUrl);
  await popup.locator("#serverUrl").dispatchEvent("change");
  await poll(() => popup.locator("#server-status").textContent(), (value) => value === "Server online", 8000);
  assert.equal(await popup.locator("#server-detail").textContent(), "smoke-old · cpu · int8");
  assert.equal(await popup.locator("#juracore-banner").isVisible(), true, "the migration banner is visible on Windows x64");
  const nagged = await worker.evaluate(() => new Promise((resolve) => chrome.notifications.getAll(resolve)));
  assert.ok(nagged["shisuko-juracore"], "one notification says Shisu-ko moved");
  const legacyTab = await context.newPage();
  await legacyTab.route("https://www.youtube.com/watch**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: html }));
  await legacyTab.goto("https://www.youtube.com/watch?v=legacyVid01");
  await legacyTab.evaluate(async () => {
    const video = document.querySelector("video");
    const canvas = document.createElement("canvas");
    canvas.width = 900; canvas.height = 520;
    canvas.getContext("2d").fillRect(0, 0, 900, 520);
    video.muted = true;
    video.srcObject = canvas.captureStream(10);
    await video.play();
  });
  await poll(() => legacyTab.locator(".shisuko-subtext").textContent().catch(() => ""), (value) => value.includes("古いサーバーの字幕"), 10000);
  assert.ok(legacy.syncs > 0, "the content script reached the old server");
  await legacyTab.close();
  await popup.locator("#coreUrl").fill(`http://127.0.0.1:${api.port}`);
  await popup.locator("#pauseOnHover").check();
  // The word colours: the deck and its hint come from JuraCore's /v1/deck.
  await popup.locator("#cardStatus").check();
  await popup.locator("#pitchAccent").check();
  await popup.locator("#showTranscript").check();
  // The first answer from JuraCore: Shisu-ko asks for access, and the popup says JuraCore waits for
  // the viewer, with the toolbar badge and a notification for a viewer who is not in the popup.
  await poll(() => popup.locator("#server-status").textContent(), (value) => value === "Waiting for access", 5000);
  assert.match(await popup.locator("#server-detail").textContent(), /JuraCore asks you to allow Shisu-ko/);
  assert.equal(await worker.evaluate(() => chrome.action.getBadgeText({})), "!");
  const asked = await worker.evaluate(() => new Promise((resolve) => chrome.notifications.getAll(resolve)));
  assert.ok(asked["shisuko-access"], "the access notification is up while JuraCore waits");
  assert.equal(access.requests.length, 1);
  assert.deepEqual(access.requests[0].body, { name: "Shisu-ko", description: "Live Japanese subtitles on YouTube, mined into Anki",
    scopes: ["transcribe", "media", "anki.read", "anki.write", "models"] }, "Chrome names no add-on id");
  assert.equal(access.requests[0].origin, `chrome-extension://${extensionId}`, "the request carries the extension's own origin");
  // The fixture approves at the first poll, a couple of seconds on.
  await poll(() => popup.locator("#server-status").textContent(), (value) => value === "JuraCore online", 8000);
  // Bridge: JuraCore answers beside the old server, and wins; the move banner goes.
  legacy.coreOnline = true;
  assert.equal(await popup.locator("#juracore-banner").isVisible(), false, "no nag while JuraCore answers");
  assert.equal(await popup.locator("#server-detail").textContent(), "JuraCore 0.0.0-smoke · contract 1.0");
  assert.equal(await worker.evaluate(() => chrome.action.getBadgeText({})), "");
  assert.ok(infoCount > 0, "the popup's status must reach the fixture JuraCore");
  await poll(() => popup.locator("#deck-hint").textContent(), (value) => value === "Looking at Smoke::Mining", 8000);
  // The model suggestions are JuraCore's registry, and its default names the placeholder.
  await poll(() => popup.locator("#model").getAttribute("placeholder"), (value) => value === "smoke (JuraCore default)", 5000);
  assert.deepEqual(await popup.locator("#model-suggestions option").evaluateAll((options) => options.map((o) => o.value)), ["smoke"]);
  await popup.close();

  const openWatch = async (id, options = {}) => {
    const tab = await context.newPage();
    await tab.route("https://www.youtube.com/watch**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: html }));
    await tab.goto(`https://www.youtube.com/watch?v=${id}`);
    await tab.evaluate(async ({ mediaUrl }) => {
      const video = document.querySelector("video");
      if (mediaUrl) video.src = mediaUrl;
      const canvas = document.createElement("canvas");
      canvas.width = 900; canvas.height = 520;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#234"; ctx.fillRect(0, 0, canvas.width, canvas.height);
      video.muted = true;
      if (!mediaUrl) video.srcObject = canvas.captureStream(10);
      await video.play();
    }, { mediaUrl: options.media ? mediaDataUrl : null });
    await tab.locator(".shisuko-subtext").waitFor({ timeout: 10000 });
    return tab;
  };

  const page = await openWatch(videoId);
  await poll(() => page.locator(".shisuko-subtext").textContent(), (value) => value.includes("これはテスト字幕です"), 10000);
  assert.ok(syncCount > 0, "content script must reach the fixture JuraCore");
  assert.equal(access.unauthorized, 0, "every call after the approval carries the token");
  // The poll that fetched the token was proved by the request's secret, and the token went only
  // after the grant's own proof.
  assert.deepEqual(access.order.slice(0, 2), ["request-proof", "poll"], "the poll proved the server before it sent its secret");
  assert.equal(access.order.filter((step) => step !== "request-proof" && step !== "poll")[0], "proof", "the server proved itself before the first token went out");

  // The word colours from JuraCore's rows: テスト new with its heiban overbar, 字幕 learned.
  const marks = () => page.locator(".shisuko-subtext .shisuko-word").evaluateAll((spans) => spans.map((s) => [s.textContent, s.dataset.status || null, s.dataset.pitch || null]));
  await poll(marks, (value) => JSON.stringify(value) === JSON.stringify([["テスト", "new", "heiban"], ["字幕", "learned", "atamadaka"]]), 10000);
  assert.deepEqual(deck.asks[0], { name: "", word: "", pitch: "" }, "the automatic deck, words.js's default fields, nothing held");
  await poll(() => deck.asks.some((q) => q.since === "smoke.1"), Boolean, 6000); // the next ask names the token held
  // A card reviewed: the next answer is that row alone, and the line follows it.
  deck.rows.set(1, [1, "テスト", "", "learned", "heiban"]);
  deck.changed.set(++deck.version, [1]);
  await poll(marks, (value) => value[0] && value[0][1] === "learned", 10000);
  assert.equal(await page.locator(".shisuko-transcript").evaluate((el) => !el.classList.contains("shisuko-hidden")), true);

  const video = page.locator("video");
  const subBox = await page.locator(".shisuko-sub").boundingBox();
  assert.ok(subBox, "subtitle must have a layout box");
  await page.mouse.move(subBox.x + subBox.width / 2, subBox.y + subBox.height / 2);
  await poll(() => video.evaluate((el) => el.paused), (value) => value, 3000);
  const box = await video.boundingBox();
  assert.ok(box, "fixture video must have a layout box");
  await page.mouse.move(box.x + 10, box.y + 10);
  await poll(() => video.evaluate((el) => !el.paused), (value) => value, 3000);

  // Drag the subtitle's grip to each dock: the box follows the pointer, snaps to the nearest dock
  // on release, and the dock is saved. The fixture player sits at the page's top left, so there
  // is room to its right for vertical columns outside it, and the window bottom lies below it.
  const viewport = page.viewportSize();
  const dragGrip = async (x, y) => {
    const sub = await page.locator(".shisuko-sub").boundingBox();
    await page.mouse.move(sub.x + sub.width / 2, sub.y + sub.height / 2);
    const grip = await poll(() => page.locator(".shisuko-drag").boundingBox(), (value) => !!value && value.width > 0, 3000);
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(grip.x + grip.width / 2 + 10, grip.y + grip.height / 2 + 10, { steps: 3 });
    assert.equal(await page.locator(".shisuko-dock-target").count() >= 4, true, "the docks show while dragging");
    await page.mouse.move(x, y, { steps: 8 });
    await page.mouse.up();
    assert.equal(await page.locator(".shisuko-dock-target").count(), 0, "the targets go with the release");
  };
  const storedDock = () => worker.evaluate(() => new Promise((resolveDock) => chrome.storage.local.get("settings", (got) => resolveDock(got.settings?.subDock))));
  const playerRect = await page.locator("#movie_player").boundingBox();
  await dragGrip(playerRect.x + playerRect.width + 60, playerRect.y + 200);
  await poll(storedDock, (value) => value === "video-right", 3000);
  const right = await page.locator(".shisuko-sub").evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { mode: getComputedStyle(el).writingMode, orientation: getComputedStyle(el).textOrientation,
      left: r.left, outside: !!el.closest(".shisuko-outside") };
  });
  assert.equal(right.mode, "vertical-rl");
  assert.equal(right.orientation, "upright", "digits, ? and ! stand upright in the column");
  assert.equal(right.outside, true, "the right dock lives outside the player");
  assert.ok(right.left >= playerRect.x + playerRect.width, `the column must stand right of the video (left ${right.left})`);
  await dragGrip(playerRect.x + playerRect.width / 2, viewport.height - 10);
  await poll(storedDock, (value) => value === "window-bottom", 3000);
  const windowBottom = await page.locator(".shisuko-sub").evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { mode: getComputedStyle(el).writingMode, bottom: r.bottom };
  });
  assert.equal(windowBottom.mode, "horizontal-tb");
  assert.ok(windowBottom.bottom > playerRect.y + playerRect.height && windowBottom.bottom <= viewport.height,
    `the box must sit below the video at the window's bottom (bottom ${windowBottom.bottom})`);
  await dragGrip(playerRect.x + playerRect.width / 2, playerRect.y + playerRect.height * 0.85);
  await poll(storedDock, (value) => value === "video-bottom", 3000);
  assert.equal(await page.locator(".shisuko-sub").evaluate((el) => !!el.closest(".shisuko-root")), true);
  assert.equal(await page.locator(".shisuko-outside").evaluate((el) => el.classList.contains("shisuko-hidden")), true);
  // A press without a move is a click, and moves nothing.
  const grip = await page.locator(".shisuko-drag").boundingBox();
  if (grip) {
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.up();
    assert.equal(await storedDock(), "video-bottom");
  }
  await page.mouse.move(box.x + 10, box.y + 10);
  await poll(() => video.evaluate((el) => !el.paused), (value) => value, 3000);

  // The session's enrichment registration: the popup's Anki settings, sent once.
  const registered = await poll(() => mining.registrations.find((r) => r.source === sourceOf(videoId)), Boolean, 5000);
  assert.deepEqual(registered.body, { auto: true, fields: { word: "", sentence: "", sentence_audio: "SentenceAudio", picture: "Picture" }, audio: { format: "mp3", pad_ms: 200 } });

  // JuraCore attaches a Yomitan card by itself and says so on its event stream: the service
  // worker holds one socket, with the token in the subprotocol list, and the outcome for this
  // tab's session is this page's toast.
  const stream = await poll(() => events.sockets.find((e) => !e.closed), Boolean, 10000);
  assert.equal(stream.origin, `chrome-extension://${extensionId}`, "the socket carries the extension's origin");
  assert.equal(stream.protocols[0], "juracore.v1");
  assert.equal(events.refused, 0);
  assert.equal(events.sockets.filter((e) => !e.closed).length, 1, "one socket, not one per sync");
  const sessionId = [...sessions].find(([, s]) => s.source === sourceOf(videoId) && !s.closed)[0];
  sendFrame(stream.socket, { seq: stream.seq++, type: "mining.outcome", session: sessionId, data: { note_id: 1, status: "attached", message: "Added SentenceAudio + Picture to the new Anki card" } });
  await poll(() => page.locator(".shisuko-toast").textContent(), (value) => value === "Added SentenceAudio + Picture to the new Anki card", 5000);

  // The viewer's mine: a line's button is one JuraCore operation, attaching to the newest card
  // explicitly, with the line it was about. The fixture answers the first ask 202 pending; the
  // repeat carries the same operation id, and the done answer is the toast.
  await page.locator(".shisuko-line-mine").first().click({ force: true });
  const mined = await poll(() => mining.bodies.find((body) => body.selection.source === sourceOf(videoId)), Boolean, 10000);
  assert.match(mined.operation_id, /^[0-9a-f]{32}$/);
  assert.equal(sessions.get(mined.selection.session)?.source, sourceOf(videoId), "the session it was read in, as a hint");
  assert.deepEqual({ ...mined, operation_id: "x" }, { operation_id: "x", kind: "attach",
    attach: { newest: true, fields: { word: "", sentence: "", sentence_audio: "SentenceAudio", picture: "Picture" } },
    selection: { source: sourceOf(videoId), view: { kind: "cues" }, item: "0123456789abcdef:1", range: [0, 3600], text: "これはテスト字幕です", session: mined.selection.session } });
  await poll(() => page.locator(".shisuko-toast").textContent(), (value) => value === "Added Picture + SentenceAudio to the newest Anki card", 10000);
  assert.equal(mining.asked.get(mined.operation_id), 2, "asked again after the 202, with the same id");
  await page.waitForTimeout(2500);
  assert.equal(mining.asked.get(mined.operation_id), 2, "an answered mine is not sent again");

  // No Anki to mine into: JuraCore answers anki_unavailable, and the line goes to Downloads, the
  // frame the tab drew at the mine plus JuraCore's clip.
  mining.noAnki = true;
  await page.locator(".shisuko-line-mine").first().click({ force: true });
  await poll(() => page.locator(".shisuko-toast").textContent(), (value) => value === "No Anki to mine into: saved the picture and the audio to Downloads/shisu-ko-mining", 10000);
  assert.deepEqual(mining.clips.map((clip) => [clip.source, clip.format]), [[sourceOf(videoId), "mp3"]]);
  const saved = await poll(() => worker.evaluate(() => new Promise((resolve) => chrome.downloads.search({}, resolve))),
    (items) => items.length === 2 && items.every((item) => item.state === "complete"), 10000);
  // Playwright keeps a download under a name of its own, so the file names are background.test.js's
  // to hold; here the types and the bytes.
  assert.deepEqual(saved.map((item) => item.mime).sort(), ["audio/wav", "image/jpeg"]);
  assert.ok(saved.every((item) => item.fileSize > 0), "both files have bytes");
  mining.noAnki = false;

  // The popup's Anki settings reach JuraCore as the registration; the extension itself writes nothing.
  const cdp = await context.newCDPSession(page);
  const ankiPopup = await context.newPage();
  await ankiPopup.goto(`chrome-extension://${extensionId}/popup.html`);
  await ankiPopup.locator("details").last().locator("summary").click();
  await ankiPopup.locator("#autoMine").uncheck();
  await ankiPopup.locator("#ankiImageField").fill("picture");
  await ankiPopup.locator("#ankiAudioField").fill("sentenceAudio");
  await ankiPopup.locator("#ankiSentenceField").fill("Sentence");
  await ankiPopup.locator("#ankiSentenceField").press("Tab"); // a text field saves on its change event
  await ankiPopup.locator("#clipFormat").selectOption("wav");
  await ankiPopup.locator("#enabled").check();
  await ankiPopup.waitForTimeout(400);
  await ankiPopup.close();
  const changed = await poll(() => mining.registrations.filter((r) => r.source === sourceOf(videoId)).at(-1), (r) => r?.body.fields.picture === "picture" && r.body.audio.format === "wav" && r.body.fields.sentence === "Sentence", 10000);
  assert.deepEqual(changed.body, { auto: false, fields: { word: "", sentence: "Sentence", sentence_audio: "sentenceAudio", picture: "picture" }, audio: { format: "wav", pad_ms: 200 } });
  await page.goto("about:blank");

  // Force the MV3 worker down, then reopen the popup. This catches code that only
  // appears to persist settings while the original worker remains in memory.
  const targets = await cdp.send("Target.getTargets");
  const serviceTarget = targets.targetInfos.find((target) => target.type === "service_worker" && target.url.startsWith(`chrome-extension://${extensionId}/`));
  assert.ok(serviceTarget, "extension service worker target should exist");
  const oldTargetId = serviceTarget.targetId;
  await worker.evaluate(() => { globalThis.__shisukoSmokeGeneration = "before-stop"; });
  await cdp.send("ServiceWorker.enable");
  await cdp.send("ServiceWorker.stopAllWorkers");
  await poll(async () => {
    const state = await cdp.send("Target.getTargets");
    return state.targetInfos.some((target) => target.targetId === oldTargetId);
  }, (present) => !present, 5000);

  const popupAfterRestart = await context.newPage();
  await popupAfterRestart.goto(`chrome-extension://${extensionId}/popup.html`);
  assert.equal(await popupAfterRestart.locator("#coreUrl").inputValue(), `http://127.0.0.1:${api.port}`);
  const restartedTarget = await poll(async () => {
    const state = await cdp.send("Target.getTargets");
    return state.targetInfos.find((target) => target.type === "service_worker" && target.url.startsWith(`chrome-extension://${extensionId}/`));
  }, (target) => !!target, 5000);
  const restartedWorker = context.serviceWorkers().find((candidate) => candidate.url().startsWith(`chrome-extension://${extensionId}/`));
  assert.ok(restartedWorker, `restarted worker target missing: ${JSON.stringify(restartedTarget)}`);
  assert.equal(await restartedWorker.evaluate(() => globalThis.__shisukoSmokeGeneration), undefined, "worker must have a fresh global after suspension");
  assert.equal(await popupAfterRestart.locator("#ankiImageField").inputValue(), "picture", "the Anki settings outlive the worker");
  await popupAfterRestart.close();

  // Two YouTube tabs at once: only the one the viewer is looking at may drive JuraCore.
  const statusPopup = await context.newPage();
  await statusPopup.goto(`chrome-extension://${extensionId}/popup.html`);
  await statusPopup.locator("#showStatus").uncheck();
  await statusPopup.waitForTimeout(400);
  await statusPopup.close();

  const first = await openWatch(videoId);
  const firstText = first.locator(".shisuko-subtext");
  const firstStatus = first.locator(".shisuko-status");
  await poll(() => firstText.textContent(), (value) => value.includes("これはテスト字幕です"), 10000);
  const second = await openWatch(secondVideoId);
  const secondText = second.locator(".shisuko-subtext");
  const secondStatus = second.locator(".shisuko-status");
  await poll(() => secondText.textContent(), (value) => value.includes("これはテスト字幕です"), 10000);

  const visible = (locator) => locator.evaluate((el) => !el.classList.contains("shisuko-hidden"));
  const seen = (id) => syncSeen.get(id) || 0;
  const grewOnlyFor = async (holderId, standbyId, by) => {
    const mark = new Map(syncSeen);
    await poll(() => seen(holderId), (count) => count >= (mark.get(holderId) || 0) + by, 10000);
    assert.equal(seen(standbyId), mark.get(standbyId) || 0,
      `${standbyId} must not reach JuraCore while ${holderId} holds the sync right ` +
      `(saw ${seen(standbyId)}, expected ${mark.get(standbyId) || 0})`);
  };

  await first.bringToFront();
  await poll(() => secondStatus.textContent(), (value) => value.includes("another tab"), 8000);
  assert.equal(await visible(secondStatus), true, "the standby line must show even with showStatus off");
  await grewOnlyFor(videoId, secondVideoId, 4);

  // Focus moves, the right follows it.
  await second.bringToFront();
  await poll(() => firstStatus.textContent(), (value) => value.includes("another tab"), 8000);
  assert.equal(await visible(firstStatus), true, "the standby line must show even with showStatus off");
  await grewOnlyFor(secondVideoId, videoId, 3);
  assert.match(await firstText.textContent(), /これはテスト字幕です/,
    "a tab on standby must keep the subtitle it already had");

  // Coming back must not cost the cues: the tab's session closed when it lost the right, and the
  // new one answers the full set, which must land on the line it kept meanwhile.
  await first.bringToFront();
  assert.match(await firstText.textContent(), /これはテスト字幕です/,
    "the returning tab must still show its cue");
  await grewOnlyFor(videoId, secondVideoId, 3);
  assert.match(await firstText.textContent(), /これはテスト字幕です/,
    "the returning tab must still show its cue after syncing again");

  // JuraCore hears a language that is not the subtitle language and stops.
  languagePaused = true;
  const paused = await poll(() => firstStatus.textContent(), (value) => value.includes("not in the subtitle language"), 8000);
  assert.match(paused, /hearing en/, `language-paused line must name the language heard (got "${paused}")`);
  assert.equal(await visible(firstStatus), true, "the language-paused line must show even with showStatus off");
  languagePaused = false;
  await poll(() => visible(firstStatus), (shown) => !shown, 8000);

  // Four displayed cues of one result. A finite local WAV makes trusted keyboard events seek the
  // packaged media element, and the second transcript row drives the full UI mine: the request
  // names that row's cue alone, by its result and id.
  const regressionPopup = await context.newPage();
  await regressionPopup.goto(`chrome-extension://${extensionId}/popup.html`);
  await regressionPopup.locator("details").last().locator("summary").click();
  await regressionPopup.locator("#clipPaddingMs").focus();
  await regressionPopup.keyboard.press("Home");
  await regressionPopup.locator("#enabled").check();
  await regressionPopup.waitForTimeout(700);
  const regression = await openWatch(regressionVideoId, { media: true });
  await regression.evaluate(() => { const video = document.querySelector("video"); video.pause(); video.currentTime = 5; });
  await poll(() => regression.locator(".shisuko-subtext").textContent(), (value) => value.includes("狙った字幕"), 10000);
  const seek = async (time, key, expected) => {
    await regression.evaluate((value) => { document.querySelector("video").currentTime = value; }, time);
    await regression.keyboard.press(key);
    await poll(() => regression.locator("video").evaluate((video) => ({ time: video.currentTime, seeking: video.seeking })), (state) => !state.seeking && Math.abs(state.time - expected) < 0.01);
  };
  await seek(5.75, "ArrowLeft", 1.85);
  await seek(5.5, "ArrowRight", 6.1);
  await seek(7.5, "ArrowLeft", 6.1);
  await seek(6.5, "ArrowRight", 7.85);
  await regression.locator(".shisuko-line").nth(1).hover();
  await regression.locator(".shisuko-line-mine").nth(1).click();
  const selected = await poll(() => mining.bodies.find((body) => body.selection.source === sourceOf(regressionVideoId)), Boolean, 10000);
  assert.equal(selected.selection.item, "0123456789abcdef:11", "the row's own cue (狙った字幕)");
  assert.deepEqual(selected.selection.range, [4.5, 6]);
  assert.equal(mining.registrations.filter((r) => r.source === sourceOf(regressionVideoId)).at(-1).body.audio.pad_ms, 0);
  await poll(() => regression.locator(".shisuko-toast").textContent(), (value) => value.includes("Added Picture + SentenceAudio"), 10000);
  await regression.close();
  await regressionPopup.close();

  assert.deepEqual(anki.actions, [], `the extension called AnkiConnect: ${anki.actions.join(", ")}`);
  assert.equal(access.requests.length, 1, "asked for access once, and the token outlived the worker");
  assert.equal(access.unauthorized, 0);
  // One proof per connection: the first, and one per service worker the run restarted.
  const proofs = access.order.filter((step) => step === "proof").length;
  assert.ok(proofs >= 1 && proofs <= 3, `proofs ${proofs}: once per connection, not once per call`);
  assert.deepEqual([...access.origins], [`chrome-extension://${extensionId}`], "every request carried the extension's origin");
  // The log sees the worker: every /v1/info went out from it.
  assert.ok(requests.some((url) => url.startsWith(`http://127.0.0.1:${api.port}/v1/info`)), "the request log must see the service worker's fetches");
  // Bridge: the old server, still running, got no sync once JuraCore answered, and the real one's
  // port was never asked.
  assert.equal(legacy.syncsAfterCore, 0, "JuraCore wins when both answer");
  assert.ok(!requests.some((url) => url.startsWith("http://127.0.0.1:8790/")), "the real old server's port is never asked");
  // The fixture's YouTube pages are answered by page.route() inside the browser; no other host is
  // reached, GitHub least of all.
  const local = /^(chrome-extension:|data:|blob:|http:\/\/127\.0\.0\.1:\d+\/|https:\/\/www\.youtube\.com\/watch\?v=)/;
  const remote = requests.filter((url) => !local.test(url));
  assert.deepEqual(remote, [], `the extension reached beyond this machine: ${remote.join(", ")}`);
  console.log(`browser smoke passed (syncs=${syncCount}, event sockets=${events.sockets.length}, requests=${requests.length}, remote=0, AnkiConnect calls=${anki.actions.length}, deck asks=${deck.asks.length}, mines=${mining.bodies.length}, ` +
    `${[...syncSeen].map(([id, count]) => `${id}=${count}`).join(" ")})`);
} finally {
  await context?.close();
  for (const entry of events.sockets) entry.socket.destroy();
  await new Promise((resolveClose) => api.server.close(resolveClose));
  await new Promise((resolveClose) => legacyServer.server.close(resolveClose));
}
