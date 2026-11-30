"use strict";

/*
 * BRIDGE TO THE SHISU-KO SERVER. Delete this file, legacy-popup.js and every line marked
 * "bridge:" when server/ leaves the repository.
 *
 * The extension is a JuraCore client. A viewer still running the old Shisu-ko server (server/,
 * 0.27.2's API: /health, /sync, /clip, POST /update) keeps working through this file: each
 * function here answers in the shape background.js gives the content script and the popup for
 * JuraCore, so neither of those knows which server answered. JuraCore wins when both answer.
 *
 * Loaded before background.js (manifest background.scripts, service-worker.js); its functions
 * call background.js's helpers (getSettings, coreInfo, deckRequest, takeDeck, notify, ...) at
 * run time, when both files are in.
 */

// ------------------------------------------------------------------ which server answers

// How long a verdict holds. JuraCore started while the old server runs takes over within this,
// and an old server's tab costs one refused connection to JuraCore's port per verdict.
const BACKEND_TTL_MS = 5000;
function legacyOfflineText(os) {
  return os === "win"
    ? "Shisu-ko server offline. Start it with server/run.cmd or docker/up.cmd"
    : "Shisu-ko server offline. Start it with server/run.sh";
}
const CORE_OFFLINE_TEXT = "JuraCore is not running. Start it from the Shisu-ko popup, or install it";
// The page the nag links to: how to move from the old server to JuraCore.
const MIGRATION_URL = "https://github.com/Multysquid/shisu-ko/blob/v0.31.0/docs/juracore.md";
const NAG_NOTIFICATION = "shisuko-juracore";
const NAG_KEY = "juracoreNagShown"; // storage.local: the extension version the nag was shown for

let backendCache = null; // {at, kind: "juracore" | "legacy" | "none", health, addresses}
let platformInfo;

async function platform() {
  if (platformInfo === undefined) {
    try {
      platformInfo = await browser.runtime.getPlatformInfo() || null;
    } catch (err) {
      platformInfo = null;
    }
  }
  return platformInfo;
}

// A missing OS leaves the guidance on JuraCore but suppresses the migration notification.
function supportsJuraCore(info) {
  if (!info || !info.os) return null;
  return (info.os === "linux" || info.os === "win") && (!info.arch || info.arch === "x86-64");
}

async function offlineText(info = undefined) {
  if (info === undefined) info = await platform();
  return supportsJuraCore(info) === false ? legacyOfflineText(info.os) : CORE_OFFLINE_TEXT;
}

// The old server's /health, as 0.27.2 answers it: ok, a version and the model fields. Anything
// else on its port is not the Shisu-ko server.
function isShisukoHealth(data) {
  return !!data && typeof data === "object" && data.ok === true && typeof data.version === "string" && !!data.version && Object.hasOwn(data, "model");
}

// The two addresses a verdict was judged at.
function backendAddresses(settings) {
  return `${coreBase(settings)} ${legacyBase(settings)}`;
}

// JuraCore when /v1/info names it (compatible or not: its own status line says what is wrong),
// else the old server when its /health answers as one, else none. `fresh` skips the cache.
// Only an answer is kept: with nothing answering, every ask looks again (two refused connections
// on this machine), so whichever server starts is seen at the next tick.
// A verdict holds only for the addresses it was judged at. A choice still under way when the
// viewer saves a new address would otherwise land after the check at the new one and stand in
// for it until the TTL ran out: the popup's status and the move banner flipped back to the old
// server for five seconds. Such a choice is made again at the new addresses instead.
async function chooseBackend(fresh) {
  const addresses = backendAddresses(await getSettings());
  if (!fresh && backendCache && backendCache.kind !== "none" && backendCache.addresses === addresses && Date.now() - backendCache.at < BACKEND_TTL_MS) {
    return backendCache.kind;
  }
  const before = backendCache ? backendCache.kind : null;
  const res = await coreInfo(fresh ? 0 : INFO_TTL_MS);
  let kind = "none";
  let health = null;
  if (res.ok && res.info.service === "juracore") kind = "juracore";
  else {
    const h = await legacyHealth();
    if (h.ok) {
      kind = "legacy";
      health = h.data;
    }
  }
  if (backendAddresses(await getSettings()) !== addresses) return chooseBackend(true);
  backendCache = { at: Date.now(), kind, health, addresses };
  if (before === "legacy" && kind !== "legacy") await setBadge(false, "1"); // the update badge was the old server's
  if (kind === "legacy") await nagOnce();
  return kind;
}

// A request on the chosen server found nothing: the next one chooses again.
function forgetBackend() {
  backendCache = null;
}

// ------------------------------------------------------------------ the nag

// One notification per extension version on a platform with a JuraCore installer.
async function nagOnce() {
  if (!supportsJuraCore(await platform())) return false;
  const version = extensionVersion() || "";
  try {
    const stored = await browser.storage.local.get(NAG_KEY);
    if (stored && stored[NAG_KEY] === version) return false;
    await browser.storage.local.set({ [NAG_KEY]: version });
  } catch (err) {
    return false;
  }
  return notify(NAG_NOTIFICATION, "Shisu-ko now runs on JuraCore", "Your old server still works, for now. Click for the steps to move.");
}

function openMigrationPage() {
  try {
    return Promise.resolve(browser.tabs.create({ url: MIGRATION_URL })).catch(() => {});
  } catch (err) {
    return Promise.resolve();
  }
}

// ------------------------------------------------------------------ requests

// This computer only, any port (the Docker image publishes 8790 on loopback too), as for JuraCore:
// the host permissions reach nothing else on these schemes but YouTube, which is no server.
function legacyBase(settings) {
  const value = String((settings && settings.serverUrl) || "").trim().replace(/\/+$/, "");
  return CORE_URL_RE.test(value) ? value : DEFAULT_SETTINGS.serverUrl;
}

// One request to the old server: {ok, data} or {ok: false, error, data, offline}; never rejects.
async function legacyRequest(path, body, timeout = REQUEST_TIMEOUT_MS) {
  const settings = await getSettings();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const init = { method: body === undefined ? "GET" : "POST", signal: controller.signal, headers: {} };
    if (body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const res = await fetch(legacyBase(settings) + path, init);
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch (err) {
      return { ok: false, error: "Server returned a non-JSON response" };
    }
    if (path === "/sync") forgetStart();
    if (!res.ok) return { ok: false, error: (data && data.error) || `HTTP ${res.status}`, data };
    return { ok: true, data };
  } catch (err) {
    const timedOut = err && err.name === "AbortError";
    return { ok: false, offline: true, error: timedOut ? "Server timed out" : "Server unreachable" };
  } finally {
    clearTimeout(timer);
  }
}

// GET /health, followed by the update check: {ok, data} for the Shisu-ko server only.
async function legacyHealth(query = "") {
  const res = await legacyRequest(`/health${query}`);
  if (!res.ok || !isShisukoHealth(res.data)) {
    if (!query) await noteHealth(null);
    return { ok: false, offline: !!res.offline, error: res.ok ? "Not the Shisu-ko server" : res.error };
  }
  forgetStart(); // the server the launch waited for is up
  if (!query) await noteHealth(res.data);
  return res;
}

// ------------------------------------------------------------------ the sync

// The cursor the content script keeps for the old server: its session token and `next`. Any
// other cursor (JuraCore's, none, a session gone) asks for every cue from the start.
const LEGACY_CURSOR_RE = /^shisuko:([0-9a-f]{1,40}):(\d{1,9})$/;

function legacyCursor(session, next) {
  return `shisuko:${session}:${next}`;
}

// The popup's mining settings, from the enrichment registration's shape back to /sync's `anki`.
function legacyAnki(anki) {
  if (!anki || typeof anki !== "object") return undefined;
  const fields = anki.fields && typeof anki.fields === "object" ? anki.fields : {};
  const audio = anki.audio && typeof anki.audio === "object" ? anki.audio : {};
  const name = (value) => (typeof value === "string" ? value.trim() : "");
  return {
    auto: !!anki.auto,
    ...(anki.context === true ? { context: true } : {}),
    picture: name(fields.picture),
    audio: name(fields.sentence_audio),
    sentence: name(fields.sentence),
    word: name(fields.word),
    pad_ms: Math.max(0, Math.min(2000, Math.round(Number(audio.pad_ms) || 0))),
    format: audio.format === "wav" ? "wav" : "mp3",
  };
}

const WORKING = new Set(["pending", "downloading", "decoding", "evicted"]);

// The old /sync answer as JuraCore's SyncResponse (the part content.js reads).
function legacySyncData(d, model, cursor, full) {
  const status = String(d.status || "");
  const notices = [];
  if (typeof d.model_error === "string" && d.model_error) notices.push({ requested: model, actual: null, message: d.model_error });
  else if (typeof d.model_loading === "string" && d.model_loading) {
    notices.push({ requested: model, actual: d.model_loading, message: `Loading model ${d.model_loading}… (a first use downloads it)` });
  }
  const cues = (Array.isArray(d.cues) ? d.cues : [])
    .filter((c) => c && Number.isSafeInteger(c.id) && typeof c.text === "string")
    .map((c) => ({ id: String(c.id), start: c.start, end: c.end, text: c.text }));
  return {
    session: d.session,
    status: {
      state: status === "evicted" ? "pending" : status,
      done: status === "ready",
      working: WORKING.has(status),
      error: status === "error" ? { message: typeof d.error === "string" && d.error ? d.error : "error" } : null,
    },
    language: { paused: d.language_paused === true, heard: typeof d.heard === "string" ? d.heard : null },
    source: { live: d.live === true, duration: Number.isFinite(d.duration) ? d.duration : undefined },
    views: { [CUE_VIEW]: { cursor, full, remove: [], add: cues } },
    coverage: (Array.isArray(d.covered) ? d.covered : []).filter((r) => Array.isArray(r) && r.length === 2).map((span) => ({ span })),
    notices,
  };
}

// What the background remembers per video for the old server: the last playhead and Anki
// settings a sync carried (a mine's /sync repeats them, so it moves nothing), and the cursor into
// the mining log, whose notes the server attached by itself become toasts.
const legacyVideos = new Map(); // video id -> {t, paused, model, anki, minedSince}

function legacyVideo(videoId) {
  let v = legacyVideos.get(videoId);
  if (!v) {
    v = { t: 0, paused: false, model: "", anki: undefined, minedSince: null };
    legacyVideos.set(videoId, v);
    while (legacyVideos.size > 16) legacyVideos.delete(legacyVideos.keys().next().value);
  }
  return v;
}

// The holder tab's sync on the old server: one /sync, its `deck` taken here as 0.27.2 did, its
// mining log read for the automatic attaches, the rest translated.
async function legacySyncTab(tabId, body) {
  const videoId = body && body.video_id;
  if (typeof videoId !== "string" || !VIDEO_ID_RE.test(videoId)) return { ok: false, error: "Not a YouTube video id" };
  const settings = await getSettings();
  const model = typeof body.model === "string" ? body.model.trim() : "";
  const held = typeof body.cursor === "string" ? body.cursor.match(LEGACY_CURSOR_RE) : null;
  const v = legacyVideo(videoId);
  v.t = Math.max(0, Number(body.playhead) || 0);
  v.paused = !!body.paused;
  v.model = model;
  v.anki = legacyAnki(body.anki);
  const deck = wordColoursOn(settings) ? deckRequest(settings) : null;
  const asked = deckState;
  const request = { video_id: videoId, t: v.t, paused: v.paused, since: held ? Number(held[2]) : 0, model };
  if (v.anki) request.anki = v.anki;
  request.mined_since = v.minedSince;
  if (deck) request.deck = deck;
  const res = await legacyRequest("/sync", request);
  if (!res.ok) {
    if (res.offline) {
      forgetBackend();
      const text = await offlineText();
      return { ok: false, offline: true, error: text, offlineText: text };
    }
    return { ok: false, code: "legacy", error: res.error, data: { error: { message: res.error } } };
  }
  const d = res.data && typeof res.data === "object" ? res.data : {};
  if (deck && deckState === asked && d.deck && typeof d.deck === "object") {
    takeDeck(d.deck.status === "off" ? { ...d.deck, status: "unavailable" } : d.deck);
  }
  const toasts = [];
  if (Number.isSafeInteger(d.mined_next)) v.minedSince = d.mined_next;
  for (const event of Array.isArray(d.mined) ? d.mined : []) {
    // The viewer's own mine is answered through legacyMine(); an automatic attach that went
    // wrong is the server log's business, not a toast's.
    if (event && event.ok && !event.nonce) toasts.push({ text: String(event.message || "Mined"), kind: "ok" });
  }
  const session = typeof d.session === "string" ? d.session : "";
  // A cursor of another session (a restart, a model switch) asked with a `since` that means
  // nothing here: the cues go, and the next sync asks from 0, as 0.27.2 did.
  const sameSession = !!held && held[1] === session;
  const restarted = !!held && !sameSession;
  const cursor = legacyCursor(session, restarted ? 0 : Number.isSafeInteger(d.next) ? d.next : 0);
  const data = legacySyncData(restarted ? { ...d, cues: [] } : d, model, cursor, !sameSession);
  return { ok: true, data, opened: !sameSession, ankiError: typeof d.anki_error === "string" && d.anki_error ? d.anki_error : null, noEngine: false, toasts, legacy: true };
}

// ------------------------------------------------------------------ the viewer's own mine

// 0.27.2's mine: /sync's `mine` {cue_id, nonce, session}, sent again with every ask until the
// server's mining log answers its nonce (the server keeps one mine per nonce). The content
// script asks again while the answer is 202, so each ask here is one /sync and a look at the log.
const legacyMines = new Map(); // operation id -> {minedSince, event}

// The old server's outcomes as JuraCore's operation states, so the content script's toasts and
// its Downloads fallback read them as they read JuraCore's.
function legacyOutcome(event) {
  const message = String(event.message || "");
  switch (event.status) {
    case "attached":
      return { ok: true, status: 200, data: { state: "done", outcome: "attached", message } };
    case "filled":
      return { ok: true, status: 200, data: { state: "done", outcome: "nothing_to_fill", message } };
    case "unreachable":
    case "off":
      return { ok: true, status: 200, data: { state: "failed", error: { code: "anki_unavailable", message } } };
    case "no_cue":
      return { ok: false, status: 409, code: "stale_item", error: message };
    case "error":
      return { ok: true, status: 200, data: { state: "failed", error: { code: "anki_error", message } } };
    default:
      // no_note, no_fields: nothing written, and the server says why, as a warning.
      return { ok: true, status: 200, data: { state: "done", outcome: "refused", message, warn: true } };
  }
}

async function legacyMine(msg) {
  const videoId = msg && msg.videoId;
  const raw = msg && msg.body;
  if (typeof videoId !== "string" || !VIDEO_ID_RE.test(videoId) || !raw || !OPERATION_ID_RE.test(String(raw.operation_id))) {
    return { ok: false, code: "bad_request", error: "Not a mine this Shisu-ko can send" };
  }
  // A card template is JuraCore's: the popup hides it while this server answers, and a template
  // still saved fills the newest card here, as every mine on this server does.
  const sel = raw.selection || {};
  const cueId = /^\d{1,9}$/.test(String(sel.item)) ? Number(sel.item) : null;
  if (cueId === null) return { ok: false, code: "stale_item", error: "The subtitles changed meanwhile; mine the line again" };
  const nonce = raw.operation_id;
  let op = legacyMines.get(nonce);
  if (!op) {
    op = { minedSince: null };
    legacyMines.set(nonce, op);
    while (legacyMines.size > 16) legacyMines.delete(legacyMines.keys().next().value);
  }
  const v = legacyVideo(videoId);
  const request = { video_id: videoId, t: v.t, paused: v.paused, since: 1e9, model: v.model,
    mine: { cue_id: cueId, nonce, session: typeof sel.session === "string" ? sel.session : null }, mined_since: op.minedSince };
  if (v.anki) request.anki = v.anki;
  const res = await legacyRequest("/sync", request);
  if (!res.ok) {
    if (res.offline) forgetBackend();
    return { ok: false, status: 0, code: res.offline ? "offline" : "legacy", error: res.error, offline: !!res.offline, fallback: false };
  }
  const d = res.data || {};
  const event = (Array.isArray(d.mined) ? d.mined : []).find((e) => e && e.nonce === nonce);
  // A log read without a cursor says only where it stands: the mine, queued after the read,
  // lands at or past it.
  if (op.minedSince === null && Number.isSafeInteger(d.mined_next)) op.minedSince = d.mined_next;
  if (!event) return { ok: true, status: 202, data: { state: "pending" } };
  legacyMines.delete(nonce);
  return legacyOutcome(event);
}

// ------------------------------------------------------------------ the no-Anki fallback

// The line's clip from the old server's /clip as {bytes, mime, ext}, or {error}.
async function legacyClip(settings, videoId, start, end) {
  const format = settings.clipFormat === "wav" ? "wav" : "mp3";
  const path = `/clip?video_id=${videoId}&start=${start.toFixed(3)}&end=${end.toFixed(3)}&format=${format}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CLIP_TIMEOUT_MS);
  try {
    const res = await fetch(legacyBase(settings) + path, { signal: controller.signal });
    if (!res.ok) return { error: `the server answered HTTP ${res.status}` };
    const mime = (res.headers.get("Content-Type") || "audio/mpeg").split(";")[0].trim();
    return { bytes: new Uint8Array(await res.arrayBuffer()), mime, ext: mime === "audio/wav" ? "wav" : "mp3" };
  } catch (err) {
    return { error: err && err.name === "AbortError" ? "the server timed out" : "the server is unreachable" };
  } finally {
    clearTimeout(timer);
  }
}

// 0.27.2's saveMine: the frame the tab drew and the server's clip, to Downloads/shisu-ko-mining.
async function legacySaveMine(msg) {
  const cue = msg && msg.cue;
  if (!cue || !Number.isFinite(cue.start) || !Number.isFinite(cue.end) || cue.end <= cue.start) return { ok: false, error: "No line to save" };
  if (typeof msg.videoId !== "string" || !VIDEO_ID_RE.test(msg.videoId)) return { ok: false, error: "No video to save from" };
  const settings = await getSettings();
  const pad = Math.max(0, Math.min(2000, Number(settings.clipPaddingMs) || 0)) / 1000;
  const name = `${SAVE_FOLDER}/shisuko_${msg.videoId}_${Math.round(cue.start * 1000)}`;
  const saved = [];
  const missing = [];
  async function save(what, bytes, mime, filename) {
    try {
      await downloadBytes(bytes, mime, filename);
      saved.push(`the ${what}`);
    } catch (err) {
      missing.push(`no ${what} (${String((err && err.message) || err)})`);
    }
  }
  const picture = frameBytes(msg.frame);
  if (picture) await save("picture", picture, "image/jpeg", `${name}.jpg`);
  else missing.push("no picture (the video cannot be drawn)");
  const clip = await legacyClip(settings, msg.videoId, Math.max(0, cue.start - pad), cue.end + pad);
  if (clip.bytes) await save("audio", clip.bytes, clip.mime, `${name}.${clip.ext}`);
  else missing.push(`no audio (${clip.error})`);
  if (!saved.length) return { ok: false, error: "Nothing saved: " + missing.join("; ") };
  const note = missing.length ? ` (${missing.join("; ")})` : "";
  return { ok: true, message: `No Anki to mine into: saved ${saved.join(" and ")} to Downloads/${SAVE_FOLDER}${note}` };
}

// ------------------------------------------------------------------ the popup

// The popup's status question on the old server: its /health, and whether to nag.
async function legacyStatus() {
  // The choice that sent the popup here read /health a moment ago.
  const recent = backendCache && backendCache.kind === "legacy" && Date.now() - backendCache.at < 1500;
  const h = recent ? { ok: true, data: backendCache.health } : await legacyHealth();
  const info = await platform();
  const coreSupported = supportsJuraCore(info);
  if (!h.ok) return { reachable: false, backend: "none", coreSupported, error: await offlineText(info) };
  return { reachable: true, backend: "legacy", health: h.data, nag: coreSupported === true, migrationUrl: MIGRATION_URL };
}

// The models 0.27.2's popup suggested, besides the ones the server has downloaded.
const LEGACY_MODELS = ["kitsune-0.6b", "kitsune-0.6b-int8", "kitsune-0.3b", "kitsune-0.3b-int8", "kitsune-0.1b", "large-v3", "large-v3-turbo",
  "kotoba-tech/kotoba-whisper-v2.0-faster", "distil-large-v3", "medium", "small", "base"];

// The popup's model list from /health, in listModels()'s shape.
async function legacyModels() {
  const h = await legacyHealth();
  if (!h.ok) return { ok: false, reason: "offline", error: h.error };
  const d = h.data;
  const named = (name) => typeof name === "string" && MODEL_NAME_RE.test(name) && !name.includes("..");
  const downloaded = Array.isArray(d.models) ? d.models.filter(named) : [];
  const names = [...new Set([...LEGACY_MODELS, ...downloaded, ...(named(d.model) ? [d.model] : [])])];
  const failed = d.model_error && typeof d.model_error === "object" ? d.model_error : null;
  const models = names.map((name) => {
    let state = "available";
    if (name === d.model) state = "loaded";
    else if (name === d.model_loading) state = "loading";
    else if (failed && failed.model === name) state = "failed";
    return { name, state, held: 0, progress: null, error: state === "failed" ? String(failed.error || "") : null };
  });
  const fallback = named(d.default_model) ? d.default_model : named(d.model) ? d.model : null;
  return { ok: true, default: fallback, models, server: "legacy" };
}

// The popup's deck line on the old server: the rows the syncs brought, or, with none yet, what
// /health?decks=1 says of Anki.
async function legacyDeckStatus(settings) {
  deckRequest(settings);
  const state = deckState;
  if (state.status === "ok") return { ok: true, reason: "ok", deck: state.deck, automatic: state.automatic, error: null };
  const h = await legacyHealth("?decks=1");
  const info = h.ok && h.data.anki_decks && typeof h.data.anki_decks === "object" ? h.data.anki_decks : null;
  if (!h.ok) return { ok: false, reason: "error", error: "The Shisu-ko server is not running: it reads the deck" };
  if (!info) return { ok: false, reason: "error", error: "The word colours need Shisu-ko server 0.23.0 or newer" };
  if (!info.ok) return { ok: false, reason: info.offline ? "offline" : "error", error: String(info.error || "") || null };
  const named = trimmed(settings, "cardStatusDeck");
  const deck = named || (typeof info.seen === "string" && info.seen ? info.seen : null);
  if (!deck) return { ok: false, reason: "no_deck", error: null };
  return { ok: true, reason: "ok", deck, automatic: !named, error: null };
}

// ------------------------------------------------------------------ the Start button

// The old server's native host (server/native_host.py), asked when JuraCore's is not registered.
const LEGACY_NATIVE_HOST = "shisuko";
const START_OPTIONS_HINT = "Fix them under Start server options, or empty the field";
// A launcher from before the options refuses a message carrying them; the button's own start
// with the field empty runs run.cmd / run.sh, whose update brings the newer launcher.
const OLD_LAUNCHER_HINT = "Start it once with the Start server options field empty: that start updates the launcher, and the options work from the next one";
// The launcher saw /health answer while nobody held this computer's instance lock: the server on
// 127.0.0.1:8790 is someone else's, and the launcher's own would only find the port taken.
const OTHER_SERVER_HINT = "Stop that server first (an old copy, or the Docker container: docker/down.cmd), then start this one";

const LEGACY_LAUNCHER_HINT = "Run server\\setup.cmd (Windows) or bash server/setup.sh once, or start the server by hand once: run.cmd / run.sh register the launcher";

// Neither launcher registered: point to the setup available for this platform.
async function launcherHint() {
  return supportsJuraCore(await platform()) === false ? LEGACY_LAUNCHER_HINT : LAUNCHER_HINT;
}

// The server a line names: the old one while it answers, else JuraCore.
function serverWord() {
  return backendCache && backendCache.kind === "legacy" ? "the server" : "JuraCore";
}

// ------------------------------------------------------------------ the old server's updates

// 0.27.2's update flow, unchanged: the server finds the newest release (it asks GitHub once a day
// and reports it in /health's `latest`), the extension tells the viewer (toolbar badge, one
// notification, the popup's banner) and, on request, posts /update, which makes run.cmd / run.sh
// run update.py and start the server again. JuraCore has no part in it.
const UPDATE_WINDOW_MS = 120000;
// popup.js's copy lives in legacy-popup.js (addon/tests/popup-copies.test.js keeps the two equal).
const UPDATE_SHUTDOWN_MS = 10000;
const UPDATE_POLL_MS = 3000;
const LATEST_KEY = "serverLatest";
const UPDATE_KEY = "serverUpdate"; // storage.session: {requestedAt, from, to, deadline, down}
const SNOOZE_KEY = "updateSnoozed"; // storage.session: the version "Not now" was clicked for
const NOTIFIED_KEY = "notifiedVersion"; // storage.session: the version the notification was shown for
const UPDATE_NOTIFICATION = "shisuko-update";
const UPDATED_NOTIFICATION = "shisuko-updated";
const UPDATE_FAILED_NOTIFICATION = "shisuko-update-failed"; // its own id: a click on it must not post again
const UPDATE_RUNNING_HINT = "The launcher restarts the server itself once update.py is done";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseVersion(text) {
  const parts = String(text || "").trim().replace(/^v/i, "").split(".");
  return [0, 1, 2].map((i) => {
    const n = parseInt(parts[i], 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  });
}

function compareVersions(a, b) {
  const va = parseVersion(a);
  const vb = parseVersion(b);
  for (let i = 0; i < 3; i++) {
    if (va[i] !== vb[i]) return va[i] < vb[i] ? -1 : 1;
  }
  return 0;
}

// The server's update check out of a /health answer: {latest, checkedAt, error}, or null when it
// reports none. Only https pages are kept: the popup opens the release page in a tab.
function checkFromHealth(health) {
  const raw = health && typeof health === "object" ? health.latest : null;
  if (!raw || typeof raw !== "object") return null;
  const text = (value) => (typeof value === "string" && value ? value : null);
  const https = (value) => (typeof value === "string" && /^https:\/\//i.test(value) ? value : null);
  const version = text(raw.version);
  return {
    latest: version ? { version, url: https(raw.url), xpi: https(raw.xpi), published: text(raw.published) } : null,
    checkedAt: Number.isFinite(raw.checked) ? raw.checked : null,
    error: text(raw.error),
  };
}

// What the newest release means for the two halves (0.27.2's decideUpdate, unchanged).
function decideUpdate(input) {
  const { latest, serverVersion, serverLauncher, extensionVersion: extension, serverOnline } = input || {};
  const newest = latest && typeof latest.version === "string" && latest.version ? latest.version : null;
  const decision = { server: "unknown", extension: "current" };
  if (!newest) return decision;
  if (typeof extension === "string" && extension && compareVersions(newest, extension) > 0) decision.extension = "newer";
  if (typeof serverVersion === "string" && serverVersion) {
    if (compareVersions(newest, serverVersion) <= 0) decision.server = "current";
    else if (serverLauncher === true) decision.server = "newer";
    else if (serverLauncher === false) decision.server = "cannot";
    else decision.server = "behind";
  } else {
    decision.server = serverOnline ? "unknown" : "offline";
  }
  return decision;
}

function serverInfo(health) {
  if (!health || typeof health !== "object") return null;
  return {
    version: typeof health.version === "string" && health.version ? health.version : null,
    launcher: typeof health.launcher === "boolean" ? health.launcher : null,
  };
}

function extensionVersion() {
  try {
    const manifest = browser.runtime.getManifest();
    return manifest && typeof manifest.version === "string" ? manifest.version : null;
  } catch (err) {
    return null;
  }
}

async function storedCheck() {
  try {
    const stored = await browser.storage.local.get(LATEST_KEY);
    if (!Object.hasOwn(stored, LATEST_KEY)) return undefined;
    return stored[LATEST_KEY] && typeof stored[LATEST_KEY] === "object" ? stored[LATEST_KEY] : null;
  } catch (err) {
    return undefined;
  }
}

let rememberedCheck; // the JSON last written, so that a popup polling /health writes nothing new

async function rememberCheck(check) {
  const text = JSON.stringify(check);
  if (text === rememberedCheck) return;
  rememberedCheck = text;
  try {
    await browser.storage.local.set({ [LATEST_KEY]: check });
  } catch (err) {
    rememberedCheck = undefined;
  }
}

async function currentCheck(health) {
  return health ? checkFromHealth(health) : (await storedCheck()) || null;
}

function decisionFor(health, check) {
  const server = serverInfo(health);
  return decideUpdate({
    latest: check && check.latest,
    serverVersion: server ? server.version : null,
    serverLauncher: server ? server.launcher : null,
    extensionVersion: extensionVersion(),
    serverOnline: !!server,
  });
}

// The badge follows the versions alone, as in 0.27.2, and only while the old server answers:
// JuraCore's badge (its access request) is background.js's.
function applyBadge(decision) {
  return setBadge(["newer", "cannot", "behind"].includes(decision.server) || decision.extension === "newer", "1");
}

async function notifyNewer(latest, serverVersion) {
  if ((await sessionGet(NOTIFIED_KEY)) === latest) return false;
  await sessionSet(NOTIFIED_KEY, latest);
  return notify(UPDATE_NOTIFICATION, `Shisu-ko ${latest} is available`, `The server runs ${serverVersion}. Click to update it now.`);
}

let lastUpdate; // the update under way; undefined until storage.session has been read once

async function pendingUpdate() {
  if (lastUpdate === undefined) {
    const stored = await sessionGet(UPDATE_KEY);
    lastUpdate = stored && typeof stored === "object" ? stored : null;
  }
  return lastUpdate && typeof lastUpdate.deadline === "number" && Date.now() < lastUpdate.deadline ? lastUpdate : null;
}

async function rememberUpdate(record) {
  lastUpdate = record;
  await sessionSet(UPDATE_KEY, record);
}

// Every /health answer of the old server passes here (0.27.2's noteHealth). Offline, the badge is
// left alone: with JuraCore the likelier reason, a check an old server reported once says nothing.
async function noteHealth(data) {
  try {
    if (data) {
      await rememberCheck(checkFromHealth(data));
      await applyBadge(decisionFor(data, await currentCheck(data)));
    }
    const record = await pendingUpdate();
    if (!record) return;
    if (!data) {
      if (!record.down) await rememberUpdate(Object.assign({}, record, { down: true }));
      return;
    }
    const server = serverInfo(data);
    if (!server || !server.version) return;
    const updated = record.to ? compareVersions(server.version, record.to) >= 0 : server.version !== record.from;
    if (updated) {
      await rememberUpdate(null);
      await notify(UPDATED_NOTIFICATION, `Shisu-ko updated to ${server.version}`, "The server restarted with the new version.");
    } else if (record.down || Date.now() - record.requestedAt >= UPDATE_SHUTDOWN_MS) {
      await rememberUpdate(null);
    }
  } catch (err) {
    console.debug("Shisu-ko: could not follow the update:", err);
  }
}

// The popup's question: what is newest, what the server runs, and what follows from the two.
async function updateStatus(msg) {
  let health;
  if (msg && Object.hasOwn(msg, "health")) {
    health = msg.health && typeof msg.health === "object" ? msg.health : null;
  } else {
    const res = await legacyHealth();
    health = res.ok ? res.data : null;
  }
  const check = (await currentCheck(health)) || { latest: null, checkedAt: null, error: null };
  const decision = decisionFor(health, check);
  if (health) await applyBadge(decision);
  if (decision.server === "current") await clearNotification(UPDATE_NOTIFICATION);
  const snoozed = await sessionGet(SNOOZE_KEY);
  return {
    latest: check.latest || null,
    checkedAt: typeof check.checkedAt === "number" ? check.checkedAt : null,
    error: typeof check.error === "string" && check.error ? check.error : null,
    server: serverInfo(health),
    decision,
    snoozed: typeof snoozed === "string" ? snoozed : null,
    updating: await pendingUpdate(),
    extensionVersion: extensionVersion(),
  };
}

async function snoozeUpdate(version) {
  if (typeof version !== "string" || !version) return { ok: false, error: "No version to snooze" };
  await sessionSet(SNOOZE_KEY, version);
  return { ok: true };
}

let updateInFlight = null; // the request under way, shared by the popup and the notification

function updateServer(opts) {
  if (!updateInFlight) {
    updateInFlight = requestUpdate().finally(() => {
      updateInFlight = null;
    });
    if (opts && opts.watch) {
      updateInFlight.then((res) => {
        if (res.ok && !res.already) return watchUpdate();
        return undefined;
      }).catch(() => {});
    }
  }
  return updateInFlight;
}

async function requestUpdate() {
  const healthRes = await legacyHealth();
  const pending = await pendingUpdate();
  if (pending) return { ok: true, restarting: true, already: true, from: pending.from, to: pending.to, requestedAt: pending.requestedAt, deadline: pending.deadline };
  const health = healthRes.ok ? healthRes.data : null;
  const check = await currentCheck(health);
  const to = check && check.latest ? check.latest.version : null;
  const server = serverInfo(health);
  const from = server ? server.version : null;
  if (from && to && compareVersions(from, to) >= 0) return { ok: false, upToDate: true, error: `the server already runs ${from}` };
  const res = await legacyRequest("/update", {});
  if (!res.ok) {
    return { ok: false, error: res.error || "the server refused", refused: !res.offline && !!(res.data && res.data.error), offline: !!res.offline };
  }
  if (!res.data || res.data.restarting !== true) return { ok: false, error: "the server gave no answer" };
  const requestedAt = Date.now();
  const record = { requestedAt, from, to, deadline: requestedAt + UPDATE_WINDOW_MS, down: false };
  await rememberUpdate(record);
  await clearNotification(UPDATE_NOTIFICATION);
  return { ok: true, restarting: true, from, to, requestedAt, deadline: record.deadline };
}

async function watchUpdate() {
  for (let i = 0; i < UPDATE_WINDOW_MS / UPDATE_POLL_MS; i++) {
    await sleep(UPDATE_POLL_MS);
    if (!(await pendingUpdate())) return;
    await legacyHealth();
  }
}

// The browser starting, or the extension installed or updated: one /health, as 0.27.2 asked,
// for a profile an old server has answered before; with that server up and able to update
// itself, one notification says so. The nag rides on the same look.
async function startupCheck() {
  try {
    if ((await storedCheck()) === undefined) return;
    if ((await chooseBackend(true)) !== "legacy") return;
    const status = await updateStatus({ health: backendCache.health });
    if (status.decision.server === "newer" && status.latest && status.server) {
      await notifyNewer(status.latest.version, status.server.version);
    }
  } catch (err) {
    console.debug("Shisu-ko: update check at start failed:", err);
  }
}

for (const event of [browser.runtime.onStartup, browser.runtime.onInstalled]) {
  if (event && typeof event.addListener === "function") event.addListener(() => startupCheck());
}

if (browser.notifications && browser.notifications.onClicked && typeof browser.notifications.onClicked.addListener === "function") {
  browser.notifications.onClicked.addListener((id) => {
    if (id === NAG_NOTIFICATION) {
      clearNotification(id);
      return openMigrationPage();
    }
    if (id !== UPDATE_NOTIFICATION) return undefined;
    clearNotification(id);
    return updateServer({ watch: true })
      .then((res) => (res.ok || res.upToDate ? undefined : notify(UPDATE_FAILED_NOTIFICATION, "Shisu-ko could not update the server", String(res.error || "the server gave no answer"))))
      .catch(() => {});
  });
}
