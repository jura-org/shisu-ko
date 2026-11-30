"use strict";

// BRIDGE TO THE SHISU-KO SERVER: the tests of legacy-server.js, which serves a viewer still on
// the old server (server/, 0.27.2's API) in JuraCore's place. Delete with the bridge.
//
// The update section is 0.27.2's background tests, unchanged but for the backend choice in front
// of them: JuraCore's port refuses (no /v1/info), so the old server is the one asked.

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { loadBackground, makeMemoryStorage } = require("./_loadBackground");
const { fakeCore } = require("./_fakeCore");
const { fakeLegacy, bothServers } = require("./_fakeLegacy");

const plain = (value) => JSON.parse(JSON.stringify(value));
const instantTimers = { setTimeout: (fn) => { fn(); return 0; } };
const settle = () => new Promise((resolve) => setImmediate(resolve));

function nativeHost(answer) {
  const calls = [];
  const sendNativeMessage = async (application, message) => {
    calls.push({ application, message });
    if (answer instanceof Error) throw answer;
    return typeof answer === "function" ? answer() : answer;
  };
  return { calls, sendNativeMessage };
}

// ------------------------------------------------------------------ updates

// The server's update check as /health reports it (UpdateChecker in server.py), and what
// checkFromHealth() makes of it.
const RELEASE_PAGE = "https://github.com/Multysquid/shisu-ko/releases/tag/v0.9.0";
const XPI = "https://github.com/Multysquid/shisu-ko/releases/download/v0.9.0/shisu_ko-0.9.0.xpi";
const HOUR = 60 * 60 * 1000;
const serverLatest = (version = "0.9.0", extra = {}) => ({ version, url: RELEASE_PAGE, xpi: XPI, published: "2026-10-01T12:00:00Z", checked: Date.now() - HOUR, error: null, ...extra });
const LATEST = { version: "0.9.0", url: RELEASE_PAGE, xpi: XPI, published: "2026-10-01T12:00:00Z" };

function jsonResponse(status, body) {
  const text = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, text: async () => text, json: async () => JSON.parse(text) };
}

// One fetch for the two addresses an update touches, /health and /update. Each handler is a
// response, a function returning one, or an Error to throw; every call is recorded with its URL.
function updateFetch(handlers) {
  const calls = [];
  const fetch = async (url, init) => {
    const address = String(url);
    const which = address.endsWith("/health") ? "health" : address.endsWith("/update") ? "update" : "other";
    calls.push({ which, url: address, method: (init && init.method) || "GET", headers: (init && init.headers) || {} });
    const handler = handlers[which];
    if (!handler) throw new TypeError("NetworkError when attempting to fetch resource.");
    const res = typeof handler === "function" ? handler() : handler;
    if (res instanceof Error) throw res;
    return res;
  };
  return { fetch, calls, count: (which) => calls.filter((c) => c.which === which).length };
}

// /health with the server's check in it; `latest` OLDER plays a server from before 0.24.0.
const OLDER = Symbol("no latest field");
const healthOf = (version, launcher, latest = serverLatest()) =>
  jsonResponse(200, { ok: true, version, launcher, model: "large-v3", device: "cuda", compute_type: "float16", ...(latest === OLDER ? {} : { latest }) });
// A profile a server has answered: the check it reported, kept for while it is offline.
const seenCheck = (version = "0.9.0") => ({ serverLatest: { latest: { ...LATEST, version }, checkedAt: Date.now() - HOUR, error: null } });

test("parseVersion reads three numbers and shrugs at the rest", () => {
  const { sandbox } = loadBackground();
  const cases = [
    ["0.9.0", [0, 9, 0]], ["v0.9.0", [0, 9, 0]], ["V1.2.3", [1, 2, 3]], ["0.10.0", [0, 10, 0]], ["0.9", [0, 9, 0]], ["2", [2, 0, 0]],
    ["", [0, 0, 0]], [undefined, [0, 0, 0]], [null, [0, 0, 0]], ["garbage", [0, 0, 0]], ["0.9.0-rc1", [0, 9, 0]], ["a.b.c", [0, 0, 0]],
    [" 1.2.3 ", [1, 2, 3]], ["1.2.3.4", [1, 2, 3]], ["-1.2.3", [0, 2, 3]],
  ];
  for (const [text, expected] of cases) assert.deepEqual(plain(sandbox.parseVersion(text)), expected, String(text));
});

test("compareVersions orders releases numerically, whatever the spelling", () => {
  const { sandbox } = loadBackground();
  assert.equal(sandbox.compareVersions("0.9.0", "0.8.0"), 1);
  assert.equal(sandbox.compareVersions("0.8.0", "0.9.0"), -1);
  assert.equal(sandbox.compareVersions("0.9.0", "v0.9.0"), 0);
  assert.equal(sandbox.compareVersions("0.10.0", "0.9.0"), 1, "numeric, not lexical");
  assert.equal(sandbox.compareVersions("1.0.0", "0.99.99"), 1);
  assert.equal(sandbox.compareVersions("0.9", "0.9.0"), 0);
  assert.equal(sandbox.compareVersions("0.9.1", "0.9"), 1);
  assert.equal(sandbox.compareVersions("garbage", "0.0.1"), -1);
  assert.equal(sandbox.compareVersions("", ""), 0);
  assert.equal(sandbox.compareVersions("0.9.0.1", "0.9.0"), 0, "a listed build is its release");
});

test("decideUpdate tells the server's case and the extension's apart", () => {
  const { sandbox } = loadBackground();
  const decide = (input) => plain(sandbox.decideUpdate(input));
  const latest = { version: "0.9.0" };
  assert.deepEqual(decide({ latest, serverVersion: "0.8.0", serverLauncher: true, extensionVersion: "0.9.0" }), { server: "newer", extension: "current" });
  assert.deepEqual(decide({ latest, serverVersion: "0.8.0", serverLauncher: false, extensionVersion: "0.9.0" }), { server: "cannot", extension: "current" });
  assert.deepEqual(decide({ latest, serverVersion: "0.9.0", serverLauncher: true, extensionVersion: "0.9.0" }), { server: "current", extension: "current" });
  assert.deepEqual(decide({ latest, serverVersion: "0.9.1", serverLauncher: false, extensionVersion: "0.9.0" }), { server: "current", extension: "current" }, "a server ahead of the release is current");
  assert.deepEqual(decide({ latest, serverVersion: null, serverLauncher: null, extensionVersion: "0.8.0" }), { server: "offline", extension: "newer" });
  assert.deepEqual(decide({ latest, serverVersion: "0.8.0", serverLauncher: true, extensionVersion: "0.8.0" }), { server: "newer", extension: "newer" });
  // The smoke fixture: online, but neither a version nor the launcher flag.
  assert.deepEqual(decide({ latest, serverVersion: null, serverLauncher: null, extensionVersion: "0.9.0", serverOnline: true }), { server: "unknown", extension: "current" });
  // A server from before the flag (0.8.0): behind the release, and no telling whether it can update itself.
  assert.deepEqual(decide({ latest, serverVersion: "0.8.0", serverLauncher: null, extensionVersion: "0.9.0" }), { server: "behind", extension: "current" });
  assert.deepEqual(decide({ latest, serverVersion: "0.9.0", serverLauncher: null, extensionVersion: "0.9.0" }), { server: "current", extension: "current" });
  // Nothing known about the newest release: nothing to say.
  assert.deepEqual(decide({ latest: null, serverVersion: "0.8.0", serverLauncher: true, extensionVersion: "0.8.0" }), { server: "unknown", extension: "current" });
  assert.deepEqual(decide({ latest: { version: "" }, serverVersion: "0.8.0", serverLauncher: true }), { server: "unknown", extension: "current" });
  assert.deepEqual(decide(undefined), { server: "unknown", extension: "current" });
  assert.deepEqual(decide({ latest: { version: "v0.10.0" }, serverVersion: "0.9.0", serverLauncher: true, extensionVersion: "0.9.0" }), { server: "newer", extension: "newer" });
  // The listing's build of a release is its number plus ".1" (scripts/amo-xpi.mjs listing): the
  // same release as the GitHub one, and behind the next.
  assert.deepEqual(decide({ latest, serverVersion: "0.9.0", serverLauncher: true, extensionVersion: "0.9.0.1" }), { server: "current", extension: "current" });
  assert.deepEqual(decide({ latest: { version: "0.9.1" }, serverVersion: "0.9.1", serverLauncher: true, extensionVersion: "0.9.0.1" }), { server: "current", extension: "newer" });
});

test("checkFromHealth reads the server's check, keeps only https pages, and is null without one", () => {
  const { sandbox } = loadBackground();
  const read = (latest) => plain(sandbox.checkFromHealth({ ok: true, version: "0.9.0", latest }));
  const full = serverLatest();
  assert.deepEqual(read(full), { latest: LATEST, checkedAt: full.checked, error: null });
  // A failed check keeps the release it saw last; one before any release names none.
  assert.deepEqual(read(serverLatest("0.9.0", { error: "could not reach GitHub" })).error, "could not reach GitHub");
  assert.deepEqual(read({ version: null, url: null, xpi: null, published: null, checked: 5, error: null }), { latest: null, checkedAt: 5, error: null });
  // No check to report: off, not run yet, or a server from before 0.24.0; and no server at all.
  assert.equal(read(null), null);
  assert.equal(sandbox.checkFromHealth({ ok: true, version: "0.23.0" }), null);
  assert.equal(sandbox.checkFromHealth(null), null);
  assert.equal(read("0.9.0"), null);
  // A page that is not https is no page to open.
  assert.equal(read(serverLatest("0.9.0", { url: "javascript:alert(1)" })).latest.url, null);
  assert.equal(read(serverLatest("0.9.0", { xpi: "http://x/a.xpi" })).latest.xpi, null);
  assert.equal(read(serverLatest("0.9.0", { checked: "yesterday" })).checkedAt, null);
});

test("the extension asks only the server: no request leaves the machine", async () => {
  const mock = updateFetch({ health: healthOf("0.8.0", true), update: jsonResponse(200, { ok: true, restarting: true }) });
  const bg = loadBackground({ storage: makeMemoryStorage(seenCheck()), fetch: mock.fetch, extensionVersion: "0.9.0" });
  await bg.startup(true);
  await bg.startup();
  const status = await bg.dispatch({ type: "updateStatus" });
  assert.deepEqual(plain(status.latest), LATEST);
  await bg.dispatch({ type: "updateServer" });
  assert.ok(mock.calls.length >= 4);
  // JuraCore asked first (bridge: the backend choice), the old server for the rest; both this machine.
  for (const call of mock.calls) assert.match(call.url, /^http:\/\/127\.0\.0\.1:(8790|8780)\//, call.url);
});

test("the browser starting asks the server's /health, sets the badge and notifies once per release", async () => {
  const storage = makeMemoryStorage(seenCheck());
  const mock = updateFetch({ health: healthOf("0.8.0", true) });
  const bg = loadBackground({ storage, fetch: mock.fetch, extensionVersion: "0.9.0" });
  await bg.startup();
  assert.equal(mock.count("health"), 1);
  assert.deepEqual(plain(bg.badge), [["color", "#5b6fb8"], ["text", "1"]]);
  assert.equal(bg.notifications.length, 1);
  const shown = bg.notifications[0];
  assert.equal(shown.id, "shisuko-update");
  assert.equal(shown.type, "basic");
  assert.equal(shown.title, "Shisu-ko 0.9.0 is available", "the release the server's check found");
  assert.equal(shown.message, "The server runs 0.8.0. Click to update it now.");
  assert.equal(shown.iconUrl, "moz-extension://test/icons/icon-128.png");
  // Once per release and browser session: the extension installed again says nothing more, and
  // the badge, set once, is not set again; a restarted event page in the same session neither.
  await bg.startup(true);
  assert.equal(bg.notifications.length, 1);
  assert.deepEqual(plain(bg.badge), [["color", "#5b6fb8"], ["text", "1"]]);
  const restarted = loadBackground({ storage, session: bg.session, fetch: mock.fetch, extensionVersion: "0.9.0" });
  await restarted.startup();
  assert.equal(restarted.notifications.length, 0);
  assert.deepEqual(plain(restarted.badge), [["color", "#5b6fb8"], ["text", "1"]]);
});

test("only a server that can update itself right now gets the notification", async () => {
  const cases = [
    ["docker", healthOf("0.8.0", false)],
    ["0.8.0, no launcher flag", healthOf("0.8.0", null)],
    ["current", healthOf("0.9.0", true)],
    ["no check reported", healthOf("0.8.0", true, null)],
  ];
  for (const [name, health] of cases) {
    const bg = loadBackground({ storage: makeMemoryStorage(seenCheck()), fetch: updateFetch({ health }).fetch, extensionVersion: "0.9.0" });
    await bg.startup();
    assert.equal(bg.notifications.filter((n) => !n.cleared).length, 0, name);
  }
  // Offline, with only the extension behind: nothing, since its update is its store's, and with
  // JuraCore the likelier reason for a silent old server, a check it reported once says nothing.
  const extension = loadBackground({ storage: makeMemoryStorage(seenCheck()), fetch: updateFetch({}).fetch, extensionVersion: "0.8.0" });
  await extension.startup();
  assert.deepEqual(plain(extension.badge), []);
  assert.equal(extension.notifications.length, 0);
});

test("clicking the notification updates the server and the background follows it to the end", async () => {
  let health = healthOf("0.8.0", true);
  const mock = updateFetch({ health: () => health, update: () => {
    health = healthOf("0.9.0", true); // the launcher's restart, seen by the very next poll
    return jsonResponse(200, { ok: true, restarting: true });
  } });
  const bg = loadBackground({ storage: makeMemoryStorage(seenCheck()), fetch: mock.fetch, extensionVersion: "0.9.0", ...instantTimers });
  await bg.clickNotification("some-other-notification");
  assert.equal(mock.count("update"), 0);
  await bg.clickNotification("shisuko-update");
  assert.equal(mock.count("update"), 1);
  await settle();
  assert.ok(bg.notifications.some((n) => n.id === "shisuko-update" && n.cleared), "the clicked notification is cleared");
  const told = bg.notifications.find((n) => n.id === "shisuko-updated");
  assert.equal(told.title, "Shisu-ko updated to 0.9.0", "the background polled /health and saw the new version");
  assert.equal((await bg.session.get("serverUpdate")).serverUpdate, null);
});

// The click asked for something and no popup is open to show the result.
test("a notification click whose request fails says so in a notification of its own", async () => {
  const cases = [
    { handlers: {}, error: "Server unreachable" },
    { handlers: { health: healthOf("0.8.0", false), update: jsonResponse(409, { ok: false, error: "the server was not started by run.cmd / run.sh" }) }, error: "the server was not started by run.cmd / run.sh" },
  ];
  for (const { handlers, error } of cases) {
    const mock = updateFetch(handlers);
    const bg = loadBackground({ storage: makeMemoryStorage(seenCheck()), fetch: mock.fetch, extensionVersion: "0.9.0", ...instantTimers });
    await bg.clickNotification("shisuko-update");
    await settle();
    const failed = bg.notifications.filter((n) => n.id === "shisuko-update-failed");
    assert.equal(failed.length, 1, error);
    assert.equal(failed[0].title, "Shisu-ko could not update the server");
    assert.equal(failed[0].message, error);
    // Its own id: a click on the failure posts nothing.
    const posted = mock.count("update");
    await bg.clickNotification("shisuko-update-failed");
    assert.equal(mock.count("update"), posted);
  }
  // A server updated another way meanwhile: the click clears it and says nothing.
  const done = loadBackground({ storage: makeMemoryStorage(), fetch: updateFetch({ health: healthOf("0.9.0", true) }).fetch, extensionVersion: "0.9.0", ...instantTimers });
  await done.clickNotification("shisuko-update");
  await settle();
  assert.ok(!done.notifications.some((n) => n.id === "shisuko-update-failed"));
});

test("the popup's status clears the notification once the server is seen at the release", async () => {
  let health = healthOf("0.8.0", true);
  const bg = loadBackground({ storage: makeMemoryStorage(seenCheck()), fetch: updateFetch({ health: () => health }).fetch, extensionVersion: "0.9.0" });
  await bg.startup();
  assert.equal(bg.notifications.filter((n) => n.id === "shisuko-update").length, 1);
  await bg.dispatch({ type: "updateStatus", health: null });
  assert.ok(!bg.notifications.some((n) => n.cleared), "offline: it may come back at the old version");
  await bg.dispatch({ type: "updateStatus", health: { version: "0.9.0", launcher: true, latest: serverLatest() } });
  assert.ok(bg.notifications.some((n) => n.id === "shisuko-update" && n.cleared));
});

test("a server that cannot update itself, or none, still gets the badge", async () => {
  const docker = loadBackground({ storage: makeMemoryStorage(seenCheck()), fetch: updateFetch({ health: healthOf("0.8.0", false) }).fetch, extensionVersion: "0.9.0" });
  await docker.startup();
  assert.deepEqual(plain(docker.badge.at(-1)), ["text", "1"]);
  // Offline, the extension current or behind: the badge is left alone (0.27.2 let the stored check
  // decide; with JuraCore the likelier reason for a silent old server, it says nothing now).
  for (const version of ["0.9.0", "0.8.0"]) {
    const offline = loadBackground({ storage: makeMemoryStorage(seenCheck()), fetch: updateFetch({}).fetch, extensionVersion: version });
    await offline.startup();
    assert.deepEqual(plain(offline.badge), [], version);
  }
  // A server from before 0.24.0 reports no check: nothing to compare, so no badge, and its
  // silence replaces the check stored from an earlier server.
  const older = loadBackground({ storage: makeMemoryStorage(seenCheck()), fetch: updateFetch({ health: healthOf("0.8.0", true, OLDER) }).fetch, extensionVersion: "0.8.0" });
  await older.startup();
  assert.deepEqual(plain(older.badge), [["text", ""]]);
  assert.equal((await older.storage.get("serverLatest")).serverLatest, null);
  // Nothing newer: the badge is cleared, in case an earlier answer set it.
  const current = loadBackground({ storage: makeMemoryStorage(seenCheck()), fetch: updateFetch({ health: healthOf("0.9.0", true) }).fetch, extensionVersion: "0.9.0" });
  await current.startup();
  assert.deepEqual(plain(current.badge), [["text", ""]]);
});

test("a profile no server has answered asks nothing at install or start; the popup's /health is its first", async () => {
  // A fresh profile, as the Chrome smoke test loads one: not even the server is asked until the
  // popup opens.
  const storage = makeMemoryStorage();
  const mock = updateFetch({ health: healthOf("0.8.0", true) });
  const bg = loadBackground({ storage, fetch: mock.fetch, extensionVersion: "0.9.0" });
  await bg.startup(true);
  await bg.startup();
  assert.deepEqual(mock.calls, []);
  assert.deepEqual(plain(bg.badge), []);
  // The popup's poll stores the server's check; from then on the browser's start asks too.
  await bg.sandbox.legacyHealth();
  assert.deepEqual(plain((await storage.get("serverLatest")).serverLatest.latest), LATEST);
  assert.deepEqual(plain(bg.badge), [["color", "#5b6fb8"], ["text", "1"]]);
  const later = loadBackground({ storage, fetch: mock.fetch, extensionVersion: "0.9.0" });
  await later.startup();
  assert.equal(mock.count("health"), 2);
  assert.deepEqual(plain(later.badge), [["color", "#5b6fb8"], ["text", "1"]]);
});

test("every /health stores the server's check once, and offline the stored one decides", async () => {
  const writes = [];
  const inner = makeMemoryStorage();
  const storage = { get: (key) => inner.get(key), set: async (patch) => { writes.push(Object.keys(patch)); await inner.set(patch); }, remove: (key) => inner.remove(key) };
  let health = healthOf("0.8.0", true);
  const bg = loadBackground({ storage, fetch: updateFetch({ health: () => health }).fetch, extensionVersion: "0.9.0" });
  for (let i = 0; i < 3; i++) await bg.sandbox.legacyHealth();
  assert.equal(writes.filter((keys) => keys.includes("serverLatest")).length, 1, "the popup's poll writes only a change");
  health = new TypeError("NetworkError");
  const offline = await bg.dispatch({ type: "updateStatus" });
  assert.deepEqual(plain(offline.latest), LATEST);
  assert.equal(offline.server, null);
  assert.deepEqual(plain(offline.decision), { server: "offline", extension: "current" });
  // A server whose check is off says null, and the stored check goes with it.
  health = healthOf("0.8.0", true, null);
  await bg.sandbox.legacyHealth();
  assert.equal((await inner.get("serverLatest")).serverLatest, null);
  assert.equal((await bg.dispatch({ type: "updateStatus", health: null })).latest, null);
});

test("the badge survives a browser without the action API", async () => {
  const mock = updateFetch({ health: healthOf("0.8.0", true) });
  const bg = loadBackground({ storage: makeMemoryStorage(seenCheck()), fetch: mock.fetch, extensionVersion: "0.9.0", action: null });
  await bg.startup();
  const status = await bg.dispatch({ type: "updateStatus" });
  assert.deepEqual(plain(status.decision), { server: "newer", extension: "current" });
  assert.deepEqual(plain(bg.badge), []);
});

test("updateStatus answers the popup with the release, the server, the verdict and the flags", async () => {
  const mock = updateFetch({ health: healthOf("0.8.0", true) });
  const { dispatch } = loadBackground({ storage: makeMemoryStorage(), fetch: mock.fetch, extensionVersion: "0.9.0" });
  // With the /health answer in the message the server is not asked again.
  const latest = serverLatest();
  const given = await dispatch({ type: "updateStatus", health: { version: "0.8.0", launcher: true, latest } });
  assert.equal(mock.count("health"), 0);
  assert.deepEqual(plain(given.latest), LATEST);
  assert.equal(given.checkedAt, latest.checked);
  assert.equal(given.error, null);
  assert.deepEqual(plain(given.server), { version: "0.8.0", launcher: true });
  assert.deepEqual(plain(given.decision), { server: "newer", extension: "current" });
  assert.equal(given.snoozed, null);
  assert.equal(given.updating, null);
  assert.equal(given.extensionVersion, "0.9.0");
  // Without one, /health is called.
  const asked = await dispatch({ type: "updateStatus" });
  assert.equal(mock.count("health"), 1);
  assert.deepEqual(plain(asked.decision), { server: "newer", extension: "current" });
  // The smoke fixture's answer (no version, no flag, no check) is unknown.
  const fixture = await dispatch({ type: "updateStatus", health: { model: "smoke", device: "cpu", compute_type: "test", latest } });
  assert.deepEqual(plain(fixture.server), { version: null, launcher: null });
  assert.deepEqual(plain(fixture.decision), { server: "unknown", extension: "current" });
  // A failed check: the error, and the release it saw last.
  const failed = await dispatch({ type: "updateStatus", health: { version: "0.8.0", launcher: true, latest: { ...latest, error: "GitHub's rate limit is reached" } } });
  assert.equal(failed.error, "GitHub's rate limit is reached");
  assert.equal(failed.latest.version, "0.9.0");
});

test("snoozeUpdate remembers the release for the browser session", async () => {
  const { dispatch, session } = loadBackground({ storage: makeMemoryStorage(seenCheck()), fetch: updateFetch({}).fetch });
  assert.deepEqual(plain(await dispatch({ type: "snoozeUpdate", version: "0.9.0" })), { ok: true });
  assert.equal((await session.get("updateSnoozed")).updateSnoozed, "0.9.0");
  assert.equal((await dispatch({ type: "updateStatus", health: null })).snoozed, "0.9.0");
  assert.equal((await dispatch({ type: "snoozeUpdate" })).ok, false);
});

test("updateServer posts /update, remembers the request for the popup and answers with the versions", async () => {
  const mock = updateFetch({ health: healthOf("0.8.0", true), update: jsonResponse(200, { ok: true, restarting: true, version: "0.8.0" }) });
  const { sandbox, dispatch, session } = loadBackground({ storage: makeMemoryStorage(), fetch: mock.fetch, extensionVersion: "0.9.0" });
  assert.equal(sandbox.UPDATE_WINDOW_MS, 120000);
  const before = Date.now();
  const res = await dispatch({ type: "updateServer" });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.restarting, true);
  assert.equal(res.from, "0.8.0");
  assert.equal(res.to, "0.9.0", "the release the server's own check found");
  assert.ok(res.requestedAt >= before && res.deadline === res.requestedAt + 120000);
  const posted = mock.calls.find((c) => c.which === "update");
  assert.equal(posted.method, "POST");
  const stored = (await session.get("serverUpdate")).serverUpdate;
  assert.deepEqual(plain(stored), { requestedAt: res.requestedAt, from: "0.8.0", to: "0.9.0", deadline: res.deadline, down: false });
  assert.deepEqual(plain((await dispatch({ type: "updateStatus", health: null })).updating), plain(stored));
  // A second request while the restart is under way is answered from the record, not posted.
  const again = await sandbox.updateServer();
  assert.equal(again.already, true);
  assert.equal(again.deadline, res.deadline);
  assert.equal(mock.count("update"), 1);
});

test("updateServer passes the server's refusal through, and says when it is unreachable", async () => {
  const refused = updateFetch({ health: healthOf("0.8.0", false), update: jsonResponse(409, { ok: false, error: "not started by run.cmd / run.sh" }) });
  const bg = loadBackground({ storage: makeMemoryStorage(), fetch: refused.fetch, extensionVersion: "0.9.0" });
  const res = await bg.sandbox.updateServer();
  assert.deepEqual(plain(res), { ok: false, error: "not started by run.cmd / run.sh", refused: true, offline: false });
  assert.equal((await bg.session.get("serverUpdate")).serverUpdate, undefined, "a refused request leaves no record");
  const gone = loadBackground({ storage: makeMemoryStorage(seenCheck()), fetch: updateFetch({}).fetch, extensionVersion: "0.9.0" });
  const offline = await gone.sandbox.updateServer();
  assert.equal(offline.ok, false);
  assert.equal(offline.offline, true);
  assert.equal(offline.refused, false);
});

// The popup stayed open while the viewer restarted run.cmd by hand (which updates), then clicked
// Update: nothing to post and nothing failed, so "could not update" would be a lie.
test("a server already at the release is not restarted, and the answer is no refusal", async () => {
  const mock = updateFetch({ health: healthOf("0.9.0", true), update: jsonResponse(200, { ok: true, restarting: true }) });
  const bg = loadBackground({ storage: makeMemoryStorage(), fetch: mock.fetch, extensionVersion: "0.9.0" });
  const res = await bg.dispatch({ type: "updateServer" });
  assert.deepEqual(plain(res), { ok: false, upToDate: true, error: "the server already runs 0.9.0" });
  assert.equal(mock.count("update"), 0);
  assert.equal((await bg.session.get("serverUpdate")).serverUpdate, undefined);
});

test("the popup's /health polls tell the background how the update went", async () => {
  let health = healthOf("0.8.0", true);
  const mock = updateFetch({ health: () => health, update: jsonResponse(200, { ok: true, restarting: true }) });
  const bg = loadBackground({ storage: makeMemoryStorage(), fetch: mock.fetch, extensionVersion: "0.9.0" });
  await bg.sandbox.updateServer();
  assert.deepEqual(plain(bg.badge), [["color", "#5b6fb8"], ["text", "1"]]);
  // The old server still answers for a moment: nothing changes.
  await bg.sandbox.legacyHealth();
  assert.equal((await bg.session.get("serverUpdate")).serverUpdate.down, false);
  // Then nobody does: the restart is under way.
  health = new TypeError("NetworkError");
  await bg.sandbox.legacyHealth();
  assert.equal((await bg.session.get("serverUpdate")).serverUpdate.down, true);
  // The new version answers: the record ends and the badge goes.
  health = healthOf("0.9.0", true);
  await bg.sandbox.legacyHealth();
  assert.equal((await bg.session.get("serverUpdate")).serverUpdate, null);
  assert.deepEqual(plain(bg.badge.at(-1)), ["text", ""]);
  assert.equal((await bg.dispatch({ type: "updateStatus", health: { version: "0.9.0", launcher: true } })).updating, null);
});

test("the old version back after the restart ends the record", async () => {
  let health = healthOf("0.8.0", true);
  const mock = updateFetch({ health: () => health, update: jsonResponse(200, { ok: true, restarting: true }) });
  const bg = loadBackground({ storage: makeMemoryStorage(), fetch: mock.fetch, extensionVersion: "0.9.0" });
  await bg.sandbox.updateServer();
  health = new TypeError("NetworkError");
  await bg.sandbox.legacyHealth();
  health = healthOf("0.8.0", true);
  await bg.sandbox.legacyHealth();
  assert.equal((await bg.session.get("serverUpdate")).serverUpdate, null);
  assert.deepEqual(plain(bg.badge.at(-1)), ["text", "1"], "still behind");
  // The banner is back: the next request is posted again.
  await bg.sandbox.updateServer();
  assert.equal(mock.count("update"), 2);
});

test("the old version long after the request ends the record even when no poll saw the server down", async () => {
  // The popup closed with the click, so nobody polled while the server restarted; update.py could
  // not update and run.cmd brought 0.8.0 back. The first poll after that is a reopened popup's.
  const mock = updateFetch({ health: healthOf("0.8.0", true), update: jsonResponse(200, { ok: true, restarting: true }) });
  const bg = loadBackground({ storage: makeMemoryStorage(), fetch: mock.fetch, extensionVersion: "0.9.0" });
  const t0 = Date.now();
  bg.setNow(t0);
  await bg.sandbox.updateServer();
  // Within the shutdown allowance the old server may still be answering: the record stays, and a
  // second request is answered from it.
  bg.setNow(t0 + 5000);
  await bg.sandbox.legacyHealth();
  assert.equal((await bg.session.get("serverUpdate")).serverUpdate.down, false);
  assert.equal((await bg.sandbox.updateServer()).already, true);
  assert.equal(mock.count("update"), 1);
  // Past it the old version is the restarted server: the record ends, the popup is not told to
  // resume anything, and its Update click is posted again.
  bg.setNow(t0 + 11000);
  await bg.sandbox.legacyHealth();
  assert.equal((await bg.session.get("serverUpdate")).serverUpdate, null);
  assert.equal((await bg.dispatch({ type: "updateStatus", health: JSON.parse(await healthOf("0.8.0", true).text()) })).updating, null);
  const again = await bg.sandbox.updateServer();
  assert.equal(again.already, undefined);
  assert.equal(again.restarting, true);
  assert.equal(mock.count("update"), 2);
});

test("the update record outlives the event page", async () => {
  const storage = makeMemoryStorage();
  const mock = updateFetch({ health: healthOf("0.8.0", true), update: jsonResponse(200, { ok: true, restarting: true }) });
  const first = loadBackground({ storage, fetch: mock.fetch, extensionVersion: "0.9.0" });
  const res = await first.sandbox.updateServer();
  const restarted = loadBackground({ storage, session: first.session, fetch: mock.fetch, extensionVersion: "0.9.0" });
  const status = await restarted.dispatch({ type: "updateStatus", health: null });
  assert.equal(status.updating.deadline, res.deadline);
  assert.equal((await restarted.sandbox.updateServer()).already, true);
  assert.equal(mock.count("update"), 1);
  // Past its window the record is spent.
  await first.session.set({ serverUpdate: { ...plain(res), deadline: Date.now() - 1 } });
  const later = loadBackground({ storage, session: first.session, fetch: mock.fetch, extensionVersion: "0.9.0" });
  assert.equal((await later.dispatch({ type: "updateStatus", health: null })).updating, null);
});

// Between the old server's exit and the new one's port the native host sees neither /health nor
// the instance lock, and would launch run.cmd a second time: two update.py runs on one folder.
test("startServer is refused while an update is under way, and startServerStatus carries the record", async () => {
  const storage = makeMemoryStorage();
  let health = healthOf("0.8.0", true);
  const mock = updateFetch({ health: () => health, update: jsonResponse(200, { ok: true, restarting: true }) });
  const host = nativeHost({ ok: true, started: true, log: null });
  const bg = loadBackground({ storage, fetch: mock.fetch, extensionVersion: "0.9.0", sendNativeMessage: host.sendNativeMessage });
  const res = await bg.sandbox.updateServer();
  assert.equal(res.restarting, true);
  const record = (await bg.session.get("serverUpdate")).serverUpdate;
  assert.deepEqual(plain(await bg.dispatch({ type: "startServerStatus" })), { starting: false, updating: plain(record) });
  const refused = await bg.dispatch({ type: "startServer" });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, "an update is under way");
  assert.match(refused.hint, /launcher restarts the server itself/);
  assert.equal(host.calls.length, 0, "the host was not asked");
  // A restarted event page knows the record from storage.session and refuses too.
  const restarted = loadBackground({ storage, session: bg.session, fetch: mock.fetch, extensionVersion: "0.9.0", sendNativeMessage: host.sendNativeMessage });
  assert.equal((await restarted.dispatch({ type: "startServer" })).error, "an update is under way");
  assert.equal(host.calls.length, 0);
  // The new version ends the record: a start reaches the host again, and the status says nothing of an update.
  health = healthOf("0.9.0", true);
  await bg.sandbox.legacyHealth();
  assert.deepEqual(plain(await bg.dispatch({ type: "startServerStatus" })), { starting: false });
  assert.equal((await bg.dispatch({ type: "startServer" })).ok, true);
  assert.equal(host.calls.length, 1);
});

test("the message switch routes the three update messages, and no longer a check", async () => {
  const mock = updateFetch({ health: healthOf("0.8.0", true), update: jsonResponse(200, { ok: true, restarting: true }) });
  const { dispatch } = loadBackground({ storage: makeMemoryStorage(seenCheck()), fetch: mock.fetch, extensionVersion: "0.9.0" });
  assert.deepEqual(plain((await dispatch({ type: "updateStatus", health: null })).decision), { server: "offline", extension: "current" });
  assert.equal((await dispatch({ type: "snoozeUpdate", version: "0.9.0" })).ok, true);
  assert.equal((await dispatch({ type: "updateServer" })).restarting, true);
  assert.equal(mock.count("update"), 1);
  assert.equal(dispatch({ type: "checkForUpdate", force: true }), undefined, "the extension checks nothing itself");
});

// ------------------------------------------------------------------ the no-Anki fallback

const FRAME = "data:image/jpeg;base64," + Buffer.from("jpeg-bytes").toString("base64");
const CUE = { start: 12.5, end: 15 };

// /clip as the server answers it: the clip's bytes with its type, or an error status. Its /health
// says it is the Shisu-ko server, and JuraCore's port refuses: the old server is chosen.
function clipFetch(answer) {
  const calls = [];
  const fetch = async (url) => {
    if (String(url).endsWith("/health")) return healthOf("0.27.2", true);
    if (String(url).includes("/v1/")) throw new TypeError("NetworkError when attempting to fetch resource.");
    calls.push(String(url));
    if (answer instanceof Error) throw answer;
    if (answer.status) return { ok: false, status: answer.status, headers: { get: () => null } };
    return { ok: true, status: 200, headers: { get: (name) => (name === "Content-Type" ? answer.mime : null) }, arrayBuffer: async () => Buffer.from(answer.body) };
  };
  return { fetch, calls };
}

test("saveMine saves the line's frame and clip to Downloads through object URLs (Firefox)", async () => {
  const clip = clipFetch({ mime: "audio/mpeg", body: "mp3-bytes" });
  const storage = makeMemoryStorage({ settings: { clipPaddingMs: 200, clipFormat: "mp3" } });
  const bg = loadBackground({ storage, fetch: clip.fetch });
  const res = await bg.dispatch({ type: "saveMine", videoId: "abcdef1234", cue: CUE, frame: FRAME });
  assert.deepEqual(plain(res), { ok: true, message: "No Anki to mine into: saved the picture and the audio to Downloads/shisu-ko-mining" });
  // The clip is the cue with the padding around it, from the server alone.
  assert.deepEqual(clip.calls, ["http://127.0.0.1:8790/clip?video_id=abcdef1234&start=12.300&end=15.200&format=mp3"]);
  assert.deepEqual(plain(bg.downloads.map((d) => d.filename)), ["shisu-ko-mining/shisuko_abcdef1234_12500.jpg", "shisu-ko-mining/shisuko_abcdef1234_12500.mp3"]);
  for (const d of bg.downloads) {
    assert.match(d.url, /^blob:test\//, "never a data: URL on Firefox");
    assert.equal(d.saveAs, false);
    assert.equal(d.conflictAction, "uniquify");
  }
  assert.equal(Buffer.from(await bg.objectUrls.made[0].blob.arrayBuffer()).toString(), "jpeg-bytes");
  assert.equal(bg.objectUrls.made[1].blob.type, "audio/mpeg");
  assert.equal(Buffer.from(await bg.objectUrls.made[1].blob.arrayBuffer()).toString(), "mp3-bytes");
});

test("saveMine takes data: URLs where there is no URL.createObjectURL (Chrome's service worker)", async () => {
  const bg = loadBackground({ fetch: clipFetch({ mime: "audio/wav", body: "wav-bytes" }).fetch, objectUrl: false });
  const res = await bg.dispatch({ type: "saveMine", videoId: "abcdef1234", cue: CUE, frame: FRAME });
  assert.equal(res.ok, true);
  assert.deepEqual(plain(bg.downloads.map((d) => [d.filename, d.url])), [
    ["shisu-ko-mining/shisuko_abcdef1234_12500.jpg", FRAME],
    ["shisu-ko-mining/shisuko_abcdef1234_12500.wav", "data:audio/wav;base64," + Buffer.from("wav-bytes").toString("base64")],
  ]);
});

test("saveMine saves what it has, says what is missing, and refuses what it cannot name", async () => {
  // A DRM video gives no frame: the audio alone.
  const noFrame = loadBackground({ fetch: clipFetch({ mime: "audio/mpeg", body: "x" }).fetch });
  const audioOnly = await noFrame.dispatch({ type: "saveMine", videoId: "abcdef1234", cue: CUE, frame: null });
  assert.equal(audioOnly.ok, true);
  assert.match(audioOnly.message, /saved the audio to Downloads\/shisu-ko-mining \(no picture/);
  // The server gone as well: the picture alone.
  const noClip = loadBackground({ fetch: clipFetch(new TypeError("NetworkError")).fetch });
  const pictureOnly = await noClip.dispatch({ type: "saveMine", videoId: "abcdef1234", cue: CUE, frame: FRAME });
  assert.match(pictureOnly.message, /saved the picture .*\(no audio \(the server is unreachable\)\)/);
  // Neither: nothing saved, and why.
  const neither = loadBackground({ fetch: clipFetch({ status: 503 }).fetch });
  const none = await neither.dispatch({ type: "saveMine", videoId: "abcdef1234", cue: CUE, frame: "data:text/html;base64,PGI+" });
  assert.equal(none.ok, false);
  assert.match(none.error, /^Nothing saved: no picture .*no audio \(the server answered HTTP 503\)/);
  assert.equal(neither.downloads.length, 0);
  // A video id or a cue it cannot put in a file name is never asked for.
  const strict = clipFetch({ mime: "audio/mpeg", body: "x" });
  const bg = loadBackground({ fetch: strict.fetch });
  assert.equal((await bg.dispatch({ type: "saveMine", videoId: "../../etc", cue: CUE, frame: FRAME })).ok, false);
  assert.equal((await bg.dispatch({ type: "saveMine", videoId: "abcdef1234", cue: { start: 5, end: 2 }, frame: FRAME })).ok, false);
  assert.deepEqual(strict.calls, []);
  assert.equal(bg.downloads.length, 0);
  // A browser that refuses the download says so, file by file.
  const refused = loadBackground({ fetch: clipFetch({ mime: "audio/mpeg", body: "x" }).fetch, download: async () => { throw new Error("Download canceled"); } });
  assert.deepEqual(plain(await refused.dispatch({ type: "saveMine", videoId: "abcdef1234", cue: CUE, frame: FRAME })),
    { ok: false, error: "Nothing saved: no picture (Download canceled); no audio (Download canceled)" });
  // A frame that is no base64 is no picture, never a rejection.
  const garbled = await loadBackground({ fetch: clipFetch({ mime: "audio/mpeg", body: "x" }).fetch }).dispatch({ type: "saveMine", videoId: "abcdef1234", cue: CUE, frame: "data:image/jpeg;base64,%%%" });
  assert.match(garbled.message, /saved the audio .*\(no picture/);
});


// ------------------------------------------------------------------ which server answers

const TOKEN = `jct_${"a".repeat(64)}`;
const GRANT = `g_${"c".repeat(32)}`;
const ALL_SCOPES = ["transcribe", "media", "anki.read", "anki.write", "models"];

function authorized(core, settings) {
  core.addGrant(GRANT, TOKEN);
  return makeMemoryStorage({
    juracoreAccess: { state: "approved", token: TOKEN, scopes: ALL_SCOPES, grant: { id: GRANT, kind: "always" } },
    ...(settings ? { settings } : {}),
  });
}

const SYNC = (patch) => ({ type: "syncTab", body: { video_id: "abcdef1234", playhead: 12.5, paused: false, cursor: null, model: "", anki: ANKI, ...patch } });
const ANKI = { auto: true, fields: { word: "Word", sentence: "", sentence_audio: "SentenceAudio", picture: "Picture" }, audio: { format: "wav", pad_ms: 200 } };
const MINE = (patch = {}) => ({ type: "mine", videoId: "abcdef1234",
  body: { operation_id: "0123456789abcdef0123456789abcdef", kind: "attach", selection: { item: "0", session: "a1b2c3d4e5f6", range: [0, 3], text: "これはテスト字幕です" },
    attach: { newest: true, fields: ANKI.fields }, ...patch } });

// Each of the four: JuraCore alone, the old server alone, both (JuraCore wins), neither.
test("the backend is JuraCore when it answers, else the old server, else none", async () => {
  const cases = [
    ["juracore only", true, false, "juracore"],
    ["old server only", false, true, "legacy"],
    ["both", true, true, "juracore"],
    ["neither", false, false, "none"],
  ];
  for (const [name, coreUp, legacyUp, kind] of cases) {
    const core = fakeCore({ online: coreUp });
    const legacy = fakeLegacy({ online: legacyUp });
    const bg = loadBackground({ fetch: bothServers(legacy, core), storage: authorized(core) });
    assert.equal(await bg.sandbox.chooseBackend(true), kind, name);
    const res = plain(await bg.dispatch(SYNC(), 1));
    if (kind === "juracore") {
      assert.equal(res.ok, true, name);
      assert.equal(legacy.of("/sync").length, 0, `${name}: the old server is not synced`);
      assert.match(res.data.views.subs.cursor, /^c_/);
    } else if (kind === "legacy") {
      assert.equal(res.ok, true, name);
      assert.equal(res.legacy, true);
      assert.equal(core.of(/^\/v1\/sessions/).length, 0, `${name}: no JuraCore session`);
    } else {
      assert.equal(res.ok, false);
      assert.equal(res.offline, true);
    }
    // JuraCore is asked first every time; the old server only when JuraCore is silent.
    assert.ok(core.of("/v1/info").length >= 1, name);
    if (coreUp) assert.equal(legacy.of("/health").length, 0, `${name}: JuraCore answered, the old server is never asked`);
  }
});

test("something else on JuraCore's port, or on the old server's, is neither", async () => {
  const notJson = async () => ({ ok: true, status: 200, headers: { get: () => "text/html" }, text: async () => "<html>" });
  const bg = loadBackground({ fetch: notJson });
  assert.equal(await bg.sandbox.chooseBackend(true), "none");
  // A /health that is not the Shisu-ko server's (no version, no model) is not it either.
  const legacy = fakeLegacy({ health: { ok: true } });
  const other = loadBackground({ fetch: bothServers(legacy, null) });
  assert.equal(await other.sandbox.chooseBackend(true), "none");
});

test("a verdict holds for a few seconds, none at all is asked again at once, and JuraCore takes over when it starts", async () => {
  const core = fakeCore({ online: false });
  const legacy = fakeLegacy();
  const bg = loadBackground({ fetch: bothServers(legacy, core), storage: authorized(core) });
  assert.equal(await bg.sandbox.chooseBackend(), "legacy");
  core.online = true;
  assert.equal(await bg.sandbox.chooseBackend(), "legacy", "within the verdict's time");
  bg.setNow(Date.now() + bg.sandbox.BACKEND_TTL_MS + 1);
  assert.equal(await bg.sandbox.chooseBackend(), "juracore");
  // Nothing answering is never kept.
  const none = loadBackground({ fetch: bothServers(fakeLegacy({ online: false }), fakeCore({ online: false })) });
  assert.equal(await none.sandbox.chooseBackend(), "none");
  const before = none.sandbox;
  assert.equal(await before.chooseBackend(), "none");
});

test("the old server's address is this computer only, whatever the setting says", () => {
  const { sandbox } = loadBackground();
  assert.equal(sandbox.DEFAULT_SETTINGS.serverUrl, "http://127.0.0.1:8790");
  assert.equal(sandbox.legacyBase({ serverUrl: "http://localhost:18790/" }), "http://localhost:18790");
  for (const url of ["https://example.com", "http://192.168.1.2:8790", "https://www.youtube.com", "", undefined]) {
    assert.equal(sandbox.legacyBase({ serverUrl: url }), "http://127.0.0.1:8790", String(url));
  }
});

// ------------------------------------------------------------------ the sync, translated

test("the old /sync answers in JuraCore's shape: a full list first, then what is new since the cursor", async () => {
  const legacy = fakeLegacy();
  const bg = loadBackground({ fetch: bothServers(legacy, null) });
  const first = plain(await bg.dispatch(SYNC(), 1));
  assert.equal(first.ok, true);
  assert.equal(first.opened, true);
  const req = legacy.of("/sync")[0].body;
  // 0.27.2's body: the playhead as `t`, `since` 0, the Anki settings in their old keys, the log asked where it stands.
  assert.deepEqual(req, { video_id: "abcdef1234", t: 12.5, paused: false, since: 0, model: "",
    anki: { auto: true, picture: "Picture", audio: "SentenceAudio", sentence: "", word: "Word", pad_ms: 200, format: "wav" }, mined_since: null });
  const data = first.data;
  assert.equal(data.session, "a1b2c3d4e5f6");
  assert.deepEqual(data.status, { state: "ready", done: true, working: false, error: null });
  assert.deepEqual(data.views.subs, { cursor: "shisuko:a1b2c3d4e5f6:1", full: true, remove: [], add: [{ id: "0", start: 0, end: 3, text: "これはテスト字幕です" }] });
  assert.deepEqual(data.coverage, [{ span: [0, 30] }]);
  assert.deepEqual(data.source, { live: false, duration: 600 });
  assert.deepEqual(data.language, { paused: false, heard: null });
  // The next sync carries the cursor: only the new cue comes, and nothing is full.
  legacy.cues.push({ id: 1, start: 3.5, end: 6, text: "二行目", seg: 1 });
  const second = plain(await bg.dispatch(SYNC({ cursor: data.views.subs.cursor, anki: { ...ANKI, context: true } }), 1));
  assert.equal(legacy.of("/sync")[1].body.anki.context, true);
  assert.equal(legacy.of("/sync")[1].body.since, 1);
  assert.equal(legacy.of("/sync")[1].body.mined_since, 0, "the log's cursor from the first answer");
  assert.deepEqual(second.data.views.subs, { cursor: "shisuko:a1b2c3d4e5f6:2", full: false, remove: [], add: [{ id: "1", start: 3.5, end: 6, text: "二行目" }] });
  assert.equal(second.opened, false);
});

test("a new session on the old server drops the cues, and the next sync asks from the start", async () => {
  const legacy = fakeLegacy();
  const bg = loadBackground({ fetch: bothServers(legacy, null) });
  const first = plain(await bg.dispatch(SYNC(), 1));
  legacy.session = "ffffffffffff"; // a restart, or a model switch
  const after = plain(await bg.dispatch(SYNC({ cursor: first.data.views.subs.cursor }), 1));
  assert.deepEqual(after.data.views.subs, { cursor: "shisuko:ffffffffffff:0", full: true, remove: [], add: [] });
  const again = plain(await bg.dispatch(SYNC({ cursor: after.data.views.subs.cursor }), 1));
  assert.equal(legacy.of("/sync")[2].body.since, 0);
  assert.equal(again.data.views.subs.full, false);
  assert.equal(again.data.views.subs.add.length, 1);
  // A cursor JuraCore gave, from before JuraCore stopped, is no cursor here.
  const fromCore = plain(await bg.dispatch(SYNC({ cursor: "c_0123" }), 1));
  assert.equal(fromCore.data.views.subs.full, true);
  assert.equal(fromCore.data.views.subs.add.length, 1);
});

test("the old server's states, errors, language pause and model words reach the tab", async () => {
  const legacy = fakeLegacy({ status: "downloading", cues: [] });
  const bg = loadBackground({ fetch: bothServers(legacy, null) });
  let res = plain(await bg.dispatch(SYNC({ model: "small" }), 1));
  assert.deepEqual(res.data.status, { state: "downloading", done: false, working: true, error: null });
  Object.assign(legacy, { status: "error", error: "HTTP Error 403", modelLoading: "small" });
  res = plain(await bg.dispatch(SYNC({ model: "small" }), 1));
  assert.deepEqual(res.data.status, { state: "error", done: false, working: false, error: { message: "HTTP Error 403" } });
  assert.deepEqual(res.data.notices, [{ requested: "small", actual: "small", message: "Loading model small… (a first use downloads it)" }]);
  Object.assign(legacy, { status: "ready", error: null, modelLoading: null, modelError: "Not a model name", languagePaused: true, heard: "en" });
  res = plain(await bg.dispatch(SYNC({ model: "x" }), 1));
  assert.deepEqual(res.data.notices, [{ requested: "x", actual: null, message: "Not a model name" }]);
  assert.deepEqual(res.data.language, { paused: true, heard: "en" });
  // A refused body is the server's words, not offline; the server gone is offline, for this system.
  legacy.online = false;
  res = plain(await bg.dispatch(SYNC(), 1));
  assert.equal(res.offline, true);
  assert.match(res.offlineText, /JuraCore is not running/);
});

test("the old server's automatic attaches become toasts; the viewer's own mine is not one of them", async () => {
  const legacy = fakeLegacy();
  const bg = loadBackground({ fetch: bothServers(legacy, null) });
  await bg.dispatch(SYNC(), 1);
  legacy.record({ nonce: null, ok: true, status: "attached", message: "Added Picture + SentenceAudio to 字幕", note: 3 });
  legacy.record({ nonce: null, ok: false, status: "error", message: "Anki said no", note: 4 });
  legacy.record({ nonce: "someone", ok: true, status: "attached", message: "mine", note: 5 });
  const res = plain(await bg.dispatch(SYNC(), 1));
  assert.deepEqual(res.toasts, [{ text: "Added Picture + SentenceAudio to 字幕", kind: "ok" }]);
  assert.deepEqual(plain(await bg.dispatch(SYNC(), 1)).toasts, [], "each once");
});

test("the word colours' rows come with the old server's syncs, as in 0.27.2", async () => {
  const legacy = fakeLegacy();
  const storage = makeMemoryStorage({ settings: { cardStatus: true, cardStatusDeck: "Mining", ankiWordField: "Word" } });
  const bg = loadBackground({ fetch: bothServers(legacy, null), storage });
  await bg.dispatch(SYNC(), 1);
  assert.deepEqual(legacy.of("/sync")[0].body.deck, { name: "Mining", word: "Word", pitch: "", since: null });
  const status = plain(await bg.dispatch({ type: "cardStatus" }, 1));
  assert.equal(status.ok, true);
  assert.deepEqual(status.entries, [["字幕", "learned", null], ["じまく", "learned", null]]);
  await bg.dispatch(SYNC(), 1);
  assert.equal(legacy.of("/sync")[1].body.deck.since, "t1");
  assert.deepEqual(plain(await bg.dispatch({ type: "deckStatus" })), { ok: true, reason: "ok", deck: "Mining", automatic: true, error: null });
  // No deck rows asked of JuraCore meanwhile: the rows are the old server's.
  assert.equal(legacy.calls.some((c) => c.path.startsWith("/v1/")), false);
  // Mining off on the server: unavailable, with its words.
  legacy.deck = { token: "off", status: "off", error: "Word colours are off on the server" };
  await bg.dispatch(SYNC(), 1);
  const off = plain(await bg.dispatch({ type: "cardStatus" }, 1));
  assert.deepEqual(off, { ok: false, reason: "unavailable", error: "Word colours are off on the server" });
});

// ------------------------------------------------------------------ the viewer's own mine

test("a mine on the old server is /sync's mine, asked until its nonce is in the log, and answered as JuraCore's operation", async () => {
  const legacy = fakeLegacy({ mineOutcome: () => null });
  const bg = loadBackground({ fetch: bothServers(legacy, null) });
  await bg.dispatch(SYNC(), 1);
  let res = plain(await bg.dispatch(MINE(), 1));
  assert.deepEqual(res, { ok: true, status: 202, data: { state: "pending" } });
  const sent = legacy.of("/sync").at(-1).body;
  assert.deepEqual(sent.mine, { cue_id: 0, nonce: "0123456789abcdef0123456789abcdef", session: "a1b2c3d4e5f6" });
  // The playhead and settings of the last sync go with it: the mine moves nothing on the server.
  assert.equal(sent.t, 12.5);
  assert.equal(sent.anki.audio, "SentenceAudio");
  legacy.record({ nonce: "0123456789abcdef0123456789abcdef", ok: true, status: "attached", message: "Added Picture + SentenceAudio to the newest card", note: 7 });
  res = plain(await bg.dispatch(MINE(), 1));
  assert.deepEqual(res, { ok: true, status: 200, data: { state: "done", outcome: "attached", message: "Added Picture + SentenceAudio to the newest card" } });
  assert.equal(legacy.mines.length, 1, "the server took one mine for the nonce");
});

test("the old server's mine outcomes map onto JuraCore's: no Anki saves to Downloads, a changed line is stale", async () => {
  const outcomes = [
    ["unreachable", (r) => assert.deepEqual(r.data.error.code, "anki_unavailable")],
    ["off", (r) => assert.deepEqual(r.data.error.code, "anki_unavailable")],
    ["no_cue", (r) => assert.deepEqual([r.ok, r.code], [false, "stale_item"])],
    ["error", (r) => assert.deepEqual([r.data.state, r.data.error.message], ["failed", "it broke"])],
    ["filled", (r) => assert.deepEqual([r.data.state, r.data.outcome], ["done", "nothing_to_fill"])],
    ["no_note", (r) => assert.deepEqual([r.data.state, r.data.warn, r.data.message], ["done", true, "it broke"])],
  ];
  for (const [status, check] of outcomes) {
    const legacy = fakeLegacy({ mineOutcome: (mine) => ({ nonce: mine.nonce, ok: false, status, message: "it broke", note: null }) });
    const bg = loadBackground({ fetch: bothServers(legacy, null) });
    await bg.dispatch(SYNC(), 1);
    assert.equal(plain(await bg.dispatch(MINE(), 1)).status, 202, status);
    check(plain(await bg.dispatch(MINE(), 1)));
  }
});

test("a saved card template on the old server fills the newest card, and a line without a cue id is never sent", async () => {
  const legacy = fakeLegacy();
  const bg = loadBackground({ fetch: bothServers(legacy, null) });
  await bg.dispatch(SYNC(), 1);
  const create = plain(await bg.dispatch(MINE({ kind: "create", create: { template: "default" }, attach: undefined }), 1));
  assert.equal(create.ok, true);
  assert.deepEqual(legacy.mines.map((m) => m.cue_id), [0], "sent as the old server's one mine");
  const odd = plain(await bg.dispatch(MINE({ operation_id: "fedcba9876543210fedcba9876543210", selection: { item: "res:12", range: [0, 3], text: "x" } }), 1));
  assert.equal(odd.code, "stale_item");
  assert.equal(legacy.mines.length, 1);
});

// ------------------------------------------------------------------ the nag

test("on Linux with the old server, one notification per extension version says Shisu-ko moved; its click opens the steps", async () => {
  const legacy = fakeLegacy();
  const storage = makeMemoryStorage();
  const bg = loadBackground({ fetch: bothServers(legacy, null), storage, os: "linux", extensionVersion: "0.29.0" });
  await bg.dispatch(SYNC(), 1);
  bg.setNow(Date.now() + 60000);
  await bg.dispatch(SYNC(), 1);
  const nags = () => bg.notifications.filter((n) => n.id === "shisuko-juracore" && !n.cleared);
  assert.equal(nags().length, 1);
  assert.equal(nags()[0].title, "Shisu-ko now runs on JuraCore");
  // A restarted background in the same version: nothing more.
  const restarted = loadBackground({ fetch: bothServers(legacy, null), storage, os: "linux", extensionVersion: "0.29.0" });
  await restarted.dispatch(SYNC(), 1);
  assert.equal(restarted.notifications.length, 0);
  // The next version says it once more.
  const next = loadBackground({ fetch: bothServers(legacy, null), storage, os: "linux", extensionVersion: "0.30.0" });
  await next.dispatch(SYNC(), 1);
  assert.equal(next.notifications.filter((n) => n.id === "shisuko-juracore").length, 1);
  await bg.clickNotification("shisuko-juracore");
  assert.deepEqual(bg.opened, [bg.sandbox.MIGRATION_URL]);
  assert.match(bg.sandbox.MIGRATION_URL, /^https:\/\/github\.com\/Multysquid\/shisu-ko\/blob\/v0\.31\.0\/docs\/juracore\.md$/);
});

test("no migration prompt on unsupported systems, with JuraCore answering, or with nothing answering", async () => {
  for (const [os, arch] of [["win", "arm64"], ["win", "x86-32"], ["linux", "arm"], ["mac", "x86-64"]]) {
    const bg = loadBackground({ fetch: bothServers(fakeLegacy(), null), os, arch });
    await bg.dispatch(SYNC(), 1);
    const status = plain(await bg.dispatch({ type: "coreStatus", fresh: true }));
    assert.equal(status.backend, "legacy", os);
    assert.equal(status.nag, false, os);
    assert.equal(bg.notifications.length, 0, os);
  }
  const core = fakeCore();
  const both = loadBackground({ fetch: bothServers(fakeLegacy(), core), storage: authorized(core), os: "linux" });
  await both.dispatch(SYNC(), 1);
  assert.equal(both.notifications.filter((n) => n.id === "shisuko-juracore").length, 0);
  const none = loadBackground({ fetch: bothServers(fakeLegacy({ online: false }), null), os: "linux" });
  await none.dispatch(SYNC(), 1);
  assert.equal(none.notifications.length, 0);
});

test("Windows x64 and Linux x64 keep the old server working and offer the migration", async () => {
  for (const os of ["win", "linux"]) {
    const bg = loadBackground({ fetch: bothServers(fakeLegacy(), null), os, arch: "x86-64" });
    const status = plain(await bg.dispatch({ type: "coreStatus", fresh: true }));
    assert.equal(status.reachable, true);
    assert.equal(status.backend, "legacy");
    assert.equal(status.nag, true);
    assert.equal(status.health.version, "0.27.2");
    assert.equal(bg.notifications.filter((n) => n.id === "shisuko-juracore").length, 1);
  }
});

test("with neither server answering, the popup and overlay point to the platform's setup", async () => {
  for (const [os, arch, supported, line] of [
    ["linux", "x86-64", true, /JuraCore is not running/],
    ["win", "x86-64", true, /JuraCore is not running/],
    ["win", undefined, true, /JuraCore is not running/],
    ["win", "arm64", false, /server\/run\.cmd/],
    ["linux", "arm", false, /server\/run\.sh/],
    ["mac", "x86-64", false, /server\/run\.sh/],
    [undefined, undefined, null, /JuraCore is not running/],
  ]) {
    const bg = loadBackground({ fetch: bothServers(fakeLegacy({ online: false }), null), os, arch });
    const none = plain(await bg.dispatch({ type: "coreStatus", fresh: true }));
    assert.deepEqual([none.reachable, none.backend, none.coreSupported], [false, "none", supported], os);
    assert.match(none.error, line, os);
    assert.match(plain(await bg.dispatch(SYNC(), 1)).offlineText, line, os);
  }
});

test("the model list on the old server is 0.27.2's suggestions, its downloads, and what /health says of each", async () => {
  const legacy = fakeLegacy();
  legacy.health = { ...legacy.health, model_loading: "small", model_error: { model: "medium", error: "out of memory" } };
  const bg = loadBackground({ fetch: bothServers(legacy, null) });
  const res = plain(await bg.dispatch({ type: "models" }));
  assert.equal(res.ok, true);
  assert.equal(res.default, "large-v3");
  const of = (name) => res.models.find((m) => m.name === name);
  assert.equal(of("large-v3").state, "loaded");
  assert.equal(of("small").state, "loading");
  assert.deepEqual([of("medium").state, of("medium").error], ["failed", "out of memory"]);
  assert.ok(of("kitsune-0.6b"));
});

test("the update badge is the old server's alone: it goes when JuraCore takes over", async () => {
  const core = fakeCore({ online: false });
  const health = healthOf("0.8.0", true);
  const legacyFetch = updateFetch({ health }).fetch;
  const fetch = async (url, init) => (String(url).includes("/v1/") ? core.fetch(url, init) : legacyFetch(url, init));
  const bg = loadBackground({ storage: authorized(core), fetch, extensionVersion: "0.9.0" });
  assert.equal(await bg.sandbox.chooseBackend(true), "legacy");
  assert.deepEqual(plain(bg.badge.at(-1)), ["text", "1"]);
  core.online = true;
  assert.equal(await bg.sandbox.chooseBackend(true), "juracore");
  assert.deepEqual(plain(bg.badge.at(-1)), ["text", ""]);
});

test("a backend choice made for the old JuraCore address never answers for the new one", async () => {
  // The popup's race (browser smoke, 1 run in 30): a choice under way when the viewer saves a new
  // coreUrl ends after the fresh check at the new address. Its "legacy" verdict was judged at the
  // old address, and the next status must not repeat it: the move banner would come back, the
  // popup below it would jump down, and a click meant for a checkbox would open the move page.
  const OLD = "http://127.0.0.1:1";
  const NEW = "http://127.0.0.1:9000";
  const legacy = fakeLegacy();
  const core = fakeCore();
  let release = null;
  const held = [];
  const fetch = async (url, init) => {
    const address = String(url);
    if (address.startsWith(legacy.base)) return legacy.fetch(url, init);
    if (address.startsWith(NEW)) return core.fetch(url, init);
    // The old address refuses, at once or when the test lets a held request go.
    if (release) await new Promise((resolve) => held.push(resolve));
    throw new TypeError("NetworkError when attempting to fetch resource.");
  };
  const bg = loadBackground({ fetch, storage: authorized(core, { coreUrl: OLD, serverUrl: legacy.base }), os: "linux" });
  assert.equal(plain(await bg.dispatch({ type: "coreStatus", fresh: true })).backend, "legacy");
  release = true;
  const stale = bg.dispatch({ type: "coreStatus", fresh: true });
  await settle();
  assert.equal(held.length, 1, "the old address's /v1/info is under way");
  await bg.dispatch({ type: "saveSettings", settings: { coreUrl: NEW } });
  const fresh = plain(await bg.dispatch({ type: "coreStatus", fresh: true }));
  assert.equal(fresh.backend, undefined);
  assert.equal(fresh.reachable, true, "JuraCore answers at the new address");
  release = false;
  held.shift()();
  await stale;
  const next = plain(await bg.dispatch({ type: "coreStatus" }));
  assert.notEqual(next.backend, "legacy", "the old address's verdict outlived the setting");
  assert.equal(next.reachable, true);
  assert.equal(next.access.state, "approved");
});

test("JuraCore's /v1/info, cached, speaks for its own address only", async () => {
  const A = "http://127.0.0.1:9000";
  const B = "http://127.0.0.1:9001";
  const first = fakeCore();
  const second = fakeCore();
  second.info = { ...second.info, version: "0.2.0" };
  second.addGrant(GRANT, TOKEN);
  const fetch = async (url, init) => (String(url).startsWith(B) ? second : first).fetch(url, init);
  const bg = loadBackground({ fetch, storage: authorized(first, { coreUrl: A }), os: "linux" });
  assert.equal(plain(await bg.dispatch({ type: "coreStatus", fresh: true })).info.version, "0.1.0");
  await bg.dispatch({ type: "saveSettings", settings: { coreUrl: B } });
  const next = plain(await bg.dispatch({ type: "coreStatus" }));
  assert.equal(next.info.version, "0.2.0", "the old address's /v1/info answered for the new one");
});
