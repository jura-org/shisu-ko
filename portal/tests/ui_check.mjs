// SPDX-License-Identifier: Apache-2.0
// The portal's page in a phone-sized headless Chromium (390x844, touch), against the fake JuraCore
// and the fake Yomitan API of fake_core.py: the wait for access, the card template setup, cues on
// a video, a word looked up and mined, and a revoked token. Not part of CI: run it by hand.
//
//   CHROMIUM_PATH=$(nix build nixpkgs#chromium --no-link --print-out-paths)/bin/chromium \
//   PYTHON=python3 NODE_PATH=<a checkout's node_modules with playwright> node portal/tests/ui_check.mjs
//
// The portal and the fakes listen on ports of their own (18792, 18781, 19634), never on 8780,
// 8790 or 8791, with a temporary SHISUKO_HOME. YouTube's iframe API is a stub served in place of
// youtube.com, and the browser asks nothing outside 127.0.0.1 (the portal itself still fetches a
// video's thumbnail from YouTube, as it always does). Screenshots go to $SHOTS (default /tmp/portal-ui).

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const HERE = dirname(fileURLToPath(import.meta.url));
const PY = process.env.PYTHON || "python3";
const CORE = 18781;
const YOMITAN = 19634;
const PORTAL = 18792;
const SHOTS = process.env.SHOTS || "/tmp/portal-ui";
const BASE = `http://127.0.0.1:${PORTAL}`;
const VIDEO = "dQw4w9WgXcQ";

// Enough of YouTube's IFrame API for the page: a clock that runs while "playing".
const YT_STUB = `
window.YT = { Player: function (id, opts) {
  const self = this; let t = (opts.playerVars && opts.playerVars.start) || 0, at = null, rate = 1, st = -1;
  const now = () => (at === null ? t : t + ((performance.now() - at) / 1000) * rate);
  const set = (s) => { st = s; opts.events.onStateChange && opts.events.onStateChange({ data: s, target: self }); };
  self.playVideo = () => { if (at === null) at = performance.now(); set(1); };
  self.pauseVideo = () => { t = now(); at = null; set(2); };
  self.seekTo = (x) => { t = x; if (at !== null) at = performance.now(); };
  self.getCurrentTime = now;
  self.getDuration = () => 120;
  self.getPlaybackRate = () => rate;
  self.setPlaybackRate = (r) => { t = now(); if (at !== null) at = performance.now(); rate = r; };
  self.getPlayerState = () => st;
  self.destroy = () => {};
  setTimeout(() => opts.events.onReady && opts.events.onReady({ target: self }), 50);
} };
window.onYouTubeIframeAPIReady && window.onYouTubeIframeAPIReady();`;

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

async function until(fn, ms = 15000, step = 200) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await fn().catch(() => null);
    if (value) return value;
    if (Date.now() > end) return null;
    await new Promise((r) => setTimeout(r, step));
  }
}

async function fake(path, method = "GET") {
  const res = await fetch(`http://127.0.0.1:${CORE}${path}`, { method });
  return res.json();
}

const home = mkdtempSync(join(tmpdir(), "portal-ui-home-"));
mkdirSync(SHOTS, { recursive: true });
const children = [];
function run(args, env = {}) {
  const child = spawn(PY, args, { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", (d) => process.env.VERBOSE && process.stdout.write(d));
  child.stderr.on("data", (d) => process.env.VERBOSE && process.stderr.write(d));
  children.push(child);
  return child;
}

let browser;
try {
  run([join(HERE, "fake_core.py"), "--port", String(CORE), "--yomitan-port", String(YOMITAN), "--hold-approval"]);
  run([join(HERE, "..", "portal.py"), "--port", String(PORTAL), "--core", `127.0.0.1:${CORE}`, "--core-socket", "none", "--yomitan", `127.0.0.1:${YOMITAN}`],
    { SHISUKO_HOME: home });
  if (!(await until(() => fetch(`${BASE}/api/info`).then((r) => r.ok)))) throw new Error("the portal did not start");

  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ["--mute-audio"] });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  await context.route("https://www.youtube.com/iframe_api", (route) => route.fulfill({ contentType: "text/javascript", body: YT_STUB }));
  await context.route(/^https:\/\/(?!127\.0\.0\.1)/, (route) => route.abort());
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  if (process.env.VERBOSE) page.on("console", (m) => console.log("page:", m.text()));

  // 1. Home, while the portal waits for JuraCore's answer.
  await page.goto(BASE + "/");
  const waiting = await until(async () => {
    const text = await page.locator("#setup-list").innerText();
    return /Allow “Shisu-ko portal” in JuraCore/.test(text)
      && /juracore clients approve r_[0-9a-f]{32} --always/.test(text) && text;
  });
  check("home says the portal waits for JuraCore access, with the approve command", waiting, waiting || "");
  await page.screenshot({ path: join(SHOTS, "1-waiting-for-access.png") });

  // 2. Approve after the page has shown the pending request.
  await fake("/_fake/approve", "POST");
  const approved = await until(async () => {
    const text = await page.locator("#setup-list").innerText();
    return !/Allow/.test(text) && /card template/.test(text) && text;
  }, 20000);
  check("the access hint goes once JuraCore approves; the card template is what is left", approved);
  await page.screenshot({ path: join(SHOTS, "2-approved-needs-template.png") });

  // 3. The card template: note types and fields picked from JuraCore's lists, each field guessed;
  // a save while Anki is away is refused with JuraCore's reason, then goes through.
  await page.locator("#setup-list button", { hasText: "Set up Anki" }).tap();
  await page.locator("#anki-own").waitFor({ state: "visible" });
  const decks = await page.locator("#anki-deck option").evaluateAll((os) => os.map((o) => o.value));
  check("the deck picker lists JuraCore's decks", decks.join(",") === "Mining,日本語", decks.join(","));
  await page.selectOption("#anki-note-type", "Lapis");
  const guesses = await page.locator("#anki-fields select").evaluateAll((ss) => Object.fromEntries(ss.map((s) => [s.dataset.field, s.value])));
  check("each field of the note type is guessed", guesses.Sentence === "{cloze-prefix}<b>{cloze-body}</b>{cloze-suffix}"
    && guesses.Glossary === "{glossary}" && guesses.Picture === "{portal-picture}" && guesses.Audio === "{audio}", JSON.stringify(guesses));
  await page.waitForTimeout(600); // the sheet's slide in
  await page.evaluate(() => { document.querySelector("#anki-sheet .sheet-scroll").scrollTop = 0; });
  await page.screenshot({ path: join(SHOTS, "3b-template-filled.png"), scale: "css" });
  await fake("/_fake/anki?down=1", "POST");
  await page.locator("#anki-save").tap();
  const refused = await until(async () => {
    const text = await page.locator("#anki-message").innerText();
    return /AnkiConnect/.test(text) && text;
  });
  check("a save while Anki is away is refused, with JuraCore's reason", refused, refused || "");
  await page.screenshot({ path: join(SHOTS, "3-template-refused.png") });
  await fake("/_fake/anki?down=0", "POST");
  await page.locator("#anki-save").tap();
  const saved = await until(async () => (await page.locator("#toasts").innerText()).includes("Anki setup saved"));
  const state = await fake("/_fake/state");
  const template = state.templates["shisu-ko-portal"];
  check("the template is saved to JuraCore with the roles the fields hold", saved && template && template.fields.sentence === "Sentence"
    && template.fields.picture === "Picture" && template.fields.word === "Word" && !template.fields.meaning
    && template.deck === "Mining" && template.note_type === "Lapis", JSON.stringify(template && template.fields));
  // What is left is the machine's own (yt-dlp, when the Python running the portal lacks it).
  const hintsGone = await until(async () => {
    const hidden = await page.locator("#setup-hints").isHidden();
    const text = hidden ? "" : await page.locator("#setup-list").innerText();
    return !/JuraCore|card template/.test(text);
  });
  check("Before you start no longer names JuraCore or the card", hintsGone);

  // 4. A video: cues arrive through JuraCore's session.
  await page.goto(`${BASE}/?v=${VIDEO}`);
  const rows = await until(async () => {
    const n = await page.locator("#lyrics-track .cue").count();
    return n >= 3 && n;
  });
  check("the video's three lines arrive", rows === 3, String(rows));
  await page.locator("#btn-play").tap();
  await page.waitForTimeout(1500);
  await page.screenshot({ path: join(SHOTS, "4-watch-cues.png") });

  // 5. A word looked up and mined: one create operation naming the cue.
  const word = page.locator("#lyrics-track .cue .tok.word", { hasText: "領域" });
  const box = await word.boundingBox();
  await page.touchscreen.tap(box.x + 6, box.y + box.height / 2);
  const sheet = await until(async () => (await page.locator("#sheet-headword").innerText()) === "領域");
  check("a tap on 領域 opens its entry", sheet);
  await page.waitForTimeout(500);
  await page.screenshot({ path: join(SHOTS, "5-lookup-sheet.png") });
  await page.locator("#sheet-mine").tap();
  const added = await until(async () => (await page.locator("#toasts").innerText()).includes("Added 領域"));
  const after = await fake("/_fake/state");
  const mine = after.mines[after.mines.length - 1];
  check("Mine adds the card: Added 領域", added);
  check("the mine is one create naming the line's view item", mine && mine.kind === "create"
    && mine.create.template === "shisu-ko-portal" && mine.create.word === "領域" && /^src_[0-9a-f]{32}$/.test(mine.selection.source)
    && mine.selection.view.kind === "cues" && mine.selection.item === "0123456789abcdef:2" && !("cursor" in mine.selection)
    && mine.selection.text === "領域まで行きましょう", JSON.stringify(mine && mine.selection));
  const extra = mine && mine.create.fields;
  check("fields no role fills go along, rendered by Yomitan", extra && extra.Glossary === "<span>glossary of 領域</span>"
    && extra.PitchAccent === "<span>pitch-accents of 領域</span>" && extra.Audio === "[sound:yomitan_audio_領域_りょういき.mp3]", JSON.stringify(extra));
  const files = (mine && mine.create.media) || [];
  check("the word audio goes along as bytes from Yomitan", files.length === 1 && files[0].filename === "yomitan_audio_領域_りょういき.mp3"
    && Buffer.from(files[0].data, "base64").subarray(0, 3).toString() === "ID3", JSON.stringify(files.map((f) => f.filename)));
  const note = after.notes[after.notes.length - 1];
  check("the card's audio field names the file JuraCore stored", note && /^\[sound:juracore_[0-9a-f]{8}_yomitan_audio_領域_りょういき\.mp3\]$/.test(note.stored_fields.Audio), note && note.stored_fields.Audio);
  check("the word is bolded by its span", mine && JSON.stringify(mine.create.highlight) === "[0,2]", JSON.stringify(mine && mine.create.highlight));
  check("one card, however the answer travelled", after.notes.length === 1, String(after.notes.length));
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(SHOTS, "6-mined.png") });

  // 6. JuraCore revokes the token: the page says the portal waits for access again.
  await fake("/_fake/revoke", "POST");
  await page.locator("#btn-settings").tap();
  const status = await until(async () => {
    const text = await page.locator("#set-status").innerText();
    return /Waiting for JuraCore access/.test(text) && text;
  }, 20000);
  check("after a revocation the page says it waits for JuraCore access", status, status || "");
  await page.locator("#set-status").scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(SHOTS, "7-revoked-waiting.png") });
  // Approve the new request after the page has shown it.
  await fake("/_fake/approve", "POST");
  const back = await until(async () => {
    const text = await page.locator("#set-status").innerText();
    return !/Waiting|Reconnecting/.test(text) && text;
  }, 25000);
  check("the new request is approved and the session comes back", back, back || "");

  const origins = (await fake("/_fake/state")).origins;
  check("no request to JuraCore carried an Origin", origins.every((o) => o === null || o === undefined));
  check("no page errors", errors.length === 0, errors.join(" | "));
} catch (err) {
  check("the run itself", false, String(err && err.stack || err));
} finally {
  if (browser) await browser.close();
  for (const child of children) child.kill();
  rmSync(home, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed; screenshots in ${SHOTS}`);
process.exit(failed.length ? 1 : 0);
