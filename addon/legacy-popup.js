"use strict";

/*
 * BRIDGE TO THE SHISU-KO SERVER, the popup's half (legacy-server.js is the background's). Delete
 * this file, its <script> in popup.html, the banners it fills there and every popup.js line
 * marked "bridge:" when server/ leaves the repository.
 *
 * While the old server answers in JuraCore's place, the popup says so as 0.27.2 did ("Server
 * online", its model and device), keeps 0.27.2's update banner (the server can update itself
 * through POST /update), and, on Linux, says that Shisu-ko now runs on JuraCore. Loaded before
 * popup.js; its functions read popup.js's state (core, startFlow) at run time.
 */

// The update flow, the start flow's twin (0.27.2's, unchanged): idle -> requesting -> updating
// -> done, or stale, failed or lost. The request and its record are the background's.
const updateFlow = { state: "idle", from: null, to: null, requestedAt: 0, deadline: 0, down: false, refused: false, detail: "", version: "" };
const UPDATE_BUSY = new Set(["requesting", "updating"]);
// The background's copies (addon/tests/popup-copies.test.js keeps them equal).
const UPDATE_SHUTDOWN_MS = 10000;
const UPDATE_WINDOW_MS = 120000;
const UPDATE_LOST_HINT = `No answer from the server ${UPDATE_WINDOW_MS / 1000} s after the update: look at its window (Windows) or ~/.shisu-ko/server.log before starting it again; a restart loads the model again, which takes a while`;
const RELEASES_URL = "https://github.com/Multysquid/shisu-ko/releases/latest";
const LEGACY_OFFLINE_HINT = "start server/run.cmd or docker/up.cmd";

function stillOldHint(version) {
  return `The server restarted but still runs ${version}; look at its window: update.py said why`;
}

let updateInfo = null; // the background's last updateStatus answer
let updateKey = null; // the server the answer was about, or "offline"
let updateAsked = 0;

// The old server's /health while it is the one answering, else null.
function legacyHealth() {
  return core && core.backend === "legacy" && core.health && typeof core.health === "object" ? core.health : null;
}

// Nothing answers on a system the browser names as not Linux: the old server is the one to start.
function legacyOffline() {
  return !!core && core.backend === "none" && core.linux === false;
}

// ------------------------------------------------------------------ someone else's server

// A server that run.cmd / run.sh did not start (/health's `launcher` not true) on the launcher's
// own address may not be this computer's at all: an old copy, or the Docker container through
// WSL, whose relay once held 127.0.0.1:8790 with the viewer's server off, so the popup said
// "Server online", hid the Start button and left a browser restart as the only way out. The
// launcher tells this computer's own server from another by its instance lock (native_host.py,
// `other`). It is asked once per server seen, only where the button is, and only once its
// permission is granted: the background has no sendNativeMessage before that and never prompts.
const LAUNCHER_ADDRESSES = new Set(["http://127.0.0.1:8790", "http://localhost:8790"]);
let otherServer = { key: null, other: false }; // the server asked about, and the launcher's verdict

function onLauncherAddress() {
  const url = String(document.getElementById("serverUrl").value || SHISUKO_DEFAULT_SETTINGS.serverUrl);
  return LAUNCHER_ADDRESSES.has(url.trim().replace(/\/+$/, "").toLowerCase());
}

async function checkOtherServer() {
  const health = legacyHealth();
  if (!health || health.launcher === true || !START_AVAILABLE || !onLauncherAddress()) {
    otherServer = { key: null, other: false };
    return;
  }
  const key = JSON.stringify([health.version, health.launcher, health.model, health.device]);
  if (otherServer.key === key) return;
  const asked = { key, other: false };
  otherServer = asked;
  const res = await browser.runtime.sendMessage({ type: "launcherStatus" }).catch(() => null);
  if (otherServer !== asked) return; // another server, or none, since the question
  asked.other = !!(res && typeof res === "object" && res.ok === true && res.other === true);
  if (asked.other) renderStatus();
}

function otherServerText(h) {
  const who = typeof h.version === "string" && h.version ? `Shisu-ko ${h.version}` : "A server";
  return `${who} answers here, not this computer's own: an old copy or the Docker container. Stop it, then start yours`;
}

// The status line while the old server answers (0.27.2's words), or null.
function legacyStatusView() {
  if (UPDATE_BUSY.has(updateFlow.state)) {
    return { word: "Updating server", cls: "badge", evidence: `Restarting with ${updateFlow.to || "the newest release"}…`, updating: true };
  }
  const health = legacyHealth();
  if (!health) return null;
  if (otherServer.other) return { word: "Other server", cls: "badge bad", evidence: otherServerText(health) };
  if (health.model_loading) return { word: "Loading model", cls: "badge", evidence: String(health.model_loading) };
  let evidence = [health.model, health.device, health.model_loaded === false ? "loads when a video needs it" : health.compute_type].filter(Boolean).join(" · ");
  if (updateFlow.state === "done") evidence = `Updated to ${updateFlow.version}`;
  else if (updateFlow.state === "stale") evidence = updateFlow.detail;
  return { word: "Server online", cls: "badge ok", evidence };
}

// After each status answer: follow an update under way, then ask about the banner.
function legacyTook() {
  if (updateFlow.state === "updating") judgeUpdate();
  refreshUpdate().then((answered) => {
    if (answered) renderStatus();
  });
}

function judgeUpdate() {
  const now = Date.now();
  const health = legacyHealth();
  if (!health) {
    updateFlow.down = true;
    if (now >= updateFlow.deadline) {
      updateFlow.state = "lost";
      updateFlow.detail = UPDATE_LOST_HINT;
    }
    return;
  }
  const version = typeof health.version === "string" ? health.version : "";
  const updated = !!version && (updateFlow.to ? compareVersions(version, updateFlow.to) >= 0 : version !== updateFlow.from);
  if (updated) {
    updateFlow.state = "done";
    updateFlow.version = version;
  } else if (updateFlow.down || now - updateFlow.requestedAt >= UPDATE_SHUTDOWN_MS || now >= updateFlow.deadline) {
    updateFlow.state = "stale";
    updateFlow.detail = stillOldHint(version || updateFlow.from || "the old version");
  }
}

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

function relativeTime(at, now = Date.now()) {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? "1 day ago" : `${days} days ago`;
}

function latestVersion() {
  const latest = updateInfo && updateInfo.latest;
  return latest && typeof latest.version === "string" && latest.version ? latest.version : "";
}

// Asked only when the old server's answer changed (version, launcher flag, its check), or it
// went away. Offline, the last check it reported decides on Windows and macOS, as in 0.27.2; on
// Linux, and with JuraCore answering, nothing is asked and the banner goes.
async function refreshUpdate() {
  const health = legacyHealth();
  const key = health ? JSON.stringify([health.version, health.launcher, health.latest]) : legacyOffline() ? "offline" : "juracore";
  if (key === updateKey) return false;
  updateKey = key;
  const asked = ++updateAsked;
  if (key === "juracore" && !UPDATE_BUSY.has(updateFlow.state)) {
    updateInfo = null;
    return true;
  }
  const status = await browser.runtime.sendMessage({ type: "updateStatus", health }).catch(() => null);
  if (asked !== updateAsked) return false;
  if (!status || typeof status !== "object" || !status.decision || typeof status.decision !== "object") return false;
  updateInfo = status;
  if (status.updating && typeof status.updating === "object" && updateFlow.state === "idle") watchUpdate(status.updating);
  return true;
}

// Both banners: 0.27.2's update banner, and the move to JuraCore.
function renderLegacy() {
  renderUpdate();
  // The Mining hint names whoever writes the card: the old server while it answers.
  setText(document.getElementById("mining-server"), legacyHealth() ? "The Shisu-ko server" : "JuraCore");
  // The old server has no card templates: the field goes while it answers, its value kept.
  document.getElementById("template-field").classList.toggle("hidden", !!legacyHealth());
  const nag = document.getElementById("juracore-banner");
  if (nag) nag.classList.toggle("hidden", !(core && core.backend === "legacy" && core.nag));
}

function renderUpdate() {
  const banner = document.getElementById("update-banner");
  const text = document.getElementById("update-text");
  const update = document.getElementById("update-now");
  const release = document.getElementById("update-release");
  const later = document.getElementById("update-later");
  const latest = latestVersion();
  const decision = updateInfo && updateInfo.decision;
  const busy = UPDATE_BUSY.has(updateFlow.state);
  const server = (updateInfo && updateInfo.server && updateInfo.server.version) || updateFlow.from || "an older version";
  let message = "";
  let showUpdate = false;
  let showRelease = false;
  let showLater = false;
  if (latest && decision && (busy || updateInfo.snoozed !== latest)) {
    if (busy || decision.server === "newer") {
      message = `Shisu-ko ${latest} is available — the server runs ${server}.`;
      if (updateFlow.state === "failed") {
        message += updateFlow.refused ? ` The server cannot update itself: ${updateFlow.detail}` : ` The update failed: ${updateFlow.detail}`;
      }
      showUpdate = !(updateFlow.state === "failed" && updateFlow.refused);
      showLater = !busy;
    } else if (decision.server === "cannot") {
      message = `Shisu-ko ${latest} is available — the server runs ${server} and was not started by run.cmd / run.sh, so it cannot update itself; restart it by hand (Docker: update the folder, then docker compose up -d --build; Nix: nix run --refresh github:Multysquid/shisu-ko)`;
      showLater = true;
    } else if (decision.server === "behind") {
      message = `Shisu-ko ${latest} is available — the server runs ${server}, which cannot be updated from here; restart it by hand to update (run.cmd / run.sh update it at start)`;
      showLater = true;
    } else if (decision.extension === "newer" && CHROME_STORE_INSTALL) {
      message = `A newer extension (${latest}) is out; the Chrome Web Store updates this one once it has reviewed that version, which can take days after the GitHub release`;
      showLater = true;
    } else if (decision.extension === "newer") {
      const signed = !ON_FIREFOX || !!(updateInfo.latest && updateInfo.latest.xpi);
      if (!ON_FIREFOX) message = `A newer extension (${latest}) is on the release page; an unpacked build does not update itself`;
      else if (signed) message = `A newer extension (${latest}) is on the release page (the addons.mozilla.org listing may get it later)`;
      else message = `A newer extension (${latest}) is out; its signed .xpi reaches the release page once addons.mozilla.org has signed it`;
      showRelease = signed;
      showLater = true;
    }
  }
  banner.classList.toggle("hidden", !message);
  setText(text, message);
  update.classList.toggle("hidden", !showUpdate);
  release.classList.toggle("hidden", !showRelease);
  later.classList.toggle("hidden", !showLater);
  const disabled = busy || START_BUSY.has(startFlow.state);
  if (update.disabled !== disabled) update.disabled = disabled;
  setText(update, busy ? "Updating…" : "Update");
  renderUpdateResult();
}

function renderUpdateResult() {
  const line = document.getElementById("update-result");
  const info = updateInfo;
  if (!info || typeof info.checkedAt !== "number") setHint(line, "", "");
  else if (info.error) setHint(line, `The server's update check failed: ${info.error}` + (latestVersion() ? ` (last seen: ${latestVersion()})` : ""), "warn");
  else if (latestVersion()) setHint(line, `Newest release: ${latestVersion()}, the server checked ${relativeTime(info.checkedAt)}`, "");
  else setHint(line, `No release found, the server checked ${relativeTime(info.checkedAt)}`, "");
}

async function updateServerFromPopup() {
  if (UPDATE_BUSY.has(updateFlow.state) || START_BUSY.has(startFlow.state)) return;
  const now = Date.now();
  Object.assign(updateFlow, {
    state: "requesting",
    from: (updateInfo && updateInfo.server && updateInfo.server.version) || null,
    to: latestVersion() || null,
    requestedAt: now,
    deadline: now,
    down: false,
    refused: false,
    detail: "",
    version: "",
  });
  renderStatus();
  const res = await browser.runtime.sendMessage({ type: "updateServer" }).catch((err) => ({ ok: false, error: String((err && err.message) || err) }));
  if (!res || typeof res !== "object" || !res.ok) {
    updateFlow.state = "failed";
    updateFlow.refused = !!(res && res.refused);
    updateFlow.detail = res && typeof res.error === "string" && res.error ? res.error : "the server gave no answer";
    renderStatus();
    return;
  }
  watchUpdate(res);
}

function watchUpdate(res) {
  updateFlow.state = "updating";
  if (typeof res.from === "string") updateFlow.from = res.from;
  if (typeof res.to === "string") updateFlow.to = res.to;
  updateFlow.requestedAt = Number.isFinite(res.requestedAt) ? res.requestedAt : Date.now();
  updateFlow.deadline = Number.isFinite(res.deadline) ? res.deadline : Date.now();
  updateFlow.down = !!res.down;
  renderStatus();
}

async function snoozeUpdateFromPopup() {
  const latest = latestVersion();
  if (!latest) return;
  updateInfo.snoozed = latest;
  renderStatus();
  await browser.runtime.sendMessage({ type: "snoozeUpdate", version: latest }).catch(() => {});
}

function openReleasePage() {
  const latest = updateInfo && updateInfo.latest;
  const url = latest && typeof latest.url === "string" && /^https:\/\//.test(latest.url) ? latest.url : RELEASES_URL;
  try {
    Promise.resolve(browser.tabs.create({ url })).catch(() => {});
  } catch (err) {
    /* no tabs API: the address is on the release page anyway */
  }
}

function legacyInit() {
  document.getElementById("update-now").addEventListener("click", updateServerFromPopup);
  document.getElementById("update-later").addEventListener("click", snoozeUpdateFromPopup);
  document.getElementById("update-release").addEventListener("click", openReleasePage);
  document.getElementById("juracore-how").addEventListener("click", () => {
    browser.runtime.sendMessage({ type: "openMigration" }).catch(() => {});
  });
}
