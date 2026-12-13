"use strict";

// popup.js keeps copies of a few things it cannot import: the font rule and the preset stacks from
// content.js (for the sample under the font field), and the contract's model name rule and card
// template rule from background.js and content.js (for the hints under those fields). A copy that
// drifts would preview one thing and apply another, so the files are read as text and the copies
// compared, tolerant of whitespace only. On top of that, the two fontStack() copies are run side
// by side, and the model hint's reading of JuraCore's model list is run against its answers.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const { loadContent } = require("./_loadContent");

const ADDON = path.join(__dirname, "..");
const POPUP = fs.readFileSync(path.join(ADDON, "popup.js"), "utf8");
const CONTENT = fs.readFileSync(path.join(ADDON, "content.js"), "utf8");
const BACKGROUND = fs.readFileSync(path.join(ADDON, "background.js"), "utf8");
// ModelName in JuraCore's api/openapi.yaml, which lives in another repository: copied here, the one
// place a change to the contract's rule has to be made by hand.
const CONTRACT_MODEL_NAME = "^[A-Za-z0-9][A-Za-z0-9._-]{0,95}(/[A-Za-z0-9][A-Za-z0-9._-]{0,95})?$";
// CreateOptions.template there.
const CONTRACT_TEMPLATE = "^[a-z0-9_-]{1,40}$";

const squash = (s) => s.replace(/\s+/g, " ").trim();

// The text of `const NAME = ...;` in a JS file, up to the first `;` that ends a line.
function jsConst(source, name, file) {
  const m = source.match(new RegExp(`^\\s*const ${name} = ([^]*?);[ \\t]*$`, "m"));
  assert.ok(m, `${file} defines no const ${name}`);
  return m[1];
}

// A JS regex literal's pattern as the contract writes it: delimiters and flags off, `\/` back to `/`.
function jsRegexPattern(literal) {
  const m = literal.match(/^\/(.*)\/([a-z]*)$/s);
  assert.ok(m, `${literal} is not a regex literal`);
  return { pattern: m[1].replace(/\\\//g, "/"), flags: m[2] };
}

test("popup.js and content.js share the font family rule and the preset stacks", () => {
  assert.equal(jsConst(POPUP, "FONT_FAMILY_RE", "popup.js"), jsConst(CONTENT, "FONT_FAMILY_RE", "content.js"));
  assert.equal(jsConst(POPUP, "GOTHIC_STACK", "popup.js"), jsConst(CONTENT, "GOTHIC_STACK", "content.js"));
  assert.equal(squash(jsConst(POPUP, "SUB_FONTS", "popup.js")), squash(jsConst(CONTENT, "SUB_FONTS", "content.js")));
});

test("the popup's dock select offers exactly the docks content.js knows, the default first", () => {
  const html = fs.readFileSync(path.join(ADDON, "popup.html"), "utf8");
  const select = html.match(/<select id="subDock">([^]*?)<\/select>/);
  assert.ok(select, "popup.html has no subDock select");
  const options = [...select[1].matchAll(/<option value="([^"]+)"/g)].map((m) => m[1]);
  const docks = JSON.parse(jsConst(CONTENT, "SUB_DOCKS", "content.js"));
  assert.deepEqual(options, docks);
  assert.equal(loadContent().api.state.settings.subDock, docks[0]);
});

test("popup.js and background.js hold the contract's model name rule", () => {
  for (const [file, source] of [["popup.js", POPUP], ["background.js", BACKGROUND]]) {
    const js = jsRegexPattern(jsConst(source, "MODEL_NAME_RE", file));
    assert.equal(js.flags, "", `${file}: the contract's rule has no flags`);
    assert.equal(js.pattern, CONTRACT_MODEL_NAME, file);
    // The second half of the rule, the ".." ban, lives outside the pattern.
    assert.match(source, /!(name|value)\.includes\("\.\."\)/, file);
  }
});

test("content.js reads the cue view background.js opens the session with", () => {
  assert.equal(jsConst(CONTENT, "CUE_VIEW", "content.js"), jsConst(BACKGROUND, "CUE_VIEW", "background.js"));
});

test("popup.js and content.js hold the contract's card template rule", () => {
  for (const [file, source] of [["popup.js", POPUP], ["content.js", CONTENT], ["background.js", BACKGROUND]]) {
    const js = jsRegexPattern(jsConst(source, "TEMPLATE_RE", file));
    assert.equal(js.pattern, CONTRACT_TEMPLATE, file);
  }
});

// popup.js runs as a top-level script; its consts and functions sit in the global lexical scope of
// the context, so a second script in that context reads them out (as _loadBackground.js does) and
// can set the last model list the popup keeps in `models`.
function loadPopupHelpers() {
  const sandbox = { document: { addEventListener: () => {} }, console };
  vm.createContext(sandbox);
  new vm.Script(fs.readFileSync(path.join(ADDON, "settings.js"), "utf8")).runInContext(sandbox);
  new vm.Script(fs.readFileSync(path.join(ADDON, "start-options.js"), "utf8")).runInContext(sandbox);
  new vm.Script(POPUP, { filename: "popup.js" }).runInContext(sandbox);
  return new vm.Script("({ fontStack, modelNameOk, modelEntryFor, setModels: (m) => { models = m; } })").runInContext(sandbox);
}

test("the two fontStack copies build the same CSS value", () => {
  const popup = loadPopupHelpers();
  const { api } = loadContent();
  const cases = [
    ["default", ""], ["default", "Yu Gothic UI"], ["gothic-bold", " 游ゴシック "], ["rounded", "M PLUS 1p"], ["mincho", "Klee"],
    ["default", 'Yu "Gothic"'], ["default", "a\\b"], ["nonsense", "Meiryo"], ["mincho", undefined], ["rounded", "x".repeat(101)],
  ];
  for (const [preset, family] of cases) {
    assert.equal(popup.fontStack(preset, family), api.fontStack(preset, family), `${preset} / ${family}`);
  }
});

test("the popup's early hint agrees with the contract's rule on model names", () => {
  const { modelNameOk } = loadPopupHelpers();
  const contract = new RegExp(CONTRACT_MODEL_NAME);
  for (const ok of ["large-v3", "large-v3-turbo", "kotoba-tech/kotoba-whisper-v2.0-faster", "a", "a/b", "x".repeat(96), `${"x".repeat(96)}/${"y".repeat(96)}`]) {
    assert.equal(modelNameOk(ok), true, ok);
    assert.equal(contract.test(ok), true, ok);
  }
  for (const bad of ["", "../x", "a/../b", "a..b", "/abs", "a/", "a/b/c", "-a", ".a", "a b", "C:\\models", "x".repeat(97), "a/-b"]) {
    assert.equal(modelNameOk(bad), false, bad);
  }
});

// JuraCore's registry names each model once; the field's value (or JuraCore's default while it is
// empty) is looked up exactly, since repo ids are case-sensitive.
test("the model hint reads JuraCore's entry for the name in the field, or its default's", () => {
  const { modelEntryFor, setModels } = loadPopupHelpers();
  const list = { ok: true, default: "large-v3", models: [
    { name: "large-v3", state: "loaded", held: 1, progress: null, error: null },
    { name: "Owner/Model", state: "failed", held: 0, progress: null, error: "no such repo" },
  ] };
  setModels(list);
  assert.equal(modelEntryFor("").name, "large-v3");
  assert.equal(modelEntryFor("Owner/Model").error, "no such repo");
  assert.equal(modelEntryFor("owner/model"), null);
  assert.equal(modelEntryFor("small"), null);
  setModels({ ok: false, reason: "unsupported" });
  assert.equal(modelEntryFor(""), null);
  setModels(null);
  assert.equal(modelEntryFor("large-v3"), null);
});

// ------------------------------------------------------------------ bridge: the old server

// The text of `function NAME(...) {` up to its closing brace at column 0.
function jsFunction(source, name, file) {
  const m = source.match(new RegExp(`^function ${name}\\([^)]*\\) \\{\\n[^]*?\\n\\}`, "m"));
  assert.ok(m, `${file} defines no function ${name}`);
  return m[0];
}

// legacy-popup.js judges the old server that comes back from an update with copies of
// legacy-server.js's version helpers and its shutdown allowance, and names its update window in
// a hint (0.27.2's popup.js and background.js, moved into the bridge). Delete with the bridge.
test("legacy-popup.js and legacy-server.js share the version helpers, the shutdown allowance and the update window", () => {
  const SERVER = fs.readFileSync(path.join(ADDON, "legacy-server.js"), "utf8");
  const LEGACY_POPUP = fs.readFileSync(path.join(ADDON, "legacy-popup.js"), "utf8");
  for (const name of ["parseVersion", "compareVersions"]) {
    assert.equal(jsFunction(LEGACY_POPUP, name, "legacy-popup.js"), jsFunction(SERVER, name, "legacy-server.js"), name);
  }
  for (const name of ["UPDATE_SHUTDOWN_MS", "UPDATE_WINDOW_MS"]) {
    assert.equal(jsConst(LEGACY_POPUP, name, "legacy-popup.js"), jsConst(SERVER, name, "legacy-server.js"), name);
  }
  assert.match(jsConst(LEGACY_POPUP, "UPDATE_LOST_HINT", "legacy-popup.js"), /UPDATE_WINDOW_MS \/ 1000\} s after the update/);
});
