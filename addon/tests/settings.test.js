"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const ADDON = path.join(__dirname, "..");

function loadSchema() {
  const sandbox = {};
  vm.createContext(sandbox);
  new vm.Script(fs.readFileSync(path.join(ADDON, "settings.js"), "utf8")).runInContext(sandbox);
  new vm.Script("globalThis.schema = SHISUKO_DEFAULT_SETTINGS;").runInContext(sandbox);
  return JSON.parse(JSON.stringify(sandbox.schema));
}

test("the schema is frozen and has the expected core keys", () => {
  const schema = loadSchema();
  for (const key of ["enabled", "coreUrl", "fontScale", "pauseOnHover", "lingerSeconds", "autoMine", "mineTemplate"]) {
    assert.ok(key in schema, `missing ${key}`);
  }
  // JuraCore reads Anki; the extension names no AnkiConnect address, and the old server is gone.
  assert.equal("ankiUrl" in schema, false);
  assert.equal(schema.coreUrl, "http://127.0.0.1:8780");
  // Bridge (goes with server/): the old server, asked when JuraCore does not answer.
  assert.equal(schema.serverUrl, "http://127.0.0.1:8790");
  // No card template unless the viewer names one: a mine fills the newest card.
  assert.equal(schema.mineTemplate, "");
  // The status badge shows until the viewer switches it off (Alt+Shift+H); the progress messages
  // are a separate, narrower switch.
  assert.equal(schema.statusBadge, true);
  assert.equal(schema.showStatus, true);
});

// The word colours need Anki and a deck, so both start off; of the switches that refine them,
// particles and katakana words count as known, and names and Latin text are blue, only when the
// viewer says so, and the viewer's own list starts empty.
test("the word colours start off, the particle, katakana and name switches start off, the known list empty", () => {
  const schema = loadSchema();
  assert.equal(schema.cardStatus, false);
  assert.equal(schema.pitchAccent, false);
  assert.equal(schema.particlesKnown, false);
  assert.equal(schema.katakanaKnown, false);
  assert.equal(schema.properNames, false);
  assert.equal(schema.knownWords, "");
});

test("popup.html has an input for every setting", () => {
  const schema = loadSchema();
  const html = fs.readFileSync(path.join(ADDON, "popup.html"), "utf8");
  const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  for (const key of Object.keys(schema)) assert.ok(ids.has(key), `popup.html has no input with id="${key}"`);
});

// Firefox MV3 grants host permissions only when the user asks for them, and it will not even offer
// the YouTube origins unless the manifest lists them, so a content script match with no matching
// host permission can never run on a normal page load.
test("every content script match is a host permission, and YouTube is listed", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ADDON, "manifest.json"), "utf8"));
  const hosts = new Set(manifest.host_permissions);
  for (const origin of ["*://www.youtube.com/*", "*://m.youtube.com/*", "*://youtube.com/*"]) {
    assert.ok(hosts.has(origin), `host_permissions is missing ${origin}`);
  }
  for (const entry of manifest.content_scripts) {
    for (const match of entry.matches) assert.ok(hosts.has(match), `content script match ${match} is not a host permission`);
  }
});

test("the content script runs as soon as the DOM is there, not after load", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ADDON, "manifest.json"), "utf8"));
  for (const entry of manifest.content_scripts) assert.equal(entry.run_at, "document_end");
});

// The keyboard commands: the background forwards each by name to the watched tab, and the
// content script's listener answers to these names and no other.
test("the manifest names the five commands, and the content script handles each", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ADDON, "manifest.json"), "utf8"));
  const keys = Object.fromEntries(Object.entries(manifest.commands).map(([name, cmd]) => [name, cmd.suggested_key.default]));
  assert.deepEqual(keys, {
    "toggle-subtitles": "Alt+Shift+S", "toggle-transcript": "Alt+Shift+L", "mine-current": "Alt+Shift+M",
    "mark-known": "Alt+Shift+K", "toggle-status": "Alt+Shift+H",
  });
  assert.equal(new Set(Object.values(keys)).size, Object.keys(keys).length, "no shortcut twice");
  const content = fs.readFileSync(path.join(ADDON, "content.js"), "utf8");
  for (const name of Object.keys(keys)) assert.ok(content.includes(`msg.name === "${name}"`), `content.js does not handle ${name}`);
});

test("settings.js is loaded before the scripts that use it", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ADDON, "manifest.json"), "utf8"));
  // The background reads no note (the server does): words.js is the content script's alone.
  // legacy-server.js, the bridge to the old server, comes before background.js, which calls it.
  assert.deepEqual(manifest.background.scripts, ["browser-api.js", "settings.js", "start-options.js", "legacy-server.js", "background.js"]);
  for (const entry of manifest.content_scripts) assert.deepEqual(entry.js, ["browser-api.js", "settings.js", "words.js", "content.js"]);
  const html = fs.readFileSync(path.join(ADDON, "popup.html"), "utf8");
  assert.ok(html.indexOf('src="browser-api.js"') < html.indexOf('src="settings.js"'));
  assert.ok(html.indexOf('src="start-options.js"') < html.indexOf('src="legacy-popup.js"'));
  assert.ok(html.indexOf('src="legacy-popup.js"') < html.indexOf('src="popup.js"'));
  for (const file of ["background.js", "content.js"]) {
    assert.ok(!/const DEFAULT_SETTINGS = (Object\.freeze\()?\{/.test(fs.readFileSync(path.join(ADDON, file), "utf8")), `${file} still defines its own defaults`);
  }
});

// The "Start JuraCore" button talks to a native host, which needs nativeMessaging. Optional, not
// required: the install prompt stays as it is, and the permission is asked for on the first click.
test("nativeMessaging is an optional permission, never a required one", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ADDON, "manifest.json"), "utf8"));
  assert.ok(manifest.optional_permissions.includes("nativeMessaging"));
  assert.ok(!manifest.permissions.includes("nativeMessaging"));
  const html = fs.readFileSync(path.join(ADDON, "popup.html"), "utf8");
  assert.match(html, /<button id="start-server" type="button" class="linkbtn hidden">Start JuraCore<\/button>/);
});

// The access request tells the viewer that JuraCore waits for an answer with a system
// notification, which needs the permission at install: the request starts from a YouTube tab's
// first sync, with no popup open to ask for a grant. The extension never installs itself, so the
// manifest names no update_url, neither Firefox's nor Chrome's: its updates come from
// addons.mozilla.org and, for a Chrome Web Store install, from the store. It carries no key: the
// store keeps the item's own and needs none, and it refuses any key on a new item and one that is
// not the item's own on an update. Nor does it look for updates of JuraCore, which updates itself.
// The one update banner left is the old server's (bridge: legacy-server.js and legacy-popup.js,
// fed by the server's own /health), which goes with server/.
test("notifications is a required permission, and the manifest names no update_url", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ADDON, "manifest.json"), "utf8"));
  assert.ok(manifest.permissions.includes("notifications"));
  // By its full name, so a reviewer who searches the package for the API finds the call.
  const background = fs.readFileSync(path.join(ADDON, "background.js"), "utf8");
  assert.match(background, /browser\.notifications\.create\(/, "the permission has its use");
  assert.match(background, /notify\(ACCESS_NOTIFICATION, /, "the access request is that use");
  assert.equal(manifest.browser_specific_settings.gecko.update_url, undefined);
  assert.equal(manifest.update_url, undefined);
  assert.equal(manifest.key, undefined);
  const html = fs.readFileSync(path.join(ADDON, "popup.html"), "utf8");
  assert.ok(!html.includes('id="check-updates"'), "no check of the extension's own");
  for (const name of ["background.js", "popup.js"]) {
    assert.doesNotMatch(fs.readFileSync(path.join(ADDON, name), "utf8"), /releases\/latest|compareVersions|UpdateChecker/, `${name} checks for updates outside the bridge`);
  }
  const legacy = fs.readFileSync(path.join(ADDON, "legacy-server.js"), "utf8");
  assert.match(legacy, /notify\(UPDATE_NOTIFICATION, /, "the old server's update notification");
  assert.match(legacy, /notify\(NAG_NOTIFICATION, /, "the one notice that Shisu-ko moved to JuraCore");
});

// The extension makes no request beyond the viewer's machine: its one fetch() call,
// coreRequest()'s, goes to JuraCore's address, which coreBase() keeps on loopback, and so does its
// one WebSocket, JuraCore's event stream; no remote address is in the code at all.
test("no request leaves the machine: one fetch, to JuraCore's loopback address, and no remote address", () => {
  const files = fs.readdirSync(ADDON).filter((name) => /\.(js|html)$/.test(name));
  const fetches = [];
  const sockets = [];
  const remote = [];
  for (const name of files) {
    const text = fs.readFileSync(path.join(ADDON, name), "utf8");
    for (const match of text.matchAll(/\bfetch\s*\(([^)]*)\)/g)) fetches.push(`${name}: ${match[1]}`);
    for (const match of text.matchAll(/\bnew WebSocket\((.*?), \[/g)) sockets.push(`${name}: ${match[1]}`);
    for (const word of ["XMLHttpRequest", "sendBeacon", "EventSource"]) {
      assert.ok(!text.includes(word), `${name} uses ${word}`);
    }
    for (const match of text.matchAll(/https?:\/\/[^\s"'`)]+/g)) {
      if (!/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(match[0])) remote.push(`${name}: ${match[0]}`);
    }
  }
  // Bridge: the old server's requests and its clip, at an address held to loopback the same way.
  assert.deepEqual(fetches.sort(), ["background.js: coreBase(settings", "legacy-server.js: legacyBase(settings", "legacy-server.js: legacyBase(settings"]);
  // The event stream: JuraCore's own address with the scheme swapped, nothing else.
  assert.deepEqual(sockets, ['background.js: base.replace(/^http:/, "ws:") + "/v1/events"']);
  assert.match(fs.readFileSync(path.join(ADDON, "background.js"), "utf8"), /const base = coreBase\(await getSettings\(\)\);\n.*\n    const socket = new WebSocket\(/, "the socket's base is coreBase()'s");
  // Links the viewer opens with a click, never fetched: the old server's release page and the
  // migration page the nag points at (both bridge).
  assert.deepEqual(remote.sort(), [
    "legacy-popup.js: https://github.com/Multysquid/shisu-ko/releases/latest",
    "legacy-server.js: https://github.com/Multysquid/shisu-ko/blob/v0.30.0/docs/juracore.md",
  ]);
  assert.match(fs.readFileSync(path.join(ADDON, "legacy-server.js"), "utf8"), /return CORE_URL_RE\.test\(value\) \? value : DEFAULT_SETTINGS\.serverUrl;/, "the old server's address is held to loopback");
  assert.equal(JSON.parse(fs.readFileSync(path.join(ADDON, "settings.js"), "utf8").match(/coreUrl: ("[^"]+")/)[1]), "http://127.0.0.1:8780");
  const background = fs.readFileSync(path.join(ADDON, "background.js"), "utf8");
  assert.match(background, /const CORE_URL_RE = \/\^http:\\\/\\\/\(127\\\.0\\\.0\\\.1\|localhost\)\(:\\d\{1,5\}\)\?\$\/i;/, "the address is held to loopback");
});

// Firefox's default policy for an MV3 extension's pages is "script-src 'self';
// upgrade-insecure-requests;", and Firefox applies the upgrade to a WebSocket even on loopback:
// the background's ws://127.0.0.1 became wss://, JuraCore answered the TLS hello in plain HTTP and
// the socket closed with 1015, so no mining.outcome ever reached a tab. fetch() to loopback is
// exempt, which is why everything else worked. The extension loads nothing remote to upgrade.
test("the extension pages' policy is script-src 'self' alone, without upgrade-insecure-requests", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ADDON, "manifest.json"), "utf8"));
  const csp = manifest.content_security_policy;
  assert.ok(csp && typeof csp.extension_pages === "string", "the manifest states the policy, or Firefox's default applies");
  assert.equal(csp.extension_pages, "script-src 'self'");
});

// The Anki sync after mining is JuraCore's job: the extension
// never asks AnkiConnect for `sync`, needs no alarm, and has no setting for it. 0.20.0 and 0.21.0
// stored `ankiAutoSync`; nothing reads it now, so a stored value is inert. The permissions
// themselves are pinned in scripts/tests/build.test.mjs.
test("the extension never calls AnkiConnect's sync, holds no alarms and no ankiAutoSync", () => {
  const files = fs.readdirSync(ADDON).filter((name) => /\.(js|html|json)$/.test(name));
  for (const name of files) {
    const text = fs.readFileSync(path.join(ADDON, name), "utf8");
    assert.doesNotMatch(text, /["'`]sync["'`]/, `${name} names the AnkiConnect action "sync"`);
    assert.doesNotMatch(text, /\balarms\b/, `${name} uses alarms`);
    assert.doesNotMatch(text, /ankiAutoSync|ankiSync/, `${name} still knows the old Anki sync`);
  }
});

// Mining is JuraCore's: it attaches the audio and the picture to the note Yomitan made, and takes
// the viewer's own mine as POST /v1/actions/anki.mine. The extension never writes to Anki and has no matcher of
// its own. Its one file save is the no-Anki fallback, saveMine() in
// background.js, the only user of `downloads`. 0.21.1 stored `mineTarget` and
// `mineFallbackDownload`; nothing reads them now.
test("the extension never writes to Anki, and only saveMine() saves files", () => {
  const files = fs.readdirSync(ADDON).filter((name) => /\.(js|html|json)$/.test(name));
  for (const name of files) {
    const text = fs.readFileSync(path.join(ADDON, name), "utf8");
    for (const action of ["updateNoteFields", "storeMediaFile", "addNote", "updateNote", "addNotes"]) {
      assert.doesNotMatch(text, new RegExp(`["'\`]${action}["'\`]`), `${name} calls AnkiConnect's ${action}`);
    }
    if (name === "background.js") {
      assert.equal(text.match(/browser\.downloads\.download\(/g).length, 2, "downloadBytes() alone saves, on either path");
    } else if (name !== "browser-api.js" && name !== "manifest.json") {
      assert.doesNotMatch(text, /\.downloads\b|"downloads"/, `${name} uses browser.downloads`);
    }
    assert.doesNotMatch(text, /mineTarget|mineFallbackDownload|SHISUKO_MATCH|premine/, `${name} still knows the extension's own mining`);
  }
  assert.ok(!fs.existsSync(path.join(ADDON, "match.js")), "match.js moved to the core (best_cue)");
});
