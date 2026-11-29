"use strict";

/*
 * Background (event page). Jobs:
 *  1. Speak JuraCore's API v1 for the content scripts and the popup: the local daemon on
 *     127.0.0.1:8780 transcribes, mines and reads Anki (docs/juracore.md). Every call
 *     but /v1/info and the access request carries this extension's token.
 *  2. Ask JuraCore for access once (POST /v1/clients/request), poll the request until the viewer
 *     answers it in JuraCore, and keep the token in storage.local. A token JuraCore no longer
 *     takes (401: revoked, or an "Allow once" that ran out) is dropped and asked for again.
 *  3. Own the settings object in browser.storage.local.
 *  4. One tab at a time: the elected tab's syncs resolve its video to a source, open a session
 *     on it whose need is the playhead and whose one view is the cues, sync the need and the
 *     view's cursor, and register the session for Anki enrichment; every other tab stands by,
 *     its session closed.
 *  5. Mining is JuraCore's: the viewer's own mine is POST /v1/actions/anki.mine on an item of
 *     the cue view. With no Anki to write to, it
 *     saves the line's audio and a frame to Downloads instead (saveMine).
 *  6. Word colours: JuraCore reads the Anki deck; the rows of GET /v1/deck are kept here and
 *     handed to the content script as [word, status, pitch] entries. No AnkiConnect call.
 *  7. Start JuraCore for the popup through the "juracore" native host, which JuraCore's installer
 *     registers. An extension cannot spawn a process.
 * The extension never installs or updates anything: its own updates come from its store, and
 * JuraCore's from JuraCore.
 *
 * Bridge: a viewer still on the old Shisu-ko server (server/) is served by legacy-server.js,
 * loaded before this file, in the same shapes. Every hook into it here is marked "bridge:";
 * they go when server/ leaves the repository.
 */

const DEFAULT_SETTINGS = SHISUKO_DEFAULT_SETTINGS; // from settings.js

const REQUEST_TIMEOUT_MS = 10000;

// Every message from a content script used to re-read storage; at one sync tick and one Anki poll
// per second per tab that is two cross-process reads a second for a value that changes when the
// viewer touches the popup. The listener below is registered at the top level so the event page
// wakes up for a change it made while suspended.
let settingsCache = null;

// Frozen because every caller now shares one object: a stray write would change what the next
// caller reads, and a throw here is cheaper to find than that.
function cacheSettings(settings) {
  settingsCache = Object.freeze(settings);
  return settingsCache;
}

async function getSettings() {
  if (settingsCache) return settingsCache;
  const stored = await browser.storage.local.get("settings");
  return cacheSettings(Object.assign({}, DEFAULT_SETTINGS, stored.settings || {}));
}

// A save is a read, a merge and a write, and the cache only learns of the write once it is done:
// a second save landing during the first's storage write (the popup's flush and the content
// script's Alt+Shift+S both come through here) would merge its patch onto the settings from
// before the first and write the first patch away. One save at a time, in the order they came.
let saveChain = Promise.resolve();

function saveSettings(patch) {
  const save = saveChain.then(async () => {
    const current = await getSettings();
    const next = Object.assign({}, current, patch || {});
    await browser.storage.local.set({ settings: next });
    return cacheSettings(next);
  });
  // A failed write must not fail every save after it.
  saveChain = save.catch(() => {});
  return save;
}

// ------------------------------------------------------------------ one tab at a time

// JuraCore transcribes each session's video, and a second tab would fight the first for GPU,
// bandwidth and disk. So only one tab's sync reaches it. The right belongs to the tab the viewer
// is watching -- the active tab of the focused window -- and otherwise stays where it is; the
// other tabs are told to stand by and take over the moment they are looked at.
const HOLD_TIMEOUT_MS = 12000; // two missed 5 s heartbeats: the tab left the video, was turned off or died
// How long a focused holder keeps the right without syncing. It has to exceed the content script's
// 5 s idle heartbeat, or a *paused* focused tab would look quiet between two heartbeats and the
// right would flap; it has to stay well under HOLD_TIMEOUT_MS so that a focused tab which really
// stopped syncing -- master switch off, the YouTube home page, a throttled background tab --
// hands the right on in one heartbeat instead of twelve seconds of blank overlays elsewhere. An
// ad is not one of them: the content script syncs through it on the video's own position (or the
// session would time out under a long mid-roll), so the watched tab keeps the right for its length.
const FOCUS_STALE_MS = 7000;

const activeTabs = new Map(); // windowId -> the tab active in it
const syncers = new Map();    // tabId -> { at, paused }: every tab that recently asked to sync
let focusedWindowId = null;
let holder = null;            // the tab allowed to talk to JuraCore, or null

function focusedTabId() {
  if (focusedWindowId === null) return null;
  const id = activeTabs.get(focusedWindowId);
  return id === undefined ? null : id;
}

// Which tab may sync, given the one asking now. Pure: every input is an argument, so the rules can
// be tested without windows, tabs or a clock.
//
// No tab becomes the holder unless it is the one asking; only an existing holder keeps a right it
// already has. Naming a tab that did not ask looks tempting -- the focused tab is the one the
// viewer wants -- but a focused tab that has stopped syncing (the master switch, the YouTube
// home page) would then hold the right in silence and every other tab would stand by
// until its entry aged out. A focused tab that is not the holder needs no help: its own next tick
// takes the right through rule 1, a second later at most.
function electSyncTab(candidate, current, focused, tabs, now) {
  const fresh = (id, within) => {
    const seen = tabs.get(id);
    return !!seen && now - seen.at < within;
  };
  if (focused === candidate) return candidate;                          // 1. the viewer is watching the tab that is asking
  // 2. nobody holds it, the asker already holds it, or the holder has gone quiet. Past this line
  // `current` is a tab id with a fresh entry in `tabs`, which is what makes `held` below defined.
  if (current === null || current === undefined || current === candidate || !fresh(current, HOLD_TIMEOUT_MS)) return candidate;
  if (current === focused && fresh(current, FOCUS_STALE_MS)) return current; // 3. the watched tab keeps it, playing or paused
  const held = tabs.get(current);
  const asking = tabs.get(candidate); // the asker's entry, written just before this call; absent only in a test
  // 4. a playing video beats a holder that is paused, or that has gone quiet since the focus
  // window: a tab whose switch was turned off keeps reporting nothing, and the viewer should not
  // wait out the whole hold timeout for it.
  if (asking && !asking.paused && (held.paused || !fresh(current, FOCUS_STALE_MS))) return candidate;
  return current;                                                       // 5. otherwise the holder keeps it
}

browser.tabs.onActivated.addListener(({ tabId, windowId }) => {
  activeTabs.set(windowId, tabId);
});

// WINDOW_ID_NONE means focus left the browser altogether. The last focused window keeps the
// priority then: switching to another app must not hand the right to some other tab.
//
// Browsers fire onActivated only when the tab selection changes *inside* a window, never when
// focus moves between windows, so a window we have not seen a selection change in has no entry
// here -- after a browser start, after the event page restarted. Ask for its active tab, or
// focusedTabId() answers null forever and the tab the viewer is actually watching stands by.
browser.windows.onFocusChanged.addListener((windowId) => {
  if (windowId === browser.windows.WINDOW_ID_NONE) return undefined;
  focusedWindowId = windowId;
  return browser.tabs
    .query({ active: true, windowId })
    .then((tabs) => {
      for (const tab of tabs) {
        if (typeof tab.id === "number") activeTabs.set(windowId, tab.id);
      }
    })
    .catch(() => {});
});

// The event page starts after the windows already exist, so ask once for the current one.
browser.tabs
  .query({ active: true, lastFocusedWindow: true })
  .then((tabs) => {
    for (const tab of tabs) {
      if (typeof tab.id !== "number" || typeof tab.windowId !== "number") continue;
      activeTabs.set(tab.windowId, tab.id);
      // A focus change that fired while this query was out knows better than its answer does.
      if (focusedWindowId === null) focusedWindowId = tab.windowId;
    }
  })
  .catch(() => {});

// The settings cache goes with every write; the master switch turned off also ends every session,
// and with them their enrichment registrations: off means JuraCore watches nothing for this
// browser, and a session left open would keep its video transcribing for ten minutes.
browser.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes || !changes.settings) return;
  settingsCache = null;
  const before = changes.settings.oldValue || {};
  const after = changes.settings.newValue || {};
  if (before.enabled !== false && after.enabled === false) closeAllSessions();
});

// ------------------------------------------------------------------ the core's address

// JuraCore listens on loopback only, and the token goes with every request: an address that is not
// this machine is never used, whatever the setting says. The host permissions cover 127.0.0.1 and
// localhost on every port, so a port of the viewer's choosing is fine.
const CORE_URL_RE = /^http:\/\/(127\.0\.0\.1|localhost)(:\d{1,5})?$/i;

function coreBase(settings) {
  const value = String((settings && settings.coreUrl) || "").trim().replace(/\/+$/, "");
  return CORE_URL_RE.test(value) ? value : DEFAULT_SETTINGS.coreUrl;
}

// One request to JuraCore. Resolves {ok, status, data} or {ok: false, status, error: {code,
// message, details, retry_after}}, plus `offline` when nothing answered (and `timedOut` when the
// wait ran out); never rejects. `binary` reads the body as bytes ({bytes, mime}) on success.
async function coreRequest(method, path, opts = {}) {
  const settings = await getSettings();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeout || REQUEST_TIMEOUT_MS);
  const headers = {};
  if (opts.bearer) headers.Authorization = `Bearer ${opts.bearer}`;
  const init = { method, headers, signal: controller.signal };
  if (opts.body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(opts.body);
  }
  try {
    const res = await fetch(coreBase(settings) + path, init);
    if (opts.binary && res.ok) {
      const mime = String((res.headers && res.headers.get("Content-Type")) || "").split(";")[0].trim();
      return { ok: true, status: res.status, bytes: new Uint8Array(await res.arrayBuffer()), mime };
    }
    const text = res.status === 204 ? "" : await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch (err) {
      return { ok: false, status: res.status, error: { code: "not_juracore", message: "Something that is not JuraCore answers on its address" } };
    }
    if (res.ok) return { ok: true, status: res.status, data };
    // Every JuraCore error is one envelope (api-v1.md, "Errors"); an unknown code reads as its
    // HTTP status, which `status` still carries.
    const body = data && typeof data.error === "object" && data.error ? data.error : {};
    return {
      ok: false,
      status: res.status,
      error: {
        code: typeof body.code === "string" ? body.code : `http_${res.status}`,
        message: typeof body.message === "string" && body.message ? body.message : `HTTP ${res.status}`,
        details: body.details && typeof body.details === "object" ? body.details : null,
        retry_after: Number.isFinite(body.retry_after) ? body.retry_after : null,
      },
    };
  } catch (err) {
    const timedOut = !!err && err.name === "AbortError";
    infoCache = null; // nothing answered: the next question asks /v1/info again
    proven = null; // and whatever answers next proves itself again before it sees a token
    return { ok: false, offline: true, timedOut, error: { code: "offline", message: timedOut ? "JuraCore timed out" : "JuraCore is not running" } };
  } finally {
    clearTimeout(timer);
  }
}

// ------------------------------------------------------------------ the contract

// The path pins the major version; /v1/info's `contract` names the minor, `capabilities` what
// this daemon has wired, and four open lists the kinds it has: `source_kinds`, `view_kinds`,
// `needs` and `actions` (api-v1.md, "Versions"). The release version is never compared.
const CONTRACT_RE = /^1\.\d+$/;
const INFO_TTL_MS = 30000;
// A requirement is a capability, or a word of one of the open lists, written `<list>:<word>`.
const KIND_LISTS = { source: "source_kinds", view: "view_kinds", need: "needs", action: "actions" };
// What the subtitles cannot do without: a YouTube source, a session following a playhead, and a
// view of cues. The rest is per feature: a missing one switches that feature off with a line
// saying so, never the whole extension.
const SUBTITLE_NEEDS = ["sessions", "source:youtube", "need:around", "view:cues"];
const CAPABILITY_WORDS = {
  sessions: "open sessions",
  "source:youtube": "read YouTube videos",
  "need:around": "follow a playhead",
  "view:cues": "give subtitle lines",
  "action:anki.mine": "mine into Anki",
  transcription: "transcribe (it has no transcription engine)",
  deck: "read the Anki deck",
  "anki.enrichment": "add audio and pictures to Yomitan's cards",
  "mining.attach": "mine into an existing card",
  "mining.create": "create cards",
  "media.clip": "cut audio clips",
  "media.frame": "take pictures",
  models: "list its models",
};

let infoCache = null; // {at, info, base} of the last /v1/info that answered, and the address it came from

const words = (list) => (Array.isArray(list) ? list.filter((c) => typeof c === "string") : []);

// The cached answer speaks for its own address only: after a new coreUrl it is asked again, and
// an answer that arrives after the address changed is not kept for the new one.
async function coreInfo(maxAge = INFO_TTL_MS) {
  const base = coreBase(await getSettings());
  if (infoCache && infoCache.base === base && Date.now() - infoCache.at < maxAge) return { ok: true, info: infoCache.info };
  const res = await coreRequest("GET", "/v1/info");
  if (!res.ok) return res.offline ? res : { ok: false, error: res.error };
  const raw = res.data && typeof res.data === "object" ? res.data : {};
  const info = {
    service: raw.service === "juracore" ? "juracore" : null,
    version: typeof raw.version === "string" ? raw.version.slice(0, 40) : null,
    contract: typeof raw.contract === "string" ? raw.contract.slice(0, 20) : null,
    capabilities: words(raw.capabilities),
  };
  for (const list of Object.values(KIND_LISTS)) info[list] = words(raw[list]);
  if (coreBase(await getSettings()) === base) infoCache = { at: Date.now(), info, base };
  forgetStart(); // the core the launch waited for is up
  return { ok: true, info };
}

function compatible(info) {
  return !!info && info.service === "juracore" && typeof info.contract === "string" && CONTRACT_RE.test(info.contract);
}

// Whether this JuraCore has a requirement: a capability, or `<list>:<word>` from an open list.
function capable(info, requirement) {
  if (!info) return false;
  const colon = requirement.indexOf(":");
  const list = colon > 0 ? KIND_LISTS[requirement.slice(0, colon)] : null;
  if (list) return Array.isArray(info[list]) && info[list].includes(requirement.slice(colon + 1));
  return Array.isArray(info.capabilities) && info.capabilities.includes(requirement);
}

function missingText(missing) {
  return `JuraCore cannot ${missing.map((c) => CAPABILITY_WORDS[c] || c).join(" or ")} yet`;
}

// ------------------------------------------------------------------ access

// JuraCore answers nothing without a token, and only the viewer hands one out: the request shows
// up in JuraCore (its tray, its settings page or `juracore clients approve`), named as Shisu-ko
// claims to be and next to what JuraCore saw, the extension's own origin (trust.md).
const ACCESS_KEY = "juracoreAccess"; // storage.local: the access record below
const CLIENT_NAME = "Shisu-ko";
const CLIENT_DESCRIPTION = "Live Japanese subtitles on YouTube, mined into Anki";
const SCOPES = ["transcribe", "media", "anki.read", "anki.write", "models"];
const ACCESS_POLL_MS = 2000;
const ACCESS_NOTIFICATION = "shisuko-access";
const ACCESS_HINT = "JuraCore asks you to allow Shisu-ko: approve it in JuraCore's tray, its settings page or with `juracore clients approve`";
const SCOPE_WORDS = {
  transcribe: "transcribe videos",
  media: "cut audio and pictures",
  "anki.read": "read the Anki deck",
  "anki.write": "mine into Anki",
  models: "list the models",
};
const TOKEN_RE = /^jct_[0-9a-f]{64}$/;
const REQUEST_ID_RE = /^r_[0-9a-f]{32}$/;
const REQUEST_SECRET_RE = /^jcr_[0-9a-f]{64}$/;

// The record: {state, token, scopes, grant, request: {id, secret, expiresAt}, retryAt, error}.
// state: none (never asked, or the token went), pending, approved, denied, expired, limited (429:
// asked too soon after a deny), error (JuraCore refused the request itself).
let accessCache = null;
let accessInFlight = null;
let accessPolledAt = 0;

async function loadAccess() {
  if (accessCache) return accessCache;
  let stored = null;
  try {
    stored = (await browser.storage.local.get(ACCESS_KEY))[ACCESS_KEY];
  } catch (err) {
    /* nothing stored */
  }
  accessCache = stored && typeof stored === "object" && typeof stored.state === "string" ? stored : { state: "none" };
  return accessCache;
}

async function saveAccess(record) {
  accessCache = record;
  try {
    await browser.storage.local.set({ [ACCESS_KEY]: record });
  } catch (err) {
    /* memory keeps it for as long as this background lives */
  }
  await setBadge(["pending", "denied", "expired", "limited", "error"].includes(record.state));
  if (record.state !== "pending") await clearNotification(ACCESS_NOTIFICATION);
  return record;
}

function hasScope(access, scope) {
  return !!access && Array.isArray(access.scopes) && (access.scopes.includes(scope) || access.scopes.includes("admin"));
}

// What the popup and the content script may know: the state and the scopes, never the token or
// the request's secret.
function publicAccess(access) {
  const now = Date.now();
  const a = access || { state: "none" };
  return {
    state: a.state,
    scopes: Array.isArray(a.scopes) ? a.scopes.slice() : [],
    kind: a.grant && typeof a.grant.kind === "string" ? a.grant.kind : null,
    expiresIn: a.request && Number.isFinite(a.request.expiresAt) ? Math.max(0, Math.round((a.request.expiresAt - now) / 1000)) : null,
    retryIn: Number.isFinite(a.retryAt) ? Math.max(0, Math.round((a.retryAt - now) / 1000)) : null,
    error: typeof a.error === "string" ? a.error : null,
  };
}

function accessText(access) {
  switch (access && access.state) {
    case "pending":
      return ACCESS_HINT;
    case "denied":
      return "JuraCore was told not to allow Shisu-ko; ask again from the popup";
    case "expired":
      return "Nobody answered JuraCore's question in time; ask again from the popup";
    case "limited":
      return "JuraCore asks to wait before Shisu-ko asks again";
    case "error":
      return `JuraCore refused the access request: ${access.error || "no reason given"}`;
    default:
      return "Shisu-ko has not asked JuraCore for access yet";
  }
}

// The access record as it stands now, moved forward where it can be: a first ask for a profile
// that never asked (or whose token went), a poll of a pending request (every ACCESS_POLL_MS at
// most: every tab's sync and the popup's poll come through here), the local end of a request
// nobody answered. `force` is the popup's "Ask again", which asks whatever the state, unless
// JuraCore said to wait. Never rejects.
function ensureAccess(opts = {}) {
  if (!accessInFlight) {
    accessInFlight = moveAccess(opts).finally(() => {
      accessInFlight = null;
    });
  }
  return accessInFlight;
}

async function moveAccess(opts) {
  const access = await loadAccess();
  const now = Date.now();
  if (access.state === "approved" && access.token) return access;
  if (access.state === "limited" && Number.isFinite(access.retryAt) && now < access.retryAt) return access;
  if (opts.force) return requestAccess();
  if (access.state === "pending") {
    if (!access.request || now >= access.request.expiresAt) return saveAccess({ state: "expired" });
    if (now - accessPolledAt < ACCESS_POLL_MS) return access;
    return pollAccess(access);
  }
  // Only a profile that has never been answered asks by itself. A deny or a question nobody
  // answered is the viewer's to take up again, from the popup: asking every ten minutes would put
  // the same prompt in front of someone who already said no, or is not there.
  if (opts.ask && access.state === "none") return requestAccess();
  return access;
}

function addonId() {
  try {
    const firefox = /^moz-extension:/.test(String(browser.runtime.getURL("")));
    const id = String(browser.runtime.id || "");
    return firefox && /^[A-Za-z0-9@._{}-]{1,80}$/.test(id) ? id : null;
  } catch (err) {
    return null;
  }
}

async function requestAccess() {
  const body = { name: CLIENT_NAME, description: CLIENT_DESCRIPTION, scopes: SCOPES };
  // Firefox's origin names one installation, not the add-on; the add-on's id goes with the request
  // as a claim, which JuraCore shows as one (trust.md, "What a grant binds to").
  const id = addonId();
  if (id) body.addon_id = id;
  const res = await coreRequest("POST", "/v1/clients/request", { body });
  if (res.offline) return loadAccess();
  if (!res.ok) {
    if (res.error.code === "rate_limited") {
      return saveAccess({ state: "limited", retryAt: Date.now() + 1000 * (res.error.retry_after || 60) });
    }
    return saveAccess({ state: "error", error: res.error.message });
  }
  const data = res.data || {};
  if (!REQUEST_ID_RE.test(String(data.id)) || !REQUEST_SECRET_RE.test(String(data.secret))) {
    return saveAccess({ state: "error", error: "JuraCore's answer to the access request is not one this Shisu-ko reads" });
  }
  const expiresIn = Number.isFinite(data.expires_in) && data.expires_in > 0 ? data.expires_in : 600;
  accessPolledAt = Date.now();
  const record = await saveAccess({ state: "pending", request: { id: data.id, secret: data.secret, expiresAt: Date.now() + expiresIn * 1000 } });
  await notify(ACCESS_NOTIFICATION, "JuraCore asks you to allow Shisu-ko", "Approve Shisu-ko in JuraCore (its tray, its settings page, or juracore clients approve) for subtitles and mining.");
  return record;
}

async function pollAccess(access) {
  accessPolledAt = Date.now();
  const { id, secret } = access.request;
  // The secret is a credential too: it goes only to a server that proved it holds its hash.
  const proof = await proveRequest(id, secret);
  if (proof.offline) return access;
  if (proof.gone) return saveAccess({ state: "expired" });
  if (!proof.ok) {
    pollUnverified = true;
    return access;
  }
  pollUnverified = false;
  const res = await coreRequest("GET", `/v1/clients/request/${id}`, { bearer: secret });
  if (res.offline) return access;
  // A request JuraCore no longer knows (a restart forgets pending requests) went the way of one
  // nobody answered.
  if (!res.ok) return res.status === 404 ? saveAccess({ state: "expired" }) : access;
  const data = res.data || {};
  switch (data.status) {
    case "pending":
      if (Number.isFinite(data.expires_in)) access.request.expiresAt = Date.now() + data.expires_in * 1000;
      return access;
    case "approved": {
      // The token is in exactly one answer. An approval without it is one whose answer this
      // background lost: nothing to use, so the next need asks again.
      if (typeof data.token !== "string" || !TOKEN_RE.test(data.token)) return saveAccess({ state: "none" });
      const grant = data.grant && typeof data.grant === "object" ? data.grant : {};
      const scopes = Array.isArray(grant.scopes) ? grant.scopes.filter((s) => typeof s === "string") : SCOPES.slice();
      // The grant's id names the token in every proof the server gives (proveServer()).
      return saveAccess({ state: "approved", token: data.token, scopes, grant: { id: GRANT_ID_RE.test(String(grant.id)) ? grant.id : "", kind: String(grant.kind || "") } });
    }
    case "denied":
      return saveAccess({ state: "denied" });
    case "expired":
      return saveAccess({ state: "expired" });
    default:
      return access; // an unknown status reads as "not yet"
  }
}

// A token JuraCore turned down (401: revoked, expired, a daemon reset) is dropped; the next need
// asks for a new one. The sessions it opened are gone with it.
async function forgetToken() {
  for (const id of tabSessions.keys()) tabSessions.delete(id);
  closeEvents();
  await saveSessions();
  await saveAccess({ state: "none" });
}

// ------------------------------------------------------------------ proving the server

// While JuraCore is down any program may listen on its port, and the token would go to it. So
// the token goes only to a server that proved it holds the grant's token hash (trust.md,
// "Proving the server"): GET /v1/proof with a fresh nonce and no token, answered with
// mac = HMAC-SHA256(key = SHA-256(token), "juracore-proof-v1\n<grant>\n<nonce>\n<port>"), the port
// being the server's own, which must be the one connected to (a squatter relaying the challenge to
// a daemon elsewhere gets that daemon's port). A proof holds until a request fails to connect
// (coreRequest() drops it) or the background restarts: one request, not one per call.
const GRANT_ID_RE = /^g_[0-9a-f]{32}$/;
// Set when the server at the address failed to prove it holds a pending request's secret hash:
// the poll did not go out, and the popup says why the request seems to hang.
let pollUnverified = false;
const PROOF_LABEL = "juracore-proof-v1";
const UNVERIFIED_TEXT = "JuraCore could not be verified";
let proven = null; // {base, grant} of the last server that proved itself

function hex(bytes) {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

// The MAC a real daemon answers with, as 64 hex characters. Pure but for WebCrypto.
async function proofMac(token, grant, nonce, port) {
  const encode = (text) => new TextEncoder().encode(text);
  const key = await crypto.subtle.digest("SHA-256", encode(token));
  const hmac = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", hmac, encode(`${PROOF_LABEL}\n${grant}\n${nonce}\n${port}`)));
}

// Two strings of the same length compared without stopping at the first difference.
function sameInConstantTime(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// The TCP port of the address the requests go to (coreBase() always yields http://).
function basePort(base) {
  const m = /:(\d{1,5})$/.exec(base);
  return m ? Number(m[1]) : 80;
}

// Whether the server at the current address has proved itself for this grant, asking it once
// when it has not. Resolves {ok: true}, or {ok: false} with `offline` when nothing answered;
// never rejects, and never sends the token.
async function proveServer(access) {
  const base = coreBase(await getSettings());
  const grant = access.grant && access.grant.id;
  if (!GRANT_ID_RE.test(String(grant))) return { ok: false };
  if (proven && proven.base === base && proven.grant === grant) return { ok: true };
  const nonce = hex(crypto.getRandomValues(new Uint8Array(16)));
  const res = await coreRequest("GET", `/v1/proof?grant=${grant}&nonce=${nonce}`);
  if (!res.ok) {
    if (res.offline) return { ok: false, offline: true };
    // JuraCore knows no such grant: it was revoked or ended, and the token with it.
    if (res.status === 404 && res.error.code === "not_found") await forgetToken();
    return { ok: false };
  }
  const answer = res.data && typeof res.data === "object" ? res.data : {};
  const port = basePort(base);
  if (answer.grant !== grant || answer.port !== port || typeof answer.mac !== "string") return { ok: false };
  const expected = await proofMac(access.token, grant, nonce, port);
  if (!sameInConstantTime(answer.mac.toLowerCase(), expected)) return { ok: false };
  proven = { base, grant };
  return { ok: true };
}

// The same proof for a pending access request, keyed by its secret (trust.md, "The access
// request's poll proves the server too"), asked before every poll that sends the secret.
// {ok: true}, {ok: false, offline}, {ok: false, gone} for a request the server does not know (the
// poll would get the same 404), or {ok: false}; never sends the secret.
async function proveRequest(id, secret) {
  if (!REQUEST_ID_RE.test(String(id)) || !REQUEST_SECRET_RE.test(String(secret))) return { ok: false };
  const base = coreBase(await getSettings());
  const nonce = hex(crypto.getRandomValues(new Uint8Array(16)));
  const res = await coreRequest("GET", `/v1/proof?request=${id}&nonce=${nonce}`);
  if (!res.ok) {
    if (res.offline) return { ok: false, offline: true };
    return { ok: false, gone: res.status === 404 && res.error.code === "not_found" };
  }
  const answer = res.data && typeof res.data === "object" ? res.data : {};
  const port = basePort(base);
  if (answer.request !== id || answer.port !== port || typeof answer.mac !== "string") return { ok: false };
  const expected = await proofMac(secret, id, nonce, port);
  return { ok: sameInConstantTime(answer.mac.toLowerCase(), expected) };
}

// A request with the token, sent only to a server that proved itself. 401 drops the token
// (above) and says so with `access`.
async function authedRequest(method, path, opts = {}) {
  const access = await loadAccess();
  if (!access.token) return { ok: false, access: true, error: { code: "unauthorized", message: accessText(access) } };
  const proof = await proveServer(access);
  if (!proof.ok) {
    if (proof.offline) return { ok: false, offline: true, error: { code: "offline", message: "JuraCore is not running" } };
    const after = await loadAccess();
    if (!after.token) return { ok: false, access: true, error: { code: "unauthorized", message: accessText(after) } };
    return { ok: false, unverified: true, error: { code: "unverified", message: UNVERIFIED_TEXT } };
  }
  const res = await coreRequest(method, path, { ...opts, bearer: access.token });
  if (!res.ok && res.status === 401) {
    await forgetToken();
    return { ...res, access: true };
  }
  return res;
}

// Everything a feature needs before its first request, in order: a JuraCore that answers, speaks
// contract 1.x and has the capabilities, a token, and the scope. {ok: true, info, access} or
// {ok: false, error, offline | core: "incompatible" | "unsupported" | "access" | "scope", ...}.
async function gate({ caps = [], scope = null, ask = true } = {}) {
  const res = await coreInfo();
  if (!res.ok) return { ok: false, offline: !!res.offline, error: res.offline ? res.error.message : `JuraCore answered /v1/info with ${res.error.message}` };
  const info = res.info;
  if (!compatible(info)) {
    return { ok: false, core: "incompatible", error: `JuraCore speaks contract ${info.contract || "unknown"}; this Shisu-ko speaks 1.x` };
  }
  const missing = caps.filter((c) => !capable(info, c));
  if (missing.length) return { ok: false, core: "unsupported", missing, error: missingText(missing) };
  const access = await ensureAccess({ ask });
  if (access.state !== "approved" || !access.token) return { ok: false, core: "access", access: publicAccess(access), error: accessText(access) };
  if (scope && !hasScope(access, scope)) {
    return { ok: false, core: "scope", scope, error: `JuraCore did not allow Shisu-ko to ${SCOPE_WORDS[scope] || scope}` };
  }
  const proof = await proveServer(access);
  if (!proof.ok) {
    if (proof.offline) return { ok: false, offline: true, error: "JuraCore is not running" };
    const after = await loadAccess();
    if (!after.token) return { ok: false, core: "access", access: publicAccess(after), error: accessText(after) };
    return { ok: false, core: "unverified", error: UNVERIFIED_TEXT };
  }
  return { ok: true, info, access };
}

// ------------------------------------------------------------------ badge and notification

// A nudge, not an alarm: the popup's accent, dulled, while JuraCore waits for the viewer's answer
// or has refused. The notification says the same once per request, for a viewer who is on
// YouTube and not in the popup. Both are guarded: a browser without the API loses nothing.
const BADGE_COLOR = "#5b6fb8";
let badgeOn = null;

// `text` is "!" for JuraCore's access; bridge: "1" for the old server's update.
async function setBadge(on, text = "!") {
  const api = browser.action;
  const shown = on ? text : "";
  if (!api || typeof api.setBadgeText !== "function" || shown === badgeOn) return;
  badgeOn = shown;
  try {
    if (on && typeof api.setBadgeBackgroundColor === "function") await api.setBadgeBackgroundColor({ color: BADGE_COLOR });
    await api.setBadgeText({ text: shown });
  } catch (err) {
    /* no badge on this browser */
  }
}

async function notify(id, title, message) {
  if (!browser.notifications || typeof browser.notifications.create !== "function") return false;
  try {
    await browser.notifications.create(id, { type: "basic", iconUrl: browser.runtime.getURL("icons/icon-128.png"), title, message });
    return true;
  } catch (err) {
    console.debug("Shisu-ko: notification failed:", err);
    return false;
  }
}

async function clearNotification(id) {
  if (!browser.notifications || typeof browser.notifications.clear !== "function") return;
  try {
    await browser.notifications.clear(id);
  } catch (err) {
    /* already gone */
  }
}

// The popup's question: is JuraCore there, does it speak this contract, has it let Shisu-ko in,
// and what can it not do yet. Asking is what starts the first access request, as a sync does.
async function coreStatus(msg) {
  // bridge: the old server answers when JuraCore does not.
  if ((await chooseBackend(!!(msg && msg.fresh))) !== "juracore") return legacyStatus();
  const res = await coreInfo(1500); // a fresh question was asked just now, by the choice above
  if (!res.ok) return { reachable: false, error: res.error.message };
  const info = res.info;
  const shown = { version: info.version, contract: info.contract, capabilities: info.capabilities.slice() };
  for (const list of Object.values(KIND_LISTS)) shown[list] = info[list].slice();
  if (!compatible(info)) {
    await setBadge(true);
    return { reachable: true, compatible: false, info: shown, error: `JuraCore speaks contract ${info.contract || "unknown"}; this Shisu-ko speaks 1.x` };
  }
  let access = await ensureAccess({ ask: true });
  // An approved token is only ever sent to a server that proves itself; the popup says when the
  // one at this address does not.
  let verified = access.state === "pending" && pollUnverified ? false : null;
  if (access.state === "approved" && access.token) {
    const proof = await proveServer(access);
    if (proof.offline) return { reachable: false, error: "JuraCore is not running" };
    verified = proof.ok;
    access = await loadAccess(); // a proof refused for an unknown grant dropped the token
  }
  const missing = [...SUBTITLE_NEEDS, "transcription"].filter((c) => !capable(info, c));
  return { reachable: true, compatible: true, info: shown, access: publicAccess(access), accessText: accessText(access), verified,
    verifiedText: verified === false ? UNVERIFIED_TEXT : null, missing, missingText: missing.length ? missingText(missing) : null };
}

// ------------------------------------------------------------------ sessions

// One session per elected tab, on its video and model (POST /v1/sessions), reading one view: the
// cues, named CUE_VIEW. The tab keeps the cursor of the last answer of that view it applied and
// sends it with each sync; JuraCore answers what changed since, or the whole list for any cursor
// it did not issue last. Sessions outlive an event page in storage.session, so a restarted
// background goes on with the same one.
const SESSIONS_KEY = "juracoreSessions";
const SOURCES_KEY = "juracoreSources";
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{6,20}$/;
const SESSION_ID_RE = /^s_[0-9a-f]{32}$/;
const SOURCE_ID_RE = /^src_[0-9a-f]{32}$/;
// The session's one view. content.js keeps a copy to read the sync's answer
// (addon/tests/popup-copies.test.js keeps the two equal).
const CUE_VIEW = "subs";
// A view's cursor and an item's id are the core's and opaque; only their size and character set
// are checked before they are sent back. A mine names its view by this definition, never by the
// session's name for it, so the selection holds after the session is gone.
const CUE_VIEW_SPEC = Object.freeze({ kind: "cues" });
const CURSOR_RE = /^[\x21-\x7e]{1,128}$/;
const ITEM_ID_RE = /^[\x21-\x7e]{1,200}$/;
// The contract's ModelName (api/openapi.yaml), plus its ban on "..". popup.js keeps a copy for
// its early hint (addon/tests/popup-copies.test.js keeps the two equal).
const MODEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}(\/[A-Za-z0-9][A-Za-z0-9._-]{0,95})?$/;
const MODEL_NAME_HINT = "Not a model name: use one JuraCore lists, such as large-v3, or a Hugging Face repo id such as owner/name";
const FIELD_NAME_RE = /^[^\x00-\x1f\x7f"{}:<>]{0,64}$/;

const tabSessions = new Map(); // tabId -> {id, videoId, source, model, anki: the registration sent (JSON) or null}
let sessionsLoaded = null;

function loadSessions() {
  sessionsLoaded = sessionsLoaded || (async () => {
    const stored = await sessionGet(SESSIONS_KEY);
    const sources = await sessionGet(SOURCES_KEY);
    for (const [videoId, source] of Array.isArray(sources) ? sources : []) {
      if (VIDEO_ID_RE.test(String(videoId)) && !videoSources.has(videoId)) rememberSource(videoId, source);
    }
    for (const entry of Array.isArray(stored) ? stored : []) {
      if (entry && Number.isInteger(entry.tab) && SESSION_ID_RE.test(String(entry.id)) && !tabSessions.has(entry.tab)) {
        tabSessions.set(entry.tab, { id: entry.id, videoId: entry.videoId, source: entry.source, model: entry.model, anki: entry.anki || null });
      }
    }
  })();
  return sessionsLoaded;
}

async function saveSessions() {
  await sessionSet(SOURCES_KEY, [...videoSources]);
  return sessionSet(SESSIONS_KEY, [...tabSessions].map(([tab, s]) => ({ tab, id: s.id, videoId: s.videoId, source: s.source, model: s.model, anki: s.anki })));
}

// The session's model request: the setting's name exactly, or JuraCore's default for none. null
// for a name the contract refuses, which never leaves the browser.
function modelRequest(name) {
  const value = typeof name === "string" ? name.trim() : "";
  if (!value) return "default";
  return MODEL_NAME_RE.test(value) && !value.includes("..") ? value : null;
}

// The playhead as the session's need: JuraCore works outward from it, ahead first, and a paused
// player only lowers the urgency of its window.
function aroundNeed(playhead, paused) {
  const at = Number(playhead);
  return { around: Number.isFinite(at) && at > 0 ? at : 0, paused: !!paused };
}

// Each video's source id as JuraCore last named it, kept with the sessions: a mine's selection is
// anchored on it, and outlives the session it was read in.
const videoSources = new Map(); // video id -> src_ id

function rememberSource(videoId, source) {
  if (!SOURCE_ID_RE.test(String(source))) return false;
  videoSources.delete(videoId); // the newest last: the oldest goes first past the cap
  videoSources.set(videoId, source);
  while (videoSources.size > 64) videoSources.delete(videoSources.keys().next().value);
  return true;
}

// A YouTube video as JuraCore's source id (POST /v1/sources): for the no-Anki fallback's media, and
// for a mine whose source the daemon forgot (a restart forgets which sources a grant reached).
async function resolveSource(videoId) {
  const res = await authedRequest("POST", "/v1/sources", { body: { kind: "youtube", id: videoId } });
  if (!res.ok) return res;
  const id = res.data && res.data.id;
  if (!rememberSource(videoId, id)) return { ok: false, error: { code: "internal", message: "JuraCore named the video with an id this Shisu-ko does not read" } };
  await saveSessions();
  return { ok: true, source: id };
}

// The session opens on the video's descriptor, which JuraCore resolves in the same call and
// answers as `resolved`: after a restart one request opens it again.
async function openSession(tabId, videoId, model, need) {
  const body = { source: { kind: "youtube", id: videoId }, model, need, views: { [CUE_VIEW]: { kind: "cues" } } };
  const res = await authedRequest("POST", "/v1/sessions", { body });
  if (!res.ok) return res;
  const data = res.data && typeof res.data === "object" ? res.data : {};
  const source = data.resolved && typeof data.resolved === "object" ? data.resolved.id : data.source;
  if (!SESSION_ID_RE.test(String(data.id)) || !rememberSource(videoId, source)) {
    return { ok: false, error: { code: "internal", message: "JuraCore opened a session without a usable id" } };
  }
  const session = { id: data.id, videoId, source, model, anki: null };
  tabSessions.set(tabId, session);
  await saveSessions();
  return { ok: true, session };
}

async function closeTabSession(tabId) {
  await loadSessions();
  const session = tabSessions.get(tabId);
  if (!session) return;
  tabSessions.delete(tabId);
  await saveSessions();
  keepEvents();
  // Its enrichment registration ends with it (api-v1.md). A session JuraCore already closed
  // answers 404, which changes nothing.
  await authedRequest("DELETE", `/v1/sessions/${session.id}`);
}

function closeAllSessions() {
  return loadSessions().then(() => Promise.all([...tabSessions.keys()].map((id) => closeTabSession(id))));
}

// The content script's ankiForSync() as JuraCore's registration body, rebuilt from the known keys
// alone: JuraCore refuses a body with a field it does not know. null for none.
function enrichmentBody(anki) {
  if (!anki || typeof anki !== "object") return null;
  const fields = {};
  for (const role of ["word", "sentence", "sentence_audio", "picture"]) {
    const value = anki.fields && typeof anki.fields[role] === "string" ? anki.fields[role].trim() : "";
    fields[role] = FIELD_NAME_RE.test(value) ? value : "";
  }
  const pad = Math.round(Number(anki.audio && anki.audio.pad_ms));
  return {
    auto: !!anki.auto,
    fields,
    audio: { format: anki.audio && anki.audio.format === "wav" ? "wav" : "mp3", pad_ms: Number.isFinite(pad) ? Math.max(0, Math.min(2000, pad)) : 0 },
  };
}

// Register the session for enrichment, or stop it, when what the tab wants changed. The sync is
// the heartbeat; a registration JuraCore reports inactive (it lapsed) is sent again. Answers the
// error to show, or null.
async function registerEnrichment(session, wanted, gateResult) {
  const allowed = capable(gateResult.info, "anki.enrichment") && hasScope(gateResult.access, "anki.write");
  const body = allowed ? enrichmentBody(wanted) : null;
  const key = body ? JSON.stringify(body) : null;
  if (key === session.anki) return session.ankiError || null;
  if (!key) {
    session.anki = null;
    session.ankiError = null;
    await saveSessions();
    await authedRequest("DELETE", `/v1/sessions/${session.id}/anki`);
    return null;
  }
  const res = await authedRequest("PUT", `/v1/sessions/${session.id}/anki`, { body });
  if (res.ok) {
    session.anki = key;
    session.ankiError = null;
  } else if (res.status === 400) {
    // The same body would be refused again: kept as sent, so it is not resent every second.
    session.anki = key;
    session.ankiError = res.error.message;
  } else {
    session.ankiError = res.error.message; // tried again at the next sync
  }
  await saveSessions();
  return session.ankiError;
}

// A sync from the elected tab: the session for its video (opened, or reopened when JuraCore has
// lost it), the sync itself, then the enrichment registration. Resolves {ok: true, data: the
// SyncResponse, opened, ankiError, noEngine} or {ok: false, error, ...}; never rejects.
async function syncTab(tabId, body) {
  // bridge: the old server's sync, or the offline line for this system.
  const backend = await chooseBackend();
  if (backend === "legacy") return legacySyncTab(tabId, body);
  if (backend === "none") {
    const text = await offlineText();
    return { ok: false, offline: true, error: text, offlineText: text };
  }
  const g = await gate({ caps: SUBTITLE_NEEDS, scope: "transcribe" });
  if (!g.ok) return g;
  const videoId = body && body.video_id;
  if (typeof videoId !== "string" || !VIDEO_ID_RE.test(videoId)) return { ok: false, error: "Not a YouTube video id" };
  const model = modelRequest(body.model);
  if (model === null) return { ok: false, modelError: MODEL_NAME_HINT, error: MODEL_NAME_HINT };
  await loadSessions();
  let session = tabSessions.get(tabId);
  if (session && (session.videoId !== videoId || session.model !== model)) {
    await closeTabSession(tabId);
    session = null;
  }
  let cursor = typeof body.cursor === "string" && CURSOR_RE.test(body.cursor) ? body.cursor : null;
  let opened = false;
  const need = aroundNeed(body.playhead, body.paused);
  let res = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!session) {
      const open = await openSession(tabId, videoId, model, need);
      if (!open.ok) return syncError(open, true);
      session = open.session;
      cursor = null;
      opened = true;
    }
    res = await authedRequest("POST", `/v1/sessions/${session.id}/sync`, { body: { need, views: { [CUE_VIEW]: cursor } } });
    // JuraCore closed the session (idle, a restart): open a new one and sync from scratch, once.
    if (!res.ok && res.status === 404 && attempt === 0) {
      tabSessions.delete(tabId);
      await saveSessions();
      session = null;
      continue;
    }
    break;
  }
  if (!res.ok) return syncError(res, false);
  const data = res.data && typeof res.data === "object" ? res.data : {};
  // A registration JuraCore accepted and then let lapse leaves no `enrichment` in the answer at
  // all: the field exists only while a registration does. It is then sent again. A refused one
  // (ankiError) never existed there and waits for the settings to change.
  const lapsed = session.anki && !session.ankiError && !(data.enrichment && data.enrichment.active);
  if (lapsed) session.anki = null;
  const ankiError = await registerEnrichment(session, body.anki, g);
  keepEvents();
  return { ok: true, data, opened, ankiError, noEngine: !capable(g.info, "transcription") };
}

function syncError(res, opening) {
  if (res.offline) return { ok: false, offline: true, error: res.error.message };
  if (res.access) return { ok: false, core: "access", error: res.error.message };
  const out = { ok: false, code: res.error.code, error: res.error.message, data: { error: res.error } };
  // A model JuraCore will not open a session with is the popup's to fix, so it is told apart.
  if (opening && res.error.details && res.error.details.field === "model") out.modelError = res.error.message;
  return out;
}

// ------------------------------------------------------------------ JuraCore's events

// JuraCore attaches a mined note's audio and picture by itself, and says so only on its event
// stream (WS /v1/events, api-v1.md "Events"): `mining.outcome` with the session's id and
// {note_id, status, message}. One socket, read for that alone, opened by a sync and kept while
// this background holds a session. Not while it holds a registration: a lapsed one is cleared for
// the length of its renewal, and the socket would close and open again around it. The viewer's
// own mine is answered by its own request and comes on the stream as an operation record without
// a session: never a second toast.
const EVENTS_PROTOCOL = "juracore.v1";
const EVENTS_REVOKED = 4401; // the grant was revoked or expired
const EVENTS_RETRY_MS = [2000, 5000, 15000, 60000];
let events = null; // {socket, token, base} while one is open or opening
let eventsRetry = null; // the reconnect waiting, {timer}
let eventsFailures = 0;
let eventsRefused = null; // the token JuraCore closed a socket for with 4401: never sent again

function closeEvents() {
  if (eventsRetry) clearTimeout(eventsRetry.timer);
  eventsRetry = null;
  if (!events) return;
  const { socket } = events;
  events = null;
  socket.onclose = socket.onmessage = socket.onopen = null;
  try {
    socket.close(1000);
  } catch (err) {
    /* already closed */
  }
}

// Open the socket when one is wanted and none is, close it when none is wanted. Called after
// every sync and every closed session; never rejects.
async function keepEvents() {
  try {
    if (typeof WebSocket !== "function" || !(await getSettings()).enabled || !tabSessions.size) return closeEvents();
    if (events || eventsRetry) return;
    const access = await loadAccess();
    if (!access.token || access.token === eventsRefused || !hasScope(access, "anki.write")) return;
    const info = await coreInfo();
    if (!info.ok || !capable(info.info, "events")) return;
    // The token rides in the subprotocol list, so it goes, like every token, only to a server that
    // proved itself.
    const proof = await proveServer(access);
    const base = coreBase(await getSettings());
    if (!proof.ok || events || eventsRetry) return; // no await from here to `events = entry`
    const socket = new WebSocket(base.replace(/^http:/, "ws:") + "/v1/events", [EVENTS_PROTOCOL, `juracore.token.${access.token}`]);
    const entry = { socket, token: access.token, base };
    events = entry;
    socket.onmessage = (ev) => {
      if (events === entry) takeEvent(ev.data);
    };
    socket.onclose = (ev) => {
      if (events !== entry) return;
      events = null;
      if (ev && ev.code === EVENTS_REVOKED) {
        eventsRefused = entry.token;
        return;
      }
      // Whatever answers on the port next proves itself again before it sees the token.
      if (proven && proven.base === entry.base) proven = null;
      const wait = EVENTS_RETRY_MS[Math.min(eventsFailures++, EVENTS_RETRY_MS.length - 1)];
      const retry = { timer: setTimeout(() => {
        if (eventsRetry === retry) eventsRetry = null;
        keepEvents();
      }, wait) };
      eventsRetry = retry;
    };
  } catch (err) {
    console.debug("Shisu-ko: JuraCore's event stream:", err);
  }
}

function takeEvent(raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch (err) {
    return;
  }
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "hello") eventsFailures = 0; // a socket that got this far is a connection
  if (msg.type !== "mining.outcome" || typeof msg.session !== "string") return;
  const data = msg.data && typeof msg.data === "object" ? msg.data : {};
  if (typeof data.status !== "string" || typeof data.message !== "string") return;
  for (const [tabId, session] of tabSessions) {
    if (session.id !== msg.session) continue;
    browser.tabs.sendMessage(tabId, { type: "enriched", status: data.status.slice(0, 40), message: data.message.slice(0, 2000) }).catch(() => {});
  }
}

// ------------------------------------------------------------------ mining

const OPERATION_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const TEMPLATE_RE = /^[a-z0-9_-]{1,40}$/;
// JuraCore waits up to 20 s for a final state before it answers 202; the request waits past that.
const MINE_REQUEST_TIMEOUT_MS = 30000;
// The answers that mean there is no Anki to mine into, or no mining at all: the line goes to
// Downloads instead (saveMine), as it did when the old server said `unreachable` or `off`.
const NO_ANKI_CODES = new Set(["anki_unavailable", "not_implemented"]);

// The note's fields by role for an explicit attach (AttachTarget.fields): the popup's names, rebuilt
// from the known roles, "" for one not filled. JuraCore takes no built-in layout.
function attachFields(raw) {
  const fields = {};
  for (const role of ["word", "sentence", "sentence_audio", "picture"]) {
    const value = raw && typeof raw[role] === "string" ? raw[role].trim() : "";
    fields[role] = FIELD_NAME_RE.test(value) ? value : "";
  }
  return fields;
}

// The content script's mine as JuraCore's MineRequest, rebuilt from the known keys alone, or null
// for one that is not a mine. The selection is an item of the video's cue view, anchored on the
// view's definition (and the session, while one is held, which JuraCore reads as it is when it
// still lives), with the times and text the viewer saw; its `source` is added by anchorMine().
function mineBody(raw) {
  if (!raw || typeof raw !== "object" || !OPERATION_ID_RE.test(String(raw.operation_id))) return null;
  const sel = raw.selection;
  if (!sel || typeof sel !== "object") return null;
  if (typeof sel.item !== "string" || !ITEM_ID_RE.test(sel.item)) return null;
  if (sel.session !== undefined && sel.session !== null && !SESSION_ID_RE.test(String(sel.session))) return null;
  if (!Array.isArray(sel.range) || sel.range.length !== 2) return null;
  const [start, end] = sel.range.map(Number);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) return null;
  const text = typeof sel.text === "string" ? sel.text.slice(0, 2000) : "";
  if (!text) return null;
  const selection = { view: { ...CUE_VIEW_SPEC }, item: sel.item, range: [start, end], text };
  if (sel.session) selection.session = sel.session;
  if (raw.kind === "create") {
    const create = raw.create || {};
    if (!TEMPLATE_RE.test(String(create.template))) return null;
    const out = { template: create.template };
    if (typeof create.word === "string" && create.word) out.word = create.word.slice(0, 200);
    return { operation_id: raw.operation_id, kind: "create", selection, create: out };
  }
  const attach = raw.attach || {};
  // Attaching names its note or asks for the newest explicitly; nothing picks one unasked.
  const target = Number.isSafeInteger(attach.note_id) && attach.note_id > 0 ? { note_id: attach.note_id } : attach.newest === true ? { newest: true } : null;
  if (!target) return null;
  target.fields = attachFields(attach.fields);
  return { operation_id: raw.operation_id, kind: "attach", selection, attach: target };
}

// The mine anchored on the video's source id, first in the selection as the contract writes it.
function anchorMine(body, source) {
  return { ...body, selection: { source, ...body.selection } };
}

// One POST /v1/actions/anki.mine. The content script asks again with the same body while the
// answer is 202 (pending or uncertain): JuraCore keeps one record per operation id, so a repeat
// never writes twice (the source id of a video never changes, so the body does not either).
// {ok: true, status, data: the operation} or {ok: false, code, error, fallback, ...}.
async function mine(msg) {
  if ((await chooseBackend()) === "legacy") return legacyMine(msg); // bridge
  const videoId = msg && msg.videoId;
  if (typeof videoId !== "string" || !VIDEO_ID_RE.test(videoId)) return { ok: false, code: "bad_request", error: "Not a mine this Shisu-ko can send" };
  const body = mineBody(msg.body);
  if (!body) return { ok: false, code: "bad_request", error: "Not a mine this Shisu-ko can send" };
  const g = await gate({ caps: ["action:anki.mine", body.kind === "create" ? "mining.create" : "mining.attach"], scope: "anki.write" });
  if (!g.ok) return { ...g, fallback: g.core === "unsupported" || g.core === "scope" };
  await loadSessions();
  let res = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    // A source this background never saw named, or one JuraCore forgot (404 after a restart): the
    // video is resolved again, once, and the same body sent with it.
    let source = videoSources.get(videoId);
    if (!source || attempt === 1) {
      const resolved = await resolveSource(videoId);
      if (!resolved.ok) {
        res = resolved;
        break;
      }
      source = resolved.source;
    }
    res = await authedRequest("POST", "/v1/actions/anki.mine", { body: anchorMine(body, source), timeout: MINE_REQUEST_TIMEOUT_MS });
    if (!res.ok && res.status === 404 && res.error.code === "not_found" && attempt === 0) continue;
    break;
  }
  if (res.ok) return { ok: true, status: res.status, data: res.data };
  const code = res.error.code;
  return {
    ok: false,
    status: res.status,
    code,
    error: res.error.message,
    details: res.error.details,
    offline: !!res.offline,
    timedOut: !!res.timedOut,
    fallback: NO_ANKI_CODES.has(code) || code === "scope_denied",
  };
}

// ------------------------------------------------------------------ the no-Anki fallback

// The viewer's mine with no Anki to write to (JuraCore says Anki does not answer, or it has no
// mining, or it did not allow Shisu-ko to mine) saves the line instead: its audio from JuraCore's
// clip and the frame the tab drew when the viewer mined (or JuraCore's, where the tab could not
// draw one), in Downloads/shisu-ko-mining.
const SAVE_FOLDER = "shisu-ko-mining";
const CLIP_TIMEOUT_MS = 20000;
// Long past any local download: an object URL revoked sooner could cut the file short.
const OBJECT_URL_TTL_MS = 120000;
const FRAME_PREFIX = "data:image/jpeg;base64,";

function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

// Firefox refuses data: URLs in downloads.download (bug 1622986) and takes an object URL made
// here, in the background page that owns it. Chrome's service worker has no
// URL.createObjectURL, and takes the data: URL. Chromium saved a 20 MB data: URL whole, more
// than JuraCore's longest clip (60 s, 7.7 MB of WAV as base64).
async function downloadBytes(bytes, mime, filename) {
  const options = { filename, conflictAction: "uniquify", saveAs: false };
  if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
    return browser.downloads.download({ ...options, url: `data:${mime};base64,${bytesToBase64(bytes)}` });
  }
  const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
  setTimeout(() => URL.revokeObjectURL(url), OBJECT_URL_TTL_MS);
  return browser.downloads.download({ ...options, url });
}

// The JPEG bytes of the tab's frame, or null for none (or one that is not a JPEG data: URL).
function frameBytes(frame) {
  if (typeof frame !== "string" || !frame.startsWith(FRAME_PREFIX)) return null;
  try {
    return Uint8Array.from(atob(frame.slice(FRAME_PREFIX.length)), (c) => c.charCodeAt(0));
  } catch (err) {
    return null;
  }
}

// One of JuraCore's media answers as {bytes, mime} or {error}: the clip or the frame of a source,
// each behind its own capability and the `media` scope.
async function fetchMedia(g, source, capability, path, fallbackMime) {
  if (!g.ok) return { error: g.error };
  if (!source) return { error: "JuraCore did not name the video" };
  if (!capable(g.info, capability)) return { error: missingText([capability]) };
  if (!hasScope(g.access, "media")) return { error: `JuraCore did not allow Shisu-ko to ${SCOPE_WORDS.media}` };
  const res = await authedRequest("GET", path, { binary: true, timeout: CLIP_TIMEOUT_MS });
  if (!res.ok) return { error: res.error.message };
  return { bytes: res.bytes, mime: res.mime || fallbackMime };
}

// {ok, message} or {ok: false, error}; never rejects. `frame` is the tab's JPEG data: URL, or
// null where the video would not be drawn (DRM taints the canvas).
async function saveMine(msg) {
  if ((await chooseBackend()) === "legacy") return legacySaveMine(msg); // bridge
  const cue = msg && msg.cue;
  if (!cue || !Number.isFinite(cue.start) || !Number.isFinite(cue.end) || cue.end <= cue.start) return { ok: false, error: "No line to save" };
  if (typeof msg.videoId !== "string" || !VIDEO_ID_RE.test(msg.videoId)) return { ok: false, error: "No video to save from" };
  const settings = await getSettings();
  const pad = Math.max(0, Math.min(2000, Number(settings.clipPaddingMs) || 0)) / 1000;
  const name = `${SAVE_FOLDER}/shisuko_${msg.videoId}_${Math.round(cue.start * 1000)}`;
  const g = await gate({ ask: false });
  // The clip and the frame are cut from JuraCore's source id, resolved for this video.
  // Resolved afresh: a source id kept from before a daemon restart is one the grant no longer reaches.
  const resolved = g.ok && hasScope(g.access, "transcribe") ? await resolveSource(msg.videoId) : null;
  const source = resolved && resolved.ok ? resolved.source : null;
  const saved = [];
  const missing = [];
  // Each file on its own: a refused clip leaves the picture saved, and the toast says both.
  async function save(what, bytes, mime, filename) {
    try {
      await downloadBytes(bytes, mime, filename);
      saved.push(`the ${what}`);
    } catch (err) {
      missing.push(`no ${what} (${String((err && err.message) || err)})`);
    }
  }
  const drawn = frameBytes(msg.frame);
  const picture = drawn ? { bytes: drawn, mime: "image/jpeg" } : await fetchMedia(g, source, "media.frame", `/v1/sources/${source}/frame?t=${cue.start.toFixed(3)}`, "image/jpeg");
  if (picture.bytes) await save("picture", picture.bytes, "image/jpeg", `${name}.jpg`);
  else missing.push("no picture (the video cannot be drawn)");
  const format = settings.clipFormat === "wav" ? "wav" : "mp3";
  const start = Math.max(0, cue.start - pad);
  const clip = await fetchMedia(g, source, "media.clip", `/v1/sources/${source}/clip?start=${start.toFixed(3)}&end=${(cue.end + pad).toFixed(3)}&format=${format}`, format === "wav" ? "audio/wav" : "audio/mpeg");
  if (clip.bytes) await save("audio", clip.bytes, clip.mime, `${name}.${clip.mime === "audio/wav" ? "wav" : "mp3"}`);
  else missing.push(`no audio (${clip.error})`);
  if (!saved.length) return { ok: false, error: "Nothing saved: " + missing.join("; ") };
  const note = missing.length ? ` (${missing.join("; ")})` : "";
  return { ok: true, message: `No Anki to mine into: saved ${saved.join(" and ")} to Downloads/${SAVE_FOLDER}${note}` };
}

// ------------------------------------------------------------------ word colours

// JuraCore reads the viewer's Anki deck; the extension makes no AnkiConnect call. GET /v1/deck
// answers every row the first time, then, with `since`, the rows changed since that token, or
// `unchanged`. The rows live here, one copy for every tab: each content script asks for them as
// buildIndex() entries (cardStatus), a tab standing by for another included.
const DECK_POLL_MS = 2000;
const DECK_TOKEN_RE = /^[A-Za-z0-9._-]{1,64}$/;

// key: the deck and fields the rows are about; rows: note id -> [id, word, reading, status, pitch];
// at: stamps `entries`, moved only when they change, so a tab holding them hears "unchanged".
let deckState = freshDeck("");
let deckAskedAt = -Infinity;
let deckInFlight = null;

function freshDeck(key) {
  return { key, token: null, status: null, error: null, deck: null, automatic: false, rows: new Map(), entries: [], at: 0 };
}

function wordColoursOn(settings) {
  return !!settings.enabled && (!!settings.cardStatus || !!settings.pitchAccent);
}

const trimmed = (settings, key) => String((settings && settings[key]) || "").trim();

// What the next GET /v1/deck asks for. Another deck or another field to read a word or its pitch
// from is another index: what is held goes, and JuraCore sends every row of the new one.
function deckRequest(settings) {
  const name = trimmed(settings, "cardStatusDeck").slice(0, 200);
  const word = trimmed(settings, "ankiWordField").slice(0, 64);
  const pitch = trimmed(settings, "ankiPitchField").slice(0, 64);
  const key = JSON.stringify([name, word, pitch]);
  if (deckState.key !== key) {
    deckState = freshDeck(key);
    deckAskedAt = -Infinity;
  }
  return { name, word, pitch, since: deckState.token };
}

// The entries buildIndex() takes, by note id: the word, then the kana reading of a word usually
// written in kana (更に is subtitled さらに), each with the note's status and pitch. Pure.
function deckEntries(rows) {
  const entries = [];
  for (const [, word, reading, status, pitch] of [...rows].sort((a, b) => a[0] - b[0])) {
    entries.push([word, status, pitch]);
    if (reading) entries.push([reading, status, pitch]);
  }
  return entries;
}

const validRow = (row) => Array.isArray(row) && row.length === 5 && Number.isSafeInteger(row[0]) && typeof row[1] === "string" && row[1];

// JuraCore's deck answer. A delta is applied to the rows held for the token it answered.
function takeDeck(answer) {
  if (!answer || typeof answer !== "object" || typeof answer.token !== "string") return;
  const state = deckState;
  state.token = answer.token;
  state.status = typeof answer.status === "string" ? answer.status : "error";
  state.error = typeof answer.error === "string" ? answer.error : null;
  state.automatic = !!answer.automatic;
  state.deck = typeof answer.deck === "string" ? answer.deck : null;
  if (state.status !== "ok") {
    // JuraCore holds no rows for this deck (none read yet, Anki away, no deck to read).
    state.rows = new Map();
  } else {
    if (answer.full) state.rows = new Map();
    for (const row of Array.isArray(answer.notes) ? answer.notes : []) if (validRow(row)) state.rows.set(row[0], row);
    for (const id of Array.isArray(answer.removed) ? answer.removed : []) state.rows.delete(id);
  }
  const entries = deckEntries(state.rows.values());
  if (JSON.stringify(entries) !== JSON.stringify(state.entries)) {
    state.entries = entries;
    state.at = Date.now();
  }
}

// Ask JuraCore for what changed in the deck, at most every DECK_POLL_MS whoever asks, one ask at a
// time. A failure keeps the rows held: JuraCore away for a moment does not take the colours off.
function refreshDeck(settings) {
  if (deckInFlight) return deckInFlight;
  const request = deckRequest(settings);
  if (backendCache && backendCache.kind === "legacy") return Promise.resolve(); // bridge: the old server's rows come with its syncs
  if (Date.now() - deckAskedAt < DECK_POLL_MS) return Promise.resolve();
  deckAskedAt = Date.now();
  const asked = deckState;
  deckInFlight = (async () => {
    const g = await gate({ caps: ["deck"], scope: "anki.read" });
    let failure = g.ok ? null : g.error;
    if (g.ok) {
      const params = new URLSearchParams({ name: request.name, word: request.word, pitch: request.pitch });
      if (request.since && DECK_TOKEN_RE.test(request.since)) params.set("since", request.since);
      const res = await authedRequest("GET", `/v1/deck?${params}`);
      if (deckState !== asked) return;
      if (res.ok && res.data && typeof res.data === "object") {
        if (res.data.unchanged !== true) takeDeck(res.data);
        return;
      }
      failure = res.error.message;
    }
    if (deckState !== asked) return;
    asked.error = failure;
    if (asked.status !== "ok") asked.status = "unavailable";
  })().finally(() => {
    deckInFlight = null;
  });
  return deckInFlight;
}

// The content script's ask: the deck's entries, or why there are none. `since` is the `at` of the
// entries it holds; the same entries again are answered without them.
async function cardStatus(msg) {
  const settings = await getSettings();
  if (!wordColoursOn(settings)) return { ok: false, reason: "off" };
  await refreshDeck(settings);
  const state = deckState;
  if (state.status === "ok") {
    const since = msg && typeof msg.since === "number" ? msg.since : null;
    if (since === state.at) return { ok: true, unchanged: true, at: state.at, deck: state.deck };
    return { ok: true, deck: state.deck, automatic: state.automatic, at: state.at, entries: state.entries };
  }
  if (!state.status || state.status === "loading") return { ok: false, reason: "pending", error: `Waiting for ${serverWord()} to read the deck` };
  return { ok: false, reason: state.status, error: state.error };
}

// The popup's deck line: which deck the colours look at, or what stands in the way. Asked only
// while a colour is on, as cardStatus is.
async function deckStatus() {
  const settings = await getSettings();
  if (!wordColoursOn(settings)) return { ok: false, reason: "off" };
  if ((await chooseBackend()) === "legacy") return legacyDeckStatus(settings); // bridge
  await refreshDeck(settings);
  const state = deckState;
  return { ok: state.status === "ok", reason: state.status || "pending", deck: state.deck, automatic: state.automatic, error: state.error };
}

// ------------------------------------------------------------------ models

const MODEL_STATES = new Set(["available", "downloading", "loading", "loaded", "failed"]);

// The popup's model list: JuraCore's registry, each name checked against the contract's rule
// before it reaches the form.
async function listModels() {
  if ((await chooseBackend()) === "legacy") return legacyModels(); // bridge
  const g = await gate({ caps: ["models"], scope: "models" });
  if (!g.ok) return { ok: false, reason: g.offline ? "offline" : g.core || "error", error: g.error };
  const res = await authedRequest("GET", "/v1/models");
  if (!res.ok) return { ok: false, reason: res.offline ? "offline" : res.error.code, error: res.error.message };
  const data = res.data && typeof res.data === "object" ? res.data : {};
  const named = (name) => typeof name === "string" && MODEL_NAME_RE.test(name) && !name.includes("..");
  const models = (Array.isArray(data.models) ? data.models : [])
    .filter((m) => m && named(m.name))
    .map((m) => ({
      name: m.name,
      state: MODEL_STATES.has(m.state) ? m.state : "available",
      held: Number.isSafeInteger(m.held) && m.held > 0 ? m.held : 0,
      progress: Number.isFinite(m.progress) ? Math.max(0, Math.min(1, m.progress)) : null,
      error: m.error && typeof m.error.message === "string" ? m.error.message : null,
    }));
  return { ok: true, default: named(data.default) ? data.default : null, models };
}

// ------------------------------------------------------------------ starting JuraCore

// The native host answers at once (it only spawns JuraCore and reports), but sendNativeMessage
// has no timeout and no AbortSignal: a host that hangs would leave the popup on "Starting…" for
// good. 15 s is well past a process start and well short of the popup's own 90 s patience.
const NATIVE_TIMEOUT_MS = 15000;
// The host JuraCore's installer registers (plan, "Native Start button"): it takes `status` and
// `start` and launches the installed JuraCore with fixed arguments, nothing from the message.
const NATIVE_HOST = "juracore";
// A launch is remembered for as long as the popup waits for JuraCore: the popup document dies with
// every click outside it, and a reopened one must not offer a second start while the first is
// still loading its default model. The record goes to storage.session as well as memory: Firefox
// ends an idle event page after 30 s.
const START_WINDOW_MS = 90000;
const START_KEY = "startServer";
const LAUNCHER_HINT = "Install JuraCore: its installer registers the Start button, or start JuraCore by hand";
const NATIVE_PERMISSION_HINT = "Allow Shisu-ko to talk to JuraCore's launcher when the browser asks";

// What the browser says when the native host is not there, in a line the viewer can act on.
// Firefox says "No such native application juracore" whether the host manifest is missing or does
// not list this extension; Chrome splits that into "Specified native messaging host not found."
// and "Access to the specified native messaging host is forbidden." Anything about permission
// means the optional nativeMessaging grant is missing.
function nativeError(err) {
  const text = String((err && err.message) || err || "");
  if (/no such native application|not found|nonexistent|forbidden/i.test(text)) {
    return { ok: false, error: "launcher not registered", hint: LAUNCHER_HINT };
  }
  if (/permission|denied|not available/i.test(text)) {
    return { ok: false, error: "permission missing", hint: NATIVE_PERMISSION_HINT };
  }
  return { ok: false, error: text || "the launcher failed" };
}

let lastStart = null;     // the launch under way: its answer, {ok, started, already, loading, log, deadline}
let startInFlight = null; // the host's pending answer, shared by every request until it lands

function sessionArea() {
  const area = browser.storage && browser.storage.session;
  return area && typeof area.get === "function" && typeof area.set === "function" ? area : null;
}

// The launch under way, or null once its window has passed. Storage outranks memory: the event
// page may have been restarted since the launch, and this page then knows nothing.
async function pendingStart() {
  const area = sessionArea();
  if (area) {
    try {
      const stored = (await area.get(START_KEY))[START_KEY];
      lastStart = stored && typeof stored === "object" ? stored : null;
    } catch (err) {
      /* memory keeps what this event page saw */
    }
  }
  return lastStart && typeof lastStart.deadline === "number" && Date.now() < lastStart.deadline ? lastStart : null;
}

async function rememberStart(answer) {
  lastStart = answer;
  const area = sessionArea();
  if (!area) return;
  try {
    await area.set({ [START_KEY]: answer });
  } catch (err) {
    /* memory keeps it for as long as this event page lives */
  }
}

// storage.session with a memory fallback: a browser without the area keeps the value for the
// life of the event page.
const sessionMemory = {};

async function sessionGet(key) {
  const area = sessionArea();
  if (area) {
    try {
      const stored = (await area.get(key))[key];
      return stored === undefined ? null : stored;
    } catch (err) {
      /* memory keeps what this event page saw */
    }
  }
  return Object.hasOwn(sessionMemory, key) ? sessionMemory[key] : null;
}

async function sessionSet(key, value) {
  sessionMemory[key] = value;
  const area = sessionArea();
  if (!area) return;
  try {
    await area.set({ [key]: value });
  } catch (err) {
    /* memory keeps it for as long as this event page lives */
  }
}

// A JuraCore that answers /v1/info is what the launch was waiting for: the next request must
// reach the host again (it will find JuraCore running, or start it again after it was stopped).
function forgetStart() {
  if (lastStart) rememberStart(null);
}

// Ask the native host to start JuraCore, once: a request while a launch is under way is answered
// from that launch, without asking again, and requests that overlap share one answer. Resolves
// {ok: true, started|already, loading, log, deadline} or {ok: false, error, hint}; it never
// rejects, so the popup always has a line to show.
function startServer() {
  if (!startInFlight) {
    startInFlight = requestStart().finally(() => {
      startInFlight = null;
    });
  }
  return startInFlight;
}

async function requestStart() {
  const pending = await pendingStart();
  if (pending) return pending;
  // bridge: the old server's update is a restart its launcher runs itself; a second launch on top
  // of it would run update.py twice on one folder.
  if (await pendingUpdate()) return { ok: false, error: "an update is under way", hint: UPDATE_RUNNING_HINT };
  // Looked up at call time, not at load: Firefox adds the method once the permission is granted.
  // Chrome never adds it to a service worker that was running at the grant (Chromium 156 and
  // Chrome for Testing 153, measured); a page loaded after it has it, and sends for this worker.
  const own = browser.runtime.sendNativeMessage;
  const send = typeof own === "function" ? own : (await nativeGranted()) ? relayNative : null;
  if (typeof send !== "function") return { ok: false, error: "permission missing", hint: NATIVE_PERMISSION_HINT };
  const answer = await askHost(send, NATIVE_HOST);
  // bridge: JuraCore's launcher is not registered here: the old server's (the shisuko host).
  let result = answer;
  if (answer.error === "launcher not registered") {
    const parsed = parseStartOptions((await getSettings()).startOptions);
    if (!parsed.ok) return { ok: false, error: `Start server options: ${parsed.error}`, hint: START_OPTIONS_HINT };
    result = await askHost(send, LEGACY_NATIVE_HOST, parsed.options.length ? { cmd: "start", options: parsed.options } : { cmd: "start" });
  }
  if (result.error === "launcher not registered") result.hint = await launcherHint();
  if (result.ok) await rememberStart(result);
  return result;
}

// Whether the optional nativeMessaging permission is held; false where the browser cannot say.
async function nativeGranted() {
  try {
    return !!(await browser.permissions.contains({ permissions: ["nativeMessaging"] }));
  } catch (err) {
    return false;
  }
}

// sendNativeMessage through an extension page loaded after the grant (popup.js answers
// "nativeRelay"): the host's answer, or the browser's error thrown as the browser threw it, so
// nativeError() reads it as it reads its own. No page with the method: the message finds no
// receiver, and that error is the answer.
async function relayNative(host, message) {
  const res = await browser.runtime.sendMessage({ type: "nativeRelay", host, message });
  if (res && typeof res === "object" && typeof res.relayError === "string") throw new Error(res.relayError);
  if (!res || typeof res !== "object" || !("answer" in res)) throw new Error("no page could reach the launcher");
  return res.answer;
}

// One `start` to a native host: {ok: true, started|already, loading, log, deadline, host} or
// {ok: false, error, hint}; never rejects.
async function askHost(send, host, message = { cmd: "start" }) {
  const timedOut = Symbol("timeout");
  let timer = null;
  const noAnswer = new Promise((resolve) => {
    timer = setTimeout(() => resolve(timedOut), NATIVE_TIMEOUT_MS);
  });
  try {
    const answer = await Promise.race([send.call(browser.runtime, host, message), noAnswer]);
    if (answer === timedOut) return { ok: false, error: "the launcher did not answer" };
    if (!answer || typeof answer !== "object") return { ok: false, error: "the launcher gave no answer" };
    if (!answer.ok) {
      if (host === LEGACY_NATIVE_HOST && answer.other) return { ok: false, error: String(answer.error || "another server answers"), hint: OTHER_SERVER_HINT };
      if (message.options && answer.error === "unknown command") return { ok: false, error: "the launcher is older than the Start server options", hint: OLD_LAUNCHER_HINT };
      return { ok: false, error: String(answer.error || "the launcher refused") };
    }
    if (message.cmd === "status") return { ok: true, running: !!answer.running, starting: !!answer.starting, other: !!answer.other };
    return {
      ok: true,
      started: !!answer.started,
      already: !!answer.already,
      // The host's `starting`: a JuraCore launched (by an earlier click, or by hand) that does not
      // answer yet. Not an `already` the popup may blame on the address.
      loading: !!answer.starting,
      log: typeof answer.log === "string" && answer.log ? answer.log : null,
      deadline: Date.now() + START_WINDOW_MS,
      host,
    };
  } catch (err) {
    return nativeError(err);
  } finally {
    clearTimeout(timer);
  }
}

// The old server's launcher distinguishes its own instance from another process on its port.
async function launcherStatus() {
  const own = browser.runtime.sendNativeMessage;
  const send = typeof own === "function" ? own : (await nativeGranted()) ? relayNative : null;
  if (!send) return { ok: false, error: "permission missing", hint: NATIVE_PERMISSION_HINT };
  return askHost(send, LEGACY_NATIVE_HOST, { cmd: "status" });
}

// The popup's question on opening: is a start under way? With the launch's details, a reopened
// popup resumes watching it, button disabled, where the closed one left off.
async function startStatus() {
  const start = startInFlight ? await startInFlight : await pendingStart();
  const status = !start || !start.ok ? { starting: false } : { starting: true, already: !!start.already, loading: !!start.loading, log: start.log, deadline: start.deadline };
  const updating = await pendingUpdate(); // bridge: the old server's update under way
  if (updating) status.updating = updating;
  return status;
}

// "Ask again": a fresh access request, after any ask already under way.
async function askAgain() {
  if (accessInFlight) await accessInFlight;
  await ensureAccess({ force: true });
  return coreStatus({ fresh: true });
}

// ------------------------------------------------------------------ messaging

browser.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || typeof msg !== "object") return undefined;
  // The asking tab, for the sync election; the popup (no tab) gets -1.
  const tabId = sender && sender.tab && typeof sender.tab.id === "number" ? sender.tab.id : -1;
  switch (msg.type) {
    case "syncTab": {
      if (tabId < 0) return Promise.resolve({ ok: false, error: "Only a tab syncs" });
      const now = Date.now();
      const before = holder;
      syncers.set(tabId, { at: now, paused: !!(msg.body && msg.body.paused) });
      holder = electSyncTab(tabId, holder, focusedTabId(), syncers, now);
      // The tab that lost the right stops costing JuraCore anything: its session closes, and
      // with it its enrichment. Taking the right back reopens one, which answers the full set.
      if (before !== null && before !== holder) closeTabSession(before).catch(() => {});
      // Standing by is not an error: the tab keeps its overlay and its status line, and asks
      // again on the next tick, which is what makes taking over immediate.
      if (holder !== tabId) return Promise.resolve({ ok: true, standby: true });
      return syncTab(tabId, msg.body);
    }
    case "closeSession":
      return tabId >= 0 ? closeTabSession(tabId).then(() => ({ ok: true })) : undefined;
    case "mine":
      return mine(msg);
    case "getSettings":
      return getSettings();
    case "saveSettings":
      return saveSettings(msg.settings);
    case "coreStatus":
      return coreStatus(msg);
    case "requestAccess":
      return askAgain();
    case "models":
      return listModels();
    case "startServer":
      return startServer();
    case "startServerStatus":
      return startStatus();
    case "launcherStatus":
      return launcherStatus();
    case "saveMine":
      return saveMine(msg);
    case "cardStatus":
      return cardStatus(msg);
    case "deckStatus":
      return deckStatus();
    // bridge: the old server's update banner, and the nag's link.
    case "updateStatus":
      return updateStatus(msg);
    case "updateServer":
      return updateServer();
    case "snoozeUpdate":
      return snoozeUpdate(msg.version);
    case "openMigration":
      return openMigrationPage();
    default:
      return undefined;
  }
});

// A closed tab can never keep the right to sync, nor a session.
browser.tabs.onRemoved.addListener((tabId) => {
  syncers.delete(tabId);
  for (const [windowId, id] of activeTabs) if (id === tabId) activeTabs.delete(windowId);
  if (holder === tabId) holder = null;
  closeTabSession(tabId).catch(() => {});
});

browser.commands.onCommand.addListener(async (name) => {
  const tabs = await browser.tabs.query({ active: true, currentWindow: true });
  for (const tab of tabs) {
    if (tab.id === undefined) continue;
    browser.tabs.sendMessage(tab.id, { type: "command", name }).catch(() => {});
  }
});
