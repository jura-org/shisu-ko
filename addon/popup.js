"use strict";

// Every setting has an input with the same id in popup.html (checked by addon/tests/settings.test.js).
const FIELDS = Object.keys(SHISUKO_DEFAULT_SETTINGS);

// Firefox MV3 treats host permissions as optional: nothing is granted at install, so the content
// script never runs until the user allows youtube.com (clicking the toolbar icon only grants the
// current tab, for that visit). The banner makes the missing grant visible and fixable.
const YOUTUBE_ORIGINS = ["*://www.youtube.com/*", "*://m.youtube.com/*", "*://youtube.com/*"];

// The contract's rule for a model name (ModelName in JuraCore's api/openapi.yaml), as background.js
// has it, mirrored for an early hint only: the background never sends a name it refuses, and
// JuraCore decides the rest (addon/tests/popup-copies.test.js keeps the copies equal).
const MODEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}(\/[A-Za-z0-9][A-Za-z0-9._-]{0,95})?$/;
const MODEL_HINT = "Applies while a video plays. Empty uses the default model.";
const MODEL_NAME_HINT = "Use a model JuraCore lists, such as large-v3, or a Hugging Face repo id such as owner/name";
// A card template's id as JuraCore names it (CreateOptions.template in api/openapi.yaml).
const TEMPLATE_RE = /^[a-z0-9_-]{1,40}$/;
// The status line follows JuraCore while the popup is open: a start, an approval, a model download.
const STATUS_REFRESH_MS = 2000;
// The deck hint is a snapshot of Anki at the last ask, and the options page (the same popup.html)
// lives for hours: a verdict that Anki or JuraCore is away is asked again this often while a
// word-colour feature is on (see retryDecks).
const DECKS_RETRY_MS = 30000;
const OFFLINE_HINT = "install JuraCore and start it";

// The "Start JuraCore" button. JuraCore answers /v1/info once it listens; its default model may
// still be loading then, which the status line says. The background owns the launch and its 90 s
// window (START_WINDOW_MS there) and hands the popup the deadline; after it the viewer is sent to
// JuraCore's log instead of watching a badge that never changes. The launcher may name the log it
// opened.
function startNotUpHint(log) {
  const where = typeof log === "string" && log ? log : "JuraCore's log";
  return `No answer from JuraCore after 90 s: look at ${where} before starting it again`;
}
const START_NOT_UP_HINT = startNotUpHint(null);
// The launcher found JuraCore running and this popup sees none: the two look at different addresses.
const START_ELSEWHERE_HINT = "The launcher finds JuraCore running, but the JuraCore address below does not answer; check it under Anki, clips and JuraCore";
const START_PERMISSION_HINT = "Allow Shisu-ko to talk to JuraCore's launcher to start it from here";
const RUNTIME_URL = (() => {
  try {
    return String(browser.runtime.getURL(""));
  } catch (err) {
    return "";
  }
})();
const ON_FIREFOX = /^moz-extension:/.test(RUNTIME_URL);
// The Chrome Web Store install's id. Chrome lets only the extensions a host manifest names reach
// a native host, by an id that is fixed only for the store install: an unpacked build's comes from
// its folder's path, and there the button could only ever answer "launcher not registered".
// JuraCore's launcher registration approves this id explicitly (plan, "Native Start button").
const CHROME_STORE_ID = "ecenifonpkaiccmmknpbllbebbfigjnm";
const CHROME_STORE_INSTALL = RUNTIME_URL === `chrome-extension://${CHROME_STORE_ID}/`;
const START_AVAILABLE = ON_FIREFOX || CHROME_STORE_INSTALL;

// The subtitle font, as content.js builds it (FONT_FAMILY_RE, SUB_FONTS, fontStack there): the
// popup cannot import the content script, so the sample keeps a copy. Keep the two in step.
const FONT_FAMILY_RE = /^[\p{L}\p{N}][\p{L}\p{N} _.\-]{0,99}$/u;
const GOTHIC_STACK = '"Noto Sans JP", "Noto Sans CJK JP", "Yu Gothic UI", "Yu Gothic", "Meiryo", "Hiragino Sans", sans-serif';
const SUB_FONTS = {
  default: GOTHIC_STACK,
  "gothic-bold": GOTHIC_STACK,
  rounded: '"M PLUS Rounded 1c", "Hiragino Maru Gothic ProN", "Hiragino Maru Gothic Pro", "Yu Gothic UI", "Yu Gothic", sans-serif',
  mincho: '"Noto Serif JP", "Noto Serif CJK JP", "Hiragino Mincho ProN", "Hiragino Mincho Pro", "Yu Mincho", "YuMincho", serif',
};
const FONT_PROBE_TEXT = "日本語の字幕 Subtitle 123";

let saveTimer = null;
// The fields edited since the last save, by id. The save sends those and nothing else: this form
// is not the only writer (the content script saves `enabled` and `showTranscript` for the keyboard
// commands and the transcript's close button, and this page is also the options page, alive in a
// tab), and a save of the whole form would put back what another writer changed meanwhile.
const dirty = new Set();
// The patch each field was last sent with, from the flush until the store echoes that value
// (onStorageChanged): the echo is a storage round trip away, and an echo of an earlier write
// landing in between (another writer's save, queued in the background just before this one;
// this form's own previous save, still being written) carries the value from before the edit.
// The reply to the save ends the wait too, for a write with no echo coming: one that failed, or
// one that left the store as it was (a slider dragged and put back within the debounce; Chrome
// reports no change then). The store notifies before the background's write resolves and the
// reply goes out, so the reply never overtakes the echo the field is waiting for.
const inFlight = new Map();
// What each text field held when it was last put in from the store (init, onStorageChanged) or
// sent (flushSave), read as readField() reads it. A text field with the focus keeps a change made
// elsewhere out only while its value differs from this, that is while the viewer is typing in it:
// the focus alone says nothing (it stays on the known-words list of the options page while the
// viewer is on YouTube marking words), and a list that skipped those marks would save itself
// over them at its next edit.
const typedBaseline = new Map();
// The debounced save only remembers the last event, so an address edit leaves a note here that
// the save flushes: the status starts over at the new address.
let coreCheckPending = false;
// The same for the word colours: a feature just turned on ("feature") or another deck typed
// ("deck") asks JuraCore about the deck once the save is through. The save judges "feature" again
// against the form it writes: a checkbox ticked and unticked inside the debounce is off, and a
// viewer who uses neither feature has Anki asked nothing on their behalf.
let decksCheckPending = null;
let decksAsked = 0; // questions so far: an answer overtaken by a later question is dropped
// The newest answer: "ok", "pending" (JuraCore is still reading the deck), "failed", or null
// while none has answered.
let decksVerdict = null;
let core = null; // the background's last coreStatus answer, null before the first
// coreStatus questions so far, and the number of the one under way (0 between two). The interval
// waits for the answer under way; a first check, after an address edit, starts over and drops
// the answer of the question it overtakes, which the old address may still be holding up.
let coreAsked = 0;
let coreInFlight = 0;
let models = null; // the background's last listModels answer, null before the first

// The start flow, one step at a time: idle -> requesting (the permission prompt is up) -> starting
// (the launcher was asked) -> waiting (it answered; JuraCore is asked until it answers or the
// deadline passes) -> idle once it answers, or failed with the reason on the detail line and the
// button back. Only the click handler moves it forward; the status refresh ends it. The launch
// itself is the background's: this document dies with a click outside the popup, and the next
// one picks the flow up at "waiting" from there (resumeStart) rather than at "idle" with a button
// that would start a second JuraCore.
const startFlow = { state: "idle", deadline: 0, already: false, loading: false, log: null, detail: "" };
const START_BUSY = new Set(["requesting", "starting", "waiting"]);

function readField(el) {
  if (el.type === "checkbox") return el.checked;
  if (el.type === "range" || el.type === "number") return Number(el.value);
  // A colour well always reports a normalised "#rrggbb"; trimming it would be harmless but a lie.
  if (el.type === "color") return el.value;
  // The known words: one per line, each trimmed, blank lines out (the content script reads the
  // setting the same way, so what is stored is what it uses).
  if (el.type === "textarea") return knownWordsText(el.value);
  return el.value.trim();
}

function knownWordsText(value) {
  return String(value || "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
}

// A field the viewer types in: its edit is done at its change event, not at every keystroke.
function typedField(el) {
  return el.type === "text" || el.type === "textarea";
}

// Each range shows its value and paints the travelled part of its own track (the --fill custom
// property; see popup.css), so the slider carries the value twice: by position and by length.
const RANGES = {
  fontScale: (v) => `${Math.round(v * 100)}%`,
  lingerSeconds: (v) => `${v.toFixed(1)} s`,
  subPosition: (v) => `${v}%`,
  subBackgroundOpacity: (v) => `${v}%`,
  clipPaddingMs: (v) => `${v} ms`,
};

// "Reset style" restores these and nothing else, so a botched experiment costs one click.
const STYLE_KEYS = ["subDock", "subPosition", "subFixedBottom", "subFont", "subFontFamily", "subTextColor", "subBackgroundOpacity", "subOutline", "showSubtitleGrip", "showMiningButtons", "transcriptSide"];

// Called for every event of every control (a slider drag is hundreds of them), so it only writes
// what changed: the popup repaints on every mutation, and an unchanged textContent is still one.
function updateOutputs() {
  for (const [id, format] of Object.entries(RANGES)) {
    const el = document.getElementById(id);
    const value = Number(el.value);
    const min = Number(el.min);
    const fill = `${((value - min) / (Number(el.max) - min)) * 100}%`;
    if (el.style.getPropertyValue("--fill") !== fill) el.style.setProperty("--fill", fill);
    setText(document.getElementById(`${id}Out`), format(value));
  }
  const on = document.getElementById("enabled").checked;
  setText(document.getElementById("enabled-label"), on ? "On" : "Off");
  document.body.classList.toggle("off", !on);
  renderFontSample();
}

// Only touch the DOM when the text changed: the popup repaints on every mutation, and the status
// line is refreshed every two seconds.
function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

function setHint(el, text, kind) {
  setText(el, text);
  const cls = kind ? `hint ${kind}` : "hint";
  if (el.className !== cls) el.className = cls;
}

// ------------------------------------------------------------------ font family

function fontFamilyName(value) {
  const name = typeof value === "string" ? value.trim() : "";
  return FONT_FAMILY_RE.test(name) ? name : "";
}

function fontStack(subFont, subFontFamily) {
  const preset = SUB_FONTS[Object.hasOwn(SUB_FONTS, subFont) ? subFont : SHISUKO_DEFAULT_SETTINGS.subFont];
  const family = fontFamilyName(subFontFamily);
  return family ? `"${family}", ${preset}` : preset;
}

// Firefox offers no list of installed fonts, but a canvas tells whether one name resolves: text
// set in '"<family>", <generic>' measures the same as the generic alone only when the family fell
// through to it. Three generics, so a family that happens to match one still differs from another.
// A verdict holds for the life of the popup (fonts are not installed while it is open), so each
// name is measured once: the probe makes a canvas and a context, and updateOutputs() would
// otherwise run it for every slider position.
const fontProbes = new Map();

function fontInstalled(family) {
  if (fontProbes.has(family)) return fontProbes.get(family);
  const ctx = document.createElement("canvas").getContext("2d");
  if (!ctx) return true; // nothing to measure with: better no warning than a wrong one
  let installed = false;
  for (const generic of ["monospace", "serif", "sans-serif"]) {
    ctx.font = `48px ${generic}`;
    const base = ctx.measureText(FONT_PROBE_TEXT).width;
    ctx.font = `48px "${family}", ${generic}`;
    if (ctx.measureText(FONT_PROBE_TEXT).width !== base) {
      installed = true;
      break;
    }
  }
  fontProbes.set(family, installed);
  return installed;
}

// The sample shows the stack the content script will use, weight from the preset included. It
// depends on the preset and the typed name alone, so it is rendered again only when one changed.
let fontSampleFor = null;

function renderFontSample() {
  const preset = document.getElementById("subFont").value;
  const typed = document.getElementById("subFontFamily").value.trim();
  const key = `${preset}\n${typed}`;
  if (key === fontSampleFor) return;
  fontSampleFor = key;
  const family = fontFamilyName(typed);
  const sample = document.getElementById("font-sample");
  sample.style.fontFamily = fontStack(preset, family);
  sample.style.fontWeight = preset === "gothic-bold" ? "700" : "400";
  const hint = document.getElementById("font-hint");
  if (!typed) setHint(hint, "Leave empty to use the preset.", "");
  else if (!family) setHint(hint, "A font name is letters, digits, spaces, dots, hyphens and underscores; the preset is used", "warn");
  else if (fontInstalled(family)) setHint(hint, `${family} is installed on this computer`, "");
  else setHint(hint, `${family} was not found on this computer; the preset is used`, "warn");
}

// ------------------------------------------------------------------ model

// The server the hints name: the old one while it answers (bridge), else JuraCore.
function serverName() {
  return legacyHealth() ? "the server" : "JuraCore";
}

function modelNameOk(name) {
  return MODEL_NAME_RE.test(name) && !name.includes("..");
}

// The suggestions are JuraCore's registry and nothing else: a name typed here is only ever one
// JuraCore listed, or the viewer's own.
function renderModelSuggestions() {
  const list = document.getElementById("model-suggestions");
  const names = models && models.ok ? models.models.map((m) => m.name).filter((name) => typeof name === "string" && modelNameOk(name)) : [];
  const known = [...list.options].map((o) => o.value);
  if (JSON.stringify(known) === JSON.stringify(names)) return;
  list.replaceChildren(
    ...names.map((name) => {
      const option = document.createElement("option");
      option.value = name;
      return option;
    })
  );
}

// What JuraCore says about the model the field asks for (its value, or JuraCore's default while
// it is empty), or null. Names compare exactly: repo ids are case-sensitive.
function modelEntryFor(value) {
  if (!models || !models.ok) return null;
  const asked = value || models.default || "";
  if (!asked) return null;
  return models.models.find((m) => m.name === asked) || null;
}

function renderModelHint() {
  const value = document.getElementById("model").value.trim();
  const hint = document.getElementById("model-hint");
  const entry = modelEntryFor(value);
  if (value && !modelNameOk(value)) setHint(hint, MODEL_NAME_HINT, "warn");
  else if (entry && entry.state === "failed") setHint(hint, entry.error || `${serverName()} could not load ${entry.name}`, "error");
  else if (entry && entry.state === "downloading") setHint(hint, `Downloading ${entry.name}…${Number.isFinite(entry.progress) ? ` ${Math.round(entry.progress * 100)}%` : ""}`, "");
  else if (entry && entry.state === "loading") setHint(hint, `Loading ${entry.name}…`, "");
  else if (models && !models.ok && models.reason === "unsupported") setHint(hint, "JuraCore does not list its models yet; a name typed here is asked for as it is", "");
  else setHint(hint, MODEL_HINT, "");
}

function renderModelField() {
  if (models && models.ok && typeof models.default === "string" && models.default) {
    const input = document.getElementById("model");
    // Guarded like the texts (setText): an attribute set to its own value is a mutation too, and
    // this runs with every status answer.
    const placeholder = `${models.default} (${serverName()} default)`;
    if (input.placeholder !== placeholder) input.placeholder = placeholder;
  }
  renderModelSuggestions();
  renderModelHint();
}

// The registry, asked only of a JuraCore that let Shisu-ko in: the models scope is part of the
// access request, and an answer before it would only say "no access".
async function refreshModels() {
  const res = await browser.runtime.sendMessage({ type: "models" }).catch(() => null);
  models = res && typeof res === "object" ? res : null;
  renderModelField();
}

// ------------------------------------------------------------------ mining

// The card template field: empty fills the newest card; a name creates a card from that
// JuraCore template. A name JuraCore could never have is said at once.
function renderTemplateHint() {
  const value = document.getElementById("mineTemplate").value.trim();
  const hint = document.getElementById("template-hint");
  if (!value) setHint(hint, "Empty: Alt+Shift+M fills the newest card, the one Yomitan just made.", "");
  else if (!TEMPLATE_RE.test(value)) setHint(hint, "A template name is lower-case letters, digits, - and _", "warn");
  else setHint(hint, `Alt+Shift+M creates a card from JuraCore's template ${value}.`, "");
}

// ------------------------------------------------------------------ start server options

// What the Start server button will pass, said under its field while it is typed: the words the
// launcher is sent, or the first one it would refuse (parseStartOptions() in start-options.js;
// server/native_host.py checks them again before run.cmd / run.sh sees one).
const START_OPTIONS_NONE = "None: the Start server button starts the server with its defaults";
const START_OPTIONS_FIX = "Fix them under Start server options, or empty the field";

function renderStartOptionsHint() {
  const hint = document.getElementById("start-options-hint");
  const parsed = parseStartOptions(document.getElementById("startOptions").value);
  if (!parsed.ok) setHint(hint, parsed.error, "error");
  else if (parsed.options.length === 0) setHint(hint, START_OPTIONS_NONE, "");
  else setHint(hint, `The Start server button passes ${parsed.options.join(" ")} to the next server it starts; one already running keeps its own`, "");
}

// The list the (?) beside the field opens: every option the button takes, in the table's order,
// with what follows it and what it does. It is built from SHISUKO_START_OPTIONS and
// SHISUKO_START_OPTION_HELP (start-options.js), so it names exactly what parseStartOptions()
// passes, and with createElement and textContent alone. A space in the text parts an option from
// what follows it: a margin parts nothing in a copied row, on a braille display or in a screen
// reader's line, which all read "--deviceauto | cuda | mlx | cpu" without it.
function startOptionValues(rule) {
  if (rule === null) return "";
  if (Array.isArray(rule)) return rule.join(" | ");
  return `${rule.min}–${rule.max}`;
}

// A help line's Japanese (the sentence endings the --sentence-ends line names) is marked as
// Japanese: the popup's own text is English, and a screen reader reads a run nothing marks with
// the English voice, which drops or misreads it. A line holding Japanese becomes a span per run,
// lang="ja" on the Japanese ones, so the list keeps to createElement and textContent; any other
// line is its dd's text alone.
const JAPANESE_RUN = /([\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}ー]+)/u;

function setHelpLine(parent, text) {
  const runs = text.split(JAPANESE_RUN);
  if (runs.length === 1) {
    parent.textContent = text;
    return;
  }
  runs.forEach((run, i) => {
    if (!run) return;
    const part = document.createElement("span");
    if (i % 2 === 1) part.lang = "ja"; // split() puts what the group caught at the odd places
    part.textContent = run;
    parent.appendChild(part);
  });
}

function renderStartOptionsList() {
  const rows = [];
  for (const [name, rule] of Object.entries(SHISUKO_START_OPTIONS)) {
    const term = document.createElement("dt");
    const code = document.createElement("code");
    code.textContent = name;
    term.appendChild(code);
    const values = startOptionValues(rule);
    if (values) {
      const shown = document.createElement("span");
      shown.className = "soft";
      shown.textContent = ` ${values}`;
      term.appendChild(shown);
    }
    const what = document.createElement("dd");
    setHelpLine(what, SHISUKO_START_OPTION_HELP[name] || "");
    rows.push(term, what);
  }
  document.getElementById("start-options-table").replaceChildren(...rows);
}

// The (?) opens the list and closes it again; aria-expanded says which, for a screen reader and
// for the button's own look (popup.css). init() closes it, so every popup opens with it closed.
function showStartOptionsList(open) {
  document.getElementById("start-options-help").setAttribute("aria-expanded", open ? "true" : "false");
  document.getElementById("start-options-list").classList.toggle("hidden", !open);
}

function toggleStartOptionsList() {
  showStartOptionsList(document.getElementById("start-options-help").getAttribute("aria-expanded") !== "true");
}

// ------------------------------------------------------------------ word colours

const DECK_NONE_HINT = "Automatic: no card mined yet — mine one, or name a deck";

// Whether the form has a word-colour feature on: the checkboxes are the form, and what the
// debounced save writes.
function wordColoursOn() {
  return document.getElementById("cardStatus").checked || document.getElementById("pitchAccent").checked;
}

// Ask the background which deck the word colours look at (it asks JuraCore, GET /v1/deck), and say
// it under the deck field, or what stands in the way. Only asked while one of the two features is
// on, or when one was just turned on or another deck typed: a viewer who never uses the feature
// has Anki asked nothing. The hint is about the colours, so it is painted only while a feature is
// on: an answer that lands after the viewer unticked both says nothing.
async function refreshDecks() {
  const asked = ++decksAsked;
  decksVerdict = null;
  const res = await browser.runtime.sendMessage({ type: "deckStatus" }).catch((err) => ({ ok: false, reason: "error", error: String((err && err.message) || err) }));
  if (asked !== decksAsked) return;
  const hint = document.getElementById("deck-hint");
  const answer = res && typeof res === "object" ? res : { ok: false, reason: "error" };
  decksVerdict = answer.ok ? "ok" : answer.reason === "pending" ? "pending" : "failed";
  const error = typeof answer.error === "string" && answer.error ? answer.error : null;
  if (!wordColoursOn()) setHint(hint, "", "");
  else if (answer.ok) setHint(hint, `Looking at ${answer.deck || "the deck"}`, "");
  else if (answer.reason === "pending") setHint(hint, `Waiting for ${serverName()} to read the deck`, "");
  else if (answer.reason === "no_deck") setHint(hint, error || DECK_NONE_HINT, "warn");
  else if (answer.reason === "offline") setHint(hint, error ? `Anki does not answer ${serverName()}: ${error}` : `Anki does not answer ${serverName()}: is Anki running with AnkiConnect?`, "warn");
  else setHint(hint, error || `${serverName()} gave no answer about the deck`, "warn");
}

// The clocks behind the deck hint. A failed verdict (Anki or JuraCore closed when the page opened)
// would otherwise stay on an options page or a popup left open until a word-colour control is
// touched, while the tab's colours already work: so it is asked again while a feature is on, on
// the slow clock, and a deck still being read on the fast one. A good answer is left alone (the
// viewer's own edits ask for what changes it), and so is an ask still out.
function retryDecks(pendingOnly) {
  if (!wordColoursOn()) return;
  if (decksVerdict === "pending" || (!pendingOnly && decksVerdict === "failed")) refreshDecks();
}

function setField(el, value) {
  if (el.type === "checkbox") el.checked = !!value;
  else el.value = value === undefined || value === null ? "" : value;
}

async function resetStyle() {
  for (const key of STYLE_KEYS) {
    const el = document.getElementById(key);
    if (el) setField(el, SHISUKO_DEFAULT_SETTINGS[key]);
    dirty.add(key);
  }
  updateOutputs();
  // An edit still on its way to storage goes with the reset instead of being cancelled: a text
  // field's change fires on the blur this click causes, 150 ms before its save would have. The
  // deck ask that edit carried goes with it the same way (see flushSave).
  await flushSave();
}

function onChange(ev) {
  updateOutputs();
  dirty.add(ev.target.id);
  const id = ev.target.id;
  // A new JuraCore address starts the status over, once the save is through.
  if (id === "coreUrl") coreCheckPending = true;
  // A word-colour feature turned on, or another deck: the ask waits for the save, like the check.
  if (id === "cardStatusDeck") decksCheckPending = "deck";
  else if ((id === "cardStatus" || id === "pitchAccent") && ev.target.checked) {
    if (decksCheckPending !== "deck") decksCheckPending = "feature";
  }
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSave, 150);
}

// The save: the fields edited since the last one, read now (a slider's last position, not its
// first). The message is sent before anything is awaited, so the flush from pagehide gets out
// too: this document dies with a click outside the popup, and a text field's change event fires
// on that very close, with none of the 150 ms left for the timer. The check the edit asked for
// follows the save, so the background already reads the new address; the deck ask follows it the
// same way, for the deck the hint describes.
function flushSave() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (dirty.size === 0) return Promise.resolve();
  const check = coreCheckPending;
  const pending = decksCheckPending;
  coreCheckPending = false;
  decksCheckPending = null;
  const patch = {};
  for (const key of dirty) {
    const el = document.getElementById(key);
    if (el) patch[key] = readField(el);
  }
  dirty.clear();
  // A feature turned on and off again inside the debounce is off: no ask for it. The checkboxes
  // are read from the form, not the patch, which holds the edited fields alone: the other
  // feature, on since an earlier save, is not in it.
  const on = wordColoursOn();
  const decks = pending === "deck" || (pending === "feature" && on);
  for (const key of Object.keys(patch)) {
    inFlight.set(key, patch);
    if (typedBaseline.has(key)) typedBaseline.set(key, patch[key]);
  }
  const saved = browser.runtime.sendMessage({ type: "saveSettings", settings: patch }).catch(() => {});
  saved.then(() => {
    // A later flush may have sent the field again: that one is still waited for.
    for (const key of Object.keys(patch)) if (inFlight.get(key) === patch) inFlight.delete(key);
  });
  if (check) saved.then(() => checkCore(true));
  // Both features off: the hint has nothing to be about, whatever the last ask painted (an ask
  // still out for this save, for another deck, lands under two off features and paints none).
  if (!on) setHint(document.getElementById("deck-hint"), "", "");
  if (decks) saved.then(() => refreshDecks());
  return saved;
}

// A change made elsewhere lands in the form (see `dirty`), except in a field with an edit of its
// own under way: one waiting for its save, one sent and waiting for the store's echo of it (see
// `inFlight`: an echo that carries another value is an earlier write's, and the field is already
// past it), or a text field with the focus, whose typing is not an edit until its change event
// (every other control's edit is in `dirty` at once, and a checkbox keeps the focus long after
// its click). The popup's own save comes back through here too, and changes nothing.
function onStorageChanged(changes, area) {
  if (area !== "local" || !changes.settings || !changes.settings.newValue) return;
  const next = changes.settings.newValue;
  const landed = new Set(); // the fields another writer changed
  for (const key of FIELDS) {
    const el = document.getElementById(key);
    if (!el || dirty.has(key) || typing(el, key) || !Object.hasOwn(next, key)) continue;
    const sent = inFlight.get(key);
    if (sent) {
      if (next[key] !== sent[key]) continue;
      inFlight.delete(key);
    }
    if (readField(el) === next[key]) continue;
    setField(el, next[key]);
    if (typedBaseline.has(key)) typedBaseline.set(key, readField(el));
    landed.add(key);
  }
  updateOutputs();
  renderModelHint();
  renderTemplateHint();
  if (landed.has("startOptions")) renderStartOptionsHint();
  // The word colours edited in the other copy of this form: the deck list and the hint follow the
  // rules of an edit made here (see onChange), less the save, which is that copy's. A feature
  // that landed checked was turned on; one that landed unchecked asks nothing, whether or not the
  // other feature keeps the hint up (the answer would only repaint what it says).
  const on = wordColoursOn();
  const turnedOn = (key) => landed.has(key) && document.getElementById(key).checked;
  if (landed.has("cardStatusDeck") || turnedOn("cardStatus") || turnedOn("pitchAccent")) refreshDecks();
  else if (!on && (landed.has("cardStatus") || landed.has("pitchAccent"))) setHint(document.getElementById("deck-hint"), "", "");
}

// Whether the viewer is typing in `el`: a text field with the focus whose value is no longer the
// one last put in or sent (see typedBaseline).
function typing(el, key) {
  return typedField(el) && el === document.activeElement && readField(el) !== typedBaseline.get(key);
}

// ------------------------------------------------------------------ the status line

// The status line answers the popup's first question: can Shisu-ko use JuraCore right now? The
// badge word and its dot carry the state, the detail line the evidence (which JuraCore, which
// contract, what it lacks) or the fix. JuraCore's answer outranks the start flow: online is
// online, whoever started it.
function statusView() {
  const launched = startFlow.state === "starting" || startFlow.state === "waiting";
  // bridge: the old server answering in JuraCore's place, or an update of it under way.
  const legacy = legacyStatusView();
  if (legacy) return legacy;
  if (!core || !core.reachable) {
    if (legacyOffline()) {
      // bridge: nothing answers and the old server is the one to start.
      if (launched) return { word: "Starting server", cls: "badge", evidence: startFlow.state === "starting" ? "" : "launched, waiting for it to answer", start: true };
      return { word: "Server offline", cls: "badge bad", evidence: startFlow.state === "failed" ? startFlow.detail : updateFlow.state === "lost" ? updateFlow.detail : core.error || LEGACY_OFFLINE_HINT, start: true };
    }
    if (launched) {
      let evidence = "launched, waiting for it to answer";
      if (startFlow.state === "starting") evidence = "";
      else if (startFlow.loading) evidence = "still starting by the launcher's account, waiting for it to answer";
      else if (startFlow.already) evidence = "already running by the launcher's account, waiting for it to answer";
      return { word: "Starting JuraCore", cls: "badge", evidence, start: true };
    }
    return { word: "JuraCore offline", cls: "badge bad", evidence: startFlow.state === "failed" ? startFlow.detail : OFFLINE_HINT, start: true };
  }
  if (!core.compatible) return { word: "JuraCore incompatible", cls: "badge bad", evidence: String(core.error || "") };
  const access = core.access || { state: "none" };
  const text = typeof core.accessText === "string" ? core.accessText : "";
  if (access.state === "pending") {
    const left = Number.isFinite(access.expiresIn) ? ` (${Math.ceil(access.expiresIn / 60)} min left)` : "";
    return { word: "Waiting for access", cls: "badge", evidence: text + left };
  }
  if (access.state !== "approved") {
    const wait = access.state === "limited" && access.retryIn > 0;
    return { word: "No access", cls: "badge bad", evidence: text + (wait ? ` (${access.retryIn} s)` : ""), ask: true, askDisabled: wait };
  }
  // Something answers at the address but could not prove it is the viewer's own JuraCore: the
  // token is not sent to it (background.js, proveServer()).
  if (core.verified === false) return { word: "JuraCore not verified", cls: "badge bad", evidence: String(core.verifiedText || "JuraCore could not be verified") };
  const info = core.info || {};
  const parts = [`JuraCore ${info.version || ""}`.trim(), `contract ${info.contract || "?"}`];
  if (access.kind === "once") parts.push("allowed once");
  if (core.missingText) parts.push(core.missingText);
  return { word: "JuraCore online", cls: "badge ok", evidence: parts.join(" · ") };
}

function renderStatus() {
  const badge = document.getElementById("server-status");
  const detail = document.getElementById("server-detail");
  const button = document.getElementById("start-server");
  const ask = document.getElementById("ask-access");
  const view = statusView();
  setText(badge, view.word);
  if (badge.className !== view.cls) badge.className = view.cls;
  setText(detail, view.evidence);
  // The Start button is the fix for one state only. It stays in place, disabled, while a start is
  // under way, so the line does not jump and a second click cannot launch a second JuraCore.
  const busy = START_BUSY.has(startFlow.state);
  button.classList.toggle("hidden", !view.start || !START_AVAILABLE || !!view.updating);
  if (button.disabled !== busy) button.disabled = busy;
  setText(button, startFlow.state === "starting" || startFlow.state === "waiting" ? "Starting…" : legacyOffline() ? "Start server" : "Start JuraCore");
  ask.classList.toggle("hidden", !view.ask);
  if (ask.disabled !== !!view.askDisabled) ask.disabled = !!view.askDisabled;
  renderModelField();
  renderLegacy(); // bridge
}

// Only the first check announces itself; the refreshes behind it change the text in place. A
// first check goes out even while a refresh is under way (see coreAsked): the refresh may be held
// up by the old address for the full request timeout, and its answer is not this JuraCore's.
async function checkCore(first) {
  if (coreInFlight && !first) return;
  if (first) {
    // A start's failure was judged at the address this check leaves behind; a launch still under
    // way is the background's, and goes on.
    if (!START_BUSY.has(startFlow.state)) startFlow.state = "idle";
    const badge = document.getElementById("server-status");
    setText(badge, "Checking JuraCore");
    badge.className = "badge";
    setText(document.getElementById("server-detail"), "");
  }
  const asked = ++coreAsked;
  coreInFlight = asked;
  let res;
  try {
    res = await browser.runtime.sendMessage({ type: "coreStatus", fresh: !!first }).catch(() => null);
  } finally {
    if (coreInFlight === asked) coreInFlight = 0;
  }
  if (asked !== coreAsked) return; // overtaken by a first check: the old address's answer
  takeCore(res);
}

const approved = (answer) => !!(answer && answer.reachable && answer.compatible && answer.access && answer.access.state === "approved" && answer.verified !== false)
  || !!(answer && answer.backend === "legacy" && answer.reachable); // bridge: the old server needs no access

function takeCore(res) {
  const wasApproved = approved(core);
  core = res && typeof res === "object" ? res : null;
  const up = !!(core && core.reachable);
  // The start flow ends here, one way or the other: JuraCore answered, or it had its 90 s.
  // A start still in the click handler's hands (requesting, starting) is left to it.
  if (up) {
    if (startFlow.state === "waiting" || startFlow.state === "failed") startFlow.state = "idle";
  } else if (startFlow.state === "waiting" && Date.now() >= startFlow.deadline) {
    // A JuraCore the launcher saw running is one at another address; one it saw starting is as
    // slow as one this popup launched, and gets the same advice.
    failStart(startFlow.already && !startFlow.loading ? START_ELSEWHERE_HINT : startNotUpHint(startFlow.log));
  }
  checkOtherServer();
  legacyTook(); // bridge: judged before the paint, which shows its verdict
  renderStatus();
  if (approved(core)) {
    refreshModels();
    // A deck verdict reached before the approval only said "no access": asked again at once.
    if (!wasApproved) retryDecks(false);
  }
}

// "Ask again": a new access request, which JuraCore puts in front of the viewer.
async function askAccessFromPopup() {
  const ask = document.getElementById("ask-access");
  ask.disabled = true;
  const res = await browser.runtime.sendMessage({ type: "requestAccess" }).catch(() => null);
  coreAsked++; // a refresh still out answers from before the new request
  takeCore(res);
}

function failStart(detail) {
  startFlow.state = "failed";
  startFlow.detail = detail;
  renderStatus();
}

// Never throws and never prompts twice: a granted permission answers true without a prompt.
function requestNativeMessaging() {
  try {
    return Promise.resolve(browser.permissions.request({ permissions: ["nativeMessaging"] })).catch(() => false);
  } catch (err) {
    return Promise.resolve(false);
  }
}

// Chrome puts sendNativeMessage only into pages and workers that start after the nativeMessaging
// grant: the popup that asked and the service worker running then never get it (Chromium 156,
// measured). So a popup whose click made the grant loads itself again, the start carried over in
// sessionStorage, and from then on sends the native messages the background cannot
// ("nativeRelay", background.js relayNative()).
const START_AFTER_RELOAD = "shisukoStartAfterReload";
const RELAY_HOSTS = new Set(["juracore", "shisuko"]);

function relayNativeMessage(msg, sender) {
  if (!msg || msg.type !== "nativeRelay" || (sender && sender.tab)) return undefined;
  const send = browser.runtime.sendNativeMessage;
  if (!RELAY_HOSTS.has(msg.host) || typeof send !== "function") return undefined;
  return Promise.resolve(send.call(browser.runtime, msg.host, msg.message)).then(
    (answer) => ({ answer }),
    (err) => ({ relayError: String((err && err.message) || err) })
  );
}

function sessionFlag(take) {
  try {
    const set = sessionStorage.getItem(START_AFTER_RELOAD) === "1";
    if (take) sessionStorage.removeItem(START_AFTER_RELOAD);
    return set;
  } catch (err) {
    return false;
  }
}

// The click on "Start JuraCore". The permission request is issued before anything is awaited: it
// needs the user gesture, which the first await spends. The background then talks to the native
// host; the popup only watches JuraCore from there on. `afterReload`: the same start, carried
// over a reload, with the permission already granted by the click before it.
async function startServerFromPopup(afterReload = false) {
  // bridge: an update of the old server is a restart its launcher runs; no start on top of it.
  if (START_BUSY.has(startFlow.state) || UPDATE_BUSY.has(updateFlow.state)) return;
  // Options the launcher would refuse are refused here, before the browser asks for anything.
  const parsed = parseStartOptions(document.getElementById("startOptions").value);
  if (legacyOffline() && !parsed.ok) {
    failStart(`Start server options: ${parsed.error}. ${START_OPTIONS_FIX}`);
    return;
  }
  const request = afterReload === true ? Promise.resolve(true) : requestNativeMessaging();
  // The background reads the options from the settings, and an edit of them is saved on a timer:
  // the change event this very click fired (the field gave the focus to the button) goes now.
  const saved = flushSave();
  startFlow.state = "requesting";
  renderStatus();
  const granted = await request;
  if (!granted) {
    failStart(START_PERMISSION_HINT);
    return;
  }
  await saved;
  if (afterReload !== true && typeof browser.runtime.sendNativeMessage !== "function" && typeof sessionStorage === "object") {
    try {
      sessionStorage.setItem(START_AFTER_RELOAD, "1");
      location.reload();
      return;
    } catch (err) {
      /* no reload: the background answers "permission missing", and a later popup works */
    }
  }
  startFlow.state = "starting";
  renderStatus();
  const res = await browser.runtime.sendMessage({ type: "startServer" }).catch((err) => ({ ok: false, error: String((err && err.message) || err) }));
  if (!res || typeof res !== "object" || !res.ok) {
    const error = res && typeof res.error === "string" && res.error ? res.error : "the launcher gave no answer";
    failStart(res && typeof res.hint === "string" && res.hint ? `${error}. ${res.hint}` : error);
    return;
  }
  watchStart(res);
  checkCore(false); // a JuraCore that was already up answers now, not two seconds from now
}

// Follow a launch the background reported, its answer to the click or the one it had under way
// when the popup opened: JuraCore is asked until it answers or the deadline passes.
function watchStart(res) {
  startFlow.state = "waiting";
  startFlow.already = !!res.already;
  startFlow.loading = !!res.loading;
  startFlow.log = typeof res.log === "string" && res.log ? res.log : null;
  // The deadline is the background's; without one the wait ends at the next refresh, not never.
  startFlow.deadline = Number.isFinite(res.deadline) ? res.deadline : Date.now();
  renderStatus();
}

// A start requested from an earlier popup document may still be under way; the background says.
async function resumeStart() {
  const status = await browser.runtime.sendMessage({ type: "startServerStatus" }).catch(() => null);
  if (status && typeof status === "object" && status.starting) watchStart(status);
  if (status && typeof status === "object" && status.updating && typeof status.updating === "object") watchUpdate(status.updating); // bridge
}

// ------------------------------------------------------------------ YouTube permission

// Reloading the open YouTube tabs is what actually injects the content script; a freshly granted
// permission does not reach pages that are already loaded.
async function reloadYouTubeTabs() {
  try {
    // tabs.query with a url filter needs the "tabs" permission to match against URLs.
    const tabs = await browser.tabs.query({ url: YOUTUBE_ORIGINS });
    for (const tab of tabs) await browser.tabs.reload(tab.id);
  } catch (err) {
    /* nothing to reload if the query is refused */
  }
}

async function setupPermissionBanner() {
  const banner = document.getElementById("permission-banner");
  const button = document.getElementById("grant-permission");
  try {
    if (await browser.permissions.contains({ origins: YOUTUBE_ORIGINS })) return;
    banner.classList.remove("hidden");
  } catch (err) {
    return; // no permissions API (older Firefox): leave the banner hidden
  }
  button.addEventListener("click", async () => {
    // request() must be called straight from the click handler; it needs the user gesture.
    const granted = await browser.permissions.request({ origins: YOUTUBE_ORIGINS }).catch(() => false);
    if (!granted) return;
    banner.classList.add("hidden");
    await reloadYouTubeTabs();
  });
}

async function init() {
  setupPermissionBanner();
  // Chrome allows four suggested shortcuts and the build drops the fifth, Alt+Shift+H, so the
  // popup does not advertise a key that is not there (chrome://extensions/shortcuts sets one).
  document.getElementById("statusBadgeKey").classList.toggle("hidden", !ON_FIREFOX);
  const settings = await browser.runtime.sendMessage({ type: "getSettings" });
  for (const key of FIELDS) {
    const el = document.getElementById(key);
    if (!el) continue;
    setField(el, settings[key]);
    if (typedField(el)) typedBaseline.set(key, readField(el));
  }
  updateOutputs();
  document.getElementById("reset-style").addEventListener("click", resetStyle);
  for (const key of FIELDS) {
    const el = document.getElementById(key);
    if (!el) continue;
    // Text fields act once the edit is done (an address, a model that would start a download, the
    // known words, whose every save recolours every tab's lines); the font family is the
    // exception, it previews and applies as it is typed, like a slider.
    const live = !typedField(el) || key === "subFontFamily";
    const eventName = live && el.tagName !== "SELECT" ? "input" : "change";
    el.addEventListener(eventName, onChange);
  }
  // The name hints answer while typing, before the change event saves anything.
  document.getElementById("model").addEventListener("input", renderModelHint);
  document.getElementById("mineTemplate").addEventListener("input", renderTemplateHint);
  document.getElementById("start-server").addEventListener("click", () => startServerFromPopup());
  browser.runtime.onMessage.addListener(relayNativeMessage);
  document.getElementById("ask-access").addEventListener("click", askAccessFromPopup);
  legacyInit(); // bridge
  // So does the Start server options' hint. The section is there only where the button is.
  document.getElementById("startOptions").addEventListener("input", renderStartOptionsHint);
  document.getElementById("start-options-section").classList.toggle("hidden", !START_AVAILABLE);
  renderStartOptionsList();
  showStartOptionsList(false);
  document.getElementById("start-options-help").addEventListener("click", toggleStartOptionsList);
  renderStartOptionsHint();
  browser.storage.onChanged.addListener(onStorageChanged);
  // The popup closes with a click outside it, and the document goes with it (see flushSave).
  window.addEventListener("pagehide", flushSave);
  document.addEventListener("visibilitychange", onVisibilityChange);
  renderModelHint();
  renderTemplateHint();
  // Anki is asked about the deck only for a viewer who uses the word colours (see refreshDecks).
  if (settings.cardStatus || settings.pitchAccent) refreshDecks();
  await resumeStart();
  if (sessionFlag(true)) startServerFromPopup(true);
  // A resumed start has already painted its badge; "Checking JuraCore" is for a popup that knows nothing.
  checkCore(startFlow.state === "idle");
  // The toolbar popup is in view for its whole life; the same page as the options page lives on
  // in a tab, and a status line nobody sees is not worth a request every two seconds, nor a deck
  // hint nobody sees a knock at Anki every thirty.
  setInterval(() => {
    if (document.hidden) return;
    checkCore(false);
    retryDecks(true);
  }, STATUS_REFRESH_MS);
  setInterval(() => {
    if (!document.hidden) retryDecks(false);
  }, DECKS_RETRY_MS);
}

// Out of view: an edit on its way is saved now (the popup closing, a tab switch). Back in view:
// the status line, and a deck verdict that failed, catch up now rather than at the next tick.
function onVisibilityChange() {
  if (document.hidden) flushSave();
  else {
    checkCore(false);
    retryDecks(false);
  }
}

document.addEventListener("DOMContentLoaded", init);
