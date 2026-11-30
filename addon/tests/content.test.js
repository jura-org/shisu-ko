"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { loadContent } = require("./_loadContent");
const fs = require("node:fs");
const path = require("node:path");

const ADDON = path.join(__dirname, "..");
// A numeric constant as the source declares it, for the cadences two files have to keep in step.
function constant(file, name) {
  const source = fs.readFileSync(path.join(ADDON, file), "utf8");
  const m = source.match(new RegExp(`^\\s*const ${name} = (\\d+);`, "m"));
  if (!m) throw new Error(`${file} no longer declares ${name} as a number`);
  return Number(m[1]);
}

// Arrays built inside the vm sandbox belong to another realm, so deepEqual rejects them on
// prototype identity alone; a JSON round trip compares them in this one.
const plain = (value) => JSON.parse(JSON.stringify(value));

const NOW = 1_000_000;

// The result every test cue belongs to, as JuraCore names a result.
const R = "src_0123456789abcdef0123456789abcdef.0123456789abcdef";
// A cue item's id as a cues view composes it: the 16 hex of its result's id, a colon, the cue's id
// there. The extension never parses it.
const itemId = (n, result = R) => `${result.slice(-16)}:${n}`;
// Cues as a view's `add` carries them: a bare literal gets the test result, and a numeric id
// becomes that cue's item id.
const withResult = (list) => list.map((c) => {
  if (!c || typeof c !== "object") return c;
  const result = "result" in c ? c.result : R;
  return { ...c, result, ...(typeof c.id === "number" ? { id: itemId(c.id, result) } : {}) };
});
function merge(api, list, cursor = "c_1") {
  api.mergeCues(withResult(list), cursor);
}
// The cue number an item id of the test results ends in: what the tests call a cue's `rid`.
const ridOf = (cue) => (cue ? Number(cue.key.slice(cue.key.indexOf(":") + 1)) : null);
// The cue whose item id is cue `rid` of `result`, or null; the page's own ids are its business.
function byRid(api, rid, result = R) {
  return api.state.cues.find((c) => c.key === itemId(rid, result)) || null;
}
// The transcript line of that cue.
function lineOf(api, rid) {
  const cue = byRid(api, rid);
  return cue ? api.state.lineById.get(cue.id) : undefined;
}

// A paused viewer on a video the server has fully transcribed around the playhead.
function idle(patch) {
  return Object.assign(
    { paused: true, sentPaused: true, t: 100, status: "ready", covered: [[0, 1200]], duration: 1200, lastSyncAt: NOW - 1000 },
    patch
  );
}

// ------------------------------------------------------------------ shouldSync

test("shouldSync keeps the one second cadence while the video plays", () => {
  const { api } = loadContent();
  assert.equal(api.shouldSync(idle({ paused: false }), NOW), true);
});

test("shouldSync skips the request when a paused video needs nothing", () => {
  const { api } = loadContent();
  assert.equal(api.shouldSync(idle(), NOW), false);
});

test("shouldSync asks every tick while nothing is covered at the playhead", () => {
  const { api } = loadContent();
  // The viewer paused on a line the server has not reached: they are waiting for it.
  assert.equal(api.shouldSync(idle({ t: 900, covered: [[0, 200]] }), NOW), true);
  assert.equal(api.shouldSync(idle({ covered: [] }), NOW), true);
});

test("shouldSync leaves a paused tab on the heartbeat once the playhead is covered", () => {
  const { api } = loadContent();
  // However far short of the end the server stopped: its lookahead is its own business.
  assert.equal(api.shouldSync(idle({ covered: [[0, 200]] }), NOW), false);
  assert.equal(api.shouldSync(idle({ covered: [[0, 101]] }), NOW), false);
  assert.equal(api.shouldSync(idle({ covered: [[0, 200]], duration: 0 }), NOW), false);
  // The heartbeat still goes out.
  assert.equal(api.shouldSync(idle({ covered: [[0, 200]], lastSyncAt: NOW - 5000 }), NOW), true);
});

test("shouldSync tells the server at once that the video paused", () => {
  const { api } = loadContent();
  // The hover pause is when Yomitan makes the card: the server looks at Anki every second from then on.
  assert.equal(api.shouldSync(idle({ sentPaused: false }), NOW), true);
  assert.equal(api.shouldSync(idle({ sentPaused: null }), NOW), true);
  assert.equal(api.shouldSync(idle({ sentPaused: true }), NOW), false);
  assert.equal(api.shouldSync(idle({ sentPaused: true, standby: true, status: "pending" }), NOW), false);
});

test("shouldSync keeps asking while the server is not ready", () => {
  const { api } = loadContent();
  for (const status of ["connecting", "pending", "downloading", "decoding", "error", "offline"]) {
    assert.equal(api.shouldSync(idle({ status }), NOW), true, status);
  }
});

test("shouldSync still beats every five seconds while paused", () => {
  const { api } = loadContent();
  assert.equal(api.shouldSync(idle({ lastSyncAt: NOW - 4999 }), NOW), false);
  assert.equal(api.shouldSync(idle({ lastSyncAt: NOW - 5000 }), NOW), true);
  assert.equal(api.shouldSync(idle({ lastSyncAt: 0 }), NOW), true);
});

test("shouldSync leaves a paused tab on the heartbeat once the covered range reaches the video's end", () => {
  const { api } = loadContent();
  assert.equal(api.shouldSync(idle({ t: 30, duration: 60, covered: [[0, 60]] }), NOW), false);
  assert.equal(api.shouldSync(idle({ t: 60, duration: 60, covered: [[0, 60]] }), NOW), false);
});

// ------------------------------------------------------------------ coveredEnd

test("coveredEnd returns the end of the range holding the playhead, else null", () => {
  const { api } = loadContent();
  assert.equal(api.coveredEnd([[0, 40], [60, 90]], 20), 40);
  assert.equal(api.coveredEnd([[0, 40], [60, 90]], 70), 90);
  assert.equal(api.coveredEnd([[0, 40], [60, 90]], 50), null);
  assert.equal(api.coveredEnd(null, 10), null);
});

// ------------------------------------------------------------------ cue bookkeeping

test("mergeCues indexes cues by id, ignores repeats and keeps them in order", () => {
  const { api } = loadContent();
  merge(api, [
    { id: 0, start: 0, end: 1, text: "いち" },
    { id: 1, start: 1, end: 2, text: "に" },
  ]);
  merge(api, [
    { id: 1, start: 1, end: 2, text: "に" }, // already known
    { id: 2, start: 2, end: 3, text: "さん" },
  ]);
  assert.deepEqual(plain(api.state.cues.map(ridOf)), [0, 1, 2]);
  assert.equal(byRid(api, 2).text, "さん");
  assert.equal(byRid(api, 0).text, "いち"); // id 0 is a real cue, not "no cue"
  assert.equal(byRid(api, 99), null);
});

test("mergeCues sorts a cue that arrives out of order", () => {
  const { api } = loadContent();
  merge(api, [{ id: 0, start: 10, end: 11, text: "あと" }]);
  merge(api, [{ id: 1, start: 2, end: 3, text: "さき" }]);
  assert.deepEqual(plain(api.state.cues.map((c) => c.start)), [2, 10]);
});

test("mergeCues drops a cue whose times are not finite, or run backwards", () => {
  const { api } = loadContent();
  // JSON.parse turns 1e999 into Infinity; only a broken or hostile server sends it.
  merge(api, JSON.parse('[{"id":0,"start":0,"end":1e999,"text":"ends never"},{"id":1,"start":1e999,"end":1e999,"text":"seeks nowhere"},{"id":2,"start":-1e999,"end":2,"text":"before time"},{"id":3,"start":5,"end":4,"text":"backwards"},{"id":4,"start":5,"end":6,"text":"fine"},{"id":5,"start":7,"end":7,"text":"empty span"}]'));
  assert.deepEqual(plain(api.state.cues.map(ridOf)), [4, 5]);
  assert.equal(api.findActiveCue(1e6), null);
  assert.equal(api.jumpTarget(api.state.cues, 6, 1), 6.85);
});

test("findActiveCue picks the cue at the playhead and lingers past the last one", () => {
  const { api } = loadContent();
  merge(api, [
    { id: 0, start: 0, end: 2, text: "いち" },
    { id: 1, start: 5, end: 7, text: "に" },
  ]);
  assert.equal(ridOf(api.findActiveCue(1)), 0);
  assert.equal(ridOf(api.findActiveCue(6)), 1);
  assert.equal(api.findActiveCue(4), null); // the blank between them is long enough to be a blank
  assert.equal(ridOf(api.findActiveCue(7.2)), 1); // lingerSeconds keeps the last cue up for a moment
  assert.equal(api.findActiveCue(9), null);
});

// ------------------------------------------------------------------ jumpTarget

// Three lines with a gap between the second and the third.
const JUMP_CUES = [
  { id: 0, start: 0, end: 2, text: "いち" },
  { id: 1, start: 5, end: 7, text: "に" },
  { id: 2, start: 20, end: 22, text: "さん" },
];

test("jumpTarget steps back a line however far into the current one the viewer is", () => {
  const { api } = loadContent();
  // Left used to replay the current line past a second in. A line runs three to six seconds, so
  // that was nearly always, and Left restarted what was already playing instead of going back.
  assert.equal(api.jumpTarget(JUMP_CUES, 5.5, -1), 0); // 0.5 s into cue 1
  assert.equal(api.jumpTarget(JUMP_CUES, 6, -1), 0); // 1.0 s in
  assert.equal(api.jumpTarget(JUMP_CUES, 6.5, -1), 0); // 1.5 s in: still the line before, not a replay
  assert.equal(api.jumpTarget(JUMP_CUES, 20.5, -1), 4.85); // 5 - the 0.15 s lead-in
});

test("jumpTarget in the gap after a line steps back to that line, the last thing heard", () => {
  const { api } = loadContent();
  assert.equal(api.jumpTarget(JUMP_CUES, 9, -1), 4.85); // cue 1 ended at 7: back to its own start
  assert.equal(api.jumpTarget(JUMP_CUES, 3, -1), 0); // cue 0 ended at 2
});

test("the lead-in eats silence only, never the tail of the line before", () => {
  const { api } = loadContent();
  // What the server actually emits: normalise_gaps closes every gap under 0.5 s to 0.1 s, which
  // is shorter than the 0.15 s lead-in. Seeking to start - 0.15 landed inside the previous line,
  // so the viewer saw its last frames and was swept straight back into the line they left.
  const tight = [
    { id: 0, start: 65.08, end: 71.0, text: "a" },
    { id: 1, start: 71.1, end: 74.1, text: "b" },
    { id: 2, start: 74.76, end: 79.1, text: "c" },
  ];
  assert.equal(api.jumpTarget(tight, 76, -1), 71.1); // the line before, landed on exactly: 70.95 is cue 0
  assert.equal(api.jumpTarget(tight, 73, 1), 74.61); // 0.66 s of silence ahead: the lead-in fits
  // 65.08 - 0.15 in binary floating point; cue 0 has no neighbour behind it to clamp against.
  assert.ok(Math.abs(api.jumpTarget(tight, 73, -1) - 64.93) < 1e-9);
});

test("jumpTarget lands on the start of the video before the first line", () => {
  const { api } = loadContent();
  assert.equal(api.jumpTarget(JUMP_CUES, 0.5, -1), 0); // inside the first cue, less than a second
  assert.equal(api.jumpTarget(JUMP_CUES, 1.5, -1), 0); // replaying cue 0 clamps to 0 as well
  assert.equal(api.jumpTarget(JUMP_CUES, -1, -1), 0); // before every cue
});

test("jumpTarget moves to the next line, or reports none ahead", () => {
  const { api } = loadContent();
  assert.equal(api.jumpTarget(JUMP_CUES, 0, 1), 4.85);
  assert.equal(api.jumpTarget(JUMP_CUES, 6, 1), 19.85);
  assert.equal(api.jumpTarget(JUMP_CUES, 10, 1), 19.85); // in the gap: the next line still counts
  assert.equal(api.jumpTarget(JUMP_CUES, 20, 1), null); // on the last line, nothing ahead
  assert.equal(api.jumpTarget(JUMP_CUES, 60, 1), null);
});

test("jumpTarget with no cues leaves both keys to YouTube", () => {
  const { api } = loadContent();
  // The server offline, or the first window still out: Left used to restart the video.
  assert.equal(api.jumpTarget([], 42, -1), null);
  assert.equal(api.jumpTarget([], 42, 1), null);
});

test("jumpTarget only jumps within the covered range around the playhead", () => {
  const { api } = loadContent();
  const cues = [{ id: 0, start: 600, end: 602, text: "いち" }, { id: 1, start: 640, end: 642, text: "に" }];
  // Seeked far past the last known line into an untranscribed stretch: 19 minutes back is not "previous".
  assert.equal(api.jumpTarget(cues, 1800, -1, [[590, 660]]), null);
  assert.equal(api.jumpTarget(cues, 1800, -1), 639.85); // without the ranges, as before
  assert.equal(api.jumpTarget(cues, 650, -1, [[590, 660]]), 639.85); // inside the range: the line before
  assert.equal(api.jumpTarget(cues, 640.5, -1, [[590, 660]]), 599.85);
  assert.equal(api.jumpTarget(cues, 600.2, -1, [[590, 660]]), null); // before the first line, and 0 is outside the range
  assert.equal(api.jumpTarget(cues, 600.2, -1, [[0, 660]]), 0); // but within one range the start of the video still counts
  // The range ahead is another one: the next known line is not the next line.
  assert.equal(api.jumpTarget(cues, 300, 1, [[0, 320], [590, 660]]), null);
  assert.equal(api.jumpTarget(cues, 300, 1, [[0, 660]]), 599.85);
  assert.equal(api.jumpTarget(cues, 300, 1, []), null); // nothing covered at all
});

test("jumpTarget past the covered end still replays the line just heard: the server is catching up", () => {
  const { api } = loadContent();
  // A live stream's covered end trails the playhead by the LIVE_MIN_WINDOW the server waits for and
  // the transcription; a plain video's, whenever a window takes longer to transcribe than to play.
  const cues = [{ id: 0, start: 990, end: 993, text: "いち" }, { id: 1, start: 995, end: 998, text: "に" }];
  assert.equal(api.jumpTarget(cues, 1000.3, -1, [[0, 1000]]), 994.85); // used to be null a hundredth past the end
  assert.equal(api.jumpTarget(cues, 1012, -1, [[0, 1000]]), 994.85);
  assert.equal(api.jumpTarget(cues, 1040, -1, [[0, 1000]]), 994.85); // COVERED_LAG_S: the server's own window
  assert.equal(api.jumpTarget(cues, 1040.5, -1, [[0, 1000]]), null); // further is a seek into an untranscribed stretch
  assert.equal(api.jumpTarget(cues, 1012, 1, [[0, 1000]]), null); // nothing ahead, as before
  // The playhead's range is the one whose end lies nearest behind it, unless it sits in one.
  assert.equal(api.jumpTarget(cues, 1012, -1, [[0, 900], [950, 1000]]), 994.85);
  assert.equal(api.jumpTarget(cues, 1012, -1, [[0, 1000], [1005, 1100]]), null); // its own range is the later one
  assert.equal(api.jumpTarget(cues, 1012, -1, [[0, 1000], [1020, 1100]]), 994.85); // a range ahead changes nothing
});

// ------------------------------------------------------------------ live streams

// A player element the way Firefox shows it to a content script: the page's API sits behind
// wrappedJSObject, and the video element restarts its own clock at an arbitrary point.
function livePlayer(current, isLive = true) {
  return {
    removeEventListener: () => {}, // discover() lets go of it once the test's fake page is gone
    wrappedJSObject: { getVideoData: () => ({ isLive }), getProgressState: () => ({ current }) },
  };
}

test("liveClock reads the stream clock from a live player and nothing from a video", () => {
  const { api } = loadContent();
  assert.equal(api.liveClock(livePlayer(100490.5)), 100490.5);
  assert.equal(api.liveClock(livePlayer(100490.5, false)), null);
  assert.equal(api.liveClock({ wrappedJSObject: {} }), null);
  assert.equal(api.liveClock(null), null);
  assert.equal(api.liveClock({ wrappedJSObject: { getVideoData: () => { throw new Error("gone"); }, getProgressState: () => ({}) } }), null);
});

test("playhead runs on the stream clock for a live stream and on video time otherwise", () => {
  const { api } = loadContent();
  api.state.video = { currentTime: 46810.4 };
  api.state.player = livePlayer(100490.4);
  api.updateLiveClock();
  assert.equal(api.state.live, true);
  assert.equal(api.playhead().toFixed(3), "100490.400");
  api.state.video.currentTime = 46812.4; // two seconds later, between syncs
  assert.equal(api.playhead().toFixed(3), "100492.400");
  api.seekPlayhead(100400.0);
  assert.equal(api.state.video.currentTime.toFixed(3), "46720.000"); // back on the element's clock

  api.state.player = livePlayer(0, false);
  api.updateLiveClock();
  assert.equal(api.state.live, false);
  assert.equal(api.playhead().toFixed(3), "46720.000");
});

// ------------------------------------------------------------------ master switch

// An arrow key the way onKeyDown sees it; count() says whether YouTube's own seek was stopped.
function arrowKey(key) {
  let stopped = 0;
  return { key, target: { closest: () => null }, preventDefault: () => { stopped++; }, stopImmediatePropagation: () => { stopped++; }, count: () => stopped };
}

test("the master switch also silences the arrow keys", () => {
  const { api } = loadContent();
  merge(api, [{ id: 0, start: 0, end: 2, text: "いち" }, { id: 1, start: 5, end: 7, text: "に" }]);
  api.state.videoId = "abcdef1234";
  api.state.covered = [[0, 30]];
  api.state.video = { currentTime: 0, paused: true };
  const on = arrowKey("ArrowRight");
  api.onKeyDown(on);
  assert.equal(on.count(), 2);
  assert.equal(api.state.video.currentTime.toFixed(2), "4.85");
  api.state.settings.enabled = false;
  const off = arrowKey("ArrowRight");
  api.onKeyDown(off);
  assert.equal(off.count(), 0); // YouTube keeps its own 5 s seek
});

test("Left with no cues, or off a watch page, leaves YouTube's five second seek alone", () => {
  const { api } = loadContent();
  api.state.videoId = "abcdef1234";
  api.state.video = { currentTime: 300, paused: false, play: async () => {} };
  for (const status of ["offline", "transcribing", "error"]) {
    api.state.serverStatus = status;
    const left = arrowKey("ArrowLeft");
    api.onKeyDown(left);
    assert.equal(left.count(), 0, status);
    assert.equal(api.state.video.currentTime, 300, status); // used to restart the video
  }
  // Cues far behind an untranscribed stretch: not the previous line either.
  merge(api, [{ id: 0, start: 100, end: 102, text: "いち" }]);
  api.state.covered = [[90, 130]];
  const far = arrowKey("ArrowLeft");
  api.onKeyDown(far);
  assert.equal(far.count(), 0);
  assert.equal(api.state.video.currentTime, 300);
  api.state.covered = [[90, 400]];
  const near = arrowKey("ArrowLeft");
  api.onKeyDown(near);
  assert.equal(near.count(), 2);
  assert.equal(api.state.video.currentTime.toFixed(2), "99.85");
  // The playhead a few seconds past the covered end, the normal state of a live stream and of a
  // video the transcription lags: the line just heard is still the previous line.
  api.state.video.currentTime = 300;
  api.state.covered = [[90, 288]];
  const edge = arrowKey("ArrowLeft");
  api.onKeyDown(edge);
  assert.equal(edge.count(), 2); // used to leave the key to YouTube's 5 s seek
  assert.equal(api.state.video.currentTime.toFixed(2), "99.85");
  // The home page keeps a hidden player around: no video id, no jumps.
  api.state.videoId = null;
  api.state.video.currentTime = 300;
  const home = arrowKey("ArrowLeft");
  api.onKeyDown(home);
  assert.equal(home.count(), 0);
  assert.equal(api.state.video.currentTime, 300);
});

// ------------------------------------------------------------------ model setting

test("modelForSync sends the trimmed model name and nothing for the server default", () => {
  const { api } = loadContent();
  assert.equal(api.modelForSync({ model: " kotoba-tech/kotoba-whisper-v2.0-faster " }), "kotoba-tech/kotoba-whisper-v2.0-faster");
  assert.equal(api.modelForSync({ model: "large-v3" }), "large-v3");
  assert.equal(api.modelForSync({ model: "" }), "");
  assert.equal(api.modelForSync({ model: "   " }), "");
  assert.equal(api.modelForSync({ model: 42 }), ""); // storage holds whatever was put there
  assert.equal(api.modelForSync({}), "");
  assert.equal(api.modelForSync(null), "");
});

// A v1 SyncResponse (api/openapi.yaml), every field at a quiet default: `cues` is the cue view's
// `add`, `full`, `cursor` and `remove` the rest of its diff (`remove` as cue numbers of R, or item
// ids); `status` the session's state, `error` its error, `done` and `working` the closed facts
// (by default what the state says: ready is done, an error or any other state is working);
// anything else goes on the answer.
function v1(patch = {}) {
  const { cues, full = false, cursor = 1, remove = [], status = "ready", error = null, done = status === "ready", working = status !== "ready", ...rest } = patch;
  return {
    session: `s_${"1".repeat(32)}`, status: { state: status, done, working, error }, progress: { covered: 0, total: null }, need: { around: 0 }, priority: "now",
    source: { title: null, duration: 3600, live: false },
    language: { heard: null, paused: false }, busy: false, results: { [R]: { model: "large-v3", weights: "w1", revision: 1, language: "ja" } },
    coverage: [], failed: [], speech: [], notices: [],
    views: { subs: { cursor: `c_${cursor}`, full, remove: remove.map((r) => (typeof r === "number" ? itemId(r) : r)), add: withResult(cues || []) } },
    ...rest,
  };
}

const syncsIn = (sent) => sent.filter((m) => m.type === "syncTab");

// A sync round trip against a fake answer from the background; the sandbox has no player or
// overlay, so only the request body and the state matter here. `answer` is the background's whole
// reply when it has `ok`, else the SyncResponse it carries.
async function syncWith(answer, model) {
  const loaded = loadContent();
  const { api, sandbox, sent } = loaded;
  await settled(); // the settings loaded at start, so they do not land in the middle of this sync
  sandbox.browser.runtime.sendMessage = async (msg) => {
    sent.push(msg);
    if (msg.type !== "syncTab") return { ok: true };
    return answer && "ok" in answer ? answer : { ok: true, data: answer };
  };
  api.state.videoId = "abcdef1234";
  api.state.video = { currentTime: 12, paused: true };
  api.state.settings.model = model;
  await api.sync();
  return { api, body: syncsIn(sent)[0].body };
}

test("sync asks for the model in the settings, trimmed, or for JuraCore's default", async () => {
  assert.equal((await syncWith(v1(), " large-v3-turbo ")).body.model, "large-v3-turbo");
  assert.equal((await syncWith(v1(), "")).body.model, "");
});

test("a sync body carries the video, the playhead, the cursor, the model and the registration, and nothing of the old protocol", async () => {
  const { body } = await syncWith(v1(), "");
  assert.deepEqual(Object.keys(body).sort(), ["anki", "cursor", "model", "paused", "playhead", "video_id"]);
  assert.equal(body.video_id, "abcdef1234");
  assert.equal(body.playhead, 12);
  assert.equal(body.cursor, null);
  assert.equal(body.paused, true);
});

test("sync takes the model's verdict from the background and from JuraCore's notices, and forgets it again", async () => {
  const refused = await syncWith({ ok: false, modelError: "unknown model no-such", error: "unknown model no-such" }, "no-such");
  assert.equal(refused.api.state.modelError, "unknown model no-such");
  assert.equal(refused.api.state.offline, false);
  assert.equal(refused.api.state.serverStatus, "error");
  // None of the accepted models served: an error under the model's name.
  const none = await syncWith(v1({ notices: [{ code: "capacity_conflict", requested: "large-v3", actual: null, message: "large-v3 cannot load beside the default" }] }), "large-v3");
  assert.equal(none.api.state.modelError, "large-v3 cannot load beside the default");
  assert.equal(none.api.state.modelNotice, null);
  // Another accepted model served instead: a notice, not an error.
  const other = await syncWith(v1({ notices: [{ code: "deadline", requested: "large-v3", actual: "large-v3-turbo", message: "large-v3-turbo served instead" }] }), "large-v3");
  assert.equal(other.api.state.modelError, null);
  assert.equal(other.api.state.modelNotice, "large-v3-turbo served instead");
  // A notice about another model is not this one's.
  const elsewhere = await syncWith(v1({ notices: [{ code: "deadline", requested: "small", actual: null, message: "x" }] }), "large-v3");
  assert.equal(elsewhere.api.state.modelError, null);
  const clean = await syncWith(v1(), "");
  assert.equal(clean.api.state.modelError, null);
  assert.equal(clean.api.state.modelNotice, null);
});

// A sequence of answers from the background to the tab's syncs, each handed out once; the request
// bodies are kept for inspection. Every other message still goes to the loader's stub, which
// records it in `sent`. An answer with `ok` is the background's whole reply (a refusal, standby,
// or one with extras such as `ankiError`); anything else is the SyncResponse it carries.
function serverAnswering(sandbox, answers) {
  const bodies = [];
  const other = sandbox.browser.runtime.sendMessage;
  sandbox.browser.runtime.sendMessage = async (msg) => {
    if (msg.type !== "syncTab") return other(msg);
    bodies.push(msg.body);
    if (!answers.length) throw new Error("the fake background ran out of answers");
    const answer = answers.shift();
    return answer && "ok" in answer ? answer : { ok: true, data: answer };
  };
  return bodies;
}

const cue = (id, text) => ({ id, start: id * 2, end: id * 2 + 1.5, text });
const span = (start, end) => ({ span: [start, end], result: R, model: "large-v3" });

// content.js looks for the player once its settings have loaded, a few microtasks after loadContent();
// a fake video installed before that is let go of again as not on the page. Wait that out first.
const settled = () => new Promise((resolve) => setImmediate(resolve));

test("sync sends the cursor of the last answer applied, and a full set replaces everything held", async () => {
  const { api, sandbox } = loadContent();
  await settled();
  const bodies = serverAnswering(sandbox, [
    v1({ full: true, cursor: 3, cues: [cue(0, "旧一"), cue(1, "旧二"), cue(2, "旧三")], coverage: [span(0, 30)] }),
    v1({ cursor: 4, cues: [cue(3, "旧四")], coverage: [span(0, 40)] }),
    // A new session (a model switch, JuraCore lost the old one): the whole set again.
    v1({ full: true, cursor: 1, cues: [cue(0, "新一"), cue(1, "新二")], coverage: [span(0, 20)] }),
  ]);
  api.state.videoId = "abcdef1234";
  api.state.video = { currentTime: 0.5, paused: true };
  await api.sync();
  assert.equal(bodies[0].cursor, null);
  assert.equal(byRid(api, 0).text, "旧一");
  assert.equal(api.state.cursor, "c_3");
  api.state.activeCueId = byRid(api, 2).id;

  await api.sync();
  assert.equal(bodies[1].cursor, "c_3");
  assert.deepEqual(plain(api.state.cues.map((c) => c.text)), ["旧一", "旧二", "旧三", "旧四"]);
  assert.equal(api.state.cursor, "c_4");
  const oldIds = api.state.cues.map((c) => c.id);

  await api.sync();
  assert.equal(bodies[2].cursor, "c_4");
  assert.deepEqual(plain(api.state.cues.map((c) => c.text)), ["新一", "新二"]);
  assert.equal(api.state.cueById.size, 2);
  assert.equal(api.state.activeCueId, null);
  // Never the same page id for a new cue: nothing keyed by an old one answers for it.
  for (const c of api.state.cues) assert.ok(!oldIds.includes(c.id));
  assert.equal(api.findActiveCue(0.5).text, "新一");
  assert.deepEqual(plain(api.state.covered), [[0, 20]]);
  assert.equal(api.state.cursor, "c_1");
});

test("a diff removes the ids it names, then adds; a changed line comes back under its id; two results' cues are told apart", async () => {
  const { api, sandbox } = loadContent();
  await settled();
  const B = "src_0123456789abcdef0123456789abcdef.fedcba9876543210";
  serverAnswering(sandbox, [
    v1({ full: true, cursor: 1, cues: [cue(0, "一"), cue(1, "二"), cue(2, "三"), { result: B, id: 0, start: 20, end: 21, text: "別" }] }),
    v1({ cursor: 2, remove: [1] }),
    // An item whose content changed is removed and added again under the same id.
    v1({ cursor: 3, remove: [0, 2], cues: [{ ...cue(0, "改"), end: 1 }, { result: B, id: 1, start: 4, end: 5, text: "新" }] }),
    // An id this tab does not hold, in `remove`, is nothing to do.
    v1({ cursor: 4, remove: ["ffffffffffffffff:9", 7] }),
  ]);
  api.state.videoId = "abcdef1234";
  api.state.video = { currentTime: 0.5, paused: true };
  await api.sync();
  assert.equal(api.state.cues.length, 4);
  // The same cue number in two results is two cues.
  assert.equal(byRid(api, 0).text, "一");
  assert.equal(byRid(api, 0, B).text, "別");
  await api.sync();
  assert.deepEqual(plain(api.state.cues.map((c) => c.text)), ["一", "三", "別"]);
  const before = byRid(api, 0).id;
  await api.sync();
  assert.deepEqual(plain(api.state.cues.map((c) => c.text)), ["改", "新", "別"]);
  assert.notEqual(byRid(api, 0).id, before, "a changed line is a new line on the page");
  assert.equal(byRid(api, 0).end, 1);
  await api.sync();
  assert.equal(api.state.cueKeys.size, 3);
  assert.equal(api.state.cursor, "c_4");
});

// The client half of JuraCore's property test (the core's own holds the server half): whatever the
// view does between syncs, and whichever answers are lost on the way back, every answer the tab
// applies leaves it holding exactly the server's list. The server is the fake core's viewDiff, the
// daemon's rule: a diff against the last answer issued, the whole list for any other cursor.
test("the cue list rebuilt from diffs equals the server's after every applied answer, with answers lost", async () => {
  const { viewDiff } = require("./_fakeCore");
  let seed = 0x5eed;
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const pick = (list) => list[Math.floor(random() * list.length)];
  const comparable = (items) => items.map((c) => ({ id: c.id, start: c.start, end: c.end, text: c.text }))
    .sort((a, b) => a.start - b.start || a.end - b.end || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  let checked = 0;
  let lost = 0;
  for (let run = 0; run < 60; run++) {
    const { api, sandbox } = loadContent();
    await settled();
    let next = 0;
    const results = [R, "src_0123456789abcdef0123456789abcdef.fedcba9876543210"];
    const fresh = () => {
      const start = Math.round(random() * 600) / 10;
      return { id: itemId(next++, pick(results)), start, end: start + 0.5 + Math.round(random() * 40) / 10, text: `行${next}`, result: R };
    };
    let list = Array.from({ length: Math.floor(random() * 5) }, fresh);
    const view = { cursor: null, held: null, issued: 0 };
    let lose = false;
    sandbox.browser.runtime.sendMessage = async (msg) => {
      if (msg.type !== "syncTab") return { ok: true };
      const cursor = `c_${++view.issued}`;
      const diff = viewDiff(view.cursor, view.held, msg.body.cursor, list, cursor);
      view.cursor = cursor;
      view.held = list.map((item) => ({ ...item }));
      // The answer was issued and its cursor remembered, but it never reached the tab.
      if (lose) return { ok: false, offline: true, error: "JuraCore is not running" };
      return { ok: true, data: v1({ cursor: 0, coverage: [span(0, 120)], views: { subs: diff } }) };
    };
    api.state.videoId = "abcdef1234";
    api.state.video = { currentTime: 0, paused: true };
    for (let step = 0; step < 40; step++) {
      for (let change = Math.floor(random() * 4); change > 0; change--) {
        const roll = random();
        if (roll < 0.4 || !list.length) list.push(fresh());
        else if (roll < 0.65) list.splice(Math.floor(random() * list.length), 1);
        else {
          // Content changed under the same id: other words, or other times.
          const i = Math.floor(random() * list.length);
          list[i] = random() < 0.5 ? { ...list[i], text: `${list[i].text}改` } : { ...list[i], end: list[i].end + 0.25 };
        }
      }
      lose = random() < 0.3;
      await api.sync();
      if (lose) {
        lost++;
        continue;
      }
      assert.deepEqual(plain(comparable(api.state.cues.map((c) => ({ ...c, id: c.key })))), comparable(list), `run ${run}, step ${step}`);
      assert.equal(api.state.cueKeys.size, list.length);
      assert.equal(api.state.cueById.size, list.length);
      for (let i = 1; i < api.state.cues.length; i++) {
        const [a, b] = [api.state.cues[i - 1], api.state.cues[i]];
        assert.ok(a.start < b.start || (a.start === b.start && a.end <= b.end), "the page's list stays in time order");
      }
      checked++;
    }
  }
  assert.ok(checked > 1000 && lost > 400, `${checked} answers checked, ${lost} lost`);
});

test("a cue that arrives under an id already held replaces it, and a diff that is not one changes nothing", () => {
  const { api } = loadContent();
  api.applyCues({ cursor: "c_1", full: true, remove: [], add: withResult([cue(0, "一"), cue(1, "二")]) });
  api.applyCues({ cursor: "c_2", full: false, remove: [], add: withResult([{ ...cue(1, "二改") }]) });
  assert.deepEqual(plain(api.state.cues.map((c) => c.text)), ["一", "二改"]);
  assert.equal(api.state.cueKeys.size, 2);
  for (const bad of [null, "x", { full: true, add: [] }, { cursor: 5, full: true, add: [] }, { cursor: "", full: true }]) {
    api.applyCues(bad);
    assert.equal(api.state.cues.length, 2, JSON.stringify(bad));
    assert.equal(api.state.cursor, "c_2");
  }
});

test("coveredSpans joins spans that touch, whichever result serves them, and drops what is no span", () => {
  const { api } = loadContent();
  assert.deepEqual(plain(api.coveredSpans([span(40, 80), span(0, 40), { span: [100, 120], result: "x", model: "m" }, { span: [5, 1] }, { span: ["a", 2] }, null])), [[0, 80], [100, 120]]);
  assert.deepEqual(plain(api.coveredSpans(undefined)), []);
  assert.deepEqual(plain(api.coveredSpans([span(0, 10), span(10.03, 20)])), [[0, 20]]);
});

test("a changed model name drops the old name's verdict and asks at once", () => {
  const { api, sent, onSettingsChanged } = loadContent();
  api.state.videoId = "abcdef1234";
  api.state.video = { currentTime: 12, paused: true };
  api.state.settings.model = "nope/../x";
  api.state.modelError = "not a model name";
  api.state.modelNotice = "small served instead";
  const syncs = () => syncsIn(sent);

  onSettingsChanged({ settings: { newValue: { model: "nope/../x", showStatus: false } } }, "local");
  assert.equal(api.state.modelError, "not a model name"); // another setting: the verdict stands
  assert.equal(api.state.modelNotice, "small served instead");
  assert.equal(api.state.settings.showStatus, false);
  assert.equal(syncs().length, 0);

  onSettingsChanged({ settings: { newValue: { model: " large-v3 " } } }, "local");
  assert.equal(api.state.settings.model, " large-v3 ");
  assert.equal(api.state.modelError, null);
  assert.equal(api.state.modelNotice, null);
  assert.equal(syncs().length, 1);
  assert.equal(syncs()[0].body.model, "large-v3");

  onSettingsChanged({ settings: { newValue: { model: "large-v3" } } }, "sync"); // not our area
  assert.equal(syncs().length, 1);
});

test("a model changed while a request is out: that answer's verdict is left out and the new name asked about", async () => {
  const { api, sandbox, onSettingsChanged } = loadContent();
  await settled();
  const bodies = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const refusal = { code: "capacity_conflict", requested: "x", actual: null, message: "cannot load x" };
  sandbox.browser.runtime.sendMessage = async (msg) => {
    if (msg.type !== "syncTab") return { ok: true };
    bodies.push(msg.body);
    if (bodies.length === 1) {
      await gate; // the first request stays out until the test lets it back
      return { ok: true, data: v1({ cursor: 3, notices: [refusal] }) };
    }
    return { ok: true, data: v1({ cursor: 4, notices: [{ ...refusal, requested: "large-v3", message: "cannot load large-v3" }] }) };
  };
  api.state.videoId = "abcdef1234";
  api.state.video = { currentTime: 12, paused: true };
  api.state.settings.model = "x";
  const first = api.sync();
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].model, "x");

  onSettingsChanged({ settings: { newValue: { model: "large-v3" } } }, "local");
  assert.equal(bodies.length, 1); // in flight: nothing more went out
  release();
  await first;
  assert.equal(api.state.modelError, null); // the old name's verdict, not put back
  assert.equal(api.state.cursor, "c_3"); // the rest of the answer still counts
  assert.equal(bodies.length, 2); // and the new name went out right after it
  assert.equal(bodies[1].model, "large-v3");
  assert.equal(bodies[1].cursor, "c_3");
  await settled();
  assert.equal(api.state.modelError, "cannot load large-v3");
  assert.equal(bodies.length, 2);
});

test("a registration JuraCore refused is toasted once, and again only when the refusal changes", async () => {
  const { api, sandbox } = loadContent();
  await settled();
  const toast = { textContent: "", className: "", classList: { add: () => {} } };
  api.state.toastEl = toast;
  const toasts = [];
  Object.defineProperty(toast, "textContent", { set: (t) => toasts.push(t), get: () => toasts.at(-1) || "" });
  serverAnswering(sandbox, [
    { ok: true, data: v1(), ankiError: "fields.picture: not a field name" },
    { ok: true, data: v1({ cursor: 2 }), ankiError: "fields.picture: not a field name" },
    { ok: true, data: v1({ cursor: 3 }), ankiError: null },
    { ok: true, data: v1({ cursor: 4 }), ankiError: "fields.picture: not a field name" },
  ]);
  api.state.videoId = "abcdef1234";
  api.state.video = { currentTime: 1, paused: true };
  for (let i = 0; i < 4; i++) await api.sync();
  assert.deepEqual(toasts, ["JuraCore refused the Anki settings: fields.picture: not a field name", "JuraCore refused the Anki settings: fields.picture: not a field name"]);
});

// JuraCore's automatic attach, which its event stream reports and the background hands on:
// the toast the old server's sync gave, and an error toast for an attach that failed.
test("JuraCore's automatic enrichment is toasted on the page, and nothing is while the switch is off", async () => {
  const { api, sandbox, onCommand } = loadContent();
  await settled();
  api.state.toastEl = sandbox.document.createElement("div");
  onCommand({ type: "enriched", status: "attached", message: "Added SentenceAudio + Picture to the new Anki card" });
  assert.equal(api.state.toastEl.textContent, "Added SentenceAudio + Picture to the new Anki card");
  assert.equal(api.state.toastEl.className, "shisuko-toast shisuko-toast-ok");
  onCommand({ type: "enriched", status: "error", message: "AnkiConnect did not answer" });
  assert.equal(api.state.toastEl.textContent, "Could not add the line to the new Anki card: AnkiConnect did not answer");
  assert.equal(api.state.toastEl.className, "shisuko-toast shisuko-toast-error");
  onCommand({ type: "enriched", status: "filled", message: "The new card already has its picture and audio; nothing changed" });
  assert.equal(api.state.toastEl.textContent, "The new card already has its picture and audio; nothing changed");
  assert.equal(api.state.toastEl.className, "shisuko-toast shisuko-toast-warn");
  api.state.toastEl.textContent = "";
  onCommand({ type: "enriched", status: "attached", message: 42 }); // not JuraCore's words
  assert.equal(api.state.toastEl.textContent, "");
  api.state.settings.enabled = false;
  onCommand({ type: "enriched", status: "attached", message: "Added Picture to the new Anki card" });
  assert.equal(api.state.toastEl.textContent, "");
});

test("a JuraCore without a transcription engine is said on the status line, even with progress messages off", async () => {
  const { api } = await syncWith({ ok: true, data: v1(), noEngine: true }, "");
  const el = statusElement();
  api.state.statusEl = el;
  api.state.settings.showStatus = false;
  api.updateStatus();
  assert.equal(el.textContent, "JuraCore has no transcription engine yet: no subtitles will come");
  assert.ok(!el.classes.has("shisuko-status-error"));
});

test("what stands between the tab and JuraCore: waiting for access is no error, the rest are", async () => {
  const pending = await syncWith({ ok: false, core: "access", access: { state: "pending" }, error: "JuraCore asks you to allow Shisu-ko" }, "");
  assert.deepEqual(plain(pending.api.state.coreProblem), { text: "JuraCore asks you to allow Shisu-ko", error: false });
  assert.equal(pending.api.state.offline, false);
  const el = statusElement();
  pending.api.state.statusEl = el;
  pending.api.state.settings.showStatus = false;
  pending.api.updateStatus();
  assert.equal(el.textContent, "Shisu-ko: JuraCore asks you to allow Shisu-ko");
  assert.ok(!el.classes.has("shisuko-status-error") && !el.classes.has("shisuko-hidden"));
  for (const [core, access] of [["access", { state: "denied" }], ["incompatible", undefined], ["unsupported", undefined], ["scope", undefined], ["unverified", undefined]]) {
    const { api } = await syncWith({ ok: false, core, access, error: `the ${core} line` }, "");
    assert.deepEqual(plain(api.state.coreProblem), { text: `the ${core} line`, error: true }, core);
    assert.deepEqual(plain(api.statusText({ enabled: true, videoId: "abcdef1234", coreProblem: api.state.coreProblem, showStatus: false })), { text: `Shisu-ko: the ${core} line`, isError: true });
  }
  // The next real answer clears it.
  const { api, sandbox } = loadContent();
  await settled();
  serverAnswering(sandbox, [{ ok: false, core: "access", access: { state: "pending" }, error: "x" }, v1()]);
  api.state.videoId = "abcdef1234";
  api.state.video = { currentTime: 1, paused: true };
  await api.sync();
  assert.equal(api.state.serverStatus, "core");
  await api.sync();
  assert.equal(api.state.coreProblem, null);
  assert.equal(api.state.serverStatus, "ready");
});

function statusElement() {
  const el = { textContent: "", classes: new Set() };
  el.classList = {
    add: (c) => el.classes.add(c),
    remove: (c) => el.classes.delete(c),
    contains: (c) => el.classes.has(c),
    toggle: (c, on) => (on ? el.classes.add(c) : el.classes.delete(c)),
  };
  return el;
}

test("updateStatus caps the server's model error like a toast", () => {
  const { api } = loadContent();
  const el = statusElement();
  api.state.statusEl = el;
  api.state.videoId = "abcdef1234";
  api.state.serverStatus = "ready";
  api.state.settings.model = "large-v3";
  api.state.modelError = "e".repeat(160);
  api.updateStatus();
  assert.equal(el.textContent, `Shisu-ko: model large-v3: ${"e".repeat(160)}`); // exactly the cap: untouched
  api.state.modelError = "e".repeat(161);
  api.updateStatus();
  assert.equal(el.textContent, `Shisu-ko: model large-v3: ${"e".repeat(159)}…`);
  api.state.settings.model = "x".repeat(300); // the server refuses it; the line still fits
  api.updateStatus();
  assert.equal(el.textContent, `Shisu-ko: model ${"x".repeat(99)}…: ${"e".repeat(159)}…`);
});

// Alt+Shift+H, or the popup's switch: the badge goes, whatever it would say, errors included.
test("statusText and updateStatus show nothing with the status badge off, the red badge included", () => {
  const { api } = loadContent();
  for (const patch of [
    { offline: true },
    { status: "error", error: "boom" },
    { modelError: "not a model name", model: "x" },
    { standby: true },
    { languagePaused: true, heard: "en" },
    { coreProblem: { text: "JuraCore asks you to allow Shisu-ko", error: false } },
    { noEngine: true },
    { status: "connecting" },
    { ahead: 105 },
  ]) {
    assert.notEqual(says(api, patch).text, null, JSON.stringify(patch));
    assert.equal(says(api, { ...patch, statusBadge: false }).text, null, JSON.stringify(patch));
    assert.deepEqual(says(api, { ...patch, statusBadge: true }), says(api, patch), "on is the default");
  }
  const el = statusElement();
  api.state.statusEl = el;
  api.state.videoId = "abcdef1234";
  api.state.offline = true;
  api.updateStatus();
  assert.equal(el.textContent, "JuraCore is not running. Start it from the Shisu-ko popup, or install it");
  assert.ok(el.classes.has("shisuko-status-error") && !el.classes.has("shisuko-hidden"));
  api.state.settings.statusBadge = false;
  api.updateStatus();
  assert.ok(el.classes.has("shisuko-hidden"), "the red badge is hidden");
  api.state.settings.statusBadge = true;
  api.updateStatus();
  assert.ok(!el.classes.has("shisuko-hidden"), "and back");
});

test("updateStatus shows a refused model even with progress messages off; another model serving obeys the setting", () => {
  const { api } = loadContent();
  const el = statusElement();
  api.state.statusEl = el;
  api.state.videoId = "abcdef1234";
  api.state.serverStatus = "ready";
  api.state.settings.showStatus = false;
  api.state.settings.model = "nope/../x";
  api.state.modelError = "not a model name";
  api.updateStatus();
  assert.equal(el.textContent, "Shisu-ko: model nope/../x: not a model name");
  assert.ok(el.classes.has("shisuko-status-error"));
  assert.ok(!el.classes.has("shisuko-hidden"));

  api.state.modelError = null;
  api.state.modelNotice = "large-v3-turbo served instead";
  api.updateStatus();
  assert.ok(el.classes.has("shisuko-hidden")); // a plain progress message obeys the setting
  api.state.settings.showStatus = true;
  api.updateStatus();
  assert.equal(el.textContent, "Shisu-ko: large-v3-turbo served instead");
  assert.ok(!el.classes.has("shisuko-status-error"));
});

// The audio fetch fails within seconds while another model serves: the failure comes first.
test("updateStatus keeps a failed session in front of a model notice and of a missing engine", () => {
  const { api } = loadContent();
  const el = statusElement();
  api.state.statusEl = el;
  api.state.videoId = "abcdef1234";
  api.state.serverStatus = "error";
  api.state.serverError = "This video is only available to members";
  api.state.modelNotice = "small served instead";
  api.state.noEngine = true;
  api.state.settings.showStatus = false;
  api.updateStatus();
  assert.equal(el.textContent, "Shisu-ko: This video is only available to members");
  assert.ok(el.classes.has("shisuko-status-error"));
  assert.ok(!el.classes.has("shisuko-hidden"));

  api.state.settings.model = "large-v3";
  api.state.modelError = "no such model large-v3"; // the model's own verdict still comes first
  api.updateStatus();
  assert.equal(el.textContent, "Shisu-ko: model large-v3: no such model large-v3");
});

// ------------------------------------------------------------------ font family

const GOTHIC = '"Noto Sans JP", "Noto Sans CJK JP", "Yu Gothic UI", "Yu Gothic", "Meiryo", "Hiragino Sans", sans-serif';

test("the bottom subtitle clears YouTube's controls, and drops once they hide unless told to stay put", () => {
  const { api: { applyStyleSettings } } = loadContent();
  const properties = new Map();
  const root = { style: { setProperty: (k, v) => properties.set(k, v) }, classList: { toggle() {} } };
  const place = () => [properties.get("--shisuko-sub-bottom"), properties.get("--shisuko-sub-bottom-autohide")];
  applyStyleSettings(root, { subPosition: 11 });
  assert.deepEqual(place(), ["max(11%, 60px)", "4%"]);
  applyStyleSettings(root, { subPosition: 11, subFixedBottom: true });
  assert.deepEqual(place(), ["max(11%, 60px)", "max(11%, 60px)"]);
  applyStyleSettings(root, { subPosition: 2, subFixedBottom: "yes" }); // only true holds it
  assert.deepEqual(place(), ["max(2%, 60px)", "2%"]);
  applyStyleSettings(root, { subPosition: "40%; color: red", subFixedBottom: true }); // a non-number is the default
  assert.deepEqual(place(), ["max(11%, 60px)", "max(11%, 60px)"]);
});

test("the grip and the mining buttons can be hidden independently", () => {
  const { api: { applyStyleSettings } } = loadContent();
  const hidden = new Map();
  const root = { style: { setProperty() {} }, classList: { toggle: (k, v) => hidden.set(k, v) } };
  applyStyleSettings(root, { showSubtitleGrip: false, showMiningButtons: true });
  assert.equal(hidden.get("shisuko-hide-drag-grip"), true);
  assert.equal(hidden.get("shisuko-hide-mining-buttons"), false);
  applyStyleSettings(root, { showSubtitleGrip: true, showMiningButtons: false });
  assert.equal(hidden.get("shisuko-hide-drag-grip"), false);
  assert.equal(hidden.get("shisuko-hide-mining-buttons"), true);
});

test("fontStack puts an installed family in front of the preset's stack", () => {
  const { api } = loadContent();
  assert.equal(api.fontStack("default", "Yu Gothic UI"), `"Yu Gothic UI", ${GOTHIC}`);
  assert.equal(api.fontStack("default", "  游ゴシック  "), `"游ゴシック", ${GOTHIC}`); // trimmed, Japanese names allowed
  assert.equal(api.fontStack("gothic-bold", "UD Digi Kyokasho NP-R"), `"UD Digi Kyokasho NP-R", ${GOTHIC}`);
  assert.equal(api.fontStack("default", "M PLUS 1p"), `"M PLUS 1p", ${GOTHIC}`);
  assert.equal(api.fontStack("default", "Noto.Sans_JP"), `"Noto.Sans_JP", ${GOTHIC}`);
  assert.ok(api.fontStack("mincho", "Klee").startsWith('"Klee", "Noto Serif JP"'));
});

test("fontStack falls back to the preset alone for an empty or unusable family name", () => {
  const { api } = loadContent();
  assert.equal(api.fontStack("default", ""), GOTHIC);
  assert.equal(api.fontStack("default", undefined), GOTHIC);
  assert.equal(api.fontStack("default", 7), GOTHIC);
  assert.equal(api.fontStack("nonsense", ""), GOTHIC); // an unknown preset is the default one
  // Written as JS literals: "a\\b" holds a backslash, "a\bb" a backspace, "a\nb" a newline.
  for (const bad of ['Yu "Gothic"', "Yu; color: red", "a { b }", "a\\b", "a\bb", "a\nb", "Yu\tGothic", "url(https://evil.example/x)", "-leading", "x".repeat(101)]) {
    assert.equal(api.fontStack("default", bad), GOTHIC, JSON.stringify(bad));
  }
  assert.ok(!api.fontStack("default", "a\\b").includes("\\")); // a backslash would escape the closing quote
  assert.equal(api.fontStack("default", "x".repeat(100)), `"${"x".repeat(100)}", ${GOTHIC}`);
});

// ------------------------------------------------------------------ word colours

const words = require("../words");

// A deck as the background hands it over, [word, status, pitch], and a line holding both words.
const DECK = [["日本語", "learned", null], ["字幕", "new", "heiban"]];
const LINE = "これは日本語の字幕です";

// The lines of these tests show the deck's words alone, which is what they are about: the
// particle switch, off by default, stays off unless a test is about it ("the particle switch" below),
// so what they expect holds whatever the matcher makes of a particle.
const WORDS_ALONE = Object.freeze({ particlesKnown: false });

// What renderText put into an element: a text node as its text, a span as class{marks}:text.
function nodes(el) {
  return el.childNodes.map((node) => {
    if (node.nodeType === 3) return node.textContent;
    const marks = Object.entries(node.dataset).map(([key, value]) => `${key}=${value}`).join(",");
    return `${node.className}{${marks}}:${node.textContent}`;
  });
}

// An index put in the way pollWordIndex() does it: every index held, and none, has a serial of
// its own, which is what dates a cue's look (a look never holds the index it was found under).
function setIndex(api, index) {
  api.state.wordIndex = index;
  api.state.wordIndexSerial++;
}

// The deck's index as a poll would have left it. An async test gives it only after settled():
// the settings loaded at start-up replace whatever was put in state.settings before.
function giveIndex(api, settings) {
  Object.assign(api.state.settings, WORDS_ALONE, settings);
  setIndex(api, words.buildIndex(DECK));
  api.state.wordIndexAt = 1000;
  api.state.wordIndexKey = JSON.stringify(DECK);
}

function withIndex(settings) {
  const loaded = loadContent();
  giveIndex(loaded.api, settings);
  return loaded;
}

// A subtitle box and its text span, as buildOverlay() would have made them.
function subtitleBox(api, sandbox) {
  api.state.subBox = sandbox.document.createElement("div");
  api.state.subText = sandbox.document.createElement("span");
}

// A watch page whose player discover() has found: the only kind of tab the deck index is asked from.
function watching(api) {
  api.state.video = { currentTime: 0, paused: true };
  api.state.videoId = "abcdef1234";
}

// The overlay parts applySettings() and a shown transcript touch, and a count of the panel's rebuilds.
function overlay(api, sandbox) {
  subtitleBox(api, sandbox);
  api.state.root = sandbox.document.createElement("div");
  api.state.transcriptEl = sandbox.document.createElement("div");
  const list = sandbox.document.createElement("div");
  api.state.transcriptList = list;
  const rebuilds = { count: 0 };
  const replace = list.replaceChildren;
  list.replaceChildren = (...nodes) => {
    rebuilds.count++;
    return replace(...nodes);
  };
  return rebuilds;
}

// The background's answers to the cardStatus asks, handed out in order and the asks kept; every
// other message still goes to the loader's stub.
function backgroundAnswering(sandbox, answers) {
  const asks = [];
  const other = sandbox.browser.runtime.sendMessage;
  sandbox.browser.runtime.sendMessage = async (msg) => {
    if (msg.type !== "cardStatus") return other(msg);
    asks.push(msg);
    if (!answers.length) throw new Error("the fake background ran out of answers");
    return answers.shift();
  };
  return asks;
}

// How often content.js asks the matcher from now on: markWords() once per line matched against
// the index, wordStarts() once per line segmented. The harness leaves words.js's export writable
// for this wrapper; content.js reads the global at every call.
function countingWords(sandbox) {
  const real = sandbox.SHISUKO_WORDS;
  const counts = { matched: 0, segmented: 0 };
  sandbox.SHISUKO_WORDS = Object.assign({}, real, {
    wordStarts: (...args) => {
      counts.segmented++;
      return real.wordStarts(...args);
    },
    markWords: (...args) => {
      counts.matched++;
      return real.markWords(...args);
    },
  });
  return counts;
}

test("wordColoursOn needs the master switch and one of the two colours", () => {
  const { api } = loadContent();
  assert.equal(api.wordColoursOn(), false);
  api.state.settings.cardStatus = true;
  assert.equal(api.wordColoursOn(), true);
  api.state.settings.cardStatus = false;
  api.state.settings.pitchAccent = true;
  assert.equal(api.wordColoursOn(), true);
  api.state.settings.enabled = false;
  assert.equal(api.wordColoursOn(), false);
});

test("renderText writes plain text while both colours are off, or without an index", () => {
  const { api, sandbox } = withIndex({});
  const el = sandbox.document.createElement("span");
  api.renderText(el, cue(0, LINE));
  assert.deepEqual(nodes(el), [LINE]);
  api.state.settings.cardStatus = true;
  api.state.settings.enabled = false;
  api.renderText(el, cue(0, LINE));
  assert.deepEqual(nodes(el), [LINE]);
  api.state.settings.enabled = true;
  setIndex(api, null);
  api.renderText(el, cue(0, LINE));
  assert.deepEqual(nodes(el), [LINE]);
});

test("renderText marks the card's state only with cardStatus on, in spans holding text nodes", () => {
  const { api, sandbox } = withIndex({ cardStatus: true });
  const el = sandbox.document.createElement("span");
  api.renderText(el, cue(0, LINE));
  // の and です have no card of their own, so they stay plain text between the coloured words.
  assert.deepEqual(nodes(el), ["これは", "shisuko-word{status=learned}:日本語", "の", "shisuko-word{status=new}:字幕", "です"]);
  assert.equal(el.textContent, LINE); // the DOM text is the line, for Yomitan
  assert.equal(el.childNodes[1].childNodes[0].nodeType, 3);
  api.renderText(el, cue(1, "字幕")); // drawn again: the old children go
  assert.deepEqual(nodes(el), ["shisuko-word{status=new}:字幕"]);
});

test("renderText marks the pitch only with pitchAccent on, and joins the text around it", () => {
  const { api, sandbox } = withIndex({ pitchAccent: true });
  const el = sandbox.document.createElement("span");
  api.renderText(el, cue(0, LINE));
  // 日本語 has a card but no pitch: with the state not shown it is text like the rest.
  assert.deepEqual(nodes(el), ["これは日本語の", "shisuko-word{pitch=heiban}:字幕", "です"]);
  assert.equal(el.textContent, LINE);
});

test("renderText marks both with both colours on", () => {
  const { api, sandbox } = withIndex({ cardStatus: true, pitchAccent: true });
  const el = sandbox.document.createElement("span");
  api.renderText(el, cue(0, LINE));
  assert.deepEqual(nodes(el), ["これは", "shisuko-word{status=learned}:日本語", "の", "shisuko-word{status=new,pitch=heiban}:字幕", "です"]);
  api.renderText(el, cue(1, ""));
  assert.deepEqual(nodes(el), []);
});

test("setSubtitle and transcriptLine draw their text through renderText", () => {
  const { api, sandbox } = withIndex({ cardStatus: true });
  subtitleBox(api, sandbox);
  merge(api, [{ id: 0, start: 0, end: 2, text: LINE }]);
  api.setSubtitle(byRid(api, 0));
  assert.equal(api.state.activeCueId, byRid(api, 0).id);
  assert.ok(!api.state.subBox.classList.contains("shisuko-hidden"));
  assert.equal(nodes(api.state.subText)[1], "shisuko-word{status=learned}:日本語");
  assert.equal(api.state.subText.textContent, LINE);

  const line = api.transcriptLine(byRid(api, 0));
  assert.equal(line.className, "shisuko-line");
  assert.equal(line.dataset.id, String(byRid(api, 0).id)); // the page's own id for the cue
  const text = line.childNodes[1];
  assert.equal(text.className, "shisuko-linetext");
  assert.deepEqual(nodes(text), ["これは", "shisuko-word{status=learned}:日本語", "の", "shisuko-word{status=new}:字幕", "です"]);
  assert.equal(lineOf(api, 0), line);

  api.setSubtitle(null);
  assert.equal(api.state.subText.textContent, "");
  assert.ok(api.state.subBox.classList.contains("shisuko-hidden"));
});

test("refreshWordMarks redraws the line on screen and, in a transcript that is up, only the lines that changed", () => {
  const { api, sandbox } = loadContent();
  Object.assign(api.state.settings, WORDS_ALONE, { cardStatus: true });
  api.state.settings.showTranscript = true;
  const rebuilds = overlay(api, sandbox);
  const list = api.state.transcriptList;
  merge(api, [{ id: 0, start: 0, end: 2, text: LINE }, { id: 1, start: 3, end: 4, text: "字幕" }, { id: 2, start: 5, end: 6, text: "はい" }]);
  api.setSubtitle(byRid(api, 0));
  assert.equal(rebuilds.count, 1);
  const lines = [0, 1, 2].map((id) => lineOf(api, id));
  const textOf = (i) => lines[i].childNodes[1];
  assert.deepEqual(nodes(api.state.subText), [LINE]); // no index yet
  assert.deepEqual(nodes(textOf(0)), [LINE]);
  const plain = lines.map((line, i) => textOf(i).childNodes[0]);
  list.scrollTop = 123;

  setIndex(api, words.buildIndex(DECK));
  api.refreshWordMarks();
  assert.equal(nodes(api.state.subText).length, 5);
  assert.equal(rebuilds.count, 1); // the lines stay: only their text is drawn again
  assert.equal(list.childNodes.length, 3);
  for (const [i, line] of lines.entries()) assert.equal(lineOf(api, i), line);
  assert.equal(api.state.activeLineEl, lines[0]);
  assert.equal(list.scrollTop, 123); // nothing re-centres the panel
  assert.equal(nodes(textOf(0)).length, 5);
  assert.deepEqual(nodes(textOf(1)), ["shisuko-word{status=new}:字幕"]);
  assert.equal(textOf(2).childNodes[0], plain[2]); // no word of the deck in it: not touched
  assert.equal(api.state.transcriptDirty, false);
  assert.equal(api.state.transcriptAppendFrom, null);

  // The same look again: nothing is touched. One card reviewed: the line on screen and the
  // lines with that word are drawn again, the others keep their nodes.
  const drawn = [0, 1, 2].map((i) => textOf(i).childNodes[0]);
  api.refreshWordMarks();
  assert.deepEqual([0, 1, 2].map((i) => textOf(i).childNodes[0]), drawn);
  setIndex(api, words.buildIndex([["日本語", "learned", null], ["字幕", "learning", "heiban"]]));
  api.refreshWordMarks();
  assert.equal(nodes(api.state.subText)[3], "shisuko-word{status=learning}:字幕");
  assert.notEqual(textOf(0).childNodes[0], drawn[0]);
  assert.deepEqual(nodes(textOf(1)), ["shisuko-word{status=learning}:字幕"]);
  assert.equal(textOf(2).childNodes[0], drawn[2]);
  assert.equal(rebuilds.count, 1);

  // Lines still pending (they came while the panel was hidden) go in first, drawn under the
  // index of now; the lines up keep their nodes: never a rebuild.
  api.state.settings.showTranscript = false;
  merge(api, [{ id: 3, start: 7, end: 8, text: "字幕" }]);
  assert.equal(api.state.transcriptDirty, true);
  api.state.settings.showTranscript = true;
  api.refreshWordMarks();
  assert.equal(rebuilds.count, 1);
  assert.equal(api.state.transcriptDirty, false);
  assert.equal(list.childNodes.length, 4);
  for (const [i, line] of lines.entries()) assert.equal(lineOf(api, i), line);
  assert.deepEqual(nodes(lineOf(api, 3).childNodes[1]), ["shisuko-word{status=learning}:字幕"]);
  assert.equal(textOf(2).childNodes[0], drawn[2]);

  api.state.settings.showTranscript = false;
  setIndex(api, null);
  api.refreshWordMarks();
  assert.deepEqual(nodes(api.state.subText), [LINE]);
  assert.equal(lineOf(api, 0), lines[0]); // a hidden transcript is left for applySettings()
  assert.deepEqual(nodes(textOf(1)), ["shisuko-word{status=learning}:字幕"]); // as it was: nobody sees it
  assert.equal(api.state.transcriptDirty, false);
});

test("a panel shown again catches up in place on the index that changed while it was hidden", async () => {
  const { api, sandbox, onSettingsChanged } = loadContent();
  await settled();
  watching(api);
  giveIndex(api, { cardStatus: true, showTranscript: true });
  const rebuilds = overlay(api, sandbox);
  merge(api, [{ id: 0, start: 0, end: 2, text: LINE }, { id: 1, start: 3, end: 4, text: "字幕" }, { id: 2, start: 5, end: 6, text: "はい" }]);
  api.setSubtitle(byRid(api, 0));
  const lines = [0, 1, 2].map((id) => lineOf(api, id));
  const drawn = lines.map((line) => line.childNodes[1].childNodes[0]);
  const base = Object.assign({}, api.state.settings);
  onSettingsChanged({ settings: { newValue: Object.assign({}, base, { showTranscript: false }) } }, "local");
  // A card reviewed while the panel was hidden: the line on screen is drawn again, the panel is
  // left alone (nobody sees it).
  setIndex(api, words.buildIndex([["日本語", "learned", null], ["字幕", "learning", "heiban"]]));
  api.refreshWordMarks();
  assert.equal(nodes(api.state.subText)[3], "shisuko-word{status=learning}:字幕");
  assert.deepEqual(lines.map((line) => line.childNodes[1].childNodes[0]), drawn);
  const counts = countingWords(sandbox);

  onSettingsChanged({ settings: { newValue: Object.assign({}, base) } }, "local");
  assert.equal(rebuilds.count, 1); // never a rebuild: the lines catch up where they are
  for (const [i, line] of lines.entries()) assert.equal(lineOf(api, i), line);
  assert.equal(nodes(lines[0].childNodes[1])[3], "shisuko-word{status=learning}:字幕");
  assert.deepEqual(nodes(lines[1].childNodes[1]), ["shisuko-word{status=learning}:字幕"]);
  assert.equal(lines[2].childNodes[1].childNodes[0], drawn[2]); // looks the same: its node stays
  // Matched against the index of now (the first line's look was found for the line on screen
  // already), never segmented again.
  assert.deepEqual(counts, { matched: 2, segmented: 0 });
  await settled();
});

test("a word setting change takes the colours off a shown transcript's lines in place, without a rebuild", async () => {
  const { api, sandbox, onSettingsChanged } = loadContent();
  await settled();
  watching(api);
  giveIndex(api, { cardStatus: true, showTranscript: true });
  const rebuilds = overlay(api, sandbox);
  merge(api, [{ id: 0, start: 0, end: 2, text: LINE }, { id: 1, start: 3, end: 4, text: "字幕" }, { id: 2, start: 5, end: 6, text: "はい" }]);
  api.setSubtitle(byRid(api, 0));
  assert.equal(rebuilds.count, 1);
  assert.equal(nodes(api.state.subText).length, 5);
  const lines = [0, 1, 2].map((id) => lineOf(api, id));
  const plainNode = lines[2].childNodes[1].childNodes[0];
  backgroundAnswering(sandbox, [{ ok: true, unchanged: true }]);

  onSettingsChanged({ settings: { newValue: { cardStatus: true, showTranscript: true, cardStatusDeck: "Vocab" } } }, "local");
  assert.equal(rebuilds.count, 1); // nothing is built again: the lines that had a colour lose it where they are
  for (const [i, line] of lines.entries()) assert.equal(lineOf(api, i), line);
  assert.deepEqual(nodes(api.state.subText), [LINE]);
  assert.deepEqual(nodes(lines[0].childNodes[1]), [LINE]);
  assert.deepEqual(nodes(lines[1].childNodes[1]), ["字幕"]);
  assert.equal(lines[2].childNodes[1].childNodes[0], plainNode); // never had a colour: not touched
  await settled();
});

test("a style setting written leaves a shown transcript's lines and the line on screen as they are", async () => {
  const { api, sandbox, onSettingsChanged } = loadContent();
  await settled();
  watching(api);
  giveIndex(api, { cardStatus: true, showTranscript: true });
  const rebuilds = overlay(api, sandbox);
  const styled = [];
  api.state.root.style.setProperty = (name, value) => styled.push([name, value]);
  merge(api, [{ id: 0, start: 0, end: 2, text: LINE }, { id: 1, start: 3, end: 4, text: "はい" }]);
  api.setSubtitle(byRid(api, 0));
  assert.equal(rebuilds.count, 1);
  const lines = [0, 1].map((id) => lineOf(api, id));
  const drawn = lines.map((line) => line.childNodes[1].childNodes[0]);
  const shown = api.state.subText.childNodes[0];
  const counts = countingWords(sandbox);
  const base = Object.assign({}, api.state.settings);

  // A slider dragged in the popup writes the settings several times a second.
  for (const opacity of [40, 50, 60]) {
    onSettingsChanged({ settings: { newValue: Object.assign({}, base, { subBackgroundOpacity: opacity }) } }, "local");
  }
  assert.equal(rebuilds.count, 1);
  for (const [i, line] of lines.entries()) assert.equal(lineOf(api, i), line);
  assert.deepEqual(lines.map((line) => line.childNodes[1].childNodes[0]), drawn);
  assert.equal(api.state.subText.childNodes[0], shown);
  assert.deepEqual(counts, { matched: 0, segmented: 0 });
  assert.ok(styled.some(([name, value]) => name === "--shisuko-sub-bg" && value === "rgba(0, 0, 0, 0.6)")); // the style itself landed

  // The master switch decides a line's look too (wordColoursOn), and costs nothing either way:
  // off, the lines keep their colours under the hidden root (nobody sees them, and the listener
  // runs in every tab showing a transcript); on again, the refresh finds every line still drawn
  // under the index it holds and touches none, so the switch costs no matching and no rewrite.
  onSettingsChanged({ settings: { newValue: Object.assign({}, base, { enabled: false }) } }, "local");
  assert.equal(rebuilds.count, 1);
  assert.ok(api.state.root.classList.contains("shisuko-hidden"));
  for (const [i, line] of lines.entries()) assert.equal(lineOf(api, i), line);
  assert.deepEqual(lines.map((line) => line.childNodes[1].childNodes[0]), drawn); // not rewritten
  assert.equal(nodes(lines[0].childNodes[1]).length, 5);
  onSettingsChanged({ settings: { newValue: Object.assign({}, base) } }, "local");
  assert.equal(rebuilds.count, 1);
  assert.ok(!api.state.root.classList.contains("shisuko-hidden"));
  assert.deepEqual(lines.map((line) => line.childNodes[1].childNodes[0]), drawn); // found unchanged
  assert.equal(nodes(lines[0].childNodes[1]).length, 5);
  assert.deepEqual(counts, { matched: 0, segmented: 0 });
  // Hidden, the lines are left alone; shown again with nothing changed meanwhile, they stay.
  const redrawn = lines.map((line) => line.childNodes[1].childNodes[0]);
  onSettingsChanged({ settings: { newValue: Object.assign({}, base, { showTranscript: false }) } }, "local");
  assert.equal(rebuilds.count, 1); // hidden: nothing to build
  onSettingsChanged({ settings: { newValue: Object.assign({}, base) } }, "local");
  assert.equal(rebuilds.count, 1);
  assert.deepEqual(lines.map((line) => line.childNodes[1].childNodes[0]), redrawn);
  assert.deepEqual(counts, { matched: 0, segmented: 0 });
  await settled();
});

test("a transcript built anew and the line on screen draw the runs of the last draw: nothing is matched or segmented again", () => {
  const { api, sandbox } = withIndex({ cardStatus: true, showTranscript: true });
  const rebuilds = overlay(api, sandbox);
  const counts = countingWords(sandbox);
  merge(api, [{ id: 0, start: 0, end: 2, text: LINE }, { id: 1, start: 3, end: 4, text: "字幕" }, { id: 2, start: 5, end: 6, text: "はい" }]);
  assert.equal(rebuilds.count, 1);
  assert.deepEqual(counts, { matched: 3, segmented: 3 });
  const look = ["これは", "shisuko-word{status=learned}:日本語", "の", "shisuko-word{status=new}:字幕", "です"];
  assert.deepEqual(nodes(lineOf(api, 0).childNodes[1]), look);
  api.setSubtitle(byRid(api, 0)); // the cue of a line already drawn
  assert.deepEqual(nodes(api.state.subText), look);
  assert.deepEqual(counts, { matched: 3, segmented: 3 });

  // The panel built anew (YouTube replaced the player, and buildOverlay() asks for every line
  // again, the way dropCues() does): the lines are drawn from what the last draw found.
  api.state.transcriptRebuild = true;
  api.state.transcriptDirty = true;
  api.refreshWordMarks();
  assert.equal(rebuilds.count, 2);
  assert.deepEqual(nodes(lineOf(api, 0).childNodes[1]), look);
  assert.deepEqual(counts, { matched: 3, segmented: 3 });

  // Another colour on: the runs differ, the word boundaries do not.
  api.state.settings.pitchAccent = true;
  api.refreshWordMarks();
  assert.equal(rebuilds.count, 2);
  assert.equal(nodes(lineOf(api, 0).childNodes[1])[3], "shisuko-word{status=new,pitch=heiban}:字幕");
  assert.deepEqual(counts, { matched: 6, segmented: 3 });

  // A new index: the lines holding a word the two indexes differ on are matched again (the third,
  // はい, is not), segmented never.
  setIndex(api, words.buildIndex([["字幕", "learning", null]]));
  api.refreshWordMarks();
  assert.equal(rebuilds.count, 2);
  assert.deepEqual(nodes(lineOf(api, 0).childNodes[1]), ["これは日本語の", "shisuko-word{status=learning}:字幕", "です"]);
  assert.deepEqual(nodes(api.state.subText), ["これは日本語の", "shisuko-word{status=learning}:字幕", "です"]);
  assert.deepEqual(counts, { matched: 8, segmented: 3 });
});

test("one card reviewed: only the lines holding that word, or a form of it, are matched again", () => {
  const { api, sandbox } = loadContent();
  Object.assign(api.state.settings, WORDS_ALONE, { cardStatus: true });
  api.state.settings.showTranscript = true;
  const rebuilds = overlay(api, sandbox);
  const deck = [["日本語", "learned", null], ["字幕", "new", "heiban"], ["食べる", "new", null]];
  const texts = [LINE, "字幕", "はい", "昨日食べた", "食事です"];
  merge(api, texts.map((text, id) => ({ id, start: id * 2, end: id * 2 + 1, text })));
  api.setSubtitle(byRid(api, 2));
  setIndex(api, words.buildIndex(deck));
  api.refreshWordMarks();
  const textOf = (id) => lineOf(api, id).childNodes[1];
  assert.deepEqual(nodes(textOf(3)), ["昨日", "shisuko-word{status=new}:食べた"]); // found by its stem
  assert.deepEqual(nodes(textOf(4)), ["食事です"]);
  const drawn = texts.map((text, id) => textOf(id).childNodes[0]);
  const counts = countingWords(sandbox);
  const reindex = (entries) => {
    counts.matched = 0;
    setIndex(api, words.buildIndex(entries));
    api.refreshWordMarks();
  };

  // 字幕 reviewed: the two lines holding it.
  reindex([["日本語", "learned", null], ["字幕", "learning", "heiban"], ["食べる", "new", null]]);
  assert.deepEqual(counts, { matched: 2, segmented: 0 });
  assert.deepEqual(nodes(textOf(1)), ["shisuko-word{status=learning}:字幕"]);
  assert.equal(nodes(textOf(0))[3], "shisuko-word{status=learning}:字幕");
  assert.deepEqual([2, 3, 4].map((id) => textOf(id).childNodes[0]), [drawn[2], drawn[3], drawn[4]]);

  // 食べる learned: the line holding 食べた, by the stem; the one holding 食事 is not looked at.
  reindex([["日本語", "learned", null], ["字幕", "learning", "heiban"], ["食べる", "learned", null]]);
  assert.deepEqual(counts, { matched: 1, segmented: 0 });
  assert.deepEqual(nodes(textOf(3)), ["昨日", "shisuko-word{status=learned}:食べた"]);
  assert.equal(textOf(4).childNodes[0], drawn[4]);

  // A card deleted and one added: the lines holding either word, the line on screen among them.
  reindex([["日本語", "learned", null], ["食べる", "learned", null], ["はい", "new", null]]);
  assert.deepEqual(counts, { matched: 3, segmented: 0 });
  assert.deepEqual(nodes(textOf(1)), ["字幕"]);
  assert.deepEqual(nodes(textOf(2)), ["shisuko-word{status=new}:はい"]);
  assert.deepEqual(nodes(api.state.subText), ["shisuko-word{status=new}:はい"]);
  assert.equal(textOf(4).childNodes[0], drawn[4]);

  // The same words again: no line is looked at.
  reindex([["日本語", "learned", null], ["食べる", "learned", null], ["はい", "new", null]]);
  assert.deepEqual(counts, { matched: 0, segmented: 0 });

  // More words changed than are worth looking for in every line: every line is matched again.
  const many = [];
  for (let i = 0; i < 65; i++) many.push([`語${i}`, "new", null]);
  reindex([["日本語", "learned", null], ["食べる", "learned", null], ["はい", "new", null]].concat(many));
  assert.deepEqual(counts, { matched: 5, segmented: 0 });
  assert.deepEqual(nodes(textOf(2)), ["shisuko-word{status=new}:はい"]);
  assert.equal(rebuilds.count, 1); // never a rebuild
});

test("a cue drawn while the transcript is hidden keeps nothing of the index it was drawn under", () => {
  // The transcript hidden, as by default: a refresh visits the line on screen and no other cue,
  // so what the other cues' looks hold stays held until the video changes. With a card reviewed
  // in Anki every half minute, a look holding its index would pin one deck index per review.
  const { api, sandbox } = loadContent();
  Object.assign(api.state.settings, WORDS_ALONE, { cardStatus: true });
  subtitleBox(api, sandbox);
  const texts = ["字幕です", "日本語です", "はい", "昨日食べた", "食事"];
  merge(api, texts.map((text, id) => ({ id, start: id * 2, end: id * 2 + 1, text })));
  const indexes = [];
  for (const [i] of texts.entries()) {
    // One review per index, and one cue shown under each.
    const status = i % 2 ? "learning" : "new";
    setIndex(api, words.buildIndex([["字幕", status, null], ["日本語", "learned", null], [`語${i}`, "new", null]]));
    indexes.push(api.state.wordIndex);
    api.refreshWordMarks();
    api.setSubtitle(byRid(api, i));
  }
  const stale = indexes.slice(0, -1);
  for (const cue of api.state.cues) {
    const look = api.state.cueLooks.get(cue);
    assert.ok(look, cue.text);
    for (const value of Object.values(look)) assert.ok(!stale.includes(value), `${cue.text} keeps an index of before`);
  }
  assert.equal(api.state.wordIndexDrawn, indexes[indexes.length - 1]); // the index of now is held where it is used

  // A look from an index of before is not taken for the look of now: the cue shown again is
  // matched against the index of now, and the look it gets is good until the next index.
  const counts = countingWords(sandbox);
  api.setSubtitle(byRid(api, 0));
  assert.deepEqual(nodes(api.state.subText), ["shisuko-word{status=new}:字幕", "です"]);
  assert.deepEqual(counts, { matched: 1, segmented: 0 });
  api.setSubtitle(byRid(api, 0));
  assert.deepEqual(counts, { matched: 1, segmented: 0 });
  setIndex(api, words.buildIndex([["字幕", "learned", null]]));
  api.refreshWordMarks(); // the line on screen holds 字幕: drawn again under the index of now
  assert.deepEqual(nodes(api.state.subText), ["shisuko-word{status=learned}:字幕", "です"]);
  assert.deepEqual(counts, { matched: 2, segmented: 0 });
  setIndex(api, null);
  api.refreshWordMarks();
  assert.deepEqual(nodes(api.state.subText), [texts[0]]);
  setIndex(api, words.buildIndex([["字幕", "learned", null]]));
  api.refreshWordMarks(); // a new index after none: the look from two indexes ago is not reused
  assert.deepEqual(counts, { matched: 3, segmented: 0 });
});

test("pollWordIndex asks only with a colour on, a video, the tab visible and the interval past, one ask at a time", async () => {
  const { api, sandbox } = loadContent();
  const asks = backgroundAnswering(sandbox, [{ ok: true, unchanged: true }, { ok: true, unchanged: true }]);
  watching(api);
  await api.pollWordIndex();
  assert.equal(asks.length, 0); // both colours off
  api.state.settings.pitchAccent = true;
  sandbox.document.visibilityState = "hidden";
  await api.pollWordIndex();
  assert.equal(asks.length, 0);
  sandbox.document.visibilityState = "visible";
  // The home page, and a watch page's player kept in the DOM after leaving it: nothing to colour.
  api.state.video = null;
  await api.pollWordIndex();
  assert.equal(asks.length, 0);
  watching(api);
  api.state.videoId = null;
  await api.pollWordIndex();
  assert.equal(asks.length, 0);
  watching(api);
  // Standing by for another tab (the one-tab election, a rule about the server): the index is
  // the deck's, from Anki through the background's cache, and the lines this tab keeps want it.
  api.state.standby = true;
  await api.pollWordIndex();
  assert.equal(asks.length, 1);
  assert.deepEqual(plain(asks[0]), { type: "cardStatus", since: 0 });
  api.state.standby = false;
  await api.pollWordIndex();
  assert.equal(asks.length, 1); // asked a moment ago
  api.state.wordIndexAskedAt = Date.now() - 2_000;
  api.state.wordIndexAt = 1000;
  await api.pollWordIndex();
  assert.equal(asks.length, 2);
  assert.equal(asks[1].since, 1000);
  api.state.wordIndexAskedAt = 0;
  api.state.settings.enabled = false;
  await api.pollWordIndex();
  assert.equal(asks.length, 2); // the master switch: nothing goes out

  // An ask still out: the next tick waits for it instead of sending a second one.
  api.state.settings.enabled = true;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  sandbox.browser.runtime.sendMessage = async (msg) => {
    asks.push(msg);
    await gate;
    return { ok: true, unchanged: true };
  };
  const pending = api.pollWordIndex();
  assert.equal(asks.length, 3);
  api.state.wordIndexAskedAt = 0;
  await api.pollWordIndex();
  assert.equal(asks.length, 3);
  release();
  await pending;
  assert.equal(api.state.wordIndexInFlight, false);
});

test("pollWordIndex keeps an unchanged index, moves the stamp for the same words and rebuilds on new ones", async () => {
  const { api, sandbox } = loadContent();
  await settled();
  watching(api);
  Object.assign(api.state.settings, WORDS_ALONE, { cardStatus: true });
  subtitleBox(api, sandbox);
  merge(api, [{ id: 0, start: 0, end: 2, text: LINE }]);
  api.setSubtitle(byRid(api, 0));
  const asks = backgroundAnswering(sandbox, [
    { ok: true, deck: "Mining", automatic: true, at: 1000, entries: DECK },
    { ok: true, unchanged: true, at: 1000, deck: "Mining" },
    { ok: true, deck: "Mining", automatic: true, at: 2000, entries: DECK, stale: true },
    { ok: true, deck: "Mining", automatic: true, at: 3000, entries: [["日本語", "learning", null]] },
  ]);
  await api.pollWordIndex();
  assert.equal(api.state.wordIndexAt, 1000);
  assert.equal(api.state.wordIndex.size, 2);
  assert.equal(nodes(api.state.subText)[1], "shisuko-word{status=learned}:日本語");
  const built = api.state.wordIndex;

  api.state.wordIndexAskedAt = 0;
  await api.pollWordIndex();
  assert.equal(asks[1].since, 1000);
  assert.equal(api.state.wordIndex, built);

  // Refetched by the background and stamped anew, the same words: nothing is redrawn.
  const drawn = api.state.subText.childNodes[1];
  api.state.wordIndexAskedAt = 0;
  await api.pollWordIndex();
  assert.equal(api.state.wordIndexAt, 2000);
  assert.equal(api.state.wordIndex, built);
  assert.equal(api.state.subText.childNodes[1], drawn);

  // A card reviewed since: a new index, and the line drawn again.
  api.state.wordIndexAskedAt = 0;
  await api.pollWordIndex();
  assert.equal(asks[3].since, 2000);
  assert.equal(api.state.wordIndexAt, 3000);
  assert.equal(api.state.wordIndex.size, 1);
  assert.deepEqual(nodes(api.state.subText), ["これは", "shisuko-word{status=learning}:日本語", "の字幕です"]);
});

test("pollWordIndex drops the index when the background says off, and logs other failures once a minute", async () => {
  const { api, sandbox } = loadContent();
  await settled();
  watching(api);
  giveIndex(api, { cardStatus: true });
  subtitleBox(api, sandbox);
  api.state.toastEl = sandbox.document.createElement("div");
  merge(api, [{ id: 0, start: 0, end: 2, text: LINE }]);
  api.setSubtitle(byRid(api, 0));
  assert.equal(nodes(api.state.subText).length, 5);
  const logs = [];
  sandbox.console = { debug: (...args) => logs.push(args.join(" ")), log: () => {}, warn: () => {}, error: () => {} };
  backgroundAnswering(sandbox, [
    { ok: false, reason: "offline", error: "Anki is not running or AnkiConnect is not installed" },
    { ok: false, reason: "noDeck", error: "No card mined yet; pick a deck in the popup" },
    { ok: false, reason: "off" },
  ]);
  api.state.wordIndexAskedAt = 0;
  await api.pollWordIndex();
  assert.equal(logs.length, 1);
  assert.match(logs[0], /word colours: Anki is not running/);
  assert.equal(api.state.wordIndex.size, 2); // a failure keeps what there is
  assert.equal(nodes(api.state.subText).length, 5);
  assert.equal(api.state.toastEl.textContent, ""); // never a toast

  api.state.wordIndexAskedAt = 0;
  await api.pollWordIndex();
  assert.equal(logs.length, 1); // within the minute
  api.state.lastWordIndexLog = Date.now() - 60_000;
  api.state.wordIndexAskedAt = 0;
  await api.pollWordIndex();
  assert.equal(api.state.wordIndex, null);
  assert.equal(api.state.wordIndexAt, 0);
  assert.equal(logs.length, 1); // "off" is not a failure
  assert.deepEqual(nodes(api.state.subText), [LINE]);
  assert.equal(api.state.toastEl.textContent, "");
});

// Nothing mined yet and no deck chosen, or Anki closed since the page loaded: the background has
// no deck to answer with, but the viewer's known words, the particles and the katakana words need
// none, and used to wait for one.
const NO_DECK_LINE = "猫はコーヒーが好き";
const NO_DECK_LOOK = [
  "shisuko-word{status=learned}:猫",
  "shisuko-word{status=learned}:は",
  "shisuko-word{status=learned}:コーヒー",
  "shisuko-word{status=learned}:が",
  "好き",
];

test("with no deck to colour by, the known words, the particles and the katakana words are drawn all the same", async () => {
  for (const failure of [
    { ok: false, reason: "noDeck", error: "No card mined yet; pick a deck in the popup" },
    { ok: false, reason: "offline", error: "Anki is not running or AnkiConnect is not installed" },
  ]) {
    const { api, sandbox } = loadContent();
    await settled();
    watching(api);
    Object.assign(api.state.settings, { cardStatus: true, knownWords: "猫", katakanaKnown: true, particlesKnown: true });
    subtitleBox(api, sandbox);
    sandbox.console = { debug: () => {}, log: () => {}, warn: () => {}, error: () => {} };
    merge(api, [{ id: 0, start: 0, end: 2, text: NO_DECK_LINE }]);
    api.setSubtitle(byRid(api, 0));
    assert.deepEqual(nodes(api.state.subText), [NO_DECK_LINE]); // no answer yet
    backgroundAnswering(sandbox, [failure]);
    await api.pollWordIndex();
    assert.deepEqual(nodes(api.state.subText), NO_DECK_LOOK, failure.reason);
    // Still no deck: the stamp and the key are unset, so the first deck answer replaces it.
    assert.equal(api.state.wordEntries, null);
    assert.equal(api.state.wordIndexAt, 0);
    assert.equal(api.state.wordIndexKey, "");
  }
});

test("a known word changed with no deck in hand colours in place and asks nothing; a deck answer then replaces the list-only index, and off leaves nothing", async () => {
  const { api, sandbox, onSettingsChanged } = loadContent();
  await settled();
  watching(api);
  Object.assign(api.state.settings, { cardStatus: true, katakanaKnown: true, particlesKnown: true });
  subtitleBox(api, sandbox);
  sandbox.console = { debug: () => {}, log: () => {}, warn: () => {}, error: () => {} };
  merge(api, [{ id: 0, start: 0, end: 2, text: NO_DECK_LINE }]);
  api.setSubtitle(byRid(api, 0));
  const asks = backgroundAnswering(sandbox, [
    { ok: false, reason: "noDeck", error: "No card mined yet; pick a deck in the popup" },
    { ok: false, reason: "noDeck", error: "No card mined yet; pick a deck in the popup" },
    { ok: true, deck: "Mining", automatic: true, at: 1000, entries: [["好き", "new", null]] },
    { ok: false, reason: "off" },
  ]);
  await api.pollWordIndex();
  assert.deepEqual(nodes(api.state.subText), ["猫", ...NO_DECK_LOOK.slice(1)]); // no known word yet
  const index = api.state.wordIndex;
  // The list edited: the index of the list alone is built again, the line drawn in place.
  onSettingsChanged({ settings: { newValue: Object.assign({}, api.state.settings, { knownWords: "猫" }) } }, "local");
  assert.equal(asks.length, 1);
  assert.notEqual(api.state.wordIndex, index);
  assert.deepEqual(nodes(api.state.subText), NO_DECK_LOOK);
  // Another failure keeps it.
  const kept = api.state.wordIndex;
  api.state.wordIndexAskedAt = 0;
  await api.pollWordIndex();
  assert.equal(api.state.wordIndex, kept);
  // The first deck answer replaces it, the list going in with the deck.
  api.state.wordIndexAskedAt = 0;
  await api.pollWordIndex();
  assert.equal(api.state.wordIndexAt, 1000);
  assert.deepEqual(nodes(api.state.subText), [...NO_DECK_LOOK.slice(0, 4), "shisuko-word{status=new}:好き"]);
  // Turned off: plain text, and no list-only index put back.
  api.state.wordIndexAskedAt = 0;
  await api.pollWordIndex();
  assert.equal(api.state.wordIndex, null);
  assert.deepEqual(nodes(api.state.subText), [NO_DECK_LINE]);
});

test("a changed deck or colour starts the index over and asks for the new one at once, never while off", async () => {
  const { api, sandbox, onSettingsChanged } = loadContent();
  await settled();
  watching(api);
  giveIndex(api, { cardStatus: true });
  subtitleBox(api, sandbox);
  merge(api, [{ id: 0, start: 0, end: 2, text: LINE }]);
  api.setSubtitle(byRid(api, 0));
  api.state.wordIndexAskedAt = Date.now();
  const asks = backgroundAnswering(sandbox, [{ ok: true, unchanged: true }, { ok: true, unchanged: true }, { ok: true, unchanged: true }]);

  onSettingsChanged({ settings: { newValue: { cardStatus: true, showStatus: false } } }, "local");
  assert.equal(api.state.wordIndex.size, 2); // another setting: the index stands
  assert.equal(api.state.wordIndexAt, 1000);
  assert.equal(asks.length, 0);

  onSettingsChanged({ settings: { newValue: { cardStatus: true, cardStatusDeck: "Vocab" } } }, "local");
  assert.equal(api.state.wordIndex, null);
  assert.equal(api.state.wordIndexAt, 0);
  assert.equal(api.state.wordIndexKey, "");
  assert.deepEqual(nodes(api.state.subText), [LINE]); // plain again at once
  assert.equal(asks.length, 1);
  assert.equal(asks[0].since, 0);
  await settled(); // the answer is back

  setIndex(api, words.buildIndex(DECK));
  onSettingsChanged({ settings: { newValue: { cardStatus: false, cardStatusDeck: "Vocab" } } }, "local");
  assert.equal(api.state.wordIndex, null); // turned off: dropped, nothing asked
  assert.equal(asks.length, 1);

  onSettingsChanged({ settings: { newValue: { enabled: false, cardStatus: true, cardStatusDeck: "Other" } } }, "local");
  assert.equal(asks.length, 1); // the master switch off: a deck change asks nothing either

  onSettingsChanged({ settings: { newValue: { pitchAccent: true, ankiPitchField: "Pitch" } } }, "local");
  assert.equal(asks.length, 2);
  await settled();
  setIndex(api, words.buildIndex(DECK));
  api.state.wordIndexAskedAt = Date.now();
  onSettingsChanged({ settings: { newValue: { pitchAccent: true, ankiPitchField: "Pitch", ankiWordField: "Word" } } }, "local");
  assert.equal(api.state.wordIndex, null); // the words were read through the old field
  assert.equal(asks.length, 3);
  await settled();

  // The same change reaches every YouTube tab; one without a video has nothing to colour.
  api.state.video = null;
  onSettingsChanged({ settings: { newValue: { pitchAccent: true, ankiPitchField: "Accent" } } }, "local");
  assert.equal(asks.length, 3);
});

test("an answer to an ask from before a deck change is thrown away, and the new deck asked for", async () => {
  const { api, sandbox, onSettingsChanged } = loadContent();
  await settled();
  watching(api);
  api.state.settings.cardStatus = true;
  subtitleBox(api, sandbox);
  merge(api, [{ id: 0, start: 0, end: 2, text: LINE }]);
  api.setSubtitle(byRid(api, 0));
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const asks = [];
  sandbox.browser.runtime.sendMessage = async (msg) => {
    if (msg.type !== "cardStatus") return { ok: true };
    asks.push(msg);
    if (asks.length > 1) return { ok: true, unchanged: true };
    await gate; // the background is fetching a large deck
    return { ok: true, deck: "Old", automatic: false, at: 1000, entries: DECK };
  };
  const pending = api.pollWordIndex();
  assert.equal(asks.length, 1);
  // The viewer picks another deck while that one is still being fetched.
  onSettingsChanged({ settings: { newValue: { cardStatus: true, cardStatusDeck: "New" } } }, "local");
  assert.equal(asks.length, 1); // an ask is out: no second one
  release();
  await pending;
  assert.equal(api.state.wordIndex, null); // the old deck's words never colour the new deck's lines
  assert.equal(api.state.wordIndexAt, 0);
  assert.deepEqual(nodes(api.state.subText), [LINE]);
  assert.equal(api.state.wordIndexInFlight, false);
  await api.pollWordIndex(); // the next tick asks for the new deck from the start
  assert.equal(asks.length, 2);
  assert.equal(asks[1].since, 0);
});

test("the master switch off: syncTick sends nothing, the deck index included", async () => {
  const { api, sent } = loadContent();
  await settled();
  api.state.video = { currentTime: 0, paused: false };
  api.state.settings.cardStatus = true;
  api.state.settings.pitchAccent = true;
  api.state.settings.enabled = false;
  const before = sent.length;
  api.syncTick();
  assert.equal(sent.length, before);
  api.state.settings.enabled = true;
  api.syncTick();
  assert.deepEqual(plain(sent.slice(before).map((m) => m.type)), ["cardStatus", "syncTab"]);
  assert.equal(sent[before].since, 0);
});

test("a new server session drops the cues but not the deck index", async () => {
  const { api, sandbox } = loadContent();
  await settled();
  giveIndex(api, { cardStatus: true });
  serverAnswering(sandbox, [
    { status: "ready", session: "a", cues: [cue(0, "旧一")], next: 1 },
    { status: "ready", session: "b", cues: [], next: 1 },
  ]);
  api.state.videoId = "abcdef1234";
  api.state.video = { currentTime: 0.5, paused: true };
  await api.sync();
  await api.sync();
  assert.deepEqual(plain(api.state.cues), []);
  assert.equal(api.state.wordIndex.size, 2);
  assert.equal(api.state.wordIndexAt, 1000);
});

// ------------------------------------------------------------------ known words

// What content.js hands the matcher: the entries and the known list buildIndex() gets, and the
// options markWords() gets; both delegate to the real functions.
function recordingWords(sandbox) {
  const real = sandbox.SHISUKO_WORDS;
  const calls = { built: [], marked: [] };
  sandbox.SHISUKO_WORDS = Object.assign({}, real, {
    buildIndex: (entries, known) => {
      calls.built.push({ entries: plain(entries), known: plain(known) });
      return real.buildIndex(entries, known);
    },
    markWords: (text, index, starts, opts) => {
      calls.marked.push({ text, opts: plain(opts) });
      return real.markWords(text, index, starts, opts);
    },
  });
  return calls;
}

test("knownList reads the setting one word per line, trimmed, blank lines out, each once", () => {
  const { api } = loadContent();
  assert.deepEqual(plain(api.knownList({ knownWords: "" })), []);
  assert.deepEqual(plain(api.knownList({})), []);
  assert.deepEqual(plain(api.knownList({ knownWords: "  食べる  \n\n東京駅\n 食べる\n   \n日本語" })), ["食べる", "東京駅", "日本語"]);
  assert.deepEqual(plain(api.knownList({ knownWords: 42 })), []);
});

test("the deck index is built with the known list, and the katakana and particle switches reach the matcher", async () => {
  const { api, sandbox } = loadContent();
  await settled();
  watching(api);
  api.state.settings.cardStatus = true;
  api.state.settings.particlesKnown = true;
  api.state.settings.knownWords = "テスト\nはい";
  subtitleBox(api, sandbox);
  const calls = recordingWords(sandbox);
  backgroundAnswering(sandbox, [{ ok: true, deck: "Mining", automatic: true, at: 1000, entries: DECK }]);
  merge(api, [{ id: 0, start: 0, end: 2, text: LINE }]);
  api.setSubtitle(byRid(api, 0));
  await api.pollWordIndex();
  assert.deepEqual(calls.built, [{ entries: DECK, known: ["テスト", "はい"] }]);
  assert.deepEqual(plain(api.state.wordEntries), DECK); // kept, for a list that changes
  // Katakana as the deck says (the default), particles counted as known (switched on above), the
  // names plain (the default).
  assert.deepEqual(calls.marked, [{ text: LINE, opts: { katakana: false, particles: true, names: false } }]);
  // Each switch is part of a look: flipped, the line is matched again with it, and once only.
  api.state.settings.katakanaKnown = true;
  api.refreshWordMarks();
  assert.deepEqual(calls.marked.slice(1), [{ text: LINE, opts: { katakana: true, particles: true, names: false } }]);
  api.refreshWordMarks();
  assert.equal(calls.marked.length, 2);
  api.state.settings.particlesKnown = false;
  api.refreshWordMarks();
  assert.deepEqual(calls.marked.slice(2), [{ text: LINE, opts: { katakana: true, particles: false, names: false } }]);
  api.refreshWordMarks();
  assert.equal(calls.marked.length, 3);
  api.renderText(sandbox.document.createElement("span"), byRid(api, 0));
  assert.equal(calls.marked.length, 3); // the look under the switches of now is on record
});

test("a known list that changed builds the index again from the deck in hand, asks nothing, and redraws the lines it changes", async () => {
  const { api, sandbox, onSettingsChanged } = loadContent();
  await settled();
  watching(api);
  giveIndex(api, { cardStatus: true, showTranscript: true });
  api.state.wordEntries = plain(DECK);
  const rebuilds = overlay(api, sandbox);
  merge(api, [{ id: 0, start: 0, end: 2, text: LINE }, { id: 1, start: 3, end: 4, text: "はい" }, { id: 2, start: 5, end: 6, text: "字幕" }]);
  api.setSubtitle(byRid(api, 1));
  api.refreshWordMarks(); // the index on record as drawn, so the next refresh looks for what changed
  const lines = [0, 1, 2].map((id) => lineOf(api, id).childNodes[1]);
  const drawn = lines.map((text) => text.childNodes[0]);
  assert.deepEqual(nodes(lines[1]), ["はい"]);
  const asks = backgroundAnswering(sandbox, []);
  const calls = recordingWords(sandbox);
  const base = Object.assign({}, api.state.settings);
  const serial = api.state.wordIndexSerial;

  onSettingsChanged({ settings: { newValue: Object.assign({}, base, { knownWords: "はい" }) } }, "local");
  assert.deepEqual(calls.built, [{ entries: DECK, known: ["はい"] }]);
  assert.equal(asks.length, 0); // the deck is the same: nothing asked
  assert.equal(api.state.wordIndexAt, 1000); // the stamp stands, the index moved on
  assert.equal(api.state.wordIndexSerial, serial + 1);
  assert.equal(rebuilds.count, 1); // in place, never a rebuild
  // Once the matcher takes the list, the line holding the word is drawn again (matched once: the
  // line on screen and its transcript line share the cue's look) and the others keep their
  // nodes: only the lines the two indexes disagree on are matched.
  const known = api.state.wordIndex.exact.get("はい");
  if (known) {
    assert.equal(known.status, "learned");
    assert.deepEqual(nodes(api.state.subText), ["shisuko-word{status=learned}:はい"]);
    assert.deepEqual(nodes(lines[1]), ["shisuko-word{status=learned}:はい"]);
    assert.deepEqual(calls.marked.map((c) => c.text), ["はい"]);
  }
  assert.equal(lines[0].childNodes[0], drawn[0]);
  assert.equal(lines[2].childNodes[0], drawn[2]);

  // The katakana switch: no new index, every cue looked at again (once: the line on screen and
  // its transcript line share the cue's look) in place, none rebuilt.
  calls.marked.length = 0;
  onSettingsChanged({ settings: { newValue: Object.assign({}, base, { knownWords: "はい", katakanaKnown: true }) } }, "local");
  assert.equal(calls.built.length, 1);
  assert.equal(asks.length, 0);
  const opts = { katakana: true, particles: false, names: false };
  assert.deepEqual(calls.marked.map((c) => c.opts), [opts, opts, opts]);
  assert.equal(rebuilds.count, 1);
  assert.equal(lines[0].childNodes[0], drawn[0]); // no katakana in it: the same nodes
  assert.equal(lines[2].childNodes[0], drawn[2]);

  // A deck change still drops the index and asks; the list goes into the index the answer builds.
  backgroundAnswering(sandbox, [{ ok: true, deck: "Vocab", automatic: false, at: 2000, entries: DECK }]);
  onSettingsChanged({ settings: { newValue: Object.assign({}, base, { knownWords: "はい", katakanaKnown: true, cardStatusDeck: "Vocab" }) } }, "local");
  assert.equal(api.state.wordIndex, null);
  assert.equal(api.state.wordEntries, null);
  await settled();
  assert.deepEqual(calls.built[1], { entries: DECK, known: ["はい"] });
  await settled();
});

// ------------------------------------------------------------------ the particle switch

// Off by default. Switched on, a particle counts as known and is drawn green wherever it stands, between the
// deck's words; off, a line colours the deck's words alone. It is an option of the matcher, not
// part of the index, so a change of it asks the background nothing and keeps the index.
const PARTICLES_KNOWN = [
  "shisuko-word{status=learned}:これ",
  "shisuko-word{status=learned}:は",
  "shisuko-word{status=learned}:日本語",
  "shisuko-word{status=learned}:の",
  "shisuko-word{status=new}:字幕",
  "shisuko-word{status=learned}:です",
];
const WORDS_ONLY = ["これは", "shisuko-word{status=learned}:日本語", "の", "shisuko-word{status=new}:字幕", "です"];

test("particles count as known once switched on: green between the deck's words, and only with the card colours on", () => {
  const { api, sandbox } = loadContent();
  assert.equal(api.state.settings.particlesKnown, false);
  giveIndex(api, { cardStatus: true, particlesKnown: true });
  const el = sandbox.document.createElement("span");
  api.renderText(el, cue(0, LINE));
  assert.deepEqual(nodes(el), PARTICLES_KNOWN);
  assert.equal(el.textContent, LINE);
  // A particle has a state and no pitch: with the pitch alone it is text like the rest.
  Object.assign(api.state.settings, { cardStatus: false, pitchAccent: true });
  api.renderText(el, cue(0, LINE));
  assert.deepEqual(nodes(el), ["これは日本語の", "shisuko-word{pitch=heiban}:字幕", "です"]);
  // Off: the words alone, as 0.12.0 drew them.
  Object.assign(api.state.settings, { cardStatus: true, pitchAccent: false, particlesKnown: false });
  api.renderText(el, cue(0, LINE));
  assert.deepEqual(nodes(el), WORDS_ONLY);
});

test("the particle switch redraws in place: no ask, the index kept, new nodes only for the lines holding a particle", async () => {
  const { api, sandbox, onSettingsChanged } = loadContent();
  await settled();
  watching(api);
  giveIndex(api, { cardStatus: true, showTranscript: true, particlesKnown: true });
  api.state.wordEntries = plain(DECK);
  const rebuilds = overlay(api, sandbox);
  merge(api, [{ id: 0, start: 0, end: 2, text: LINE }, { id: 1, start: 3, end: 4, text: "はい" }, { id: 2, start: 5, end: 6, text: "字幕" }]);
  api.setSubtitle(byRid(api, 0));
  api.refreshWordMarks(); // the index on record as drawn
  const lines = [0, 1, 2].map((id) => lineOf(api, id).childNodes[1]);
  const drawn = lines.map((text) => text.childNodes[0]);
  assert.deepEqual(nodes(api.state.subText), PARTICLES_KNOWN);
  assert.deepEqual(nodes(lines[0]), PARTICLES_KNOWN);
  assert.deepEqual(nodes(lines[1]), ["はい"]); // no particle: one word ICU keeps whole
  const asks = backgroundAnswering(sandbox, []);
  const calls = recordingWords(sandbox);
  const index = api.state.wordIndex;
  const serial = api.state.wordIndexSerial;
  const base = Object.assign({}, api.state.settings);

  onSettingsChanged({ settings: { newValue: Object.assign({}, base, { particlesKnown: false }) } }, "local");
  assert.equal(asks.length, 0); // the deck is the same: nothing asked
  assert.equal(calls.built.length, 0); // nor built again
  assert.equal(api.state.wordIndex, index);
  assert.equal(api.state.wordIndexSerial, serial);
  assert.equal(api.state.wordIndexAt, 1000);
  assert.equal(rebuilds.count, 1); // in place, never a rebuild
  // Every cue matched again, once (the line on screen and its transcript line share the look).
  const off = { katakana: false, particles: false, names: false };
  assert.deepEqual(calls.marked.map((c) => c.opts), [off, off, off]);
  assert.deepEqual(nodes(api.state.subText), WORDS_ONLY);
  assert.deepEqual(nodes(lines[0]), WORDS_ONLY);
  assert.equal(lines[1].childNodes[0], drawn[1]); // no particle in them: the same nodes
  assert.equal(lines[2].childNodes[0], drawn[2]);

  // On again: the particles come back, the index still the same.
  calls.marked.length = 0;
  onSettingsChanged({ settings: { newValue: Object.assign({}, base) } }, "local");
  assert.equal(calls.marked.length, 3);
  assert.equal(calls.built.length, 0);
  assert.equal(asks.length, 0);
  assert.equal(api.state.wordIndex, index);
  assert.deepEqual(nodes(api.state.subText), PARTICLES_KNOWN);
  assert.deepEqual(nodes(lines[0]), PARTICLES_KNOWN);
  assert.equal(lines[1].childNodes[0], drawn[1]);
  assert.equal(rebuilds.count, 1);
});

// ------------------------------------------------------------------ the name switch

// Off by default: no card stands behind a name or Latin text, so it is drawn as the text around it.
// On, it is blue ("proper"). Like the particle switch it is an option of the matcher: a change asks
// the background nothing, keeps the index and redraws only the lines holding a name.
const NAME_LINE = "OKよ。";

test("the name switch: names plain by default, blue once switched on, redrawn in place with no ask", async () => {
  const { api, sandbox, onSettingsChanged } = loadContent();
  await settled();
  watching(api);
  assert.equal(api.state.settings.properNames, false);
  giveIndex(api, { cardStatus: true, showTranscript: true });
  api.state.wordEntries = plain(DECK);
  const rebuilds = overlay(api, sandbox);
  merge(api, [{ id: 0, start: 0, end: 2, text: NAME_LINE }, { id: 1, start: 3, end: 4, text: LINE }]);
  api.setSubtitle(byRid(api, 0));
  api.refreshWordMarks(); // the index on record as drawn
  const lines = [0, 1].map((id) => lineOf(api, id).childNodes[1]);
  const drawn = lines.map((text) => text.childNodes[0]);
  assert.deepEqual(nodes(api.state.subText), [NAME_LINE]);
  assert.deepEqual(nodes(lines[0]), [NAME_LINE]);
  assert.deepEqual(nodes(lines[1]), WORDS_ONLY);
  const asks = backgroundAnswering(sandbox, []);
  const calls = recordingWords(sandbox);
  const index = api.state.wordIndex;
  const serial = api.state.wordIndexSerial;
  const base = Object.assign({}, api.state.settings);

  onSettingsChanged({ settings: { newValue: Object.assign({}, base, { properNames: true }) } }, "local");
  assert.equal(asks.length, 0);
  assert.equal(calls.built.length, 0);
  assert.equal(api.state.wordIndex, index);
  assert.equal(api.state.wordIndexSerial, serial);
  assert.equal(rebuilds.count, 1); // in place, never a rebuild
  const on = { katakana: false, particles: false, names: true };
  assert.deepEqual(calls.marked.map((c) => c.opts), [on, on]);
  const blue = ["shisuko-word{status=proper}:OK", "よ。"];
  assert.deepEqual(nodes(api.state.subText), blue);
  assert.deepEqual(nodes(lines[0]), blue);
  assert.equal(lines[1].childNodes[0], drawn[1]); // no name in it: the same nodes

  // Blue needs the card colours: with the pitch alone a name is text like the rest.
  const el = sandbox.document.createElement("span");
  Object.assign(api.state.settings, { cardStatus: false, pitchAccent: true });
  api.renderText(el, byRid(api, 0));
  assert.deepEqual(nodes(el), [NAME_LINE]);
  Object.assign(api.state.settings, { cardStatus: true, pitchAccent: false });

  // Off again: plain, still nothing asked.
  onSettingsChanged({ settings: { newValue: Object.assign({}, base) } }, "local");
  assert.equal(asks.length, 0);
  assert.equal(calls.built.length, 0);
  assert.deepEqual(nodes(api.state.subText), [NAME_LINE]);
  assert.deepEqual(nodes(lines[0]), [NAME_LINE]);
  assert.equal(rebuilds.count, 1);
});

// Off, the lines keep their colours under the hidden root. A change of the list or a switch while
// off used to draw every coloured line of the hidden transcript as plain text, in every tab, and
// every one of them again once the add-on was back on.
test("the known list and the switches changed while off redraw nothing until the add-on is on, and then only the lines they changed", async () => {
  const { api, sandbox, onSettingsChanged } = loadContent();
  await settled();
  watching(api);
  giveIndex(api, { cardStatus: true, showTranscript: true });
  api.state.wordEntries = plain(DECK);
  overlay(api, sandbox);
  merge(api, [
    { id: 0, start: 0, end: 2, text: LINE },
    { id: 1, start: 3, end: 4, text: "はい" },
    { id: 2, start: 5, end: 6, text: "字幕" },
    { id: 3, start: 7, end: 8, text: "コーヒー" },
  ]);
  api.setSubtitle(byRid(api, 2));
  api.refreshWordMarks(); // the index on record as drawn
  const lines = [0, 1, 2, 3].map((id) => lineOf(api, id).childNodes[1]);
  const before = lines.map((text) => [...text.childNodes]);
  const looks = lines.map((text) => nodes(text));
  assert.deepEqual(looks[0], WORDS_ONLY);
  const calls = recordingWords(sandbox);
  const off = Object.assign({}, api.state.settings, { enabled: false });
  onSettingsChanged({ settings: { newValue: off } }, "local");
  for (const patch of [{ particlesKnown: true }, { katakanaKnown: true }, { knownWords: "はい" }]) {
    Object.assign(off, patch);
    onSettingsChanged({ settings: { newValue: Object.assign({}, off) } }, "local");
    assert.equal(calls.marked.length, 0, JSON.stringify(patch));
    lines.forEach((text, i) => assert.deepEqual([...text.childNodes], before[i], JSON.stringify(patch)));
  }
  assert.deepEqual(calls.built.map((c) => c.known), [["はい"]]); // the index is ready for the switch
  // On again: the lines holding a particle, the known word or a katakana word are drawn anew; the
  // line holding none keeps its nodes, matched again for the switches and found unchanged.
  onSettingsChanged({ settings: { newValue: Object.assign({}, off, { enabled: true }) } }, "local");
  assert.deepEqual(nodes(lines[0]), PARTICLES_KNOWN);
  assert.deepEqual(nodes(lines[1]), ["shisuko-word{status=learned}:はい"]);
  assert.deepEqual(nodes(lines[3]), ["shisuko-word{status=learned}:コーヒー"]);
  assert.deepEqual([...lines[2].childNodes], before[2]);
  assert.equal(calls.marked.length, 4); // each line once
});

// The overlay as the shortcut finds it: a subtitle on screen and a transcript line, both drawn
// through renderText, and the pointer's caret put where a test says (Firefox's API; Chrome's is
// read the same way).
function pointing(loaded, text, settings) {
  const { api, sandbox } = loaded;
  Object.assign(api.state.settings, settings || {});
  api.state.toastEl = sandbox.document.createElement("div");
  api.state.transcriptList = sandbox.document.createElement("div");
  api.state.subBox = sandbox.document.createElement("div");
  api.state.subText = sandbox.document.createElement("span");
  api.state.subText.className = "shisuko-subtext";
  api.state.subBox.appendChild(api.state.subText);
  merge(api, [{ id: 0, start: 0, end: 2, text }]);
  api.setSubtitle(byRid(api, 0));
  api.onPlayerMouseMove({ clientX: 100, clientY: 200, target: api.state.subText }); // over the player
  const caret = (node, offset) => {
    sandbox.document.caretPositionFromPoint = (x, y) => {
      assert.deepEqual([x, y], [100, 200]);
      return { offsetNode: node, offset };
    };
  };
  const saves = () => loaded.sent.filter((m) => m.type === "saveSettings").map((m) => plain(m.settings));
  const toast = () => api.state.toastEl.textContent;
  // A child of the line on screen (or of `el`) by its text, read live: a render replaces the
  // child list, and which index a word sits at depends on the matcher's rules for the words
  // around it, not on the test.
  const nodeOf = (text, el = api.state.subText) => {
    const node = el.childNodes.find((n) => n.textContent === text);
    assert.ok(node, `no node "${text}" in ${JSON.stringify(nodes(el))}`);
    return node;
  };
  // The characters' boxes, for a page that has them (the harness has none until this is called):
  // every character of what is drawn in `el` 20 px wide on one row, the one at `index` holding
  // the pointer (x 100) in its right half, 85 to 105.
  const boxes = (index, el = api.state.subText) => {
    sandbox.document.createRange = () => {
      let at = NaN;
      return {
        setStart: (node, offset) => {
          at = drawnIndex(el, node, offset);
        },
        setEnd: () => {},
        getBoundingClientRect: () => {
          const left = 85 + (at - index) * 20;
          return { left, right: left + 20, top: 190, bottom: 210 };
        },
      };
    };
  };
  return { caret, boxes, saves, toast, nodeOf };
}

// The index in what is drawn in `el` of the position `offset` in `node`, a text node of it or of
// one of its word spans.
function drawnIndex(el, node, offset) {
  let at = 0;
  for (const child of el.childNodes) {
    if (child === node || (child.nodeType === 1 && child.childNodes[0] === node)) return at + offset;
    at += child.textContent.length;
  }
  throw new Error("a range in a node the line does not hold");
}

test("Alt+Shift+K marks the word under the pointer as known: a word span, plain text, a verb by its stem", async () => {
  const loaded = withIndex({ cardStatus: true });
  const { api, sandbox, onCommand } = loaded;
  const { caret, saves, toast, nodeOf } = pointing(loaded, LINE);
  const word = nodeOf("字幕");
  assert.equal(word.className, "shisuko-word");
  caret(word.childNodes[0], 1); // in the span's text node
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves(), [{ knownWords: "字幕" }]);
  assert.equal(toast(), "字幕 marked as known");
  assert.equal(api.state.toastEl.className, "shisuko-toast shisuko-toast-ok");
  // Plain text: the ICU segment under the caret (これ|は). The line's first node is text
  // (これ, with は as it is drawn now); a caret at its end is the position after it.
  const head = api.state.subText.childNodes[0];
  assert.equal(head.nodeType, 3);
  assert.ok(head.textContent.startsWith("これ"));
  caret(head, 1);
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves()[1], { knownWords: "これ" });
  // A particle is no word for the list: the index drops it (as it drops a card for one), so it
  // would colour nothing, and the toast says what does decide its colour instead of claiming it.
  caret(head, 2);
  onCommand({ type: "command", name: "mark-known" });
  assert.equal(saves().length, 2);
  assert.equal(toast(), 'は is a particle: the "Particles count as known" switch decides its colour');
  assert.equal(api.state.toastEl.className, "shisuko-toast shisuko-toast-warn");
  // A caret on the span itself, or the element (between two children), counts its children.
  caret(nodeOf("日本語"), 0);
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves()[2], { knownWords: "日本語" });
  caret(api.state.subText, api.state.subText.childNodes.indexOf(nodeOf("日本語")));
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves()[3], { knownWords: "日本語" });
  // A conjugated form found by its stem goes on the list as the deck's word.
  setIndex(api, words.buildIndex([["食べる", "new", null]]));
  merge(api, [{ id: 1, start: 3, end: 5, text: "昨日食べた" }]);
  api.setSubtitle(byRid(api, 1));
  assert.deepEqual(nodes(api.state.subText), ["昨日", "shisuko-word{status=new}:食べた"]);
  caret(api.state.subText.childNodes[1].childNodes[0], 2);
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves()[4], { knownWords: "食べる" });
  assert.equal(toast(), "食べる marked as known");
  // Plain text after a kanji ICU cut off its okurigana: the hiragana segments after it are joined
  // (走|っ|た), and the deck's word is used when it knows the form.
  merge(api, [{ id: 2, start: 6, end: 8, text: "今日は走った" }]);
  api.setSubtitle(byRid(api, 2));
  assert.deepEqual(nodes(api.state.subText), ["今日は走った"]);
  caret(api.state.subText.childNodes[0], 3);
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves()[5], { knownWords: "走った" });
  setIndex(api, words.buildIndex([["走る", "new", null], ["走", "learned", null]]));
  api.refreshWordMarks();
  caret(api.state.subText.childNodes[1].childNodes[0], 0);
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves()[6], { knownWords: "走る" }); // the verb's span, not the one-kanji word's
  assert.equal(sandbox.document.caretPositionFromPoint.length, 2);
  await settled();
});

// The one-kanji word is the one the shortcut is most for (a noun the deck lacks), and the
// hiragana after it is its particle as often as a verb's okurigana.
test("Alt+Shift+K on a one-kanji word in plain text marks the kanji, not the particles and words after it", async () => {
  const loaded = withIndex({ cardStatus: true });
  const { api, onCommand } = loaded;
  const { caret, saves, toast } = pointing(loaded, "私はこれが好き");
  assert.deepEqual(nodes(api.state.subText), ["私はこれが好き"]);
  caret(api.state.subText.childNodes[0], 0);
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves(), [{ knownWords: "私" }]); // was 私はこれが
  assert.equal(toast(), "私 marked as known");
  const lines = [
    ["猫がいる", "猫"],
    ["家にいます", "家"],
    ["本を読んだ", "本"],
    ["前から", "前"],
    ["食べてから", "食べて"], // the okurigana and its て, up to the particle
    ["聞いてね", "聞いて"],
  ];
  lines.forEach(([text, word], i) => {
    merge(api, [{ id: i + 1, start: 3 * (i + 1), end: 3 * (i + 1) + 2, text }]);
    api.setSubtitle(byRid(api, i + 1));
    caret(api.state.subText.childNodes[0], 0);
    onCommand({ type: "command", name: "mark-known" });
    assert.deepEqual(saves()[i + 1], { knownWords: word }, text);
  });
  await settled();
});

// caretPositionFromPoint and caretRangeFromPoint answer the gap between two characters nearest
// the point, the gap after a character over its right half. Read as the character after the gap,
// the right half of 走 was っ, which went on the list and turned every っ ICU cuts off green.
test("Alt+Shift+K reads the character the pointer is on: its right half is not the gap after it", async () => {
  const loaded = withIndex({ cardStatus: true });
  const { api, onCommand } = loaded;
  const { caret, boxes, saves, toast, nodeOf } = pointing(loaded, "今日は走った");
  setIndex(api, words.buildIndex([["今日", "learned", null], ["好き", "learned", null]]));
  api.refreshWordMarks();
  assert.deepEqual(nodes(api.state.subText), ["shisuko-word{status=learned}:今日", "は走った"]);
  const tail = nodeOf("は走った");
  // The right half of 走: the caret API answers the gap after it, and 走's box holds the point.
  boxes(3);
  caret(tail, 2);
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves(), [{ knownWords: "走った" }]); // was っ
  // The left half: the gap before it, and the character after the gap is the one.
  caret(tail, 1);
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves()[1], { knownWords: "走った" });
  // The right half of a span's last character is the span.
  boxes(1);
  caret(nodeOf("今日").childNodes[0], 2);
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves()[2], { knownWords: "今日" });
  // Neither box holds the point (between two rows, past the end): the gap read as before.
  boxes(99);
  caret(tail, 1);
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves()[3], { knownWords: "走った" });

  // The gap at a span's end, answered in the span's node (Chrome may answer either node) for the
  // left half of the plain character after it: that character, not the span.
  merge(api, [{ id: 1, start: 3, end: 5, text: "今日走った" }]);
  api.setSubtitle(byRid(api, 1));
  assert.deepEqual(nodes(api.state.subText), ["shisuko-word{status=learned}:今日", "走った"]);
  boxes(2);
  caret(nodeOf("今日").childNodes[0], 2);
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves()[4], { knownWords: "走った" }); // was 今日
  // The right half of a plain word before a particle's span: the word, not the particle.
  api.state.settings.particlesKnown = true;
  merge(api, [{ id: 2, start: 6, end: 8, text: "猫が好き" }]);
  api.setSubtitle(byRid(api, 2));
  assert.deepEqual(nodes(api.state.subText), ["猫", "shisuko-word{status=learned}:が", "shisuko-word{status=learned}:好き"]);
  boxes(0);
  caret(nodeOf("猫"), 1);
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves()[5], { knownWords: "猫" });
  assert.equal(toast(), "猫 marked as known");
  await settled();
});

// お|風呂 is drawn [お][風呂], one word to the eye: pointed at, the prefix means the word. A
// particle drawn green goes nowhere, and one already on the list (typed in the popup) comes off.
test("Alt+Shift+K on an honorific prefix marks the word it fronts, and a particle span is refused", async () => {
  const loaded = withIndex({ cardStatus: true });
  const { api, onCommand } = loaded;
  const { caret, saves, toast, nodeOf } = pointing(loaded, "お風呂に入る");
  setIndex(api, words.buildIndex([["風呂", "new", null]]));
  api.refreshWordMarks();
  assert.deepEqual(nodes(api.state.subText), ["shisuko-word{status=new}:お", "shisuko-word{status=new}:風呂", "に入る"]);
  caret(nodeOf("お").childNodes[0], 0);
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves(), [{ knownWords: "風呂" }]); // was お
  assert.equal(toast(), "風呂 marked as known");
  // Plain text, the deck without the word: the segment after the prefix.
  setIndex(api, words.buildIndex(DECK));
  api.refreshWordMarks();
  assert.deepEqual(nodes(api.state.subText), ["お風呂に入る"]);
  caret(api.state.subText.childNodes[0], 0);
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves()[1], { knownWords: "風呂" });

  // A particle counted as known, drawn green: nothing saved, and the toast says why.
  api.state.settings.particlesKnown = true;
  setIndex(api, words.buildIndex([["今日", "learned", null]]));
  merge(api, [{ id: 1, start: 3, end: 5, text: "今日は晴れ" }]);
  api.setSubtitle(byRid(api, 1));
  assert.deepEqual(nodes(api.state.subText), ["shisuko-word{status=learned}:今日", "shisuko-word{status=learned}:は", "晴れ"]);
  caret(nodeOf("は").childNodes[0], 0);
  onCommand({ type: "command", name: "mark-known" });
  assert.equal(saves().length, 2);
  assert.equal(toast(), 'は is a particle: the "Particles count as known" switch decides its colour');
  assert.equal(api.state.toastEl.className, "shisuko-toast shisuko-toast-warn");
  // On the list already: it comes off.
  api.state.settings.knownWords = "は\n猫";
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves()[2], { knownWords: "猫" });
  assert.equal(toast(), "は is no longer marked as known");
  await settled();
});

// The transcript sits inside the player, so the last move before the pointer leaves is often over
// a line; the list scrolls on without it and the subtitle moves on, and what is at that place
// then is no word the viewer pointed at.
test("Alt+Shift+K with the pointer gone from the player marks nothing, unless a hover pause keeps the line where it was", async () => {
  const loaded = withIndex({ cardStatus: true });
  const { api, sandbox, onCommand } = loaded;
  const { caret, saves, toast, nodeOf } = pointing(loaded, LINE);
  caret(nodeOf("字幕").childNodes[0], 0);
  api.onPlayerMouseLeave({});
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves(), []);
  assert.equal(toast(), "No word under the pointer");
  // A selection in the subtitle still counts: Yomitan's, with the pointer in its popup.
  sandbox.document.getSelection = () => ({ isCollapsed: false, rangeCount: 1, getRangeAt: () => ({ commonAncestorContainer: nodeOf("日本語") }), toString: () => "日本語" });
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves(), [{ knownWords: "日本語" }]);
  sandbox.document.getSelection = () => null;
  // The video paused by the hover, waiting for the pointer gone to a dictionary popup: the line
  // is where it was, and so is the word.
  api.state.hoverPaused = true;
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves()[1], { knownWords: "字幕" });
  api.state.hoverPaused = false;
  // Back over the player: the pointer counts again.
  api.onPlayerMouseMove({ clientX: 100, clientY: 200, target: api.state.subText });
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves()[2], { knownWords: "字幕" });
  await settled();
});

test("Alt+Shift+K takes a word selected in the subtitle or the transcript first, and a word already on the list comes off it", async () => {
  const loaded = withIndex({ cardStatus: true, knownWords: "東京駅\n字幕" });
  const { api, sandbox, onCommand } = loaded;
  const { caret, saves, toast, nodeOf } = pointing(loaded, LINE);
  caret(nodeOf("日本語").childNodes[0], 0); // the pointer is on 日本語
  const select = (text, node) => {
    sandbox.document.getSelection = () => ({ isCollapsed: false, rangeCount: 1, getRangeAt: () => ({ commonAncestorContainer: node }), toString: () => text });
  };
  // Trimmed, and the deck's own word for it, as under the pointer.
  select("  日本語の  ", nodeOf("日本語"));
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves(), [{ knownWords: "東京駅\n字幕\n日本語" }]);
  assert.equal(toast(), "日本語 marked as known");
  // A selection outside the overlay, over two lines, or too long, is not it: the pointer is.
  select("日本語", sandbox.document.createElement("div"));
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves()[1], { knownWords: "東京駅\n字幕\n日本語" });
  const line = api.transcriptLine(byRid(api, 0));
  api.state.transcriptList.appendChild(line);
  select("日本語\n字幕", line.childNodes[1]);
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves()[2], { knownWords: "東京駅\n字幕\n日本語" });
  select("あ".repeat(41), line.childNodes[1]);
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves()[3], { knownWords: "東京駅\n字幕\n日本語" });
  select("。", line.childNodes[1]);
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves()[4], { knownWords: "東京駅\n字幕\n日本語" });
  // On the list already: off it goes, the rest of the list as it was.
  sandbox.document.getSelection = () => null;
  caret(nodeOf("字幕").childNodes[0], 0);
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves()[5], { knownWords: "東京駅" });
  assert.equal(toast(), "字幕 is no longer marked as known");
  // The pointer over a transcript line's text finds the line's cue.
  caret(nodeOf("日本語", line.childNodes[1]).childNodes[0], 1); // 日本語 in the line
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves()[6], { knownWords: "東京駅\n字幕\n日本語" });
  // Yomitan selects the text it scanned while its popup is up, the form the line holds: the
  // deck's word for it goes on the list, which colours every form (食べた alone would colour
  // only 食べた), and a word on the list selected comes off it.
  setIndex(api, words.buildIndex([["食べる", "new", null], ["字幕", "new", null]]));
  merge(api, [{ id: 1, start: 3, end: 5, text: "昨日食べた" }]);
  api.setSubtitle(byRid(api, 1));
  select("食べた", api.state.subText);
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves()[7], { knownWords: "東京駅\n字幕\n食べる" });
  assert.equal(toast(), "食べる marked as known");
  select("字幕", api.state.subText);
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves()[8], { knownWords: "東京駅" });
  // A selected particle is refused like one under the pointer.
  select("は", api.state.subText);
  onCommand({ type: "command", name: "mark-known" });
  assert.equal(saves().length, 9);
  assert.match(toast(), /^は is a particle/);
  await settled();
});

test("Alt+Shift+K with nothing under the pointer says so, and a switched-off add-on ignores it", async () => {
  const loaded = withIndex({ cardStatus: true });
  const { api, sandbox, onCommand } = loaded;
  const { caret, saves, toast, nodeOf } = pointing(loaded, LINE);
  // The pointer over YouTube's own text, a time stamp, or nowhere.
  caret(sandbox.document.createElement("div"), 0);
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves(), []);
  assert.equal(toast(), "No word under the pointer");
  assert.equal(api.state.toastEl.className, "shisuko-toast shisuko-toast-warn");
  const line = api.transcriptLine(byRid(api, 0));
  caret(line.childNodes[0].childNodes[0], 0); // the time stamp
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves(), []);
  sandbox.document.caretPositionFromPoint = () => null;
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves(), []);
  delete sandbox.document.caretPositionFromPoint;
  onCommand({ type: "command", name: "mark-known" }); // no caret API at all
  assert.deepEqual(saves(), []);
  // Chrome's API is read the same way.
  sandbox.document.caretRangeFromPoint = () => ({ startContainer: nodeOf("字幕").childNodes[0], startOffset: 0 });
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves(), [{ knownWords: "字幕" }]);
  // Nothing on screen: no subtitle, so no cue under the pointer.
  api.setSubtitle(null);
  sandbox.document.caretRangeFromPoint = () => ({ startContainer: api.state.subText, startOffset: 0 });
  onCommand({ type: "command", name: "mark-known" });
  assert.equal(saves().length, 1);
  assert.equal(toast(), "No word under the pointer");
  // The master switch: the command returns before anything is looked at. The line is drawn anew
  // (new nodes), and the same pointer saves once the switch is back on, so it is the switch
  // that stopped it.
  api.setSubtitle(byRid(api, 0));
  sandbox.document.caretRangeFromPoint = () => ({ startContainer: nodeOf("字幕").childNodes[0], startOffset: 0 });
  api.state.toastEl.textContent = "";
  api.state.settings.enabled = false;
  onCommand({ type: "command", name: "mark-known" });
  assert.equal(saves().length, 1);
  assert.equal(toast(), "");
  api.state.settings.enabled = true;
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves()[1], { knownWords: "字幕" });
  assert.equal(toast(), "字幕 marked as known");
  await settled();
});

test("segmentAt and entryWordFor: the piece under a position, and the deck's word for it", () => {
  const { api } = withIndex({ cardStatus: true });
  const starts = words.wordStarts("今日は走った");
  assert.deepEqual(plain(api.segmentAt("今日は走った", starts, 0)), { start: 0, end: 2, text: "今日" });
  assert.deepEqual(plain(api.segmentAt("今日は走った", starts, 2)), { start: 2, end: 3, text: "は" });
  assert.deepEqual(plain(api.segmentAt("今日は走った", starts, 3)), { start: 3, end: 6, text: "走った" });
  assert.deepEqual(plain(api.segmentAt("今日は走った", starts, 5)), { start: 5, end: 6, text: "た" });
  assert.deepEqual(plain(api.segmentAt("今日は走った", starts, 99)), { start: 5, end: 6, text: "た" }); // past the end: the last
  assert.deepEqual(plain(api.segmentAt("走", new Set([0]), 0)), { start: 0, end: 1, text: "走" });
  assert.equal(api.segmentAt("", new Set([0]), 0), null);
  // A kanji joins the hiragana after it up to a particle, never the kanji or the punctuation.
  const at0 = (text) => plain(api.segmentAt(text, words.wordStarts(text), 0)).text;
  assert.equal(at0("見に行く"), "見"); // the に is 見's particle here (見に行く: to go and see)
  assert.deepEqual(plain(api.segmentAt("走。", new Set([0, 1]), 0)), { start: 0, end: 1, text: "走" });
  assert.equal(at0("私はこれが好き"), "私"); // was 私はこれが
  assert.equal(at0("猫がいる"), "猫"); // was 猫がいる
  assert.equal(at0("家にいます"), "家");
  assert.equal(at0("本を読んだ"), "本");
  assert.equal(at0("前から"), "前");
  assert.equal(at0("食べて"), "食べて"); // the okurigana, and the inflection after it
  assert.equal(at0("食べているのが"), "食べている");
  assert.equal(at0("走った"), "走った");
  assert.equal(at0("強くない"), "強くない");
  assert.deepEqual(plain(api.segmentAt("本を読んだ", words.wordStarts("本を読んだ"), 2)), { start: 2, end: 5, text: "読んだ" });

  setIndex(api, words.buildIndex([["食べる", "new", null], ["食う", "new", null], ["勉強", "learned", null], ["勉強する", "new", null], ["日本", "new", null], ["食", "learned", null]]));
  assert.equal(api.entryWordFor("食べた"), "食べる");
  assert.equal(api.entryWordFor("食べる"), "食べる");
  assert.equal(api.entryWordFor("食事"), null); // 事 continues no verb: not 食う, not 食
  assert.equal(api.entryWordFor("食って"), "食う");
  assert.equal(api.entryWordFor("勉強して"), "勉強する"); // the stem's span (3) beats the noun (2)
  assert.equal(api.entryWordFor("勉強"), "勉強");
  assert.equal(api.entryWordFor("日本語"), null); // 語 is no continuation of 日本
  assert.equal(api.entryWordFor("東京駅"), null);
  assert.equal(api.entryWordFor("の"), null);
  setIndex(api, null);
  assert.equal(api.entryWordFor("食べた"), null);
});

// ------------------------------------------------------------------ statusText

// Everything updateStatus() reads, with nothing wrong and nothing in progress.
function view(patch) {
  return Object.assign(
    {
      enabled: true,
      showStatus: true,
      model: "",
      videoId: "abcdef1234",
      status: "ready",
      error: null,
      offline: false,
      standby: false,
      languagePaused: false,
      heard: null,
      coreProblem: null,
      noEngine: false,
      modelNotice: null,
      modelError: null,
      duration: 1200,
      t: 100,
      ahead: null,
      coveredFrom: null,
      cueCount: 40,
      live: false,
    },
    patch
  );
}

// The verdict for one such view, in this realm: statusText builds its object inside the sandbox.
const says = (api, patch) => plain(api.statusText(view(patch)));

test("statusText reads JuraCore's transcribing as a session at work, and an unknown state as nothing to say", () => {
  const { api } = loadContent();
  assert.deepEqual(says(api, { status: "transcribing" }), { text: "Transcribing…", isError: false });
  assert.deepEqual(says(api, { status: "transcribing", ahead: 105 }), { text: "Transcribing… (ready to 1:45)", isError: false });
  assert.deepEqual(says(api, { status: "something-new" }), { text: null, isError: false });
});

// The cases the refactor could most easily have broken, pinned before the new ones.
test("statusText still says what upstream said about the work in progress", () => {
  const { api } = loadContent();
  assert.deepEqual(says(api, {}), { text: "Transcribing…", isError: false });
  assert.deepEqual(says(api, { ahead: 105 }), { text: "Transcribing… (ready to 1:45)", isError: false });
  assert.deepEqual(says(api, { ahead: 1199.5 }), { text: null, isError: false }); // caught up to the end
  assert.deepEqual(says(api, { ahead: 400 }), { text: null, isError: false }); // minutes ahead: nothing to say
  assert.deepEqual(says(api, { status: "error", error: "This video is only available to members" }), {
    text: "Shisu-ko: This video is only available to members",
    isError: true,
  });
  assert.deepEqual(says(api, { status: "error", error: null }), { text: "Shisu-ko: error", isError: true });
  // An error is shown with progress messages off; ordinary chatter is not.
  assert.equal(says(api, { showStatus: false, status: "error", error: "boom" }).text, "Shisu-ko: boom");
  // Which local program answers is not known until the first sync does: JuraCore, or the old
  // server for a viewer who has not moved. The line names neither.
  assert.equal(says(api, { status: "connecting" }).text, "Connecting…");
  assert.equal(says(api, { showStatus: false, status: "connecting" }).text, null);
  assert.equal(says(api, { enabled: false, status: "connecting" }).text, null);
  assert.equal(says(api, { videoId: null, status: "connecting" }).text, null);
});

test("statusText explains a standby tab, even with progress messages off, and calls it no error", () => {
  const { api } = loadContent();
  const standby = { text: "Shisu-ko: subtitles are running in another tab", isError: false };
  assert.deepEqual(says(api, { standby: true }), standby);
  assert.deepEqual(says(api, { standby: true, showStatus: false }), standby);
  // It is the answer to "why is nothing appearing?", so it outranks every progress message.
  assert.deepEqual(says(api, { standby: true, status: "connecting" }), standby);
  assert.deepEqual(says(api, { standby: true, modelNotice: "small served instead" }), standby);
  assert.deepEqual(says(api, { standby: true, noEngine: true }), standby);
});

test("statusText explains a video the server stopped transcribing, with the language it hears", () => {
  const { api } = loadContent();
  const paused = "Shisu-ko paused: the speech is not in the subtitle language";
  assert.deepEqual(says(api, { languagePaused: true }), { text: paused, isError: false });
  assert.deepEqual(says(api, { languagePaused: true, heard: "en" }), { text: `${paused} (hearing en)`, isError: false });
  assert.deepEqual(says(api, { languagePaused: true, heard: "" }), { text: paused, isError: false });
  assert.deepEqual(says(api, { languagePaused: true, heard: 7 }), { text: paused, isError: false });
  assert.equal(says(api, { languagePaused: true, heard: "en", showStatus: false }).text, `${paused} (hearing en)`);
  // Not nested in the "ready" case: a server reporting the pause beside any other status still says so.
  assert.equal(says(api, { languagePaused: true, status: "downloading" }).text, paused);
  assert.equal(says(api, { languagePaused: true, status: "connecting" }).text, paused);
});

test("statusText ranks the verdicts about the server above the local ones", () => {
  const { api } = loadContent();
  const offline = "JuraCore is not running. Start it from the Shisu-ko popup, or install it";
  // A tab that cannot see the server has worse news than a tab waiting for its turn, and the
  // model it asked for being unusable is a verdict about the server it did reach.
  assert.deepEqual(says(api, { offline: true, standby: true, languagePaused: true }), { text: offline, isError: true });
  assert.deepEqual(says(api, { status: "offline", standby: true }), { text: offline, isError: true });
  assert.deepEqual(says(api, { modelError: "no such model", model: "tiny", standby: true }), {
    text: "Shisu-ko: model tiny: no such model",
    isError: true,
  });
  // What stands between the tab and JuraCore outranks the model and the standby, never "offline".
  const access = { text: "JuraCore asks you to allow Shisu-ko", error: false };
  assert.deepEqual(says(api, { coreProblem: access, modelError: "x", standby: true }), { text: "Shisu-ko: JuraCore asks you to allow Shisu-ko", isError: false });
  assert.deepEqual(says(api, { coreProblem: access, offline: true }), { text: offline, isError: true });
  // Standby over the language pause: this tab never asked the server about this video at all.
  assert.equal(says(api, { standby: true, languagePaused: true, heard: "en" }).text,
    "Shisu-ko: subtitles are running in another tab");
  // And the language pause over a missing engine, a model notice and over "Transcribing…".
  assert.equal(says(api, { languagePaused: true, noEngine: true, modelNotice: "x" }).text,
    "Shisu-ko paused: the speech is not in the subtitle language");
  // A missing engine over a model notice.
  assert.equal(says(api, { noEngine: true, modelNotice: "x" }).text, "JuraCore has no transcription engine yet: no subtitles will come");
});

// A session that is done with nothing to show used to look exactly like a broken one: the line
// fell silent at the covered end whatever the cue count.
test("statusText says when nothing was heard in a video covered to its end", () => {
  const { api } = loadContent();
  const silent = { text: "No speech found in this video", isError: false };
  const nothing = { text: null, isError: false };
  const done = { ahead: 1200, coveredFrom: 0, cueCount: 0 }; // the whole video, and not one cue
  assert.deepEqual(says(api, done), silent);
  assert.deepEqual(says(api, { ...done, ahead: 1199.5 }), silent); // the "done" reading: a second of slack
  assert.deepEqual(says(api, { ...done, coveredFrom: 0.5 }), silent); // the first window starts half a second before the playhead
  assert.deepEqual(says(api, { ...done, cueCount: 3 }), nothing); // cues: caught up, nothing to say
  assert.deepEqual(says(api, { ...done, cueCount: 40 }), nothing);
  // Not covered to the end yet: the work in progress, as before, however few cues there are.
  assert.deepEqual(says(api, { ahead: null, cueCount: 0 }), { text: "Transcribing…", isError: false });
  assert.deepEqual(says(api, { ahead: 105, coveredFrom: 0, cueCount: 0 }), { text: "Transcribing… (ready to 1:45)", isError: false });
  assert.deepEqual(says(api, { ahead: 400, coveredFrom: 0, cueCount: 0 }), nothing); // minutes ahead, the end still out
  // A live stream's cues keep coming, and a length still unknown decides nothing.
  assert.deepEqual(says(api, { ...done, live: true }), nothing);
  assert.deepEqual(says(api, { t: 0, ahead: 0, coveredFrom: 0, duration: 0, cueCount: 0 }), nothing);
  // A progress message, not an error: it obeys the setting like "Transcribing…" does.
  assert.deepEqual(says(api, { ...done, showStatus: false }), nothing);
  // And below every verdict that outranks the status switch.
  assert.equal(says(api, { ...done, standby: true }).text, "Shisu-ko: subtitles are running in another tab");
  assert.equal(says(api, { ...done, modelNotice: "small served instead" }).text, "Shisu-ko: small served instead");
});

// Covered "to the end" is the end of the range the playhead sits in, which need not start at the
// start: a video resumed near its end (YouTube's saved position, a t= link) gets one window from
// the playhead to the end and nothing before it, and an outro without a word there says nothing
// about the eighteen minutes of speech the server never looked at.
test("statusText claims no speech only when the covered range is the whole video", () => {
  const { api } = loadContent();
  const nothing = { text: null, isError: false };
  assert.deepEqual(says(api, { t: 1150, ahead: 1200, coveredFrom: 1099.5, cueCount: 0 }), nothing);
  assert.deepEqual(says(api, { t: 1150, ahead: 1200, coveredFrom: 1, cueCount: 0 }), nothing); // the first second missing
  assert.deepEqual(says(api, { t: 1150, ahead: 1200, coveredFrom: null, cueCount: 0 }), nothing); // a view without the start
});

test("updateStatus reads the cue count and the live flag off the state", () => {
  const { api } = loadContent();
  const el = statusElement();
  api.state.statusEl = el;
  api.state.videoId = "abcdef1234";
  api.state.video = { currentTime: 10, paused: true };
  api.state.serverStatus = "ready";
  api.state.duration = 34;
  api.state.covered = [[0, 34]];
  api.state.cues = [];
  api.updateStatus();
  assert.equal(el.textContent, "No speech found in this video");
  assert.ok(!el.classes.has("shisuko-status-error"));
  assert.ok(!el.classes.has("shisuko-hidden"));

  api.state.live = true; // a 歌枠 between songs: its cues are still to come
  api.updateStatus();
  assert.ok(el.classes.has("shisuko-hidden"));

  api.state.live = false;
  api.state.cues = [cue(0, "一")];
  api.updateStatus();
  assert.ok(el.classes.has("shisuko-hidden")); // a cue arrived: nothing to say any more

  // Resumed at 1100 s of 1200: the server's one window runs from the playhead to the end, and an
  // outro without a word in it is no verdict about the rest.
  api.state.cues = [];
  api.state.duration = 1200;
  api.state.covered = [[1099.5, 1200]];
  api.state.video.currentTime = 1150;
  api.updateStatus();
  assert.ok(el.classes.has("shisuko-hidden"));
});

// The player's own API says live only in Firefox (wrappedJSObject) and not through an ad; the
// JuraCore says it in every sync answer (`source.live`), everywhere.
test("sync takes the server's live flag for the status line, and a new video forgets it", async () => {
  const { api, sandbox } = loadContent();
  await settled(); // the load's own discovery, which finds no player in this document
  const el = statusElement();
  api.state.statusEl = el;
  api.state.videoId = "abcdef1234";
  api.state.video = { currentTime: 1150, paused: true };
  const answer = (live) => v1({ source: { title: null, duration: 1200, live }, coverage: [span(0, 1200)] });
  serverAnswering(sandbox, [answer(true), answer(false), answer(true), answer(false)]);
  // A stream's waiting screen: covered to the buffer's end with no cue yet, on a browser whose
  // player never says live (Chrome), or before the first sync outside a pre-roll ad (Firefox).
  await api.sync();
  assert.equal(api.state.live, false);
  assert.ok(el.classes.has("shisuko-hidden"));
  await api.sync(); // the same numbers for a video: the verdict
  assert.equal(el.textContent, "No speech found in this video");
  assert.ok(!el.classes.has("shisuko-hidden"));
  await api.sync();
  assert.ok(el.classes.has("shisuko-hidden"));
  // The next video is asked about anew: the flag starts off with it.
  sandbox.location.href = "https://www.youtube.com/watch?v=zyxwvu9876";
  api.onVideoChanged("zyxwvu9876");
  await settled();
  assert.equal(el.textContent, "No speech found in this video");
  assert.ok(!el.classes.has("shisuko-hidden"));
});

test("sync sends whether the video is paused and remembers what it sent", async () => {
  const { api, sandbox } = loadContent();
  await settled();
  const bodies = serverAnswering(sandbox, [
    v1({ coverage: [span(0, 30)] }),
    v1({ coverage: [span(0, 30)] }),
  ]);
  api.state.videoId = "abcdef1234";
  api.state.video = { currentTime: 10, paused: false };
  await api.sync();
  assert.equal(bodies[0].paused, false);
  assert.equal(api.state.sentPaused, false);
  api.state.video.paused = true; // the hover pause
  const st = { paused: true, sentPaused: api.state.sentPaused, t: 10, status: "ready", covered: [[0, 1200]], duration: 1200, lastSyncAt: NOW };
  assert.equal(api.shouldSync(st, NOW + 1000), true, "the pause goes out on the next tick");
  await api.sync();
  assert.equal(bodies[1].paused, true);
  assert.equal(api.shouldSync(Object.assign(st, { sentPaused: api.state.sentPaused }), NOW + 1000), false);
});

// ------------------------------------------------------------------ standby

test("a standby answer teaches the tab nothing about the server", async () => {
  const { api, sandbox } = loadContent();
  await settled();
  const bodies = serverAnswering(sandbox, [
    v1({ full: true, cursor: 2, cues: [cue(0, "一"), cue(1, "二")], coverage: [span(0, 30)], source: { title: null, duration: 1200, live: false } }),
    { ok: true, standby: true }, // the background refused this tab: it never left the browser
    v1({ cursor: 3, cues: [cue(2, "三")], coverage: [span(0, 45)], source: { title: null, duration: 1200, live: false } }),
  ]);
  api.state.videoId = "abcdef1234";
  api.state.video = { currentTime: 10, paused: false };
  api.state.settings.autoMine = true;

  await api.sync();
  assert.equal(api.state.standby, false);
  const before = {
    cues: plain(api.state.cues),
    cursor: api.state.cursor,
    covered: plain(api.state.covered),
    duration: api.state.duration,
    session: api.state.serverSession,
    status: api.state.serverStatus,
  };
  assert.equal(before.cursor, "c_2");

  await api.sync();
  assert.equal(api.state.standby, true);
  assert.deepEqual(plain(api.state.cues), before.cues);
  assert.equal(api.state.cursor, before.cursor);
  assert.deepEqual(plain(api.state.covered), before.covered);
  assert.equal(api.state.duration, before.duration);
  assert.equal(api.state.serverSession, before.session); // not a new session, not a restart
  assert.equal(api.state.serverStatus, before.status);   // "standby" is not a server status
  assert.equal(api.state.offline, false, "nothing was learned about the server either way");
  assert.equal(api.state.serverError, null);
  // A tab that may not sync must not keep asking for a JuraCore it never reached.
  // Paused, it falls back to the idle heartbeat instead of asking every tick; playing, it keeps
  // asking, which is what makes taking the right back immediate.
  const st = { paused: true, sentPaused: true, t: 10, status: api.state.serverStatus, covered: api.state.covered, duration: 1200, lastSyncAt: NOW, standby: true };
  assert.equal(api.shouldSync(st, NOW + 1000), false);
  assert.equal(api.shouldSync(st, NOW + 5000), true);
  assert.equal(api.shouldSync(Object.assign({}, st, { paused: false }), NOW + 1000), true);

  await api.sync();
  assert.equal(bodies[2].cursor, "c_2", "the tab asks on from where it was, not from the start");
  assert.equal(api.state.standby, false);
  assert.equal(byRid(api, 2).text, "三");
  assert.equal(api.state.cursor, "c_3");
});

test("a request refused after standby clears the flag: the tab holds the right again, and the error shows", async () => {
  const refused = (error) => ({ ok: false, code: "internal", error, data: { error: { code: "internal", message: error } } }); // JuraCore refused
  const { api, sandbox } = loadContent();
  await settled();
  serverAnswering(sandbox, [
    v1({ full: true, cues: [cue(0, "一")], coverage: [span(0, 30)] }),
    { ok: true, standby: true },
    refused("cache is broken"), // the viewer clicked into the tab: the election let this one through
    refused("cache is broken"),
    v1({ cursor: 2, coverage: [span(0, 30)] }),
    { ok: true, standby: true },
    { ok: false, offline: true, error: "JuraCore is not running" },
  ]);
  const el = statusElement();
  api.state.statusEl = el;
  api.state.videoId = "abcdef1234";
  api.state.video = { currentTime: 10, paused: false };
  api.state.settings.autoMine = true;
  await api.sync();
  await api.sync();
  assert.equal(api.state.standby, true);

  for (const round of [1, 2]) {
    await api.sync();
    // The background answers standby only with ok: true, so this answer means the request went to
    // the server. The flag used to survive it, for as long as the server kept refusing the video:
    // the line read "running in another tab", the guards stayed closed and a paused tab fell back
    // to the heartbeat, all against the branch's own verdict.
    assert.equal(api.state.standby, false, `round ${round}`);
    assert.equal(api.state.serverStatus, "error", `round ${round}`);
    assert.equal(api.state.offline, false, `round ${round}`);
    assert.equal(el.textContent, "Shisu-ko: cache is broken", `round ${round}`);
    assert.ok(el.classes.has("shisuko-status-error"), `round ${round}`);
    const st = { paused: true, t: 10, status: api.state.serverStatus, covered: api.state.covered, duration: 1200, lastSyncAt: NOW, standby: api.state.standby };
    assert.equal(api.shouldSync(st, NOW + 1000), true, "an error is watched every tick, paused or not");
  }
  await api.sync();
  assert.equal(api.state.serverStatus, "ready");
  assert.equal(api.state.standby, false);

  // Unreachable is not standby either, whatever the last tick said: offline outranks the flag in
  // every guard, but the flag must not be what is left once the server is back.
  await api.sync();
  assert.equal(api.state.standby, true);
  await api.sync();
  assert.equal(api.state.standby, false);
  assert.equal(api.state.offline, true);
  assert.equal(api.state.serverStatus, "offline");
});

test("sync keeps the server's language verdict and drops it with the cues", async () => {
  const { api, sandbox } = loadContent();
  await settled();
  serverAnswering(sandbox, [
    v1({ language: { heard: "en", paused: true } }),
    { ok: true, standby: true },
    v1(),
    v1({ status: "pending", full: true }), // a new session: nothing heard yet
  ]);
  api.state.videoId = "abcdef1234";
  api.state.video = { currentTime: 10, paused: false };

  await api.sync();
  assert.equal(api.state.languagePaused, true);
  assert.equal(api.state.heard, "en");
  await api.sync();
  assert.equal(api.state.languagePaused, true, "a standby answer says nothing about the video");
  assert.equal(api.state.heard, "en");
  await api.sync();
  assert.equal(api.state.languagePaused, false, "the server is listening again");
  assert.equal(api.state.heard, null);

  api.state.languagePaused = true;
  api.state.heard = "en";
  await api.sync();
  assert.equal(api.state.languagePaused, false);
  assert.equal(api.state.heard, null);
});

test("a request refused by the server drops the language pause, so its error shows in the pause's place", async () => {
  const { api, sandbox } = loadContent();
  await settled();
  serverAnswering(sandbox, [
    v1({ language: { heard: "en", paused: true } }),
    { ok: false, code: "internal", error: "division by zero", data: { error: { code: "internal", message: "division by zero" } } }, // a 500
    v1({ language: { heard: "en", paused: true } }),
    { ok: false, code: "bad_request", error: "invalid playhead", data: { error: { code: "bad_request", message: "invalid playhead" } } }, // a 400
    v1({ language: { heard: "en", paused: true } }),
    { ok: false, offline: true, error: "JuraCore is not running" },
  ]);
  const el = statusElement();
  api.state.statusEl = el;
  api.state.videoId = "abcdef1234";
  api.state.video = { currentTime: 10, paused: false };
  const paused = "Shisu-ko paused: the speech is not in the subtitle language (hearing en)";

  await api.sync();
  assert.equal(el.textContent, paused);
  for (const error of ["division by zero", "invalid playhead"]) {
    await api.sync();
    // statusText() ranks the pause above the status switch, so the verdict of the last good answer
    // used to sit in front of the server's words, unstyled, for as long as the server refused.
    assert.equal(api.state.serverStatus, "error", error);
    assert.equal(api.state.languagePaused, false, error);
    assert.equal(api.state.heard, null, error);
    assert.equal(el.textContent, `Shisu-ko: ${error}`);
    assert.ok(el.classes.has("shisuko-status-error"), error);
    await api.sync();
    assert.equal(api.state.languagePaused, true, "the next real answer brings the verdict back");
    assert.equal(el.textContent, paused);
  }
  await api.sync();
  assert.equal(api.state.languagePaused, false, "unreachable says as little about the session");
  assert.equal(api.state.heard, null);
  assert.equal(el.textContent, "JuraCore is not running. Start it from the Shisu-ko popup, or install it");
});

// ------------------------------------------------------------------ keyboard commands

test("the master switch stops the mine, transcript and known-word commands, and only the switch itself works", () => {
  const { api, sandbox, sent, onCommand } = loadContent();
  subtitleBox(api, sandbox);
  merge(api, [{ id: 0, start: 4, end: 7, text: "これはテスト字幕です" }]);
  api.state.serverSession = SESSION;
  api.state.videoId = "abcdef1234";
  api.state.video = { currentTime: 5, paused: false };
  const mines = () => sent.filter((m) => m.type === "mine");
  const saves = () => sent.filter((m) => m.type === "saveSettings").map((m) => plain(m.settings));

  api.state.settings.enabled = false; // the cues outlive the switch, as they do in the page
  onCommand({ type: "command", name: "mine-current" });
  assert.equal(mines().length, 0); // used to ask the server to write the newest card
  onCommand({ type: "command", name: "toggle-transcript" });
  assert.deepEqual(saves(), []);
  sandbox.document.getSelection = () => ({ isCollapsed: false, rangeCount: 1, getRangeAt: () => ({ commonAncestorContainer: api.state.subBox }), toString: () => "字幕" });
  onCommand({ type: "command", name: "mark-known" }); // would put the selected word on the known list
  assert.deepEqual(saves(), []);
  onCommand({ type: "command", name: "toggle-subtitles" });
  assert.deepEqual(saves(), [{ enabled: true }]);

  api.state.settings.enabled = true;
  onCommand({ type: "command", name: "mine-current" });
  assert.equal(mines().length, 1);
  assert.equal(mines()[0].body.selection.item, itemId(0));
  onCommand({ type: "command", name: "toggle-transcript" });
  assert.deepEqual(saves()[1], { showTranscript: true });
  onCommand({ type: "command", name: "mark-known" });
  assert.deepEqual(saves()[2], { knownWords: "字幕" });
  onCommand({ type: "other" }); // not a command: nothing happens
  assert.equal(mines().length, 1);
});

test("Alt+Shift+H switches the status badge off and on, says so, and does nothing while off", () => {
  const { api, sandbox, sent, onCommand } = loadContent();
  api.state.toastEl = sandbox.document.createElement("div");
  const saves = () => sent.filter((m) => m.type === "saveSettings").map((m) => plain(m.settings));
  api.state.settings.enabled = false;
  onCommand({ type: "command", name: "toggle-status" });
  assert.deepEqual(saves(), []);
  assert.equal(api.state.toastEl.textContent, "");

  api.state.settings.enabled = true;
  assert.equal(api.state.settings.statusBadge, true, "on by default");
  onCommand({ type: "command", name: "toggle-status" });
  assert.deepEqual(saves(), [{ statusBadge: false }]);
  assert.equal(api.state.toastEl.textContent, "Status badge hidden: the same shortcut or the popup shows it again");
  api.state.settings.statusBadge = false; // what the storage listener brings back
  onCommand({ type: "command", name: "toggle-status" });
  assert.deepEqual(saves(), [{ statusBadge: false }, { statusBadge: true }]);
  assert.equal(api.state.toastEl.textContent, "Status badge shown");
});

// ------------------------------------------------------------------ sync answers

test("a sync answer from before a detour to another video is not applied to this one", async () => {
  const { api, sandbox } = loadContent();
  await settled();
  const bodies = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  sandbox.browser.runtime.sendMessage = async (msg) => {
    if (msg.type !== "syncTab") return { ok: true };
    bodies.push(msg.body);
    if (bodies.length === 1) {
      await gate; // A's request hangs (JuraCore stalled) while the viewer clicks B and comes back
      return { ok: true, data: v1({ cursor: 501, cues: [cue(500, "遅い")], coverage: [span(0, 1010)] }) };
    }
    return { ok: true, data: v1({ full: true, cursor: 1 }) };
  };
  api.state.videoId = "A";
  api.state.video = { currentTime: 1000, paused: false };
  api.state.cursor = "c_500";
  api.state.serverSession = "sA";
  const first = api.sync();
  assert.equal(bodies[0].cursor, "c_500");
  api.onVideoChanged("B");
  api.onVideoChanged("A"); // both syncs are dropped: A's request is still out
  assert.equal(bodies.length, 1);
  release();
  await first;
  // A stale answer taken here would apply a diff against a set no longer held.
  assert.equal(api.state.cursor, null);
  assert.deepEqual(plain(api.state.cues), []);
  assert.deepEqual(plain(api.state.covered), []);
  assert.equal(api.state.serverSession, null);
  assert.equal(api.state.serverStatus, "connecting");
  await api.sync();
  assert.equal(bodies[1].cursor, null);
});

test("an error answered by a running JuraCore is not 'offline', and keeps its words", async () => {
  for (const [code, error] of [["bad_request", "invalid playhead"], ["internal", "division by zero"], ["origin_denied", "origin not allowed"]]) {
    const { api, sandbox, sent } = loadContent();
    await settled();
    sandbox.browser.runtime.sendMessage = async (msg) => {
      sent.push(msg);
      return msg.type === "syncTab" ? { ok: false, code, error, data: { error: { code, message: error } } } : { ok: true }; // JuraCore refused
    };
    const el = statusElement();
    api.state.statusEl = el;
    api.state.videoId = "abcdef1234";
    api.state.video = { currentTime: 12, paused: false };
    merge(api, [{ id: 0, start: 10, end: 13, text: "いち" }]);
    await api.sync();
    assert.equal(api.state.offline, false, error);
    assert.equal(api.state.serverStatus, "error", error);
    assert.equal(api.state.serverError, error);
    assert.equal(el.textContent, `Shisu-ko: ${error}`); // not "JuraCore is not running"
    assert.ok(el.classes.has("shisuko-status-error"));
  }
  // Unreachable is still offline, with the fixed hint.
  const { api, sandbox } = loadContent();
  await settled();
  sandbox.browser.runtime.sendMessage = async (msg) => (msg.type === "syncTab" ? { ok: false, offline: true, error: "JuraCore is not running" } : { ok: true });
  const el = statusElement();
  api.state.statusEl = el;
  api.state.videoId = "abcdef1234";
  api.state.video = { currentTime: 12, paused: false };
  await api.sync();
  assert.equal(api.state.offline, true);
  assert.equal(api.state.serverStatus, "offline");
  assert.equal(el.textContent, "JuraCore is not running. Start it from the Shisu-ko popup, or install it");
});

test("the background gone is 'offline', not a refusal by JuraCore; something not JuraCore on the port is an error", async () => {
  const cases = [
    // sendMessage's own {ok, error} during a reload or a worker restart, in both of its shapes.
    ["rejects", () => Promise.reject(new Error("Could not establish connection. Receiving end does not exist."))],
    ["throws", () => { throw new Error("Extension context invalidated."); }],
  ];
  for (const [name, answer] of cases) {
    const { api, sandbox } = loadContent();
    await settled();
    sandbox.browser.runtime.sendMessage = (msg) => (msg.type === "syncTab" ? answer(msg) : Promise.resolve({ ok: true }));
    const el = statusElement();
    api.state.statusEl = el;
    api.state.videoId = "abcdef1234";
    api.state.video = { currentTime: 12, paused: false };
    merge(api, [{ id: 0, start: 10, end: 13, text: "いち" }]);
    await api.sync();
    assert.equal(api.state.offline, true, name); // used to show the exception's text as the server's verdict
    assert.equal(api.state.serverStatus, "offline", name);
    assert.equal(el.textContent, "JuraCore is not running. Start it from the Shisu-ko popup, or install it", name);
  }
  // Something that answers on the port without JuraCore's envelope (the background's
  // "not_juracore", a bare 502 from a proxy) is an answer: an error, not offline.
  const { api, sandbox } = loadContent();
  await settled();
  sandbox.browser.runtime.sendMessage = async (msg) => (msg.type === "syncTab" ? { ok: false, code: "http_502", error: "HTTP 502", data: { error: { code: "http_502", message: "HTTP 502" } } } : { ok: true });
  const el = statusElement();
  api.state.statusEl = el;
  api.state.videoId = "abcdef1234";
  api.state.video = { currentTime: 12, paused: false };
  await api.sync();
  assert.equal(api.state.offline, false);
  assert.equal(api.state.serverStatus, "error");
  assert.equal(el.textContent, "Shisu-ko: HTTP 502");
});

// ------------------------------------------------------------------ transcript panel

// An overlay the way buildOverlay leaves it, out of the harness's stub elements; createElement and
// replaceChildren are counted, since the point of the panel's bookkeeping is what it does not build.
function panel(loaded) {
  const { api, sandbox, stubElement } = loaded;
  const list = stubElement("div");
  const counts = { created: 0, replaced: 0 };
  const create = sandbox.document.createElement;
  sandbox.document.createElement = (tag) => {
    counts.created++;
    return create(tag);
  };
  const replace = list.replaceChildren;
  list.replaceChildren = (...nodes) => {
    counts.replaced++;
    return replace(...nodes);
  };
  Object.assign(api.state, { root: stubElement("div"), transcriptEl: stubElement("div"), transcriptList: list, subBox: stubElement("div"), subText: stubElement("span") });
  api.state.settings.showTranscript = true;
  // The JuraCore ids of the lines, in their order (dataset.id is the page's own id).
  return { list, counts, ids: () => list.children.map((line) => ridOf(api.state.cueById.get(Number(line.dataset.id)))), reset: () => { counts.created = 0; counts.replaced = 0; } };
}

const at = (id, start) => ({ id, start, end: start + 1, text: `c${id}` });

test("a settings change leaves the transcript panel alone; a panel shown again only renders what is pending", () => {
  const loaded = loadContent();
  const { api, onSettingsChanged } = loaded;
  const { list, counts, ids, reset } = panel(loaded);
  merge(api, [at(0, 0), at(1, 10), at(2, 20)]);
  assert.deepEqual(ids(), [0, 1, 2]);
  assert.equal(counts.replaced, 1); // the first cues replace the placeholder
  reset();
  api.setSubtitle(byRid(api, 1));
  assert.ok(list.children[1].classList.contains("shisuko-active"));
  list.scrollTop = 4321; // the reader scrolled away
  // What the popup saves on every slider tick: the whole settings object, here with one value changed.
  for (const patch of [{ fontScale: 1.4 }, { subPosition: 12 }, { subTextColor: "#ff0000" }, { autoMine: false }, {}]) {
    onSettingsChanged({ settings: { newValue: Object.assign({}, plain(api.state.settings), patch) } }, "local");
    assert.equal(counts.created, 0, JSON.stringify(patch)); // used to rebuild every line
    assert.equal(counts.replaced, 0, JSON.stringify(patch));
    assert.equal(list.scrollTop, 4321, JSON.stringify(patch));
  }
  assert.deepEqual(ids(), [0, 1, 2]);
  assert.ok(list.children[1].classList.contains("shisuko-active"));

  // Hidden, two lines arrive in order and the active line moves on; shown again, only those two
  // are built and the highlight catches up.
  onSettingsChanged({ settings: { newValue: Object.assign({}, plain(api.state.settings), { showTranscript: false }) } }, "local");
  merge(api, [at(3, 30), at(4, 40)]);
  api.setSubtitle(byRid(api, 3));
  assert.equal(counts.created, 0);
  assert.equal(list.children.length, 3);
  onSettingsChanged({ settings: { newValue: Object.assign({}, plain(api.state.settings), { showTranscript: true }) } }, "local");
  assert.equal(counts.created, 8); // four elements a line, used to be 20
  assert.equal(counts.replaced, 0);
  assert.deepEqual(ids(), [0, 1, 2, 3, 4]);
  assert.ok(!list.children[1].classList.contains("shisuko-active"));
  assert.ok(list.children[3].classList.contains("shisuko-active"));
  assert.equal(api.state.activeLineEl, list.children[3]);
});

test("cues transcribed behind the rendered lines are inserted in place, never rebuilt", () => {
  const loaded = loadContent();
  const { api } = loaded;
  const { list, counts, ids, reset } = panel(loaded);
  const order = () => plain(api.state.cues.map(ridOf));
  merge(api, [at(0, 0), at(1, 10), at(2, 20), at(3, 5400), at(4, 5410)]); // watched the start, jumped to 1:30:00
  reset();
  api.setSubtitle(byRid(api, 4));
  // Seeked back to 0:45:00: every window the server finishes there sorts in behind the last lines.
  merge(api, [at(5, 2700), at(6, 2704), at(7, 2708)]);
  assert.equal(counts.created, 12);
  assert.equal(counts.replaced, 0); // used to rebuild all eight lines
  assert.deepEqual(ids(), order());
  assert.deepEqual(ids(), [0, 1, 2, 5, 6, 7, 3, 4]);
  reset();
  // A batch spread over the whole array: before the first line, between existing ones, after the last.
  merge(api, [at(8, -1), at(9, 15), at(10, 2702), at(11, 6000), at(12, 5405)]);
  assert.equal(counts.created, 20);
  assert.equal(counts.replaced, 0);
  assert.deepEqual(ids(), order());
  assert.deepEqual(ids(), [8, 0, 1, 9, 2, 5, 10, 6, 7, 3, 12, 4, 11]);
  assert.ok(list.children[11].classList.contains("shisuko-active")); // still the line being read
  reset();
  // The same start as the last line, with an earlier end: sorted in front of it.
  merge(api, [{ id: 13, start: 6000, end: 6000.5, text: "c13", seg: 13 }]);
  assert.deepEqual(ids(), order());
  assert.deepEqual(ids().slice(-2), [13, 11]);
  assert.equal(counts.replaced, 0);
  reset();
  // Still in order after all that: the append path.
  merge(api, [at(14, 7000)]);
  assert.equal(counts.created, 4);
  assert.equal(counts.replaced, 0);
  assert.deepEqual(ids(), order());
  for (const cue of api.state.cues) assert.equal(api.state.lineById.get(cue.id), list.children[order().indexOf(ridOf(cue))]);
  reset();
  // Dropped cues (another video, a new session) still rebuild: the placeholder, then the first lines.
  api.onVideoChanged("zyxwvu9876");
  assert.equal(counts.replaced, 1);
  assert.equal(list.children.length, 1);
  assert.equal(list.children[0].textContent, "No transcript yet.");
  merge(api, [at(0, 0)]);
  assert.equal(counts.replaced, 2);
  assert.deepEqual(ids(), [0]);
});

test("out-of-order cues that arrived while the panel was hidden are inserted once it shows", () => {
  const loaded = loadContent();
  const { api, onSettingsChanged } = loaded;
  const { counts, ids, reset } = panel(loaded);
  merge(api, [at(0, 0), at(1, 100), at(2, 200)]);
  onSettingsChanged({ settings: { newValue: Object.assign({}, plain(api.state.settings), { showTranscript: false }) } }, "local");
  reset();
  merge(api, [at(3, 50)]); // behind
  merge(api, [at(4, 300)]); // in order again
  assert.equal(counts.created, 0);
  onSettingsChanged({ settings: { newValue: Object.assign({}, plain(api.state.settings), { showTranscript: true }) } }, "local");
  assert.equal(counts.created, 8);
  assert.equal(counts.replaced, 0);
  assert.deepEqual(ids(), [0, 3, 1, 2, 4]);
});

// ------------------------------------------------------------------ synthetic events

test("a click or hover the viewer did not make (isTrusted false) mines, seeks and pauses nothing", () => {
  const { api, sent } = loadContent();
  merge(api, [{ id: 0, start: 4, end: 7, text: "これはテスト字幕です" }]);
  api.state.videoId = "abcdef1234";
  api.state.activeCueId = byRid(api, 0).id;
  let paused = 0;
  api.state.video = { currentTime: 5, paused: false, ended: false, pause: () => { paused++; }, play: async () => {} };
  // A mine is a JuraCore operation: state.mining holds it until JuraCore gives it a final state.
  api.state.serverSession = SESSION;
  const mines = () => sent.filter((m) => m.type === "mine");
  const click = (isTrusted, target) => ({ isTrusted, target, preventDefault: () => {}, stopPropagation: () => {} });

  api.onMineClick(click(false)); // document.querySelector(".shisuko-mine").click() from a page script
  assert.equal(api.state.mining, null);
  assert.equal(mines().length, 0);
  api.onMineClick(click(true));
  assert.equal(api.state.mining.body.selection.item, itemId(0));
  assert.equal(mines().length, 1);

  const line = { dataset: { id: String(byRid(api, 0).id), start: "4" } };
  const mineButton = { closest: (sel) => (sel === ".shisuko-line" ? line : null) };
  const target = { closest: (sel) => (sel === ".shisuko-line-mine" ? mineButton : sel === ".shisuko-time" ? { closest: () => line } : null) };
  api.state.mining = null;
  api.onTranscriptClick(click(false, target));
  assert.equal(api.state.mining, null);
  assert.equal(api.state.video.currentTime, 5);
  api.onTranscriptClick(click(true, target));
  assert.equal(api.state.mining.body.selection.item, itemId(0));

  api.onSubtitleEnter({ isTrusted: false });
  assert.equal(paused, 0);
  assert.equal(api.state.hoverPaused, false);
  api.onSubtitleEnter({ isTrusted: true });
  assert.equal(paused, 1);
  assert.equal(api.state.hoverPaused, true);
});

// ------------------------------------------------------------------ the player on screen

// A player element with its video, the way discover() finds them: by id, and the video inside.
function playerWithVideo(stubElement, id, currentTime, paused) {
  const player = stubElement("div");
  player.id = id;
  const video = stubElement("video");
  Object.assign(video, { currentTime, paused });
  player.querySelector = (sel) => (sel.startsWith("video") ? video : null);
  return { player, video };
}

test("isShortsUrl tells a Short's address from a watch page's", () => {
  const { api } = loadContent();
  assert.equal(api.isShortsUrl("https://www.youtube.com/shorts/SHORTID1234"), true);
  assert.equal(api.isShortsUrl("https://www.youtube.com/watch?v=abcdef1234"), false);
  assert.equal(api.isShortsUrl("https://www.youtube.com/"), false);
  assert.equal(api.isShortsUrl("not a url"), false);
});

test("a Short reached from a watch page is followed on the Shorts player, not the hidden watch player", async () => {
  const loaded = loadContent({ href: "https://www.youtube.com/watch?v=WATCHID1234" });
  const { api, sandbox, sent, stubElement } = loaded;
  // YouTube's SPA keeps the watch page in the document when it leaves it: #movie_player stays,
  // under a hidden ytd-watch-flexy, with its video paused; #shorts-player is the one on screen.
  // In document order the watch player comes first, so it is what the class alone finds.
  const movie = playerWithVideo(stubElement, "movie_player", 123.4, true);
  const shorts = playerWithVideo(stubElement, "shorts-player", 2.5, false);
  const byQuery = { "#movie_player": movie.player, ".html5-video-player": movie.player, "#shorts-player": shorts.player, "video.html5-main-video": movie.video };
  sandbox.document.querySelector = (sel) => byQuery[sel] || null;
  await settled(); // the boot's discover(): the watch page
  const syncs = () => syncsIn(sent).map((m) => m.body);
  assert.equal(api.state.player, movie.player);
  assert.equal(syncs()[0].video_id, "WATCHID1234");
  assert.equal(syncs()[0].playhead, 123.4);
  sent.length = 0;

  sandbox.location.href = "https://www.youtube.com/shorts/SHORTID1234";
  api.state.rediscover = true; // what yt-navigate-finish does
  api.discover();
  await settled();
  assert.equal(api.state.player, shorts.player); // used to keep the hidden watch player
  assert.equal(api.state.root.parentNode, shorts.player);
  assert.equal(api.state.videoId, "SHORTID1234");
  // The Short's own clock, not the hidden video's: the server used to be asked for the Short at
  // 123.4 s of a paused video it then fetched and transcribed whole, for cues nobody could see.
  assert.deepEqual(plain(syncs().map((b) => [b.video_id, b.playhead, b.paused])), [["SHORTID1234", 2.5, false]]);

  // Back on a watch page, #movie_player is the one again.
  sandbox.location.href = "https://www.youtube.com/watch?v=WATCHID1234";
  api.state.rediscover = true;
  api.discover();
  assert.equal(api.state.player, movie.player);
  assert.equal(api.state.root.parentNode, movie.player);
});

test("a fresh instance removes the overlay a dead one left in the player", async () => {
  const { api, sandbox, stubElement } = loadContent();
  const { player, video } = playerWithVideo(stubElement, "movie_player", 12, false);
  // Firefox unloads an updated extension's content script without running its shutdown(): its
  // overlay stays in the player, frozen on the last cue it showed.
  const stale = stubElement("div");
  stale.className = "shisuko-root";
  stale.textContent = "a frozen line";
  player.appendChild(stale);
  const byQuery = { "#movie_player": player, ".html5-video-player": player, "video.html5-main-video": video };
  sandbox.document.querySelector = (sel) => byQuery[sel] || null;
  sandbox.document.querySelectorAll = (sel) => (sel === ".shisuko-root" ? player.children.filter((el) => el.className === "shisuko-root") : []);
  await settled(); // the boot's discover() attaches to the player
  const roots = player.children.filter((el) => el.className === "shisuko-root");
  assert.equal(roots.length, 1); // used to be two: the frozen line under the live one
  assert.equal(roots[0], api.state.root);
  assert.equal(stale.parentNode, null);
});

test("findPlayer falls back to the class on a Short without #shorts-player, and to #movie_player elsewhere", async () => {
  const { api, sandbox } = loadContent();
  await settled(); // the boot's discover() finds nothing; only the queries below see the fake page
  const asked = [];
  sandbox.document.querySelector = (sel) => {
    asked.push(sel);
    return sel === ".html5-video-player" ? "by-class" : null;
  };
  assert.equal(api.findPlayer("https://www.youtube.com/shorts/SHORTID1234"), "by-class");
  assert.deepEqual(asked, ["#shorts-player", "#movie_player", ".html5-video-player"]);
  asked.length = 0;
  assert.equal(api.findPlayer("https://www.youtube.com/watch?v=abcdef1234"), "by-class");
  assert.deepEqual(asked, ["#movie_player", ".html5-video-player"]); // never the Shorts player on a watch page
});

// ------------------------------------------------------------------ ads

test("startTimeFromUrl reads a link's t= in every spelling, and nothing else", () => {
  const { api } = loadContent();
  assert.equal(api.startTimeFromUrl("https://www.youtube.com/watch?v=abcdef1234&t=90"), 90);
  assert.equal(api.startTimeFromUrl("https://www.youtube.com/watch?v=abcdef1234&t=90s"), 90);
  assert.equal(api.startTimeFromUrl("https://www.youtube.com/watch?v=abcdef1234&t=1m30s"), 90);
  assert.equal(api.startTimeFromUrl("https://www.youtube.com/watch?v=abcdef1234&t=1h2m3s"), 3723);
  assert.equal(api.startTimeFromUrl("https://www.youtube.com/watch?v=abcdef1234&t=1h"), 3600);
  assert.equal(api.startTimeFromUrl("https://www.youtube.com/watch?v=abcdef1234"), 0);
  assert.equal(api.startTimeFromUrl("https://www.youtube.com/watch?v=abcdef1234&t="), 0);
  assert.equal(api.startTimeFromUrl("https://www.youtube.com/watch?v=abcdef1234&t=abc"), 0);
  assert.equal(api.startTimeFromUrl("https://www.youtube.com/watch?v=abcdef1234&t=-5"), 0);
  assert.equal(api.startTimeFromUrl("not a url"), 0);
});

test("an ad no longer holds up /sync: the request carries the video's own position, not the ad's clock", async () => {
  const { api, sandbox, sent } = loadContent({ href: "https://www.youtube.com/watch?v=abcdef1234&t=1m30s" });
  await settled();
  const classes = new Set(["ad-showing"]);
  api.state.player = { classList: { contains: (c) => classes.has(c) }, removeEventListener: () => {} };
  api.state.video = { currentTime: 3.2, paused: false }; // the pre-roll ad, on its own clock
  const bodies = () => syncsIn(sent).map((m) => [m.body.playhead, m.body.paused]);
  api.onVideoChanged("abcdef1234");
  await settled();
  // Used to send nothing until the ad was over, so the server fetched and transcribed nothing
  // meanwhile; the link's t= is where the video will start.
  assert.deepEqual(plain(bodies()), [[90, false]]);
  await api.sync();
  assert.deepEqual(plain(bodies()), [[90, false], [90, false]]);

  classes.delete("ad-showing");
  api.state.video.currentTime = 95;
  await api.sync();
  assert.deepEqual(plain(bodies()).pop(), [95, false]);
  // A mid-roll: the last position outside an ad, not the video's opening and not the ad's 2 s.
  classes.add("ad-interrupting");
  api.state.video.currentTime = 2;
  api.state.video.paused = true;
  await api.sync();
  assert.deepEqual(plain(bodies()).pop(), [95, true]);
  // The status line judges that position too: covered far ahead of 95 s, there is nothing to say.
  api.state.statusEl = statusElement();
  Object.assign(api.state, { serverStatus: "ready", covered: [[90, 1000]], duration: 1500 });
  api.updateStatus();
  assert.ok(api.state.statusEl.classes.has("shisuko-hidden")); // not "Transcribing…" for the ad's 2 s
  classes.delete("ad-interrupting");
  api.state.video.currentTime = 96;
  api.state.video.paused = false;
  await api.sync();
  assert.deepEqual(plain(bodies()).pop(), [96, false]);
  // Another video starts over, at its own start.
  sandbox.location.href = "https://www.youtube.com/watch?v=zyxwvu9876";
  classes.add("ad-showing");
  api.onVideoChanged("zyxwvu9876");
  await settled();
  assert.deepEqual(plain(bodies()).pop(), [0, false]);
});

// ------------------------------------------------------------------ the blank between lines

test("findActiveCue holds a line over a gap whose blank, after the linger, would be a flicker", () => {
  const { api } = loadContent();
  // The server leaves gaps of 0.5 s and more open, so this is the commonest gap there is. With
  // the default linger of 0.3 s and the next line up 0.05 s early, only 0.15 s of it would be
  // blank: a render tick of empty box, judged on the whole gap until now.
  merge(api, [{ id: 0, start: 0, end: 10, text: "A" }, { id: 1, start: 10.5, end: 20, text: "B" }]);
  for (const t of [10.2, 10.3, 10.35, 10.4]) assert.equal(api.findActiveCue(t).text, "A", String(t));
  assert.equal(api.findActiveCue(10.45).text, "B");
  // A gap whose blank is a real pause stays one.
  const wide = loadContent().api;
  merge(wide, [{ id: 0, start: 0, end: 10, text: "A" }, { id: 1, start: 10.7, end: 20, text: "B" }]);
  assert.equal(wide.findActiveCue(10.3).text, "A");
  assert.equal(wide.findActiveCue(10.35), null);
  assert.equal(wide.findActiveCue(10.6), null);
  assert.equal(wide.findActiveCue(10.65).text, "B");
  // Without a linger the same 0.5 s gap is 0.45 s of blank: a pause.
  const bare = loadContent().api;
  bare.state.settings.lingerSeconds = 0;
  merge(bare, [{ id: 0, start: 0, end: 10, text: "A" }, { id: 1, start: 10.5, end: 20, text: "B" }]);
  assert.equal(bare.findActiveCue(10.05).text, "A");
  assert.equal(bare.findActiveCue(10.2), null);
});

// ------------------------------------------------------------------ YouTube's own keyboard controls

// Enough of a selector engine for KEY_SKIP_SELECTOR, so closest() answers the way a browser would
// instead of being stubbed to "no match": a list of compound selectors made of a tag, #id, .class,
// [attr], [attr="value"] and :not(...), matched up a chain of fake elements.
function compound(sel) {
  const parts = [];
  const re = /([a-zA-Z][\w-]*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:=("?)([^\]"]*)\5)?\]|:not\(([^)]*)\)/g;
  let consumed = 0;
  for (let m = re.exec(sel); m; m = re.exec(sel)) {
    if (m.index !== consumed) throw new Error(`unparsed selector: ${sel}`);
    consumed = re.lastIndex;
    const [, tag, id, cls, attr, , val, not] = m;
    if (tag) parts.push((el) => el.tag === tag.toLowerCase());
    else if (id) parts.push((el) => el.attrs.id === id);
    else if (cls) parts.push((el) => (el.attrs.class || "").split(/\s+/).includes(cls));
    else if (attr) parts.push(val === undefined ? (el) => attr in el.attrs : (el) => el.attrs[attr] === val);
    else parts.push(((inner) => (el) => !inner(el))(compound(not)));
  }
  if (consumed !== sel.length) throw new Error(`unparsed selector: ${sel}`);
  return (el) => parts.every((p) => p(el));
}

function fakeElement(tag, attrs = {}, parent = null) {
  const node = { tag, attrs, parent };
  node.closest = (selector) => {
    const alternatives = selector.split(",").map((s) => compound(s.trim()));
    for (let n = node; n; n = n.parent) if (alternatives.some((match) => match(n))) return n;
    return null;
  };
  return node;
}

test("the arrow keys leave YouTube's focused sliders, menus and dialog controls alone", () => {
  // The shapes YouTube renders, from its player and its Polymer dialogs.
  const body = fakeElement("body");
  const player = fakeElement("div", { id: "movie_player", class: "html5-video-player" }, body);
  const controls = fakeElement("div", { class: "ytp-chrome-bottom" }, player);
  const volume = fakeElement("div", { class: "ytp-volume-panel", role: "slider", tabindex: "0" }, controls);
  const progress = fakeElement("div", { class: "ytp-progress-bar", role: "slider", tabindex: "0" }, controls);
  const playButton = fakeElement("button", { class: "ytp-play-button ytp-button" }, controls);
  const menu = fakeElement("div", { class: "ytp-panel-menu", role: "menu" }, player);
  const quality = fakeElement("div", { class: "ytp-menuitem", role: "menuitem", tabindex: "0" }, menu);
  const stableVolume = fakeElement("div", { class: "ytp-menuitem", role: "menuitemcheckbox", tabindex: "0" }, menu);
  const speed = fakeElement("div", { class: "ytp-menuitem", role: "menuitemradio", tabindex: "0" }, menu);
  const dialog = fakeElement("tp-yt-paper-dialog", { role: "dialog" }, body);
  const radio = fakeElement("tp-yt-paper-radio-button", { role: "radio", tabindex: "0" }, fakeElement("tp-yt-paper-radio-group", { role: "radiogroup" }, dialog));
  const option = fakeElement("tp-yt-paper-item", { role: "option", tabindex: "0" }, fakeElement("tp-yt-paper-listbox", { role: "listbox" }, dialog));
  const search = fakeElement("input", { id: "search" }, body);
  const comment = fakeElement("div", { contenteditable: "true" }, fakeElement("ytd-comments", {}, body));

  const jumps = (target) => {
    const { api } = loadContent();
    merge(api, [{ id: 0, start: 0, end: 2, text: "いち" }, { id: 1, start: 5, end: 7, text: "に" }]);
    api.state.videoId = "abcdef1234";
    api.state.covered = [[0, 30]];
    api.state.video = { currentTime: 3, paused: true };
    const ev = arrowKey("ArrowRight");
    ev.target = target;
    api.onKeyDown(ev);
    return ev.count() === 2 && api.state.video.currentTime.toFixed(2) === "4.85";
  };
  // Nothing of YouTube's has the key: the jump, as before.
  for (const [name, target] of Object.entries({ body, player, progress, playButton })) assert.equal(jumps(target), true, name);
  // A control of YouTube's that moves on the arrows has them: the volume slider used to jump a
  // line instead of lowering the volume, and the menus and dialogs lost their arrows the same way.
  for (const [name, target] of Object.entries({ volume, menu, quality, stableVolume, speed, radio, option, search, comment })) {
    assert.equal(jumps(target), false, name);
  }
});

// ------------------------------------------------------------------ the status line

test("updateStatus shows a session error only as text, capped like the model error", async () => {
  const { api } = loadContent();
  const el = statusElement();
  api.state.statusEl = el;
  api.state.videoId = "abcdef1234";
  api.state.serverStatus = "error";
  api.state.serverError = "e".repeat(160);
  api.updateStatus();
  assert.equal(el.textContent, `Shisu-ko: ${"e".repeat(160)}`); // exactly the cap: untouched
  api.state.serverError = "e".repeat(161);
  api.updateStatus();
  assert.equal(el.textContent, `Shisu-ko: ${"e".repeat(159)}…`); // used to run the whole way
  // An error object's message is JuraCore's words; anything that is not a string is not shown:
  // neither "[object Object]" nor "a,b".
  const object = await syncWith(v1({ status: "error", error: { code: "internal", message: { x: 5 } } }));
  assert.equal(object.api.state.serverError, null);
  const list = await syncWith(v1({ status: "error", error: ["a", "b"] }));
  assert.equal(list.api.state.serverError, null);
  const words = await syncWith(v1({ status: "error", error: { code: "internal", message: "This video is only available to members" } }));
  assert.equal(words.api.state.serverError, "This video is only available to members");
  // A request JuraCore refused, its raw message as the error, is capped the same way.
  const { api: five, sandbox } = loadContent();
  await settled();
  const http = (error) => ({ ok: false, code: "internal", error, data: { error: { code: "internal", message: error } } });
  sandbox.browser.runtime.sendMessage = async (msg) => (msg.type === "syncTab" ? http("x".repeat(400)) : { ok: true });
  five.state.statusEl = statusElement();
  five.state.videoId = "abcdef1234";
  five.state.video = { currentTime: 12, paused: false };
  await five.sync();
  assert.equal(five.state.statusEl.textContent, `Shisu-ko: ${"x".repeat(159)}…`);
  sandbox.browser.runtime.sendMessage = async (msg) => (msg.type === "syncTab" ? http({ code: 5 }) : { ok: true });
  await five.sync();
  assert.equal(five.state.statusEl.textContent, "Shisu-ko: error");
});

// ------------------------------------------------------------------ the subtitle's dock

const PLAYER = { left: 200, top: 60, width: 960, height: 540 };
const WIDE = { width: 1600, height: 900 };

test("dockLayout keeps video-bottom and video-top inside the player, top at 6% and clear of the panel", () => {
  const { api } = loadContent();
  const bottom = plain(api.dockLayout("video-bottom", PLAYER, WIDE, { fontPx: 20, bottomPct: 11 }));
  assert.deepEqual([bottom.dock, bottom.outside, bottom.vertical], ["video-bottom", false, false]);
  assert.equal(bottom.rect.top + bottom.rect.height, 60 + 540 - 60); // 11% is 59.4 px: the controls' 60 px win
  const tall = plain(api.dockLayout("video-bottom", { ...PLAYER, height: 900 }, WIDE, { fontPx: 20, bottomPct: 11 }));
  assert.equal(tall.rect.top + tall.rect.height, 60 + 900 * 0.89);
  const short = plain(api.dockLayout("video-bottom", { ...PLAYER, height: 240 }, WIDE, { fontPx: 20, bottomPct: 30 }));
  assert.equal(short.rect.top + short.rect.height, 60 + 240 - 72);
  const top = plain(api.dockLayout("video-top", PLAYER, WIDE, { fontPx: 20, transcript: "right" }));
  assert.deepEqual([top.dock, top.outside, top.vertical], ["video-top", false, false]);
  assert.equal(top.rect.top, 60 + 540 * 0.06);
  // The panel on the right takes min(34%, 380px) + 16px of the band, as content.css does.
  assert.ok(top.rect.left + top.rect.width <= 200 + 960 - (326.4 + 16));
  // Anything else is today's placement.
  assert.equal(api.dockLayout("somewhere", PLAYER, WIDE, {}).dock, "video-bottom");
});

test("dockLayout hangs window-bottom from the viewport, centred on the video and clamped inside", () => {
  const { api } = loadContent();
  const wide = plain(api.dockLayout("window-bottom", PLAYER, WIDE, { fontPx: 20 }));
  assert.deepEqual([wide.dock, wide.outside, wide.vertical], ["window-bottom", true, false]);
  assert.equal(wide.rect.bottom, 16);
  assert.equal(wide.rect.width, 960);
  assert.equal(wide.rect.left, 200); // centred on the video's centre
  // A narrow window: no wider than the viewport less its gaps, and never past its edges.
  const narrow = plain(api.dockLayout("window-bottom", { left: 300, top: 0, width: 900, height: 500 }, { width: 800, height: 600 }, { fontPx: 20 }));
  assert.equal(narrow.rect.width, 768);
  assert.equal(narrow.rect.left, 16);
  assert.ok(narrow.rect.left + narrow.rect.width <= 800 - 16);
  // Fullscreen shows nothing outside the player: it renders as video-bottom.
  const full = plain(api.dockLayout("window-bottom", PLAYER, WIDE, { confined: true }));
  assert.deepEqual([full.dock, full.outside], ["video-bottom", false]);
});

test("a vertical column stands every character upright, digits, ? and ! included", () => {
  // Whisper writes 2024, ? and ! in ASCII, which text-orientation: mixed lays on their side.
  const css = fs.readFileSync(path.join(ADDON, "content.css"), "utf8").replace(/\/\*[^]*?\*\//g, "");
  const rule = css.split("}").find((block) => block.slice(0, block.lastIndexOf("{")).trim() === ".shisuko-subwrap.shisuko-vertical .shisuko-sub");
  assert.ok(rule, "content.css has the vertical column's rule");
  const declarations = rule.slice(rule.lastIndexOf("{") + 1).split(";").map((d) => d.replace(/\s+/g, " ").trim());
  assert.ok(declarations.includes("writing-mode: vertical-rl"));
  assert.ok(declarations.includes("text-orientation: upright"), declarations.join("; "));
});

test("dockLayout puts a side outside the video in vertical text, and inside when the room is short", () => {
  const { api } = loadContent();
  const right = plain(api.dockLayout("video-right", PLAYER, WIDE, { fontPx: 25 }));
  assert.deepEqual([right.outside, right.vertical, right.side], [true, true, "right"]);
  assert.deepEqual(right.rect, { left: 1160 + 12, top: 72, width: 440 - 24, height: 540 - 24 });
  const left = plain(api.dockLayout("video-left", PLAYER, WIDE, { fontPx: 25 }));
  assert.deepEqual([left.outside, left.vertical, left.side], [true, true, "left"]);
  assert.deepEqual(left.rect, { left: 12, top: 72, width: 200 - 24, height: 540 - 24 });
  // Theater mode: the video fills the width, and two columns do not fit beside it.
  const theater = { left: 0, top: 56, width: 1600, height: 700 };
  const inside = plain(api.dockLayout("video-left", theater, WIDE, { fontPx: 25 }));
  assert.deepEqual([inside.outside, inside.vertical, inside.side], [false, true, "left"]);
  assert.equal(inside.rect.left, 1600 * 0.02);
  // Just too narrow for two columns of a large font: inside as well.
  const big = plain(api.dockLayout("video-left", PLAYER, WIDE, { fontPx: 60 }));
  assert.equal(big.outside, false);
  // Fullscreen: inside, whatever the room.
  assert.equal(api.dockLayout("video-right", PLAYER, WIDE, { fontPx: 25, confined: true }).outside, false);
  // The transcript open on that side: the column stands past the panel's inner edge.
  const panel = plain(api.dockLayout("video-right", theater, WIDE, { fontPx: 25, transcript: "right" }));
  assert.ok(panel.rect.left + panel.rect.width <= 1600 - (380 + 16));
  const other = plain(api.dockLayout("video-right", theater, WIDE, { fontPx: 25, transcript: "left" }));
  assert.ok(other.rect.left + other.rect.width > 1600 - 380);
});

test("dockTargets offers every dock, less window-bottom in fullscreen; nearestDock picks the closest", () => {
  const { api } = loadContent();
  const all = plain(api.dockTargets(PLAYER, WIDE, { fontPx: 25 }));
  assert.deepEqual(all.map((t) => t.dock), ["video-bottom", "video-top", "window-bottom", "video-left", "video-right"]);
  const full = plain(api.dockTargets(PLAYER, WIDE, { fontPx: 25, confined: true }));
  assert.deepEqual(full.map((t) => t.dock), ["video-bottom", "video-top", "video-left", "video-right"]);
  assert.equal(api.nearestDock({ x: 1400, y: 300 }, all), "video-right"); // inside the band
  assert.equal(api.nearestDock({ x: 50, y: 300 }, all), "video-left");
  assert.equal(api.nearestDock({ x: 680, y: 880 }, all), "window-bottom");
  assert.equal(api.nearestDock({ x: 680, y: 100 }, all), "video-top");
  assert.equal(api.nearestDock({ x: 680, y: 560 }, all), "video-bottom");
  assert.equal(api.nearestDock({ x: 680, y: 880 }, full), "video-bottom"); // fullscreen: no window dock
  assert.equal(api.nearestDock({ x: 0, y: 0 }, []), null);
});

// A watch page with a player at PLAYER in a 1600 x 900 window, and the body the outside layer
// goes on.
async function dockPage(href) {
  const loaded = loadContent(href ? { href } : {});
  const { sandbox, stubElement } = loaded;
  const { player, video } = playerWithVideo(stubElement, "movie_player", 12, false);
  player.getBoundingClientRect = () => PLAYER;
  const body = stubElement("body");
  sandbox.document.body = body;
  Object.assign(sandbox.document.documentElement, { clientWidth: WIDE.width, clientHeight: WIDE.height });
  const byQuery = { "#movie_player": player, ".html5-video-player": player, "video.html5-main-video": video };
  sandbox.document.querySelector = (sel) => byQuery[sel] || null;
  sandbox.document.querySelectorAll = (sel) => (sel === ".shisuko-outside" ? body.children.filter((el) => el.className.startsWith("shisuko-outside")) : []);
  await settled(); // the boot's discover() attaches to the player
  return { ...loaded, player, video, body };
}

test("an outside dock moves the subtitle to a layer on the body, and back inside when off, in fullscreen or off a video page", async () => {
  const page = await dockPage();
  const { api, sandbox, body } = page;
  const wrap = api.state.subWrap;
  assert.equal(wrap.parentNode, api.state.root); // video-bottom: where it always was
  assert.equal(api.state.outside, null, "no layer for a viewer who never leaves the player");
  api.state.settings.subDock = "video-right";
  api.placeSubtitle();
  const layer = api.state.outside;
  assert.equal(layer.parentNode, body);
  assert.equal(wrap.parentNode, layer);
  assert.equal(layer.classList.contains("shisuko-hidden"), false);
  assert.equal(wrap.classList.contains("shisuko-vertical"), true);
  assert.equal(wrap.style.left, "1172px");
  assert.equal(wrap.style.top, "72px");
  // The same element, so the same listeners and the same text for Yomitan.
  assert.equal(api.state.subBox.parentNode, wrap);

  sandbox.document.fullscreenElement = page.player;
  api.placeSubtitle();
  assert.equal(wrap.parentNode, api.state.root);
  assert.equal(wrap.classList.contains("shisuko-vertical"), true, "still a column, inside the video");
  assert.equal(wrap.style.left, "", "content.css places it inside");
  assert.equal(layer.classList.contains("shisuko-hidden"), true);
  assert.equal(api.state.settings.subDock, "video-right", "the setting stays");
  sandbox.document.fullscreenElement = null;
  api.placeSubtitle();
  assert.equal(wrap.parentNode, layer);

  // YouTube's home with the miniplayer: no video page, nothing outside the player.
  sandbox.location.href = "https://www.youtube.com/";
  api.placeSubtitle();
  assert.equal(wrap.parentNode, api.state.root);
  assert.equal(layer.classList.contains("shisuko-hidden"), true);
  sandbox.location.href = "https://www.youtube.com/watch?v=abcdef1234";
  api.placeSubtitle();
  assert.equal(wrap.parentNode, layer);

  // The master switch off: nothing outside, the root hidden.
  await page.onSettingsChanged({ settings: { newValue: { enabled: false, subDock: "video-right" } } }, "local");
  assert.equal(wrap.parentNode, api.state.root);
  assert.equal(api.state.root.classList.contains("shisuko-hidden"), true);
  assert.equal(layer.classList.contains("shisuko-hidden"), true);

  // Back on, then window-bottom: hung from the window's bottom edge, horizontal.
  await page.onSettingsChanged({ settings: { newValue: { subDock: "window-bottom" } } }, "local");
  assert.equal(wrap.parentNode, layer);
  assert.equal(wrap.classList.contains("shisuko-vertical"), false);
  assert.deepEqual([wrap.style.bottom, wrap.style.top, wrap.style.width], ["16px", "auto", "960px"]);
  // A setting nobody knows is video-bottom.
  await page.onSettingsChanged({ settings: { newValue: { subDock: "url(x)" } } }, "local");
  assert.equal(wrap.parentNode, api.state.root);
  assert.equal(wrap.style.bottom, "");
});

test("a fresh instance removes the outside layer a dead one left on the body", async () => {
  const { api, sandbox, stubElement } = loadContent();
  const { player, video } = playerWithVideo(stubElement, "movie_player", 12, false);
  const body = stubElement("body");
  sandbox.document.body = body;
  const stale = stubElement("div");
  stale.className = "shisuko-outside";
  stale.textContent = "a frozen line";
  body.appendChild(stale);
  const byQuery = { "#movie_player": player, ".html5-video-player": player, "video.html5-main-video": video };
  sandbox.document.querySelector = (sel) => byQuery[sel] || null;
  sandbox.document.querySelectorAll = (sel) => (sel === ".shisuko-outside" ? body.children.filter((el) => el.className === "shisuko-outside") : []);
  await settled();
  assert.ok(api.state.root);
  assert.equal(stale.parentNode, null);
});

test("leaving a box outside the player for the page resumes; for a dictionary popup it keeps the pause", async () => {
  const page = await dockPage();
  const { api, sandbox } = page;
  const timers = [];
  sandbox.setTimeout = (fn) => timers.push(fn);
  api.state.settings.subDock = "video-right";
  api.placeSubtitle();
  let plays = 0;
  api.state.video = { currentTime: 1, paused: false, ended: false, pause() { this.paused = true; }, play: async () => { plays++; } };
  // YouTube's page around the player: inside ytd-app, not the player's.
  const pageEl = { nodeType: 1, tagName: "DIV", className: "", parentNode: null, closest: (sel) => (sel === "ytd-app" ? {} : null) };
  const yomitanHost = { nodeType: 1, tagName: "DIV", className: "", parentNode: null, closest: () => null };
  assert.equal(api.isPageElement(pageEl), true);
  assert.equal(api.isPageElement(yomitanHost), false);
  assert.equal(api.isPageElement({ tagName: "IFRAME" }), false);

  api.onSubtitleEnter({ isTrusted: true });
  assert.equal(api.state.hoverPaused, true);
  api.onSubtitleLeave({ isTrusted: true, relatedTarget: yomitanHost, clientX: 1150, clientY: 300 });
  assert.equal(api.state.awaitingPlayerMove, true, "Yomitan's popup keeps the pause");
  assert.equal(timers.length, 0);

  api.onSubtitleEnter({ isTrusted: true });
  api.onSubtitleLeave({ isTrusted: true, relatedTarget: pageEl, clientX: 1500, clientY: 300 });
  assert.equal(api.state.awaitingPlayerMove, false);
  assert.deepEqual(plain(api.state.lastPointer), { x: 1500, y: 300 }, "where it left is where it is");
  sandbox.document.elementFromPoint = () => pageEl;
  timers.at(-1)();
  assert.equal(api.state.hoverPaused, false);
  assert.equal(plays, 1);
});

// ------------------------------------------------------------------ mining through JuraCore

// JuraCore mines. The tab hands the popup's Anki settings to the background with every sync (the
// session's enrichment registration), sends the viewer's own mine as one operation (POST /v1/actions/anki.mine),
// asks again with the same body while JuraCore has no final answer, and toasts the outcome.

test("ankiForSync builds the enrichment registration from the popup's fields and clip settings, trimmed and clamped", () => {
  const { api } = loadContent();
  assert.deepEqual(plain(api.ankiForSync(api.state.settings)), {
    auto: true, fields: { word: "", sentence: "", sentence_audio: "SentenceAudio", picture: "Picture" }, audio: { format: "mp3", pad_ms: 200 },
  });
  const custom = { autoMine: false, ankiImageField: " picture ", ankiAudioField: "sentenceAudio", ankiSentenceField: "Sentence",
    ankiWordField: "Expression", clipPaddingMs: 99999, clipFormat: "wav" };
  assert.deepEqual(plain(api.ankiForSync(custom)), {
    auto: false, fields: { word: "Expression", sentence: "Sentence", sentence_audio: "sentenceAudio", picture: "picture" }, audio: { format: "wav", pad_ms: 2000 },
  });
  assert.equal(api.ankiForSync({ clipPaddingMs: "junk", clipFormat: "ogg" }).audio.pad_ms, 0);
  assert.equal(api.ankiForSync({ clipFormat: "ogg" }).audio.format, "mp3");
  assert.equal(api.ankiForSync({ includeMiningContext: true }).context, true);
  assert.equal(api.ankiForSync({ includeMiningContext: false }).context, undefined);
});

test("an operation id is 128 random bits as hex, new for every mine", () => {
  const { api } = loadContent();
  const a = api.newOperationId();
  assert.match(a, /^[0-9a-f]{32}$/); // within the contract's ^[A-Za-z0-9_-]{16,64}$, and nothing fixed up front
  assert.notEqual(api.newOperationId(), a);
});

// The session a tab's mines name: the one its last sync answer was from.
const SESSION = `s_${"1".repeat(32)}`;

// A tab with one line on screen, the background answering each mine from `answers` (the last one
// again once they run out) and every save with its message; `clock` moves the page's Date.
async function mining(answers, settings) {
  const loaded = loadContent();
  const { api, sandbox } = loaded;
  await settled();
  api.state.toastEl = sandbox.document.createElement("div");
  const clock = { now: 1_000_000 };
  sandbox.Date = { now: () => clock.now };
  const sent = [];
  sandbox.browser.runtime.sendMessage = async (msg) => {
    sent.push(JSON.parse(JSON.stringify(msg)));
    if (msg.type === "mine") return answers.length > 1 ? answers.shift() : answers[0];
    if (msg.type === "saveMine") return { ok: true, message: "No Anki to mine into: saved the picture and the audio to Downloads/shisu-ko-mining" };
    return { ok: true };
  };
  Object.assign(api.state.settings, settings || {});
  merge(api, [{ id: 7, start: 4, end: 7, text: "これはテスト字幕です" }], "c_3");
  api.state.serverSession = SESSION;
  api.state.videoId = "abcdef1234";
  api.state.video = { currentTime: 5, paused: true, videoWidth: 1920, videoHeight: 1080 };
  api.state.activeCueId = byRid(api, 7).id;
  const mines = () => sent.filter((m) => m.type === "mine").map((m) => m.body);
  const saves = () => sent.filter((m) => m.type === "saveMine");
  return { ...loaded, clock, sent, mines, saves };
}

const op = (state, patch) => ({ operation_id: "x".repeat(32), kind: "attach", state, outcome: null, note_id: null, fields: [], media: [], error: null, repeat: false, ...patch });
const done = (patch) => ({ ok: true, status: 200, data: op("done", { outcome: "attached", note_id: 9, fields: ["Picture", "SentenceAudio"], ...patch }) });
const pending = (state = "pending") => ({ ok: true, status: 202, data: op(state) });

test("a mine is one JuraCore operation: the newest card, explicitly, in the popup's fields, and the line's item", async () => {
  const { api, mines, sent } = await mining([done()], { ankiSentenceField: "Sentence" });
  api.mineCurrent(); // Alt+Shift+M
  await settled();
  const [body] = mines();
  assert.match(body.operation_id, /^[0-9a-f]{32}$/);
  // The item, the session it was read in, and what the viewer saw; no cursor. The background
  // anchors it on the video's source and the view's definition.
  assert.deepEqual(plain({ ...body, operation_id: null }), {
    operation_id: null, kind: "attach",
    selection: { item: itemId(7), range: [4, 7], text: "これはテスト字幕です", session: SESSION },
    attach: { newest: true, fields: { word: "", sentence: "Sentence", sentence_audio: "SentenceAudio", picture: "Picture" } },
  });
  assert.equal(sent.find((m) => m.type === "mine").videoId, "abcdef1234");
  assert.equal(api.state.mining, null);
  assert.equal(api.state.toastEl.textContent, "Added Picture + SentenceAudio to the newest Anki card");
  assert.equal(api.state.toastEl.className, "shisuko-toast shisuko-toast-ok");
  // No session held (it closed, or the tab never synced): the line still goes, anchored on its
  // source alone.
  api.state.serverSession = null;
  api.mineCurrent();
  await settled();
  assert.equal(mines().length, 2);
  assert.equal("session" in mines()[1].selection, false);
});

test("the session's status is decided by done and working; the state only names a known step", () => {
  const { api } = loadContent();
  const of = (status) => api.statusOf(status);
  assert.equal(of({ state: "ready", done: true, working: false, error: null }), "ready");
  assert.equal(of({ state: "something-new", done: true, working: false, error: null }), "ready");
  assert.equal(of({ state: "downloading", done: false, working: true, error: null }), "downloading");
  assert.equal(of({ state: "decoding", done: false, working: true, error: null }), "decoding");
  assert.equal(of({ state: "transcribing", done: false, working: true, error: null }), "transcribing");
  assert.equal(of({ state: "something-new", done: false, working: true, error: null }), "transcribing");
  assert.equal(of({ state: "ready", done: false, working: false, error: null }), "stopped");
  assert.equal(of({ state: "error", done: false, working: true, error: { code: "internal", message: "bot check" } }), "error");
  assert.equal(of(null), "stopped");
  assert.deepEqual(says(api, { status: "stopped" }), { text: "JuraCore is not transcribing this video now", isError: false });
});

test("a pending or uncertain mine is asked again with the same body, only every MINE_RETRY_MS", async () => {
  const { api, clock, mines } = await mining([pending(), pending("uncertain"), { ok: false, timedOut: true, error: "JuraCore timed out" }, done()]);
  const retry = constant("content.js", "MINE_RETRY_MS");
  api.mineCurrent();
  await settled();
  assert.equal(mines().length, 1);
  assert.ok(api.state.mining, "a 202 leaves the mine open");
  assert.equal(api.shouldSync(idle({ mining: true }), NOW), true, "an open mine syncs every tick");
  api.pumpMine(); // the next tick, too soon
  await settled();
  assert.equal(mines().length, 1);
  for (let i = 2; i <= 4; i++) {
    clock.now += retry;
    api.pumpMine();
    await settled();
    assert.equal(mines().length, i);
  }
  assert.equal(new Set(mines().map((b) => JSON.stringify(b))).size, 1, "every ask is the same operation");
  assert.equal(api.state.mining, null);
  assert.equal(api.state.toastEl.textContent, "Added Picture + SentenceAudio to the newest Anki card");
});

test("a second mine while one is open says so and sends nothing", async () => {
  const { api, mines } = await mining([pending()]);
  api.mineCurrent();
  await settled();
  api.mineCurrent();
  assert.equal(api.state.toastEl.textContent, "Still mining the last line…");
  assert.equal(mines().length, 1);
});

test("what a finished mine did, in its toast", () => {
  const { api } = loadContent();
  assert.deepEqual(plain(api.mineDoneText({ outcome: "attached", fields: ["Picture"] })), { text: "Added Picture to the newest Anki card", kind: "ok" });
  assert.deepEqual(plain(api.mineDoneText({ outcome: "attached", fields: [] })), { text: "Mined", kind: "ok" });
  assert.deepEqual(plain(api.mineDoneText({ outcome: "created" })), { text: "Created a card in Anki", kind: "ok" });
  assert.equal(api.mineDoneText({ outcome: "duplicate" }).kind, "warn");
  assert.deepEqual(plain(api.mineDoneText({ outcome: "nothing_to_fill" })), { text: "The newest Anki card already has its audio and picture", kind: "warn" });
  // What JuraCore could not do goes with what it did, as a warning, capped like an error.
  assert.deepEqual(plain(api.mineDoneText({ outcome: "attached", fields: ["SentenceAudio"], warnings: ['no picture: the note has no field "Picture"'] })),
    { text: 'Added SentenceAudio to the newest Anki card. no picture: the note has no field "Picture"', kind: "warn" });
  assert.deepEqual(plain(api.mineDoneText({ outcome: "attached", fields: ["Picture"], warnings: [] })), { text: "Added Picture to the newest Anki card", kind: "ok" });
  assert.deepEqual(plain(api.mineDoneText({ outcome: "attached", fields: ["Picture"], warnings: ["", 7, null] })).kind, "ok", "nothing that is a line");
  const long = api.mineDoneText({ outcome: "created", warnings: ["no picture: " + "x".repeat(400), "no audio: y"] });
  assert.equal(long.kind, "warn");
  assert.ok(long.text.length <= "Created a card in Anki. ".length + 160, long.text);
  assert.match(long.text, /…$/);
});

test("with no Anki to mine into, the line goes to Downloads with the frame taken at the mine", async () => {
  const noAnki = { ok: true, status: 200, data: op("failed", { error: { code: "anki_unavailable", message: "AnkiConnect did not answer" } }) };
  const noMining = { ok: false, code: "not_implemented", error: "JuraCore cannot mine into an existing card yet", fallback: true };
  const { api, saves } = await mining([noAnki, noMining, { ok: false, core: "scope", error: "JuraCore did not allow Shisu-ko to mine into Anki", fallback: true }]);
  for (let i = 1; i <= 3; i++) {
    api.mineCurrent();
    assert.equal(api.state.mining.frame, "data:image/jpeg;base64,RlJBTUU=", "drawn while the video shows the line");
    await settled();
    await settled();
    assert.equal(api.state.mining, null);
    assert.equal(saves().length, i);
    assert.deepEqual(plain(saves()[i - 1]), { type: "saveMine", videoId: "abcdef1234", cue: { start: 4, end: 7 }, frame: "data:image/jpeg;base64,RlJBTUU=" });
    assert.equal(api.state.toastEl.textContent, "No Anki to mine into: saved the picture and the audio to Downloads/shisu-ko-mining");
  }
  // A video that cannot be drawn (DRM, or no frame yet) still saves the audio: the frame is null.
  api.state.video = { currentTime: 5, paused: true, videoWidth: 0, videoHeight: 0 };
  api.mineCurrent();
  assert.equal(api.state.mining.frame, null);
});

test("a mine Anki refused for another reason is said, and nothing is saved", async () => {
  const refused = { ok: true, status: 200, data: op("failed", { error: { code: "internal", message: "the newest card is not a note this template fills" } }) };
  const { api, saves } = await mining([refused, { ok: false, code: "operation_conflict", error: "operation reused with another request" }]);
  api.mineCurrent();
  await settled();
  assert.equal(api.state.toastEl.textContent, "Mining failed: the newest card is not a note this template fills");
  api.mineCurrent();
  await settled();
  assert.equal(api.state.toastEl.textContent, "Mining failed: operation reused with another request");
  assert.equal(saves().length, 0);
  assert.equal(api.state.mining, null);
});

test("a stale item mines nothing, says so, and has the next sync fetch the whole list", async () => {
  const { api } = await mining([{ ok: false, status: 409, code: "stale_item", error: "item 0123456789abcdef:7 is no longer in view subs" }]);
  api.state.cursor = "c_12";
  api.mineCurrent();
  await settled();
  assert.equal(api.state.mining, null);
  assert.equal(api.state.cursor, null);
  assert.equal(api.state.toastEl.textContent, "Nothing mined: the subtitles changed. Mine the line again once it is back");
});

test("a mine is given up when JuraCore is gone or never gives a final answer", async () => {
  const offline = await mining([{ ok: false, offline: true, error: "JuraCore is not running" }]);
  offline.api.mineCurrent();
  await settled();
  assert.equal(offline.api.state.mining, null);
  assert.equal(offline.api.state.toastEl.textContent, "Mining failed: JuraCore is not running");

  const slow = await mining([pending()]);
  slow.api.mineCurrent();
  await settled();
  slow.clock.now += constant("content.js", "MINE_TIMEOUT_MS") + 1;
  slow.api.pumpMine();
  assert.equal(slow.api.state.mining, null);
  assert.match(slow.api.state.toastEl.textContent, /JuraCore gave no final answer/);
  assert.equal(slow.mines().length, 1, "given up, not asked again");
});

test("the switch turned off ends an open mine: nothing more is sent, nothing saved", async () => {
  // Off while the answer is on its way: the answer ends the mine and saves nothing.
  let release;
  const { api, sandbox, saves } = await mining([]);
  sandbox.browser.runtime.sendMessage = async (msg) => {
    if (msg.type === "mine") return new Promise((resolve) => { release = resolve; });
    return { ok: true };
  };
  api.mineCurrent();
  api.state.settings.enabled = false;
  release({ ok: true, status: 200, data: op("failed", { error: { code: "anki_unavailable", message: "x" } }) });
  await settled();
  assert.equal(api.state.mining, null);
  assert.equal(saves().length, 0);
  // Off with the mine still open: the next tick drops it.
  const open = await mining([pending()]);
  open.api.mineCurrent();
  await settled();
  open.api.state.settings.enabled = false;
  open.clock.now += 5000;
  open.api.pumpMine();
  assert.equal(open.api.state.mining, null);
  assert.equal(open.mines().length, 1);
});

test("with a card template set, a mine creates a card from it, the selected word as its word; a bad name sends nothing", async () => {
  const created = { ok: true, status: 200, data: op("done", { kind: "create", outcome: "created", note_id: 5, fields: ["Sentence"] }) };
  const { api, sandbox, mines } = await mining([created], { mineTemplate: " default " });
  sandbox.document.getSelection = () => ({ isCollapsed: false, rangeCount: 1, getRangeAt: () => ({ commonAncestorContainer: api.state.subBox }), toString: () => "字幕" });
  api.state.subBox = sandbox.document.createElement("div");
  api.state.subBox.contains = () => true;
  api.mineCurrent();
  await settled();
  const [body] = mines();
  assert.equal(body.kind, "create");
  assert.equal("attach" in body, false);
  assert.deepEqual(plain(body.create), { template: "default", word: "字幕" });
  assert.equal(api.state.toastEl.textContent, "Created a card in Anki");
  // A selected word the line does not hold is not the card's word.
  sandbox.document.getSelection = () => null;
  api.mineCurrent();
  await settled();
  assert.deepEqual(plain(mines()[1].create), { template: "default" });

  const bad = await mining([created], { mineTemplate: "My Template" });
  bad.api.mineCurrent();
  await settled();
  assert.equal(bad.mines().length, 0);
  assert.equal(bad.api.state.mining, null);
  assert.match(bad.api.state.toastEl.textContent, /is not a template name/);
});

test("a mine with the master switch off, or nothing on screen, asks nothing", () => {
  const { api } = loadContent();
  merge(api, [{ id: 0, start: 4, end: 7, text: "これはテスト字幕です" }]);
  api.state.videoId = "abcdef1234";
  api.state.video = { currentTime: 100, paused: true };
  api.mineCurrent(); // no line near the playhead
  assert.equal(api.state.mining, null);
  api.state.activeCueId = byRid(api, 0).id;
  api.state.settings.enabled = false;
  api.mineCurrent();
  assert.equal(api.state.mining, null);
});

test("a tab leaving its video for no video closes its session; another video needs no word", () => {
  const { api, sent } = loadContent();
  api.state.videoId = "abcdef1234";
  api.onVideoChanged("zyxwvu9876");
  assert.equal(sent.filter((m) => m.type === "closeSession").length, 0);
  api.onVideoChanged(null);
  assert.equal(sent.filter((m) => m.type === "closeSession").length, 1);
  api.onVideoChanged(null);
  assert.equal(sent.filter((m) => m.type === "closeSession").length, 1);
});

test("a paused tab asks every tick until its line is covered, then only beats", async () => {
  const { api, sandbox } = loadContent();
  await settled();
  serverAnswering(sandbox, [
    v1({ status: "decoding" }),
    v1({ coverage: [] }),
    v1({ coverage: [span(0, 30)] }),
    v1({ coverage: [span(0, 60)] }),
  ]);
  api.state.videoId = "abcdef1234";
  api.state.video = { currentTime: 10, paused: true };
  const steps = [];
  for (let i = 0; i < 4; i++) {
    await api.sync();
    const decision = {
      paused: true,
      sentPaused: api.state.sentPaused,
      t: api.playhead(),
      status: api.state.serverStatus,
      covered: api.state.covered,
      lastSyncAt: api.state.lastSyncAt,
    };
    steps.push([api.shouldSync(decision, api.state.lastSyncAt + 1000), api.shouldSync(decision, api.state.lastSyncAt + 5000)]);
  }
  // Decoding, then ready with nothing covered: every tick. Covered at the playhead: the 5 s beat alone.
  assert.deepEqual(steps, [[true, true], [true, true], [false, true], [false, true]]);
});
