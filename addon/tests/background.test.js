"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { loadBackground, makeMemoryStorage } = require("./_loadBackground");
const { fakeCore, RESULT, SOURCE, cueItem, sourceOf } = require("./_fakeCore");

// Results returned from the vm sandbox are plain objects from a *different* realm, so
// assert.deepEqual's reference-equality check on prototypes rejects them even when every field
// matches. Round-tripping through JSON compares the same objects in this realm instead.
const plain = (value) => JSON.parse(JSON.stringify(value));

const instantTimers = { setTimeout: (fn) => { fn(); return 0; } };
// A turn of the event loop, for work the background does without being awaited.
const settle = () => new Promise((resolve) => setImmediate(resolve));


// ------------------------------------------------------------------ settings

test("getSettings merges stored values over the defaults", async () => {
  const storage = makeMemoryStorage({ settings: { fontScale: 1.5, clipFormat: "wav" } });
  const { sandbox } = loadBackground({ storage });
  const settings = await sandbox.getSettings();
  assert.equal(settings.fontScale, 1.5);
  assert.equal(settings.clipFormat, "wav");
  assert.equal(settings.coreUrl, sandbox.DEFAULT_SETTINGS.coreUrl); // untouched default
});

test("saveSettings patches on top of the current settings and persists them", async () => {
  const storage = makeMemoryStorage();
  const { sandbox } = loadBackground({ storage });
  const next = await sandbox.saveSettings({ fontScale: 2 });
  assert.equal(next.fontScale, 2);
  const again = await sandbox.getSettings();
  assert.equal(again.fontScale, 2);
  assert.equal(again.coreUrl, sandbox.DEFAULT_SETTINGS.coreUrl);
});

// The popup's flush and the content script's Alt+Shift+S can land a millisecond apart. A save
// reads the settings, merges its patch and writes; the second, reading during the first's write,
// used to merge onto the settings from before it and write the first patch away.
test("two saves in flight at once both keep their patch", async () => {
  const base = makeMemoryStorage({ settings: { fontScale: 1, enabled: true } });
  // The cross-process write takes its time; the second save arrives inside it.
  const storage = { get: (key) => base.get(key), set: async (patch) => { await new Promise((r) => setTimeout(r, 5)); await base.set(patch); } };
  const bg = loadBackground({ storage });
  const first = bg.dispatch({ type: "saveSettings", settings: { fontScale: 2 } });
  await new Promise((r) => setTimeout(r, 1));
  const second = bg.dispatch({ type: "saveSettings", settings: { enabled: false } }, 7);
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.fontScale, 2);
  assert.equal(a.enabled, true, "the first save answers with what it wrote");
  assert.equal(b.fontScale, 2, "the second save merges onto the first, not onto what it overwrote");
  assert.equal(b.enabled, false);
  const stored = (await base.get("settings")).settings;
  assert.equal(stored.fontScale, 2);
  assert.equal(stored.enabled, false);
  assert.equal((await bg.sandbox.getSettings()).fontScale, 2);
  // A write that fails does not take the saves after it down with it.
  storage.set = async () => {
    throw new Error("quota");
  };
  await assert.rejects(bg.dispatch({ type: "saveSettings", settings: { fontScale: 3 } }), /quota/);
  storage.set = (patch) => base.set(patch);
  assert.equal((await bg.dispatch({ type: "saveSettings", settings: { fontScale: 4 } })).fontScale, 4);
});

test("getSettings reads storage once and serves the rest from memory", async () => {
  let gets = 0;
  const base = makeMemoryStorage({ settings: { fontScale: 1.5 } });
  const storage = { get: (key) => (gets++, base.get(key)), set: (patch) => base.set(patch) };
  const { sandbox } = loadBackground({ storage });
  for (let i = 0; i < 20; i++) await sandbox.getSettings();
  assert.equal(gets, 1);
  assert.equal((await sandbox.getSettings()).fontScale, 1.5);
});

test("a settings change in storage drops the cache", async () => {
  let gets = 0;
  const base = makeMemoryStorage({ settings: { fontScale: 1.5 } });
  const storage = { get: (key) => (gets++, base.get(key)), set: (patch) => base.set(patch) };
  const { sandbox, listeners } = loadBackground({ storage });
  assert.equal((await sandbox.getSettings()).fontScale, 1.5);
  assert.equal(gets, 1);
  // What the popup does: write the new value, then let storage.onChanged tell everyone.
  await base.set({ settings: { fontScale: 3 } });
  for (const fn of listeners.onChanged) fn({ settings: { newValue: { fontScale: 3 } } }, "local");
  assert.equal((await sandbox.getSettings()).fontScale, 3);
  assert.equal(gets, 2);
});

test("a change to something other than the settings leaves the cache alone", async () => {
  let gets = 0;
  const base = makeMemoryStorage({ settings: { fontScale: 1.5 } });
  const storage = { get: (key) => (gets++, base.get(key)), set: (patch) => base.set(patch) };
  const { sandbox, listeners } = loadBackground({ storage });
  await sandbox.getSettings();
  for (const fn of listeners.onChanged) fn({ somethingElse: { newValue: 1 } }, "local");
  for (const fn of listeners.onChanged) fn({ settings: { newValue: {} } }, "sync"); // another area
  await sandbox.getSettings();
  assert.equal(gets, 1);
});

test("saveSettings makes the new value readable without another storage read", async () => {
  let gets = 0;
  const base = makeMemoryStorage();
  const storage = { get: (key) => (gets++, base.get(key)), set: (patch) => base.set(patch) };
  const { sandbox } = loadBackground({ storage });
  await sandbox.saveSettings({ fontScale: 2 });
  const getsAfterSave = gets;
  assert.equal((await sandbox.getSettings()).fontScale, 2);
  assert.equal(gets, getsAfterSave);
});

// ------------------------------------------------------------------ startServer (native host)

// The native host answers one message and exits; the stub records what it was asked.
function nativeHost(answer) {
  const calls = [];
  const sendNativeMessage = async (application, message) => {
    calls.push({ application, message });
    if (answer instanceof Error) throw answer;
    return typeof answer === "function" ? answer() : answer;
  };
  return { calls, sendNativeMessage };
}

// A launch's answer carries the deadline of its window (START_WINDOW_MS from the moment the host
// answered); the launch itself is compared without it.
function launched(res, expected) {
  assert.ok(Number.isFinite(res.deadline) && res.deadline > Date.now() + 80000 && res.deadline <= Date.now() + 90000, `deadline ${res.deadline}`);
  const { deadline, ...rest } = plain(res);
  assert.deepEqual(rest, expected);
}

test("startServer asks the juracore host to start and resolves its answer", async () => {
  const host = nativeHost({ ok: true, started: true, log: null });
  const { sandbox } = loadBackground({ sendNativeMessage: host.sendNativeMessage });
  const res = await sandbox.startServer();
  assert.equal(sandbox.START_WINDOW_MS, 90000);
  launched(res, { ok: true, started: true, already: false, loading: false, log: null, host: "juracore" });
  assert.deepEqual(plain(host.calls), [{ application: "juracore", message: { cmd: "start" } }]);
  assert.equal(sandbox.NATIVE_HOST, "juracore");
});

test("startServer treats an already running server as started, with the log path when there is one", async () => {
  const host = nativeHost({ ok: true, already: true, log: "/home/x/.local/share/juracore/juracore.log" });
  const { sandbox } = loadBackground({ sendNativeMessage: host.sendNativeMessage });
  const res = await sandbox.startServer();
  launched(res, { ok: true, started: false, already: true, loading: false, log: "/home/x/.local/share/juracore/juracore.log", host: "juracore" });
});

// The host's `starting`: JuraCore was launched but does not answer yet. The popup must wait for it
// as for its own launch, not take it for one at another address; `loading` here, since
// `starting` is the name of startStatus's own answer.
test("startServer passes the host's 'starting' on as 'loading'", async () => {
  const host = nativeHost({ ok: true, already: true, starting: true });
  const { sandbox, dispatch } = loadBackground({ sendNativeMessage: host.sendNativeMessage });
  const res = await sandbox.startServer();
  launched(res, { ok: true, started: false, already: true, loading: true, log: null, host: "juracore" });
  const status = await dispatch({ type: "startServerStatus" });
  assert.deepEqual(plain(status), { starting: true, already: true, loading: true, log: null, deadline: res.deadline });
});

test("startServer maps Firefox's missing-host error to 'launcher not registered' with the setup hint", async () => {
  const host = nativeHost(new Error("No such native application juracore"));
  const { sandbox } = loadBackground({ sendNativeMessage: host.sendNativeMessage });
  const res = await sandbox.startServer();
  assert.equal(res.ok, false);
  assert.equal(res.error, "launcher not registered");
  assert.equal(res.hint, sandbox.LAUNCHER_HINT);
  assert.match(res.hint, /Install JuraCore/);
  // Bridge: the old server's launcher was asked after JuraCore's, and was not there either.
  assert.deepEqual(plain(host.calls).map((c) => c.application), ["juracore", "shisuko"]);
});

// Bridge to the old server: JuraCore's launcher missing, the old server's starts it; neither
// there, the hint names the setup of the server this system runs.
test("startServer falls back to the shisuko host where JuraCore's launcher is not registered", async () => {
  const calls = [];
  const sendNativeMessage = async (application, message) => {
    calls.push(application);
    if (application === "juracore") throw new Error("No such native application juracore");
    return { ok: true, started: true, log: "/tmp/server.log" };
  };
  const { sandbox } = loadBackground({ sendNativeMessage });
  const res = await sandbox.startServer();
  launched(res, { ok: true, started: true, already: false, loading: false, log: "/tmp/server.log", host: "shisuko" });
  assert.deepEqual(calls, ["juracore", "shisuko"]);
  // A refusal by JuraCore's own launcher is its answer: the old one is not asked.
  const refused = nativeHost({ ok: false, error: "JuraCore is not installed" });
  const other = loadBackground({ sendNativeMessage: refused.sendNativeMessage });
  assert.equal((await other.sandbox.startServer()).error, "JuraCore is not installed");
  assert.equal(refused.calls.length, 1);
  for (const [os, arch, hint] of [["linux", "x86-64", /Install JuraCore/], ["win", "x86-64", /Install JuraCore/], ["win", "arm64", /setup\.cmd/], ["mac", "x86-64", /setup\.sh/]]) {
    const missing = nativeHost(new Error("No such native application"));
    const bg = loadBackground({ sendNativeMessage: missing.sendNativeMessage, os, arch });
    assert.match((await bg.sandbox.startServer()).hint, hint, os);
  }
});

test("startServer maps Chrome's two registration errors the same way", async () => {
  for (const text of ["Specified native messaging host not found.", "Access to the specified native messaging host is forbidden."]) {
    const host = nativeHost(new Error(text));
    const { sandbox } = loadBackground({ sendNativeMessage: host.sendNativeMessage });
    const res = await sandbox.startServer();
    assert.equal(res.error, "launcher not registered", text);
    assert.equal(res.hint, sandbox.LAUNCHER_HINT);
  }
});

test("startServer reports a missing nativeMessaging permission instead of throwing", async () => {
  const { sandbox } = loadBackground(); // no sendNativeMessage at all: the permission was never granted
  const res = await sandbox.startServer();
  assert.equal(res.ok, false);
  assert.equal(res.error, "permission missing");
  const denied = nativeHost(new Error("Access to this API is denied: the nativeMessaging permission is missing"));
  const other = loadBackground({ sendNativeMessage: denied.sendNativeMessage });
  assert.equal((await other.sandbox.startServer()).error, "permission missing");
});

// Chrome binds sendNativeMessage only into contexts started after the grant: a service worker that
// was running then has none, though the permission is held. A popup loaded since sends for it.
test("startServer relays through a page when the worker predates the nativeMessaging grant", async () => {
  const relayed = [];
  const page = (answer) => async (msg) => {
    relayed.push(msg);
    return answer(msg);
  };
  const { sandbox } = loadBackground({ granted: ["nativeMessaging"], runtimeSendMessage: page(() => ({ answer: { ok: true, started: true, log: null } })) });
  launched(await sandbox.startServer(), { ok: true, started: true, already: false, loading: false, log: null, host: "juracore" });
  assert.deepEqual(plain(relayed), [{ type: "nativeRelay", host: "juracore", message: { cmd: "start" } }]);
  // The browser's error comes back as its words, read as the background reads its own: here the
  // old server's launcher is asked next, and the hint names JuraCore's installer.
  relayed.length = 0;
  const missing = loadBackground({ granted: ["nativeMessaging"], os: "linux",
    runtimeSendMessage: page(() => ({ relayError: "Specified native messaging host not found." })) });
  const res = await missing.sandbox.startServer();
  assert.equal(res.error, "launcher not registered");
  assert.deepEqual(relayed.map((m) => m.host), ["juracore", "shisuko"]);
  // No page could send it: an error, never a hang or a throw.
  const none = loadBackground({ granted: ["nativeMessaging"], runtimeSendMessage: async () => undefined });
  assert.equal((await none.sandbox.startServer()).ok, false);
  // Not granted at all: still the permission, and no page is asked.
  relayed.length = 0;
  const refused = loadBackground({ granted: [], runtimeSendMessage: page(() => ({ answer: { ok: true } })) });
  assert.equal((await refused.sandbox.startServer()).error, "permission missing");
  assert.equal(relayed.length, 0);
});

test("startServer passes the host's own refusal through", async () => {
  const host = nativeHost({ ok: false, error: "JuraCore is not installed" });
  const { sandbox } = loadBackground({ sendNativeMessage: host.sendNativeMessage });
  const res = await sandbox.startServer();
  assert.deepEqual(plain(res), { ok: false, error: "JuraCore is not installed" });
});

test("startServer gives up on a host that never answers", async () => {
  const host = nativeHost(() => new Promise(() => {}));
  // The deadline timer fires at once, but the delay it was given is kept: the 15 s the popup's
  // 90 s is built on, and a slip to 15 ms would fail every click before the host's Python is up.
  const delays = [];
  const setTimeout = (fn, ms) => { delays.push(ms); fn(); return 0; };
  const { sandbox } = loadBackground({ sendNativeMessage: host.sendNativeMessage, setTimeout });
  assert.equal(sandbox.NATIVE_TIMEOUT_MS, 15000);
  const res = await sandbox.startServer();
  assert.deepEqual(plain(res), { ok: false, error: "the launcher did not answer" });
  assert.deepEqual(delays, [sandbox.NATIVE_TIMEOUT_MS]);
});

test("startServer refuses an answer that is not an object", async () => {
  const host = nativeHost(() => "yes");
  const { sandbox } = loadBackground({ sendNativeMessage: host.sendNativeMessage });
  const res = await sandbox.startServer();
  assert.deepEqual(plain(res), { ok: false, error: "the launcher gave no answer" });
});

test("a startServer message from the popup reaches the native host", async () => {
  const host = nativeHost({ ok: true, started: true });
  const { dispatch } = loadBackground({ sendNativeMessage: host.sendNativeMessage });
  const res = await dispatch({ type: "startServer" });
  launched(res, { ok: true, started: true, already: false, loading: false, log: null, host: "juracore" });
  assert.equal(host.calls.length, 1);
});

// The popup document dies with every click outside it. A reopened one asks whether a start is
// under way and must be told so for as long as JuraCore can still be starting, or a second request
// would start a second one.
test("a second startServer request while the launch is under way is answered without the host", async () => {
  const host = nativeHost({ ok: true, started: true, log: "/home/x/juracore.log" });
  const { sandbox, dispatch } = loadBackground({ sendNativeMessage: host.sendNativeMessage });
  const first = await sandbox.startServer();
  const again = await dispatch({ type: "startServer" });
  assert.deepEqual(plain(again), plain(first));
  assert.equal(host.calls.length, 1);
  const status = await dispatch({ type: "startServerStatus" });
  assert.deepEqual(plain(status), { starting: true, already: false, loading: false, log: "/home/x/juracore.log", deadline: first.deadline });
});

test("startServerStatus reports no launch when none was requested or the last one failed", async () => {
  const { dispatch } = loadBackground();
  assert.deepEqual(plain(await dispatch({ type: "startServerStatus" })), { starting: false });
  const host = nativeHost({ ok: false, error: "JuraCore is not installed" });
  const failed = loadBackground({ sendNativeMessage: host.sendNativeMessage });
  await failed.sandbox.startServer();
  assert.deepEqual(plain(await failed.dispatch({ type: "startServerStatus" })), { starting: false });
  // Nothing to answer from: the next request goes to the host again.
  await failed.sandbox.startServer();
  assert.equal(host.calls.length, 2);
});

test("the launch outlives the event page: a restarted background answers from storage.session", async () => {
  const host = nativeHost({ ok: true, started: true });
  const first = loadBackground({ sendNativeMessage: host.sendNativeMessage });
  const res = await first.sandbox.startServer();
  const restarted = loadBackground({ sendNativeMessage: host.sendNativeMessage, session: first.session });
  const status = await restarted.dispatch({ type: "startServerStatus" });
  assert.deepEqual(plain(status), { starting: true, already: false, loading: false, log: null, deadline: res.deadline });
  assert.deepEqual(plain(await restarted.sandbox.startServer()), plain(res));
  assert.equal(host.calls.length, 1);
});

test("a launch is remembered in memory alone on a browser without storage.session", async () => {
  const host = nativeHost({ ok: true, started: true });
  const { sandbox, dispatch } = loadBackground({ sendNativeMessage: host.sendNativeMessage, session: null });
  const res = await sandbox.startServer();
  assert.deepEqual(plain(await sandbox.startServer()), plain(res));
  assert.equal(host.calls.length, 1);
  assert.equal((await dispatch({ type: "startServerStatus" })).starting, true);
});

test("once the launch's window has passed the host is asked again", async () => {
  const host = nativeHost({ ok: true, started: true });
  const { sandbox, session } = loadBackground({ sendNativeMessage: host.sendNativeMessage });
  const res = await sandbox.startServer();
  await session.set({ startServer: { ...plain(res), deadline: Date.now() - 1 } });
  assert.deepEqual(plain(await sandbox.startStatus()), { starting: false });
  await sandbox.startServer();
  assert.equal(host.calls.length, 2);
});

test("a JuraCore that answers /v1/info ends the launch, so the next request reaches the host", async () => {
  const host = nativeHost({ ok: true, started: true });
  const core = fakeCore();
  const { sandbox, session } = loadBackground({ sendNativeMessage: host.sendNativeMessage, fetch: core.fetch });
  await sandbox.startServer();
  assert.equal((await sandbox.coreInfo()).ok, true);
  assert.deepEqual(plain(await sandbox.startStatus()), { starting: false });
  assert.equal((await session.get("startServer")).startServer, null);
  await sandbox.startServer();
  assert.equal(host.calls.length, 2);
});

// A tab's /sync proves the server up as much as the popup's /health: a server that came up while
// the popup was closed and stopped again must not keep a reopened popup on "Starting server".
test("any answer of the server's ends the launch, a tab's /sync included", async () => {
  const host = nativeHost({ ok: true, started: true });
  const fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ status: "ready", cues: [] }) });
  const { sandbox, session } = loadBackground({ sendNativeMessage: host.sendNativeMessage, fetch });
  await sandbox.startServer();
  await sandbox.legacyRequest("/sync", { video_id: "abcdefghijk", t: 1 });
  assert.deepEqual(plain(await sandbox.startStatus()), { starting: false });
  assert.equal((await session.get("startServer")).startServer, null);
  // An error the server itself answered is its answer too; a port that answers no JSON is not.
  await sandbox.startServer();
  const refused = loadBackground({
    sendNativeMessage: host.sendNativeMessage,
    fetch: async () => ({ ok: false, status: 400, text: async () => JSON.stringify({ error: "bad video id" }) }),
  });
  await refused.sandbox.startServer();
  await refused.sandbox.legacyRequest("/sync", {});
  assert.deepEqual(plain(await refused.sandbox.startStatus()), { starting: false });
  const stranger = loadBackground({ sendNativeMessage: host.sendNativeMessage, fetch: async () => ({ ok: true, status: 200, text: async () => "<html>" }) });
  await stranger.sandbox.startServer();
  await stranger.sandbox.legacyRequest("/health");
  assert.equal((await stranger.sandbox.startStatus()).starting, true);
});

// ------------------------------------------------------------------ Start server options

// With JuraCore uninstalled, only the Shisu-ko host receives the fallback command.
function legacyHost(answer) {
  const host = nativeHost(answer);
  return { calls: host.calls, sendNativeMessage: (name, message) => {
    if (name === "juracore") throw new Error("No such native application juracore");
    return host.sendNativeMessage(name, message);
  } };
}

test("startServer sends the viewer's Start server options to the host, checked and spelled as the list does", async () => {
  const host = legacyHost({ ok: true, started: true });
  const storage = makeMemoryStorage({ settings: { startOptions: "  --lyrics OFF --beam-size=1\n--no-update --log-level debug " } });
  const { sandbox } = loadBackground({ sendNativeMessage: host.sendNativeMessage, storage });
  launched(await sandbox.startServer(), { ok: true, started: true, already: false, loading: false, log: null, host: "shisuko" });
  assert.deepEqual(plain(host.calls), [{ application: "shisuko", message: {
    cmd: "start", options: ["--lyrics", "off", "--beam-size", "1", "--no-update", "--log-level", "DEBUG"] } }]);
});

test("startServer without options sends the bare request every launcher understands", async () => {
  for (const startOptions of ["", "   ", undefined]) {
    const host = legacyHost({ ok: true, started: true });
    const storage = makeMemoryStorage({ settings: startOptions === undefined ? {} : { startOptions } });
    const { sandbox } = loadBackground({ sendNativeMessage: host.sendNativeMessage, storage });
    await sandbox.startServer();
    assert.deepEqual(plain(host.calls[0].message), { cmd: "start" }, JSON.stringify(startOptions));
  }
});

test("startServer refuses options off the list without asking the host", async () => {
  for (const [startOptions, error] of [
    ["--host 0.0.0.0", "--host is not an option the Start button passes"],
    ["--model large-v3", "--model is not an option the Start button passes"],
    ["--beam-size 0", "--beam-size takes a whole number from 1 to 16"],
    ["--lyrics", "--lyrics needs a value"],
    ["--no-update=yes", "--no-update takes no value"],
  ]) {
    const host = legacyHost({ ok: true, started: true });
    const storage = makeMemoryStorage({ settings: { startOptions } });
    const { sandbox, dispatch } = loadBackground({ sendNativeMessage: host.sendNativeMessage, storage });
    const res = await sandbox.startServer();
    assert.deepEqual(plain(res), { ok: false, error: `Start server options: ${error}`, hint: "Fix them under Start server options, or empty the field" });
    assert.equal(host.calls.length, 0, startOptions);
    assert.deepEqual(plain(await dispatch({ type: "startServerStatus" })), { starting: false });
  }
});

test("a launcher from before the options is told apart from one that refused them", async () => {
  const old = legacyHost({ ok: false, error: "unknown command" });
  const storage = makeMemoryStorage({ settings: { startOptions: "--lyrics off" } });
  const { sandbox } = loadBackground({ sendNativeMessage: old.sendNativeMessage, storage });
  const res = await sandbox.startServer();
  assert.equal(res.ok, false);
  assert.equal(res.error, "the launcher is older than the Start server options");
  assert.match(res.hint, /field empty/);
  // The host's own refusal of an option names it, and passes through.
  const strict = legacyHost({ ok: false, error: "--lyrics takes auto or off" });
  const other = loadBackground({ sendNativeMessage: strict.sendNativeMessage, storage: makeMemoryStorage({ settings: { startOptions: "--lyrics off" } }) });
  assert.deepEqual(plain(await other.sandbox.startServer()), { ok: false, error: "--lyrics takes auto or off" });
});

// ------------------------------------------------------------------ someone else's server

test("startServer names another server on the launcher's port and remembers no launch", async () => {
  const host = legacyHost({ ok: false, other: true, error: "another server answers on 127.0.0.1:8790, not this computer's own" });
  const { sandbox, dispatch } = loadBackground({ sendNativeMessage: host.sendNativeMessage });
  const res = await sandbox.startServer();
  assert.equal(res.ok, false);
  assert.equal(res.error, "another server answers on 127.0.0.1:8790, not this computer's own");
  assert.match(res.hint, /Docker container/);
  assert.deepEqual(plain(await dispatch({ type: "startServerStatus" })), { starting: false });
});

test("launcherStatus asks the host whose server answers, and never without the permission", async () => {
  const host = legacyHost({ ok: true, running: true, starting: false, other: true, version: "0.29.0", root: "/x" });
  const { dispatch } = loadBackground({ sendNativeMessage: host.sendNativeMessage });
  assert.deepEqual(plain(await dispatch({ type: "launcherStatus" })), { ok: true, running: true, starting: false, other: true });
  assert.deepEqual(plain(host.calls), [{ application: "shisuko", message: { cmd: "status" } }]);
  // A launcher from before the lock check says nothing of `other`: this computer's own, as before.
  const old = legacyHost({ ok: true, running: true, version: "0.28.0", root: "/x" });
  assert.equal((await loadBackground({ sendNativeMessage: old.sendNativeMessage }).dispatch({ type: "launcherStatus" })).other, false);
  // No permission: no sendNativeMessage, and so no prompt and no host.
  const bare = await loadBackground().dispatch({ type: "launcherStatus" });
  assert.equal(bare.ok, false);
  assert.equal(bare.error, "permission missing");
  // A host that fails answers no verdict.
  const broken = legacyHost(new Error("No such native application shisuko"));
  assert.equal((await loadBackground({ sendNativeMessage: broken.sendNativeMessage }).dispatch({ type: "launcherStatus" })).ok, false);
});

test("requests that overlap share the host's one answer", async () => {
  let answer = null;
  const host = nativeHost(() => new Promise((resolve) => { answer = resolve; }));
  const { sandbox, dispatch } = loadBackground({ sendNativeMessage: host.sendNativeMessage });
  const one = sandbox.startServer();
  const two = dispatch({ type: "startServer" });
  const status = dispatch({ type: "startServerStatus" }); // waits for the verdict too
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(host.calls.length, 1);
  answer({ ok: true, started: true });
  const [a, b] = await Promise.all([one, two]);
  assert.deepEqual(plain(a), plain(b));
  assert.equal((await status).starting, true);
  assert.equal(host.calls.length, 1);
});

// ------------------------------------------------------------------ JuraCore v1

const TOKEN = `jct_${"a".repeat(64)}`;
const ALL_SCOPES = ["transcribe", "media", "anki.read", "anki.write", "models"];

// A profile JuraCore already let in: the token in storage.local, the fake daemon knowing it.
const GRANT = `g_${"c".repeat(32)}`;

function authorized(core, settings, scopes = ALL_SCOPES) {
  core.addGrant(GRANT, TOKEN);
  return makeMemoryStorage({
    juracoreAccess: { state: "approved", token: TOKEN, scopes, grant: { id: GRANT, kind: "always" } },
    ...(settings ? { settings } : {}),
  });
}

const SYNC = (patch) => ({ type: "syncTab", body: { video_id: "abcdef1234", playhead: 12.5, paused: false, cursor: null, model: "", anki: null, ...patch } });
const ANKI = { auto: true, fields: { word: "", sentence: "", sentence_audio: "SentenceAudio", picture: "Picture" }, audio: { format: "mp3", pad_ms: 200 } };

test("coreBase keeps a loopback address and falls back to JuraCore's own for anything else", () => {
  const { sandbox } = loadBackground();
  assert.equal(sandbox.DEFAULT_SETTINGS.coreUrl, "http://127.0.0.1:8780");
  assert.equal(sandbox.coreBase({ coreUrl: "http://127.0.0.1:8780///" }), "http://127.0.0.1:8780");
  assert.equal(sandbox.coreBase({ coreUrl: " http://localhost:9000 " }), "http://localhost:9000");
  // The token goes with every request: never to another machine, nor another scheme.
  for (const url of ["https://example.com", "http://192.168.1.2:8780", "http://127.0.0.1.evil.example:8780", "javascript:alert(1)", "", undefined, "http://127.0.0.1:8780/v1"]) {
    assert.equal(sandbox.coreBase({ coreUrl: url }), "http://127.0.0.1:8780", String(url));
  }
});

test("every request goes to JuraCore's loopback address, whatever the setting says", async () => {
  const core = fakeCore();
  const bg = loadBackground({ fetch: core.fetch, storage: authorized(core, { coreUrl: "https://example.com" }) });
  assert.equal(plain(await bg.dispatch(SYNC(), 1)).ok, true);
  assert.ok(core.calls.length > 0);
  for (const call of core.calls) assert.equal(call.base, "http://127.0.0.1:8780");
});

test("a first sync asks JuraCore for access, waits while it is pending, and keeps the token once approved", async () => {
  const core = fakeCore({ decision: "pending" });
  const bg = loadBackground({ fetch: core.fetch });
  bg.setNow(1000);
  const first = plain(await bg.dispatch(SYNC(), 1));
  assert.equal(first.ok, false);
  assert.equal(first.core, "access");
  assert.equal(first.access.state, "pending");
  assert.match(first.error, /JuraCore asks you to allow Shisu-ko/);
  // The request: the name, a description, the five scopes, and Firefox's add-on id as a claim.
  const [request] = core.of("/v1/clients/request");
  assert.deepEqual(request.body, { name: "Shisu-ko", description: "Live Japanese subtitles on YouTube, mined into Anki",
    scopes: ALL_SCOPES, addon_id: "shisu-ko@multysquid.github.io" });
  assert.equal(request.auth, null, "the request carries no token");
  assert.equal(bg.notifications[0].id, "shisuko-access");
  assert.deepEqual(plain(bg.badge.at(-1)), ["text", "!"]);
  // Never the secret or a token to the tab or the popup.
  assert.doesNotMatch(JSON.stringify(first), /jcr_|jct_/);
  // Polled at most every ACCESS_POLL_MS, with the request's secret as the bearer.
  await bg.dispatch(SYNC(), 1);
  assert.equal(core.of(/^\/v1\/clients\/request\/r_/).length, 0, "no poll within ACCESS_POLL_MS of the request");
  bg.setNow(1000 + bg.sandbox.ACCESS_POLL_MS);
  assert.equal(plain(await bg.dispatch(SYNC(), 1)).access.state, "pending");
  const polls = core.of(/^\/v1\/clients\/request\/r_/);
  assert.equal(polls.length, 1);
  assert.match(polls[0].auth, /^jcr_/);
  core.decide("approved");
  bg.setNow(1000 + 2 * bg.sandbox.ACCESS_POLL_MS);
  const approved = plain(await bg.dispatch(SYNC(), 1));
  assert.equal(approved.ok, true, JSON.stringify(approved));
  const stored = bg.storage._dump().juracoreAccess;
  assert.equal(stored.state, "approved");
  assert.match(stored.token, /^jct_[0-9a-f]{64}$/);
  assert.equal("request" in stored, false, "the secret goes once the request is answered");
  // Every call from now on carries the token.
  for (const call of core.of(/^\/v1\/sessions/)) assert.equal(call.auth, stored.token);
  assert.deepEqual(plain(bg.badge.at(-1)), ["text", ""]);
  assert.ok(bg.notifications.some((n) => n.id === "shisuko-access" && n.cleared));
  assert.equal(core.of("/v1/clients/request").length, 1, "asked once");
});

test("every poll of a pending request is proved first, keyed by its secret; a server that cannot prove it gets no secret", async () => {
  const core = fakeCore({ decision: "pending" });
  const bg = loadBackground({ fetch: core.fetch });
  bg.setNow(1000);
  await bg.dispatch({ type: "coreStatus" });
  const pollsOf = () => core.calls.filter((c) => /^\/v1\/(proof|clients\/request\/r_)/.test(c.path));
  for (let i = 1; i <= 2; i++) {
    bg.setNow(1000 + i * bg.sandbox.ACCESS_POLL_MS);
    await bg.dispatch({ type: "coreStatus" });
  }
  // Each poll right behind its own proof: request id and a fresh nonce, never the secret.
  const order = pollsOf().map((c) => (c.path === "/v1/proof" ? "proof" : "poll"));
  assert.deepEqual(order, ["proof", "poll", "proof", "poll"]);
  const proofs = pollsOf().filter((c) => c.path === "/v1/proof");
  for (const proof of proofs) {
    assert.deepEqual(Object.keys(proof.query).sort(), ["nonce", "request"]);
    assert.match(proof.query.request, /^r_[0-9a-f]{32}$/);
    assert.match(proof.query.nonce, /^[0-9a-f]{32}$/);
    assert.equal(proof.auth, null);
  }
  assert.notEqual(proofs[0].query.nonce, proofs[1].query.nonce);
  // The background checks the MAC: the trust.md vector, keyed by a secret as by a token.
  const vector = await bg.sandbox.proofMac(`jct_${"00112233445566778899aabbccddeeff".repeat(2)}`, `g_${"00112233445566778899aabbccddeeff"}`, "0123456789abcdef0123456789abcdef", 8780);
  assert.equal(vector, "826387e3ea47d97838750881cd47fd5bc8d00e1467a7e74ca02e9d19e4bf1054");

  // A squatter on the port answers the proof with a MAC it cannot make: the poll never goes out,
  // so the secret stays here, and the popup says the server is not verified.
  core.squat = true;
  bg.setNow(1000 + 3 * bg.sandbox.ACCESS_POLL_MS);
  const status = plain(await bg.dispatch({ type: "coreStatus" }));
  assert.equal(status.access.state, "pending");
  assert.equal(status.verified, false);
  assert.equal(status.verifiedText, "JuraCore could not be verified");
  assert.equal(pollsOf().filter((c) => c.path !== "/v1/proof").length, 2, "no poll, no secret, to a server that did not prove itself");
  // A proof from another port (a relay to a daemon elsewhere) is refused the same way.
  core.squat = false;
  core.proofPort = 9999;
  bg.setNow(1000 + 4 * bg.sandbox.ACCESS_POLL_MS);
  assert.equal(plain(await bg.dispatch({ type: "coreStatus" })).verified, false);
  assert.equal(pollsOf().filter((c) => c.path !== "/v1/proof").length, 2);
  // The real daemon again: proved, polled, approved.
  core.proofPort = null;
  core.decide("approved");
  bg.setNow(1000 + 5 * bg.sandbox.ACCESS_POLL_MS);
  const approved = plain(await bg.dispatch({ type: "coreStatus" }));
  assert.equal(approved.access.state, "approved");
  assert.equal(approved.verified, true);
});

test("the token outlives the background: a restarted one asks nothing new", async () => {
  const core = fakeCore();
  const first = loadBackground({ fetch: core.fetch });
  first.setNow(1000);
  await first.dispatch({ type: "coreStatus" });
  first.setNow(5000);
  assert.equal(plain(await first.dispatch({ type: "coreStatus" })).access.state, "approved");
  const restarted = loadBackground({ fetch: core.fetch, storage: first.storage });
  assert.equal(plain(await restarted.dispatch(SYNC(), 1)).ok, true);
  assert.equal(core.of("/v1/clients/request").length, 1);
});

test("Chrome's request names no add-on id: its origin is the extension id itself", async () => {
  const core = fakeCore({ decision: "pending" });
  const bg = loadBackground({ fetch: core.fetch, runtimeURL: "chrome-extension://abcdefghijklmnopabcdefghijklmnop/", runtimeId: "abcdefghijklmnopabcdefghijklmnop" });
  await bg.dispatch({ type: "coreStatus" });
  assert.equal("addon_id" in core.of("/v1/clients/request")[0].body, false);
});

test("a denied request is not asked again by itself; Ask again asks", async () => {
  const core = fakeCore({ decision: "deny" });
  const bg = loadBackground({ fetch: core.fetch });
  bg.setNow(1000);
  await bg.dispatch(SYNC(), 1);
  bg.setNow(4000);
  const denied = plain(await bg.dispatch(SYNC(), 1));
  assert.equal(denied.access.state, "denied");
  assert.match(denied.error, /ask again from the popup/);
  for (let i = 0; i < 3; i++) {
    bg.setNow(10000 + i * 5000);
    await bg.dispatch(SYNC(), 1);
    await bg.dispatch({ type: "coreStatus" });
  }
  assert.equal(core.of("/v1/clients/request").length, 1, "a no is not asked again unasked");
  core.decision = "approve";
  const again = plain(await bg.dispatch({ type: "requestAccess" }));
  assert.equal(again.access.state, "pending");
  assert.equal(core.of("/v1/clients/request").length, 2);
});

test("a request nobody answered expires to 'not now', and so does one JuraCore forgot", async () => {
  const core = fakeCore({ decision: "pending" });
  const bg = loadBackground({ fetch: core.fetch });
  bg.setNow(1000);
  await bg.dispatch({ type: "coreStatus" });
  bg.setNow(1000 + 601000);
  assert.equal(plain(await bg.dispatch({ type: "coreStatus" })).access.state, "expired");
  const forgot = loadBackground({ fetch: core.fetch });
  forgot.setNow(1000);
  await forgot.dispatch({ type: "coreStatus" });
  core.requests.clear(); // a JuraCore restart
  forgot.setNow(5000);
  assert.equal(plain(await forgot.dispatch({ type: "coreStatus" })).access.state, "expired");
});

test("JuraCore's 'ask later' is kept: Ask again before its time asks nothing", async () => {
  const core = fakeCore({ limited: 60 });
  const bg = loadBackground({ fetch: core.fetch });
  bg.setNow(1000);
  const limited = plain(await bg.dispatch({ type: "coreStatus" }));
  assert.equal(limited.access.state, "limited");
  assert.equal(limited.access.retryIn, 60);
  await bg.dispatch({ type: "requestAccess" });
  assert.equal(core.of("/v1/clients/request").length, 1);
  core.limited = 0;
  bg.setNow(62000);
  assert.equal(plain(await bg.dispatch({ type: "requestAccess" })).access.state, "pending");
});

test("a revoked token is dropped at its first 401 and access asked for again", async () => {
  const core = fakeCore({ decision: "pending" });
  const bg = loadBackground({ fetch: core.fetch, storage: authorized(core) });
  assert.equal(plain(await bg.dispatch(SYNC(), 1)).ok, true);
  core.revokeAll();
  const revoked = plain(await bg.dispatch(SYNC(), 1));
  assert.equal(revoked.ok, false);
  assert.equal(revoked.core, "access");
  assert.equal(bg.storage._dump().juracoreAccess.state, "none");
  assert.equal(bg.sandbox.tabSessions.size, 0, "its sessions went with it");
  const again = plain(await bg.dispatch(SYNC(), 1));
  assert.equal(again.access.state, "pending");
  assert.equal(core.of("/v1/clients/request").length, 1);
});

test("a contract this build does not speak, or a JuraCore without sessions, is said and nothing is asked", async () => {
  const core = fakeCore();
  core.info.contract = "2.0";
  const bg = loadBackground({ fetch: core.fetch });
  const answer = plain(await bg.dispatch(SYNC(), 1));
  assert.equal(answer.core, "incompatible");
  assert.match(answer.error, /contract 2\.0/);
  assert.equal(plain(await bg.dispatch({ type: "coreStatus" })).compatible, false);
  assert.equal(core.of("/v1/clients/request").length, 0, "no access asked of a JuraCore Shisu-ko cannot speak to");

  // A JuraCore of before the kind lists: none of them, and no sessions.
  const bare = fakeCore();
  bare.info = { service: "juracore", version: "0.0.1", contract: "1.0", capabilities: ["clients"] };
  const bg2 = loadBackground({ fetch: bare.fetch, storage: authorized(bare) });
  const unsupported = plain(await bg2.dispatch(SYNC(), 1));
  assert.equal(unsupported.core, "unsupported");
  assert.match(unsupported.error, /JuraCore cannot open sessions or read YouTube videos or follow a playhead or give subtitle lines yet/);
  assert.equal(bare.of("/v1/sessions").length, 0);

  // Each word the subtitles need is read from /v1/info's lists, not from a version.
  for (const [list, word, text] of [["source_kinds", "youtube", "read YouTube videos"], ["needs", "around", "follow a playhead"], ["view_kinds", "cues", "give subtitle lines"]]) {
    const lacking = fakeCore();
    lacking.info[list] = lacking.info[list].filter((w) => w !== word);
    const bg3 = loadBackground({ fetch: lacking.fetch, storage: authorized(lacking) });
    const answer3 = plain(await bg3.dispatch(SYNC(), 1));
    assert.equal(answer3.core, "unsupported", list);
    assert.deepEqual(answer3.missing, [`${{ source_kinds: "source", needs: "need", view_kinds: "view" }[list]}:${word}`]);
    assert.equal(answer3.error, `JuraCore cannot ${text} yet`);
    assert.equal(lacking.of("/v1/sources").length + lacking.of("/v1/sessions").length, 0);
  }
  // A list this build does not know, or a word it has never heard of, changes nothing.
  const newer = fakeCore();
  newer.info.view_kinds.push("live");
  newer.info.later_kinds = ["x"];
  const bg4 = loadBackground({ fetch: newer.fetch, storage: authorized(newer) });
  assert.equal(plain(await bg4.dispatch(SYNC(), 1)).ok, true);
});

test("a JuraCore with sessions but no transcription engine syncs, and says so", async () => {
  const core = fakeCore();
  core.info.capabilities = core.info.capabilities.filter((c) => c !== "transcription");
  const bg = loadBackground({ fetch: core.fetch, storage: authorized(core) });
  const answer = plain(await bg.dispatch(SYNC(), 1));
  assert.equal(answer.ok, true);
  assert.equal(answer.noEngine, true);
  const status = plain(await bg.dispatch({ type: "coreStatus" }));
  assert.deepEqual(status.missing, ["transcription"]);
  assert.match(status.missingText, /no transcription engine/);
});

test("JuraCore not running is offline, and /v1/info is asked again next time", async () => {
  const core = fakeCore();
  const bg = loadBackground({ fetch: core.fetch, storage: authorized(core) });
  core.online = false;
  // Bridge: nothing answers on JuraCore's port nor on the old server's, and the line names JuraCore.
  const line = "JuraCore is not running. Start it from the Shisu-ko popup, or install it";
  assert.deepEqual(plain(await bg.dispatch(SYNC(), 1)), { ok: false, offline: true, error: line, offlineText: line });
  assert.equal(plain(await bg.dispatch({ type: "coreStatus" })).reachable, false);
  core.online = true;
  assert.equal(plain(await bg.dispatch(SYNC(), 1)).ok, true);
  assert.equal(core.of("/v1/info").length, 3);
});

test("a sync opens a session on the video's descriptor, the playhead its need and one cue view, and keeps it", async () => {
  const core = fakeCore();
  const bg = loadBackground({ fetch: core.fetch, storage: authorized(core) });
  const first = plain(await bg.dispatch(SYNC(), 1));
  assert.equal(first.opened, true);
  assert.equal(core.of("/v1/sources").length, 0, "the session resolves the video itself");
  assert.deepEqual(core.of("/v1/sessions")[0].body, { source: { kind: "youtube", id: "abcdef1234" }, model: "default", need: { around: 12.5, paused: false }, views: { subs: { kind: "cues" } } });
  const [sync] = core.of(/\/sync$/);
  assert.deepEqual(sync.body, { need: { around: 12.5, paused: false }, views: { subs: null } });
  const diff = first.data.views.subs;
  assert.equal(diff.full, true);
  assert.equal(diff.add[0].text, "これはテスト字幕です");
  assert.match(diff.cursor, /^c_/);
  const second = plain(await bg.dispatch(SYNC({ cursor: diff.cursor, paused: true, playhead: 14 }), 1));
  assert.equal(second.opened, false);
  assert.deepEqual(second.data.views.subs, { cursor: second.data.views.subs.cursor, full: false, remove: [], add: [] });
  assert.deepEqual(core.of(/\/sync$/)[1].body, { need: { around: 14, paused: true }, views: { subs: diff.cursor } });
  assert.equal(core.of("/v1/sessions").length, 1, "one session for the video");
  // A cursor JuraCore did not issue last gets the whole list again (api-v1.md).
  const stale = plain(await bg.dispatch(SYNC({ cursor: diff.cursor }), 1));
  assert.equal(stale.data.views.subs.full, true);
  // A cursor that is not one never leaves the browser: the sync asks for the whole list.
  for (const cursor of [7, "", "c 1", "x".repeat(129), { c: 1 }]) {
    await bg.dispatch(SYNC({ cursor }), 1);
    assert.equal(core.of(/\/sync$/).at(-1).body.views.subs, null, JSON.stringify(cursor));
  }
  // A playhead that is not one is the start.
  await bg.dispatch(SYNC({ playhead: "x" }), 1);
  assert.deepEqual(core.of(/\/sync$/).at(-1).body.need, { around: 0, paused: false });
});

test("another video or another model closes the session and opens a new one, synced from scratch", async () => {
  const core = fakeCore();
  const bg = loadBackground({ fetch: core.fetch, storage: authorized(core) });
  await bg.dispatch(SYNC(), 1);
  const firstId = [...core.sessions.keys()][0];
  const moved = plain(await bg.dispatch(SYNC({ video_id: "zyxwvu9876", cursor: "c_1" }), 1));
  assert.equal(moved.opened, true);
  assert.equal(core.sessions.has(firstId), false, "the old session is closed");
  assert.deepEqual(core.of("/v1/sessions").at(-1).body.source, { kind: "youtube", id: "zyxwvu9876" });
  assert.ok(core.sessions.get([...core.sessions.keys()].at(-1)).source === sourceOf("zyxwvu9876"));
  assert.equal(core.of(/\/sync$/).at(-1).body.views.subs, null, "a new session syncs from null");
  const modelled = plain(await bg.dispatch(SYNC({ video_id: "zyxwvu9876", model: " large-v3-turbo ", cursor: "c_1" }), 1));
  assert.equal(modelled.opened, true);
  assert.equal(core.of("/v1/sessions").at(-1).body.model, "large-v3-turbo");
  assert.equal(core.sessions.size, 1);
});

test("a session JuraCore closed by itself is opened again once, and the tab gets the full set", async () => {
  const core = fakeCore();
  const bg = loadBackground({ fetch: core.fetch, storage: authorized(core) });
  await bg.dispatch(SYNC(), 1);
  core.sessions.clear(); // idle close, or a daemon restart
  core.sources.clear(); // a restart forgets which sources the grant reached
  const answer = plain(await bg.dispatch(SYNC({ cursor: "c_1" }), 1));
  assert.equal(answer.ok, true);
  assert.equal(answer.opened, true);
  assert.equal(answer.data.views.subs.full, true);
  assert.equal(core.of("/v1/sessions").length, 2);
  assert.equal(core.of("/v1/sources").length, 0, "one call reopens it: the descriptor resolves again in it");
});

test("a model name the contract refuses never leaves the browser; one JuraCore refuses comes back as the model's error", async () => {
  const core = fakeCore({ refuseModel: "no-such-model" });
  const bg = loadBackground({ fetch: core.fetch, storage: authorized(core) });
  for (const name of ["../x", "a b", "-a", "a/b/c"]) {
    const answer = plain(await bg.dispatch(SYNC({ model: name }), 1));
    assert.equal(answer.modelError, bg.sandbox.MODEL_NAME_HINT, name);
  }
  assert.equal(core.of("/v1/sessions").length, 0);
  const refused = plain(await bg.dispatch(SYNC({ model: "no-such-model" }), 1));
  assert.equal(refused.modelError, "unknown model no-such-model");
  assert.equal(refused.code, "bad_request");
});

test("the tab that loses the right, a closed tab and the master switch off each close their session", async () => {
  const core = fakeCore();
  const bg = loadBackground({ fetch: core.fetch, storage: authorized(core, { enabled: true }) });
  bg.setNow(1000);
  await bg.dispatch(SYNC(), 1);
  assert.equal(core.sessions.size, 1);
  // Tab 1 falls quiet past the hold timeout: tab 2 takes the right, and tab 1's session closes.
  bg.setNow(1000 + bg.sandbox.HOLD_TIMEOUT_MS + 1);
  await bg.dispatch(SYNC({ video_id: "zyxwvu9876" }), 2);
  await settle();
  assert.deepEqual([...core.sessions.values()].map((s) => s.source), [sourceOf("zyxwvu9876")]);
  bg.closeTab(2);
  await settle();
  await settle();
  assert.equal(core.sessions.size, 0);
  await bg.dispatch(SYNC(), 3);
  assert.equal(core.sessions.size, 1);
  await bg.dispatch({ type: "saveSettings", settings: { enabled: false } });
  await settle();
  await settle();
  assert.equal(core.sessions.size, 0, "off means JuraCore watches nothing for this browser");
});

test("a tab leaving its video closes its session", async () => {
  const core = fakeCore();
  const bg = loadBackground({ fetch: core.fetch, storage: authorized(core) });
  await bg.dispatch(SYNC(), 1);
  assert.deepEqual(plain(await bg.dispatch({ type: "closeSession" }, 1)), { ok: true });
  assert.equal(core.sessions.size, 0);
  assert.equal(core.of(/^\/v1\/sessions\/s_/).at(-1).method, "DELETE");
});

test("the sessions outlive the event page: a restarted background syncs the same one", async () => {
  const core = fakeCore();
  const first = loadBackground({ fetch: core.fetch, storage: authorized(core) });
  await first.dispatch(SYNC(), 1);
  const restarted = loadBackground({ fetch: core.fetch, storage: first.storage, session: first.session });
  const answer = plain(await restarted.dispatch(SYNC({ cursor: "c_1" }), 1));
  assert.equal(answer.opened, false);
  assert.equal(core.of("/v1/sessions").length, 1);
});

test("the enrichment registration is sent once per change, stopped when the tab sends none, and a refusal said", async () => {
  const core = fakeCore();
  const bg = loadBackground({ fetch: core.fetch, storage: authorized(core) });
  await bg.dispatch(SYNC({ anki: ANKI }), 1);
  const puts = () => core.calls.filter((c) => c.path.endsWith("/anki") && c.method === "PUT");
  assert.equal(puts().length, 1);
  assert.deepEqual(puts()[0].body, ANKI);
  await bg.dispatch(SYNC({ anki: ANKI, cursor: "c_1" }), 1);
  assert.equal(puts().length, 1, "the sync is the heartbeat; the same registration is not sent again");
  await bg.dispatch(SYNC({ anki: { ...ANKI, auto: false }, cursor: "c_2" }), 1);
  assert.equal(puts().length, 2);
  assert.equal(puts()[1].body.auto, false);
  await bg.dispatch(SYNC({ anki: null, cursor: "c_3" }), 1);
  assert.equal(core.calls.filter((c) => c.path.endsWith("/anki") && c.method === "DELETE").length, 1);
  core.refuseAnki = "fields.picture: not a field name";
  const refused = plain(await bg.dispatch(SYNC({ anki: ANKI, cursor: "c_4" }), 1));
  assert.equal(refused.ankiError, "fields.picture: not a field name");
  const again = plain(await bg.dispatch(SYNC({ anki: ANKI, cursor: "c_5" }), 1));
  assert.equal(again.ankiError, "fields.picture: not a field name");
  assert.equal(puts().length, 3, "a refused body is not sent every second");
});

test("a lapsed registration is sent again", async () => {
  const core = fakeCore();
  const bg = loadBackground({ fetch: core.fetch, storage: authorized(core) });
  await bg.dispatch(SYNC({ anki: ANKI }), 1);
  // JuraCore lets it lapse, and its sync answer then carries no `enrichment` at all: the field
  // exists only while a registration does (api-v1.md), never as {active: false}.
  for (const s of core.sessions.values()) s.anki = null;
  await bg.dispatch(SYNC({ anki: ANKI, cursor: "c_1" }), 1);
  assert.equal(core.calls.filter((c) => c.path.endsWith("/anki") && c.method === "PUT").length, 2);
});

// ------------------------------------------------------------------ JuraCore's events

// A browser WebSocket the test drives: it opens, delivers and closes when the test says so.
function fakeSockets() {
  const sockets = [];
  class FakeWebSocket {
    constructor(url, protocols) {
      this.url = url;
      this.protocols = [].concat(protocols);
      this.closed = false; // by the extension
      sockets.push(this);
    }
    close() {
      this.closed = true;
    }
    open() {
      if (this.onopen) this.onopen({});
    }
    receive(message) {
      if (this.onmessage) this.onmessage({ data: JSON.stringify(message) });
    }
    drop(code) {
      if (this.onclose) this.onclose({ code });
    }
  }
  return { FakeWebSocket, sockets };
}

// Long enough for the background's own work (a proof's fetch and WebCrypto) to finish.
const quiet = () => new Promise((resolve) => setTimeout(resolve, 30));

// The timers the background sets, run only when the test says so.
function heldTimers() {
  const timers = [];
  return { timers, setTimeout: (fn, ms) => timers.push({ fn, ms }), runAll: () => timers.splice(0).forEach((t) => t.fn()) };
}

const outcome = (session, status, message) => ({ seq: 1, type: "mining.outcome", session, data: { note_id: 1794493810178, status, message } });

test("JuraCore's automatic enrichment reaches the tab whose session it was, and no other", async () => {
  const core = fakeCore();
  const { FakeWebSocket, sockets } = fakeSockets();
  const sent = [];
  const bg = loadBackground({ fetch: core.fetch, storage: authorized(core), WebSocket: FakeWebSocket, tabsSendMessage: async (tab, msg) => sent.push([tab, plain(msg)]) });
  await bg.dispatch(SYNC({ anki: ANKI }), 2);
  await quiet();
  assert.equal(sockets.length, 1);
  // The token rides in the subprotocol list (api-v1.md, "Events"), to the proven loopback daemon.
  assert.equal(sockets[0].url, "ws://127.0.0.1:8780/v1/events");
  assert.deepEqual(sockets[0].protocols, ["juracore.v1", `juracore.token.${TOKEN}`]);
  // Every later sync keeps the one socket, a lapsed registration's renewal included: anything
  // that asks after the socket while the renewal is out (another tab's closed session) finds it
  // still wanted.
  for (const s of core.sessions.values()) s.anki = null;
  const fetch = bg.sandbox.fetch;
  bg.sandbox.fetch = async (url, init) => {
    if (init.method === "PUT" && url.endsWith("/anki")) await bg.sandbox.keepEvents();
    return fetch(url, init);
  };
  await bg.dispatch(SYNC({ anki: ANKI, cursor: "c_1" }), 2);
  await quiet();
  assert.equal(core.calls.filter((c) => c.path.endsWith("/anki") && c.method === "PUT").length, 2);
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].closed, false);
  const socket = sockets[0];
  socket.open();
  socket.receive({ seq: 0, type: "hello", data: { grant: GRANT, scopes: ALL_SCOPES, contract: "1.0" } });
  const session = bg.sandbox.tabSessions.get(2).id;
  socket.receive(outcome(session, "attached", "Added SentenceAudio + Picture to the new Anki card"));
  socket.receive(outcome(session, "error", "AnkiConnect did not answer"));
  // Another grant's session, or one this background no longer holds: nobody hears it.
  socket.receive(outcome(`s_${"f".repeat(32)}`, "attached", "Added Picture to the new Anki card"));
  // The viewer's own mine: an operation record with no session, which the mine's own answer
  // already toasts.
  socket.receive({ seq: 4, type: "mining.outcome", data: { operation_id: "op_1234567890abcdef", state: "done", outcome: "attached" } });
  socket.receive({ seq: 5, type: "session.changed", session, view: "subs", cursor: "c_2", data: {} });
  socket.onmessage({ data: "not json" });
  await quiet();
  assert.deepEqual(sent, [
    [2, { type: "enriched", status: "attached", message: "Added SentenceAudio + Picture to the new Anki card" }],
    [2, { type: "enriched", status: "error", message: "AnkiConnect did not answer" }],
  ]);
});

test("the events socket comes back after a drop, never after JuraCore closes it for the grant, and goes with the switch", async () => {
  const core = fakeCore();
  const { FakeWebSocket, sockets } = fakeSockets();
  const clock = heldTimers();
  const bg = loadBackground({ fetch: core.fetch, storage: authorized(core), WebSocket: FakeWebSocket, setTimeout: clock.setTimeout });
  await bg.dispatch(SYNC({ anki: ANKI }), 1);
  await quiet();
  assert.equal(sockets.length, 1);
  // A drop (a daemon restart): another socket after a wait, to a server that proves itself again.
  const proofs = () => core.calls.filter((c) => c.path.startsWith("/v1/proof")).length;
  const before = proofs();
  sockets[0].open();
  sockets[0].drop(1006);
  await quiet();
  assert.equal(sockets.length, 1, "not at once");
  clock.runAll();
  await quiet();
  assert.equal(sockets.length, 2);
  assert.equal(proofs(), before + 1, "the token goes only to a server that proved itself after the drop");
  // 4401: the grant was revoked or expired. That token never opens a socket again.
  sockets[1].open();
  sockets[1].drop(4401);
  clock.runAll();
  await quiet();
  await bg.dispatch(SYNC({ anki: ANKI, cursor: "c_1" }), 1);
  clock.runAll();
  await quiet();
  assert.equal(sockets.length, 2);

  // The master switch off closes the session, and with the last registration the socket.
  const other = fakeCore();
  const second = fakeSockets();
  const bg2 = loadBackground({ fetch: other.fetch, storage: authorized(other), WebSocket: second.FakeWebSocket, setTimeout: clock.setTimeout });
  await bg2.dispatch(SYNC({ anki: ANKI }), 1);
  await quiet();
  assert.equal(second.sockets.length, 1);
  second.sockets[0].open();
  await bg2.dispatch({ type: "saveSettings", settings: { enabled: false } });
  await quiet();
  assert.equal(second.sockets[0].closed, true);
  second.sockets[0].drop(1000); // the close the extension asked for brings no new socket
  clock.runAll();
  await quiet();
  assert.equal(second.sockets.length, 1);
});

test("a browser or a JuraCore without the event stream syncs as before", async () => {
  const core = fakeCore();
  const bg = loadBackground({ fetch: core.fetch, storage: authorized(core) }); // no WebSocket
  const res = await bg.dispatch(SYNC({ anki: ANKI }), 1);
  assert.equal(res.ok, true);
  const other = fakeCore();
  other.info.capabilities = other.info.capabilities.filter((c) => c !== "events");
  const { FakeWebSocket, sockets } = fakeSockets();
  const bg2 = loadBackground({ fetch: other.fetch, storage: authorized(other), WebSocket: FakeWebSocket });
  assert.equal((await bg2.dispatch(SYNC({ anki: ANKI }), 1)).ok, true);
  await quiet();
  assert.equal(sockets.length, 0);
});

test("enrichmentBody keeps the contract's keys alone and clears a field name JuraCore would refuse", () => {
  const { sandbox } = loadBackground();
  assert.equal(sandbox.enrichmentBody(null), null);
  assert.deepEqual(plain(sandbox.enrichmentBody({ auto: 1, extra: true, fields: { picture: ' Pic"ture ', sentence_audio: "Audio", word: "x".repeat(65), junk: "y" }, audio: { format: "ogg", pad_ms: 9999.4 } })), {
    auto: true, fields: { word: "", sentence: "", sentence_audio: "Audio", picture: "" }, audio: { format: "mp3", pad_ms: 2000 },
  });
});

test("no registration without the enrichment capability or the anki.write scope", async () => {
  const core = fakeCore();
  core.info.capabilities = core.info.capabilities.filter((c) => c !== "anki.enrichment");
  const bg = loadBackground({ fetch: core.fetch, storage: authorized(core) });
  await bg.dispatch(SYNC({ anki: ANKI }), 1);
  const narrow = fakeCore();
  const bg2 = loadBackground({ fetch: narrow.fetch, storage: authorized(narrow, null, ["transcribe"]) });
  assert.equal(plain(await bg2.dispatch(SYNC({ anki: ANKI }), 1)).ok, true);
  for (const c of [core, narrow]) assert.equal(c.calls.filter((call) => call.path.endsWith("/anki")).length, 0);
});

// ------------------------------------------------------------------ mining

const ITEM = cueItem(1, 0, 3, "これはテスト字幕です").id;
const FIELDS = { word: "", sentence: "", sentence_audio: "SentenceAudio", picture: "Picture" };
// The content script's mine of the test cue, read in `session` (or in none).
const MINE = (session, patch) => ({
  type: "mine",
  videoId: "abcdef1234",
  body: {
    operation_id: "0123456789abcdef0123456789abcdef",
    kind: "attach",
    selection: { item: ITEM, range: [0, 3], text: "これはテスト字幕です", ...(session ? { session } : {}) },
    attach: { newest: true, fields: FIELDS },
    ...patch,
  },
});
const MINE_PATH = "/v1/actions/anki.mine";

// A background with a session open on the test video, as a tab's sync leaves it: the session a
// mine's selection names.
async function minedSession(core, storage) {
  const bg = loadBackground({ fetch: core.fetch, storage: storage || authorized(core) });
  const synced = plain(await bg.dispatch(SYNC(), 1));
  return { bg, session: synced.data && synced.data.session };
}

test("a mine is POST /v1/actions/anki.mine, anchored on the video's source and the cue view's definition, the body rebuilt from the contract's keys", async () => {
  const core = fakeCore();
  const { bg, session } = await minedSession(core);
  const sent = MINE(session);
  const res = plain(await bg.dispatch({ ...sent, body: { ...sent.body, extra: 1, selection: { ...sent.body.selection, view: "other", source: "x", cursor: "c_2" },
    attach: { newest: true, fields: { ...FIELDS, sentence: " Sentence ", Extra: "x", picture: "bad:name" } } } }, 1));
  assert.equal(res.ok, true);
  assert.equal(res.status, 200);
  assert.equal(res.data.outcome, "attached");
  const [call] = core.of(MINE_PATH);
  // The source is the one JuraCore named for the video, the view its definition, never a name or
  // a cursor, whatever the tab said; the fields only the four roles, each a field name or "".
  assert.deepEqual(call.body, { operation_id: sent.body.operation_id, kind: "attach",
    selection: { source: SOURCE, view: { kind: "cues" }, item: ITEM, range: [0, 3], text: "これはテスト字幕です", session },
    attach: { newest: true, fields: { word: "", sentence: "Sentence", sentence_audio: "SentenceAudio", picture: "" } } });
  assert.equal(call.auth, TOKEN);
});

test("a mine after its session closed, and after a daemon restart, still reaches the line", async () => {
  const core = fakeCore({ mineAnswer: () => ({ status: 503, body: { error: { code: "anki_unavailable", message: "AnkiConnect did not answer" } } }) });
  const { bg, session } = await minedSession(core);
  // The tab leaves the video: its session (and its enrichment registration) close.
  await bg.dispatch({ type: "closeSession" }, 1);
  assert.equal(core.sessions.size, 0);
  const closed = plain(await bg.dispatch(MINE(session), 1));
  assert.equal(closed.code, "anki_unavailable", "the line was found; only Anki is missing");
  assert.equal(core.of(MINE_PATH)[0].body.selection.session, session, "a session gone falls back to the view's definition");
  // A restart forgets which sources the grant reached: the mine resolves the video once more.
  core.sources.clear();
  const restarted = plain(await bg.dispatch(MINE(session), 1));
  assert.equal(restarted.code, "anki_unavailable");
  assert.equal(core.of(MINE_PATH).length, 3, "the 404, then the same body again");
  assert.equal(core.of("/v1/sources").length, 1);
  // A background that never saw the video resolves it before the first ask.
  const fresh = loadBackground({ fetch: core.fetch, storage: authorized(core) });
  assert.equal(plain(await fresh.dispatch(MINE(null), 1)).code, "anki_unavailable");
  assert.equal(core.of("/v1/sources").length, 2);
});

test("a pending mine is passed on as 202; the content script's repeat carries the same operation id", async () => {
  const core = fakeCore({
    mineAnswer: (body, times) => times < 2
      ? { status: 202, body: { operation_id: body.operation_id, kind: "attach", state: "pending", outcome: null, note_id: 9, fields: [], media: [], error: null, repeat: false } }
      : { status: 200, body: { operation_id: body.operation_id, kind: "attach", state: "done", outcome: "attached", note_id: 9, fields: ["Picture"], media: [], error: null, repeat: true } },
  });
  const { bg, session } = await minedSession(core);
  assert.equal(plain(await bg.dispatch(MINE(session), 1)).status, 202);
  const done = plain(await bg.dispatch(MINE(session), 1));
  assert.equal(done.data.state, "done");
  assert.equal(core.operations.get(MINE(session).body.operation_id), 2, "two asks, one operation");
  assert.deepEqual(core.of(MINE_PATH)[0].body, core.of(MINE_PATH)[1].body, "the same body both times");
});

test("a create names its template; a mine with neither a template nor an explicit target, or no item, is never sent", async () => {
  const core = fakeCore();
  const { bg, session } = await minedSession(core);
  await bg.dispatch(MINE(session, { kind: "create", create: { template: "default", word: "領域" }, attach: undefined }), 1);
  assert.deepEqual(core.of(MINE_PATH)[0].body.create, { template: "default", word: "領域" });
  assert.equal("attach" in core.of(MINE_PATH)[0].body, false);
  const sel = MINE(session).body.selection;
  for (const bad of [
    { kind: "create", create: { template: "Not A Template" } },
    { attach: {} },
    { attach: { newest: "yes" } },
    { operation_id: "short" },
    { selection: { ...sel, range: [5, 2] } },
    { selection: { ...sel, session: "youtube:abcdef1234" } },
    { selection: { ...sel, item: 42 } },
    { selection: { ...sel, item: "" } },
    { selection: { ...sel, text: "" } },
  ]) {
    const res = plain(await bg.dispatch(MINE(session, bad), 1));
    assert.equal(res.ok, false, JSON.stringify(bad));
    assert.equal(res.code, "bad_request");
  }
  assert.equal(plain(await bg.dispatch({ ...MINE(session), videoId: "../x" }, 1)).code, "bad_request");
  assert.equal(core.of(MINE_PATH).length, 1);
});

test("stale_item comes back as its code; no Anki, no mining or no anki.write scope mean the Downloads fallback", async () => {
  const anki = { status: 503, body: { error: { code: "anki_unavailable", message: "AnkiConnect did not answer", retry_after: 5 } } };
  const ankiCore = fakeCore({ mineAnswer: () => anki });
  const withAnki = await minedSession(ankiCore);
  const res0 = plain(await withAnki.bg.dispatch(MINE(withAnki.session), 1));
  assert.equal(res0.code, "anki_unavailable");
  assert.equal(res0.fallback, true);
  // The item gone from the view (another model's cues, the creator's subtitles): the fake core
  // checks it as the daemon does, before any write.
  const staleCore = fakeCore();
  const stale = await minedSession(staleCore);
  staleCore.cues = [cueItem(2, 0, 3, "別の字幕")];
  const res1 = plain(await stale.bg.dispatch(MINE(stale.session), 1));
  assert.equal(res1.code, "stale_item");
  assert.equal(res1.fallback, false);
  assert.equal(staleCore.operations.size, 0, "nothing written");

  const noMining = fakeCore();
  noMining.info.capabilities = noMining.info.capabilities.filter((c) => c !== "mining.attach");
  const a = await minedSession(noMining);
  const res = plain(await a.bg.dispatch(MINE(a.session), 1));
  assert.equal(res.fallback, true);
  assert.equal(noMining.of(MINE_PATH).length, 0, "a capability not advertised is not asked for");
  const noAction = fakeCore();
  noAction.info.actions = [];
  const b = await minedSession(noAction);
  const res2 = plain(await b.bg.dispatch(MINE(b.session), 1));
  assert.equal(res2.fallback, true);
  assert.deepEqual(res2.missing, ["action:anki.mine"]);
  assert.equal(noAction.of(MINE_PATH).length, 0, "an action /v1/info does not list is not asked for");
  const narrow = fakeCore();
  const bg2 = loadBackground({ fetch: narrow.fetch, storage: authorized(narrow, null, ["transcribe", "media"]) });
  const scoped = plain(await bg2.dispatch(MINE(`s_${"1".repeat(32)}`), 1));
  assert.equal(scoped.core, "scope");
  assert.equal(scoped.fallback, true);
  assert.match(scoped.error, /did not allow Shisu-ko to mine into Anki/);
});

test("a mine waits past JuraCore's own 20 s before it calls the request timed out", async () => {
  const delays = [];
  const core = fakeCore();
  const setTimeout = (fn, ms) => { delays.push(ms); return 0; };
  const bg = loadBackground({ fetch: core.fetch, storage: authorized(core), setTimeout });
  await bg.dispatch(MINE(`s_${"1".repeat(32)}`), 1);
  assert.ok(delays.includes(30000), `delays ${delays}`);
});

// ------------------------------------------------------------------ models

test("the model list is JuraCore's registry, each name checked against the contract's rule", async () => {
  const core = fakeCore({
    models: { default: "large-v3", models: [
      { name: "large-v3", state: "loaded", held: 2, progress: null, error: null, downloaded: true },
      { name: "kotoba-tech/kotoba-whisper-v2.0-faster", state: "downloading", held: 0, progress: 0.25, error: null, downloaded: false },
      { name: "../evil", state: "loaded" }, { name: "a b" }, { name: 7 },
      { name: "broken", state: "failed", held: -1, progress: null, error: { code: "internal", message: "no such repo" } },
    ] },
  });
  const bg = loadBackground({ fetch: core.fetch, storage: authorized(core) });
  assert.deepEqual(plain(await bg.dispatch({ type: "models" })), { ok: true, default: "large-v3", models: [
    { name: "large-v3", state: "loaded", held: 2, progress: null, error: null },
    { name: "kotoba-tech/kotoba-whisper-v2.0-faster", state: "downloading", held: 0, progress: 0.25, error: null },
    { name: "broken", state: "failed", held: 0, progress: null, error: "no such repo" },
  ] });
  const old = fakeCore();
  old.info.capabilities = old.info.capabilities.filter((c) => c !== "models");
  const bg2 = loadBackground({ fetch: old.fetch, storage: authorized(old) });
  assert.equal(plain(await bg2.dispatch({ type: "models" })).reason, "unsupported");
  assert.equal(old.of("/v1/models").length, 0);
});

// ------------------------------------------------------------------ the no-Anki fallback

const FRAME = "data:image/jpeg;base64," + Buffer.from("jpeg-bytes").toString("base64");
const CUE = { start: 12.5, end: 15 };
const media = (core) => core.calls.filter((c) => /\/(clip|frame)$/.test(c.path));

test("saveMine saves the line's frame and JuraCore's clip to Downloads through object URLs (Firefox)", async () => {
  const core = fakeCore();
  const bg = loadBackground({ fetch: core.fetch, storage: authorized(core, { clipPaddingMs: 200, clipFormat: "mp3" }) });
  const res = await bg.dispatch({ type: "saveMine", videoId: "abcdef1234", cue: CUE, frame: FRAME });
  assert.deepEqual(plain(res), { ok: true, message: "No Anki to mine into: saved the picture and the audio to Downloads/shisu-ko-mining" });
  // The clip is the cue with the padding around it, from JuraCore's source for the video (resolved
  // first), with the token.
  assert.deepEqual(core.of("/v1/sources")[0].body, { kind: "youtube", id: "abcdef1234" });
  assert.deepEqual(media(core).map((c) => [c.path, c.query, c.auth]), [[`/v1/sources/${SOURCE}/clip`, { start: "12.300", end: "15.200", format: "mp3" }, TOKEN]]);
  assert.deepEqual(plain(bg.downloads.map((d) => d.filename)), ["shisu-ko-mining/shisuko_abcdef1234_12500.jpg", "shisu-ko-mining/shisuko_abcdef1234_12500.mp3"]);
  for (const d of bg.downloads) {
    assert.match(d.url, /^blob:test\//, "never a data: URL on Firefox");
    assert.equal(d.saveAs, false);
    assert.equal(d.conflictAction, "uniquify");
  }
  assert.equal(Buffer.from(await bg.objectUrls.made[0].blob.arrayBuffer()).toString(), "jpeg-bytes");
  assert.equal(bg.objectUrls.made[1].blob.type, "audio/mpeg");
  assert.equal(Buffer.from(await bg.objectUrls.made[1].blob.arrayBuffer()).toString(), "CLIP");
});

test("saveMine takes data: URLs where there is no URL.createObjectURL (Chrome's service worker)", async () => {
  const core = fakeCore();
  const bg = loadBackground({ fetch: core.fetch, storage: authorized(core, { clipFormat: "wav" }), objectUrl: false });
  const res = await bg.dispatch({ type: "saveMine", videoId: "abcdef1234", cue: CUE, frame: FRAME });
  assert.equal(res.ok, true);
  assert.deepEqual(plain(bg.downloads.map((d) => [d.filename, d.url])), [
    ["shisu-ko-mining/shisuko_abcdef1234_12500.jpg", FRAME],
    ["shisu-ko-mining/shisuko_abcdef1234_12500.wav", "data:audio/wav;base64," + Buffer.from("CLIP").toString("base64")],
  ]);
});

test("saveMine takes JuraCore's frame where the tab could not draw one, and saves what it has", async () => {
  // A DRM video gives no frame in the tab: JuraCore's picture at the line's start.
  const core = fakeCore();
  const bg = loadBackground({ fetch: core.fetch, storage: authorized(core) });
  const drawnByCore = await bg.dispatch({ type: "saveMine", videoId: "abcdef1234", cue: CUE, frame: null });
  assert.equal(drawnByCore.ok, true);
  assert.deepEqual(media(core).map((c) => [c.path.split("/").pop(), c.query.t || null]), [["frame", "12.500"], ["clip", null]]);
  // No frame anywhere: the audio alone.
  const noFrame = fakeCore();
  noFrame.info.capabilities = noFrame.info.capabilities.filter((c) => c !== "media.frame");
  const audioOnly = await loadBackground({ fetch: noFrame.fetch, storage: authorized(noFrame) }).dispatch({ type: "saveMine", videoId: "abcdef1234", cue: CUE, frame: null });
  assert.match(audioOnly.message, /saved the audio to Downloads\/shisu-ko-mining \(no picture \(the video cannot be drawn\)\)/);
  // JuraCore gone: the picture alone.
  const gone = fakeCore();
  const bg2 = loadBackground({ fetch: gone.fetch, storage: authorized(gone) });
  gone.online = false;
  const pictureOnly = await bg2.dispatch({ type: "saveMine", videoId: "abcdef1234", cue: CUE, frame: FRAME });
  assert.match(pictureOnly.message, /saved the picture .*\(no audio \(JuraCore is not running\)\)/);
  // No media scope: the picture alone, and why.
  const narrow = fakeCore();
  const scoped = await loadBackground({ fetch: narrow.fetch, storage: authorized(narrow, null, ["transcribe"]) }).dispatch({ type: "saveMine", videoId: "abcdef1234", cue: CUE, frame: FRAME });
  assert.match(scoped.message, /no audio \(JuraCore did not allow Shisu-ko to cut audio and pictures\)/);
  assert.equal(media(narrow).length, 0);
});

test("saveMine refuses what it cannot name, and says what the browser refused", async () => {
  const core = fakeCore();
  const bg = loadBackground({ fetch: core.fetch, storage: authorized(core) });
  assert.equal((await bg.dispatch({ type: "saveMine", videoId: "../../etc", cue: CUE, frame: FRAME })).ok, false);
  assert.equal((await bg.dispatch({ type: "saveMine", videoId: "abcdef1234", cue: { start: 5, end: 2 }, frame: FRAME })).ok, false);
  assert.equal(media(core).length, 0);
  assert.equal(bg.downloads.length, 0);
  const refused = loadBackground({ fetch: core.fetch, storage: authorized(core), download: async () => { throw new Error("Download canceled"); } });
  assert.deepEqual(plain(await refused.dispatch({ type: "saveMine", videoId: "abcdef1234", cue: CUE, frame: FRAME })),
    { ok: false, error: "Nothing saved: no picture (Download canceled); no audio (Download canceled)" });
});

// ------------------------------------------------------------------ word colours

const colours = (core, patch) => authorized(core, { enabled: true, cardStatus: true, ...patch });
const ROWS = [[30, "猫", "", "new", "atamadaka"], [10, "更に", "さらに", "learning", null], [20, "食べる", "", "learned", "nakadaka"]];
const deckAsks = (core) => core.of("/v1/deck");

test("deckEntries puts the rows in id order, a kana reading after its word", () => {
  const { sandbox } = loadBackground();
  assert.deepEqual(plain(sandbox.deckEntries(ROWS)), [
    ["更に", "learning", null], ["さらに", "learning", null], ["食べる", "learned", "nakadaka"], ["猫", "new", "atamadaka"],
  ]);
});

test("cardStatus asks JuraCore for the deck the popup names, then only for what changed since its token", async () => {
  const core = fakeCore({ deck: { token: "e1.1", status: "ok", deck: "Japanese", automatic: false, full: true, notes: ROWS, removed: [] } });
  const bg = loadBackground({ fetch: core.fetch, storage: colours(core, { cardStatusDeck: " Japanese ", ankiWordField: "Word", ankiPitchField: "" }) });
  bg.setNow(1000);
  const status = plain(await bg.dispatch({ type: "cardStatus", since: 0 }, 1));
  assert.deepEqual(deckAsks(core)[0].query, { name: "Japanese", word: "Word", pitch: "" });
  assert.equal(deckAsks(core)[0].auth, TOKEN);
  assert.equal(status.ok, true);
  assert.equal(status.deck, "Japanese");
  assert.deepEqual(status.entries, plain(bg.sandbox.deckEntries(ROWS)));
  // Asked at most every DECK_POLL_MS, whoever asks: a second tab is answered from the rows held.
  assert.deepEqual(plain(await bg.dispatch({ type: "cardStatus", since: status.at }, 2)), { ok: true, unchanged: true, at: status.at, deck: "Japanese" });
  assert.equal(deckAsks(core).length, 1);
  bg.setNow(1000 + bg.sandbox.DECK_POLL_MS);
  assert.equal(plain(await bg.dispatch({ type: "cardStatus", since: status.at }, 1)).unchanged, true);
  assert.equal(deckAsks(core)[1].query.since, "e1.1");
});

test("a delta updates the rows held, and entries that come out the same keep their stamp", async () => {
  const core = fakeCore({ deck: { token: "e1.1", status: "ok", deck: "Japanese", full: true, notes: ROWS, removed: [] } });
  const bg = loadBackground({ fetch: core.fetch, storage: colours(core, { cardStatusDeck: "Japanese" }) });
  bg.setNow(1000);
  await bg.dispatch({ type: "cardStatus" }, 1);
  core.deck = { token: "e1.2", status: "ok", deck: "Japanese", full: false, notes: [[30, "猫", "", "learned", "atamadaka"]], removed: [20] };
  bg.setNow(4000);
  const status = plain(await bg.dispatch({ type: "cardStatus", since: 0 }, 1));
  assert.deepEqual(status.entries, [["更に", "learning", null], ["さらに", "learning", null], ["猫", "learned", "atamadaka"]]);
  assert.equal(status.at, 4000);
  core.deck = { token: "e1.3", status: "ok", deck: "Japanese", full: false, notes: [[30, "猫", "", "learned", "atamadaka"]], removed: [] };
  bg.setNow(8000);
  assert.equal(plain(await bg.dispatch({ type: "cardStatus", since: 4000 }, 1)).unchanged, true);
  assert.equal(deckAsks(core)[2].query.since, "e1.2");
});

test("another deck or field starts over: the rows go and JuraCore is asked from scratch", async () => {
  const core = fakeCore({ deck: { token: "e1.1", status: "ok", deck: "Japanese", full: true, notes: ROWS, removed: [] } });
  const bg = loadBackground({ fetch: core.fetch, storage: colours(core, { cardStatusDeck: "Japanese" }) });
  bg.setNow(1000);
  await bg.dispatch({ type: "cardStatus" }, 1);
  await bg.dispatch({ type: "saveSettings", settings: { ankiPitchField: "Accent" } });
  await bg.dispatch({ type: "cardStatus" }, 1);
  assert.deepEqual(deckAsks(core)[1].query, { name: "Japanese", word: "", pitch: "Accent" }, "at once, and with no token");
});

test("JuraCore's own verdicts reach the tab and the popup", async () => {
  for (const [answer, reason] of [
    [{ token: "nodeck", status: "no_deck", error: "No card mined yet; pick a deck in the popup", automatic: true }, "no_deck"],
    [{ token: "e1.1", status: "offline", error: "AnkiConnect did not answer" }, "offline"],
  ]) {
    const core = fakeCore({ deck: answer });
    const bg = loadBackground({ fetch: core.fetch, storage: colours(core) });
    assert.deepEqual(plain(await bg.dispatch({ type: "cardStatus" }, 1)), { ok: false, reason, error: answer.error });
    const popup = plain(await bg.dispatch({ type: "deckStatus" }));
    assert.equal(popup.ok, false);
    assert.equal(popup.reason, reason);
  }
  const loading = fakeCore({ deck: { token: "e1.0", status: "loading", automatic: true } });
  const bg = loadBackground({ fetch: loading.fetch, storage: colours(loading) });
  assert.equal(plain(await bg.dispatch({ type: "cardStatus" }, 1)).reason, "pending");
});

test("no deck capability, no anki.read scope or no JuraCore: the colours are unavailable, and say why", async () => {
  const old = fakeCore();
  old.info.capabilities = old.info.capabilities.filter((c) => c !== "deck");
  const status = plain(await loadBackground({ fetch: old.fetch, storage: colours(old) }).dispatch({ type: "cardStatus" }, 1));
  assert.deepEqual(status, { ok: false, reason: "unavailable", error: "JuraCore cannot read the Anki deck yet" });
  assert.equal(deckAsks(old).length, 0);
  const narrow = fakeCore();
  const scoped = plain(await loadBackground({ fetch: narrow.fetch, storage: authorized(narrow, { enabled: true, cardStatus: true }, ["transcribe"]) }).dispatch({ type: "cardStatus" }, 1));
  assert.match(scoped.error, /did not allow Shisu-ko to read the Anki deck/);
});

test("JuraCore away for a moment keeps the rows held", async () => {
  const core = fakeCore({ deck: { token: "e1.1", status: "ok", deck: "Japanese", full: true, notes: ROWS, removed: [] } });
  const bg = loadBackground({ fetch: core.fetch, storage: colours(core) });
  bg.setNow(1000);
  const first = plain(await bg.dispatch({ type: "cardStatus", since: 0 }, 1));
  core.online = false;
  bg.setNow(5000);
  assert.deepEqual(plain(await bg.dispatch({ type: "cardStatus", since: first.at }, 1)), { ok: true, unchanged: true, at: first.at, deck: "Japanese" });
});

test("with the colours off, or the add-on off, nothing asks for the deck and cardStatus says 'off'", async () => {
  for (const patch of [{ cardStatus: false }, { enabled: false }]) {
    const core = fakeCore();
    const bg = loadBackground({ fetch: core.fetch, storage: colours(core, patch) });
    assert.deepEqual(plain(await bg.dispatch({ type: "cardStatus" }, 1)), { ok: false, reason: "off" });
    assert.deepEqual(plain(await bg.dispatch({ type: "deckStatus" })), { ok: false, reason: "off" });
    assert.equal(deckAsks(core).length, 0);
  }
});

test("nothing in the extension talks to AnkiConnect", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const dir = path.join(__dirname, "..");
  for (const name of fs.readdirSync(dir).filter((f) => /\.(js|html)$/.test(f))) {
    const text = fs.readFileSync(path.join(dir, name), "utf8");
    assert.doesNotMatch(text, /8765/, `${name} names AnkiConnect's port`);
    assert.doesNotMatch(text, /["'`](requestPermission|findNotes|notesInfo|notesModTime|deckNames|deckNamesAndIds|findCards|getDecks)["'`]/, `${name} speaks AnkiConnect`);
  }
});

// The old server's protocol is gone from the extension: no path of it is ever asked for.
test("the extension names none of the old server's endpoints", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const dir = path.join(__dirname, "..");
  for (const name of ["background.js", "content.js", "popup.js"]) {
    const text = fs.readFileSync(path.join(dir, name), "utf8");
    assert.doesNotMatch(text, /["'`]\/(health|sync|clip|update|sessions)\b/, `${name} names an old endpoint`);
    assert.doesNotMatch(text, /8790/, `${name} names the old server's port`);
  }
});

// ------------------------------------------------------------------ proving the server

const proofCalls = (core) => core.calls.filter((c) => c.path === "/v1/proof");
const tokenBearing = (core) => core.calls.filter((c) => c.auth && c.auth.startsWith("jct_"));

test("the proof's MAC is trust.md's vector", async () => {
  const { sandbox } = loadBackground();
  const mac = await sandbox.proofMac("jct_00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff",
    "g_00112233445566778899aabbccddeeff", "0123456789abcdef0123456789abcdef", 8780);
  assert.equal(mac, "826387e3ea47d97838750881cd47fd5bc8d00e1467a7e74ca02e9d19e4bf1054");
  assert.equal(sandbox.sameInConstantTime(mac, mac.slice()), true);
  assert.equal(sandbox.sameInConstantTime(mac, mac.slice(0, -1) + "0"), false);
  assert.equal(sandbox.sameInConstantTime(mac, mac.slice(1)), false);
});

test("the token goes out only after the server proved itself, once per connection, with a fresh nonce and no token", async () => {
  const core = fakeCore();
  const bg = loadBackground({ fetch: core.fetch, storage: authorized(core) });
  assert.equal(plain(await bg.dispatch(SYNC(), 1)).ok, true);
  await bg.dispatch(SYNC({ cursor: "c_1" }), 1);
  await bg.dispatch({ type: "models" });
  const [proof] = proofCalls(core);
  assert.equal(proofCalls(core).length, 1, "one proof, not one per call");
  assert.equal(proof.auth, null, "the proof request carries no token");
  assert.equal(proof.query.grant, GRANT);
  assert.match(proof.query.nonce, /^[0-9a-f]{32}$/);
  assert.ok(core.calls.indexOf(proof) < core.calls.indexOf(tokenBearing(core)[0]), "proved before the first token");
});

test("a squatter on the port never sees the token, and the tab and the popup say JuraCore could not be verified", async () => {
  const core = fakeCore({ squat: true });
  const bg = loadBackground({ fetch: core.fetch, storage: authorized(core, { enabled: true, cardStatus: true }) });
  const sync = plain(await bg.dispatch(SYNC({ anki: ANKI }), 1));
  assert.equal(sync.ok, false);
  assert.equal(sync.core, "unverified");
  assert.equal(sync.error, "JuraCore could not be verified");
  assert.equal(plain(await bg.dispatch(MINE(), 1)).ok, false);
  assert.equal(plain(await bg.dispatch({ type: "cardStatus" }, 1)).error, "JuraCore could not be verified");
  assert.equal(plain(await bg.dispatch({ type: "models" })).ok, false);
  await bg.dispatch({ type: "saveMine", videoId: "abcdef1234", cue: CUE, frame: FRAME });
  const status = plain(await bg.dispatch({ type: "coreStatus" }));
  assert.equal(status.verified, false);
  assert.equal(status.verifiedText, "JuraCore could not be verified");
  assert.deepEqual(tokenBearing(core), [], "no request carried the token");
  assert.equal(bg.storage._dump().juracoreAccess.token, TOKEN, "a failed proof keeps the token for the real JuraCore");
  assert.ok(proofCalls(core).length >= 1);
});

test("a proof for another port is refused: a squatter relaying the challenge to JuraCore elsewhere gets nothing", async () => {
  const core = fakeCore({ proofPort: 9999 });
  const bg = loadBackground({ fetch: core.fetch, storage: authorized(core) });
  assert.equal(plain(await bg.dispatch(SYNC(), 1)).core, "unverified");
  assert.deepEqual(tokenBearing(core), []);
});

test("after a failed connect the server proves itself again, so a restarted (or replaced) daemon is asked anew", async () => {
  const core = fakeCore();
  const bg = loadBackground({ fetch: core.fetch, storage: authorized(core) });
  await bg.dispatch(SYNC(), 1);
  assert.equal(proofCalls(core).length, 1);
  core.online = false; // the daemon stops
  assert.equal(plain(await bg.dispatch(SYNC({ cursor: "c_1" }), 1)).offline, true);
  core.online = true; // and comes back
  assert.equal(plain(await bg.dispatch(SYNC({ cursor: "c_1" }), 1)).ok, true);
  assert.equal(proofCalls(core).length, 2);
  assert.notEqual(proofCalls(core)[0].query.nonce, proofCalls(core)[1].query.nonce, "a fresh nonce each time");
  // A squatter in the daemon's place after the next stop gets nothing.
  core.online = false;
  await bg.dispatch(SYNC({ cursor: "c_2" }), 1);
  core.online = true;
  core.squat = true;
  const before = tokenBearing(core).length;
  assert.equal(plain(await bg.dispatch(SYNC({ cursor: "c_2" }), 1)).core, "unverified");
  assert.equal(tokenBearing(core).length, before);
});

test("a proof JuraCore refuses for an unknown grant drops the token and asks for access again", async () => {
  const core = fakeCore({ decision: "pending" });
  const bg = loadBackground({ fetch: core.fetch, storage: authorized(core) });
  core.grants.clear(); // revoked while the background did not look
  const answer = plain(await bg.dispatch(SYNC(), 1));
  assert.equal(answer.core, "access");
  assert.equal(bg.storage._dump().juracoreAccess.state, "none");
  assert.equal(plain(await bg.dispatch(SYNC(), 1)).access.state, "pending", "the next need asks again");
  assert.equal(core.of("/v1/clients/request").length, 1);
  assert.deepEqual(tokenBearing(core), []);
});

test("the grant id from the approval is kept for the proof, and a malformed one is not", async () => {
  const core = fakeCore();
  const bg = loadBackground({ fetch: core.fetch });
  bg.setNow(1000);
  await bg.dispatch({ type: "coreStatus" });
  bg.setNow(5000);
  const status = plain(await bg.dispatch({ type: "coreStatus" }));
  assert.equal(status.access.state, "approved");
  assert.equal(status.verified, true);
  assert.match(bg.storage._dump().juracoreAccess.grant.id, /^g_[0-9a-f]{32}$/);
  assert.equal(JSON.stringify(status).includes("jct_"), false);
});
