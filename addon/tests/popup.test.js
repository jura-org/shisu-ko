"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const ADDON = path.join(__dirname, "..");
const HTML = fs.readFileSync(path.join(ADDON, "popup.html"), "utf8");
const CSS = fs.readFileSync(path.join(ADDON, "popup.css"), "utf8").replace(/\/\*[^]*?\*\//g, "");
const POPUP_JS = fs.readFileSync(path.join(ADDON, "popup.js"), "utf8");

// The declarations of the popup.css rule with exactly this selector list, as "property: value".
function cssDeclarations(selector) {
  for (const block of CSS.split("}")) {
    const brace = block.lastIndexOf("{");
    if (brace < 0 || block.slice(0, brace).trim() !== selector) continue;
    return block
      .slice(brace + 1)
      .split(";")
      .map((d) => d.replace(/\s+/g, " ").trim())
      .filter(Boolean);
  }
  return assert.fail(`popup.css has no rule for ${selector}`);
}

// popup.js, driven without Firefox. It paints and reads elements by id; the fake document holds
// one plain object per element popup.html declares, with the tag, the type and the range bounds
// off the markup, the members the form, the status line and the hints touch, and the listeners
// init() registers, which a test fires with dispatch(). An id popup.js asks for that the markup
// lacks gets a bare element, so no test trips over a missing member. A select's options are its
// children: renderDeckOptions builds them with createElement and replaceChildren, and so does
// renderStartOptionsList the (?) list's rows. getAttribute / setAttribute keep the markup's
// attributes (aria-expanded among them) and what the popup sets. classList keeps the markup's
// classes and what toggle / add / remove make of them, the classes the stylesheet reads (.hidden
// hides); `hidden` follows classList.toggle("hidden", force) alone, and className holds only what
// the popup assigns to it.
function fakeElement(tag = "div", attrs = {}) {
  const listeners = new Map();
  const styles = new Map();
  const attributes = new Map(Object.entries(attrs));
  const classes = new Set((attrs.class || "").split(/\s+/).filter(Boolean));
  let text = "";
  const el = {
    tagName: tag.toUpperCase(),
    id: attrs.id || "",
    type: tag === "select" ? "select-one" : tag === "textarea" ? "textarea" : attrs.type || (tag === "input" ? "text" : ""),
    min: attrs.min || "",
    max: attrs.max || "",
    className: "",
    disabled: false,
    hidden: false,
    value: "",
    checked: false,
    options: [],
    writes: 0, // textContent assignments, the mutations a repaint follows
    attrWrites: 0, // placeholder assignments: an attribute change, a mutation like textContent's
    toggles: 0, // classList.toggle calls, one per paint of the element's block
    style: { setProperty: (name, value) => styles.set(name, value), getPropertyValue: (name) => styles.get(name) || "" },
    listeners,
  };
  Object.defineProperty(el, "textContent", {
    get: () => text,
    set: (value) => {
      el.writes++;
      text = value;
    },
  });
  let placeholder = "";
  Object.defineProperty(el, "placeholder", {
    get: () => placeholder,
    set: (value) => {
      el.attrWrites++;
      placeholder = value;
    },
  });
  el.classList = {
    toggle: (name, force) => {
      el.toggles++;
      if (name === "hidden") el.hidden = !!force;
      const on = force === undefined ? !classes.has(name) : !!force;
      if (on) classes.add(name);
      else classes.delete(name);
      return on;
    },
    add: (...names) => names.forEach((name) => classes.add(name)),
    remove: (...names) => names.forEach((name) => classes.delete(name)),
    contains: (name) => classes.has(name),
  };
  el.addEventListener = (name, fn) => listeners.set(name, [...(listeners.get(name) || []), fn]);
  el.dispatch = (name) => {
    for (const fn of listeners.get(name) || []) fn({ type: name, target: el });
  };
  el.appendChild = (child) => el.options.push(child);
  el.replaceChildren = (...children) => {
    el.options = children;
  };
  el.getAttribute = (name) => (attributes.has(name) ? attributes.get(name) : null);
  el.setAttribute = (name, value) => attributes.set(name, String(value));
  return el;
}

function elementsFromHtml() {
  const elements = new Map();
  for (const [, tag, attrText] of HTML.matchAll(/<(input|select|textarea|button|output|p|span|div|datalist|dl)\b([^>]*)>/g)) {
    const attrs = Object.fromEntries([...attrText.matchAll(/([\w-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
    if (attrs.id) elements.set(attrs.id, fakeElement(tag, attrs));
  }
  return elements;
}

// `answer` plays the background: it gets every runtime.sendMessage and returns the reply. The
// popup runs as Firefox's unless `runtimeURL` says otherwise: on Chrome the button is for the
// store install alone (CHROME_STORE_URL), and "chrome-extension://test/" plays an unpacked build.
// `opts.installedFonts` names the families the fake canvas measures differently from a generic.
// `permissionRequests` records each permissions.request as it is made, so a test can see whether
// the click made it before its first await; `opts.grant: false` refuses them.
// The clocks init() sets up never run here; `intervals` holds them ({fn, ms}) for a test to tick.
function loadPopup(answer, runtimeURL = "moz-extension://test/", opts = {}) {
  const elements = elementsFromHtml();
  const permissionRequests = [];
  const installed = new Set(opts.installedFonts || []);
  const canvas = { canvases: 0, contexts: 0 };
  const listened = () => {
    const listeners = new Map();
    return {
      addEventListener: (name, fn) => listeners.set(name, [...(listeners.get(name) || []), fn]),
      dispatch: (name) => {
        for (const fn of listeners.get(name) || []) fn({ type: name });
      },
    };
  };
  const document = {
    ...listened(),
    hidden: false,
    activeElement: null,
    getElementById: (id) => {
      if (!elements.has(id)) elements.set(id, fakeElement(id));
      return elements.get(id);
    },
    createElement: (tag) => {
      if (tag !== "canvas") return fakeElement(tag);
      canvas.canvases++;
      return {
        getContext: () => {
          canvas.contexts++;
          const ctx = { font: "", measureText: () => ({ width: [...installed].some((f) => ctx.font.includes(`"${f}"`)) ? 200 : 100 }) };
          return ctx;
        },
      };
    },
    body: { classList: { toggle: () => {} } },
  };
  const window = listened();
  const intervals = [];
  const storageListeners = [];
  const opened = [];
  const messageListeners = [];
  const sandbox = {
    document,
    window,
    console,
    setTimeout,
    clearTimeout,
    setInterval: (fn, ms) => intervals.push({ fn, ms }),
    ...(opts.sessionStorage ? { sessionStorage: opts.sessionStorage, location: opts.location } : {}),
    browser: {
      // The id is the URL's host, as Chrome's is; Firefox's is the gecko id, which never matters.
      runtime: { sendMessage: async (msg) => answer(msg), getURL: () => runtimeURL, id: new URL(runtimeURL).host,
        onMessage: { addListener: (fn) => messageListeners.push(fn) }, ...(opts.sendNativeMessage ? { sendNativeMessage: opts.sendNativeMessage } : {}) },
      permissions: {
        contains: async () => true,
        request: (what) => {
          permissionRequests.push(JSON.parse(JSON.stringify(what)));
          return Promise.resolve(opts.grant !== false);
        },
      },
      tabs: { query: async () => [], create: async (opts) => opened.push(opts.url) },
      storage: { onChanged: { addListener: (fn) => storageListeners.push(fn) } },
    },
  };
  vm.createContext(sandbox);
  new vm.Script(fs.readFileSync(path.join(ADDON, "settings.js"), "utf8")).runInContext(sandbox);
  new vm.Script(fs.readFileSync(path.join(ADDON, "start-options.js"), "utf8"), { filename: "start-options.js" }).runInContext(sandbox);
  // Bridge to the old server: loaded before popup.js, as popup.html does.
  new vm.Script(fs.readFileSync(path.join(ADDON, "legacy-popup.js"), "utf8"), { filename: "legacy-popup.js" }).runInContext(sandbox);
  new vm.Script(fs.readFileSync(path.join(ADDON, "popup.js"), "utf8"), { filename: "popup.js" }).runInContext(sandbox);
  const api = new vm.Script(
    "({ startFlow, relayNativeMessage, START_AFTER_RELOAD, resumeStart, checkCore, startServerFromPopup, askAccessFromPopup, startNotUpHint, START_NOT_UP_HINT, START_ELSEWHERE_HINT," +
      " OFFLINE_HINT, START_AVAILABLE, ON_FIREFOX, CHROME_STORE_ID, START_PERMISSION_HINT, renderStatus, init, resetStyle, onChange," +
      " refreshDecks, retryDecks, DECK_NONE_HINT, STATUS_REFRESH_MS, DECKS_RETRY_MS, renderModelHint, renderTemplateHint, MODEL_HINT, MODEL_NAME_HINT," +
      // bridge: legacy-popup.js
      " updateFlow, updateServerFromPopup, snoozeUpdateFromPopup, openReleasePage, UPDATE_LOST_HINT, stillOldHint, relativeTime, LEGACY_OFFLINE_HINT, legacyInit, renderStartOptionsHint, START_OPTIONS_NONE, otherServerText, renderStartOptionsList, toggleStartOptionsList, startOptionValues, setHelpLine, SHISUKO_START_OPTIONS, SHISUKO_START_OPTION_HELP })"
  ).runInContext(sandbox);
  // What the background's storage.local write of the settings looks like from the popup.
  const fireStorage = (settings) => {
    for (const fn of storageListeners) fn({ settings: { newValue: settings } }, "local");
  };
  return { ...api, el: (id) => document.getElementById(id), opened, document, window, intervals, storageListeners, canvas, fireStorage, permissionRequests, messageListeners };
}

const DEFAULTS = (() => {
  const sandbox = {};
  vm.createContext(sandbox);
  new vm.Script(fs.readFileSync(path.join(ADDON, "settings.js"), "utf8")).runInContext(sandbox);
  return JSON.parse(JSON.stringify(new vm.Script("SHISUKO_DEFAULT_SETTINGS").runInContext(sandbox)));
})();


// The Chrome Web Store install: the one Chrome id JuraCore's launcher registration approves.
const CHROME_STORE_URL = "chrome-extension://ecenifonpkaiccmmknpbllbebbfigjnm/";
// coreStatus answers, as background.js gives them.
const offline = { reachable: false, error: "JuraCore is not running" };
const ALL_SCOPES = ["transcribe", "media", "anki.read", "anki.write", "models"];
const INFO = { version: "0.1.0", contract: "1.0", capabilities: ["sessions", "transcription", "models"], source_kinds: ["youtube"], view_kinds: ["cues"], needs: ["around"], actions: ["anki.mine"] };
const coreWith = (access, extra = {}) => ({ reachable: true, compatible: true, info: INFO, access: { state: "none", scopes: [], kind: null, expiresIn: null, retryIn: null, error: null, ...access },
  accessText: extra.accessText || "", missing: [], missingText: null, ...extra });
const online = coreWith({ state: "approved", scopes: ALL_SCOPES, kind: "always" });
// A turn of the event loop, for the work the popup does behind an answer (the model list).
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("a reopened popup resumes the launch the background reports, with the button disabled", async () => {
  const deadline = Date.now() + 50000;
  const popup = loadPopup((msg) => (msg.type === "startServerStatus" ? { starting: true, already: false, deadline } : offline));
  await popup.resumeStart();
  assert.equal(popup.startFlow.state, "waiting");
  assert.equal(popup.startFlow.deadline, deadline);
  await popup.checkCore(false);
  assert.equal(popup.el("server-status").textContent, "Starting JuraCore");
  assert.equal(popup.el("server-detail").textContent, "launched, waiting for it to answer");
  const button = popup.el("start-server");
  assert.equal(button.hidden, false);
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, "Starting…");
});

test("with no launch under way the popup offers the button", async () => {
  const popup = loadPopup((msg) => (msg.type === "startServerStatus" ? { starting: false } : offline));
  await popup.resumeStart();
  assert.equal(popup.startFlow.state, "idle");
  await popup.checkCore(true);
  assert.equal(popup.el("server-status").textContent, "JuraCore offline");
  assert.equal(popup.el("server-detail").textContent, popup.OFFLINE_HINT);
  assert.equal(popup.el("start-server").hidden, false);
  assert.equal(popup.el("start-server").disabled, false);
  assert.equal(popup.el("start-server").textContent, "Start JuraCore");
  assert.equal(popup.el("ask-access").hidden, true);
});

test("past the deadline the detail points at the log and the button is back", async () => {
  const popup = loadPopup((msg) => (msg.type === "startServerStatus" ? { starting: true, deadline: Date.now() - 1 } : offline));
  await popup.resumeStart();
  await popup.checkCore(false);
  assert.equal(popup.startFlow.state, "failed");
  assert.equal(popup.el("server-status").textContent, "JuraCore offline");
  assert.equal(popup.el("server-detail").textContent, popup.START_NOT_UP_HINT);
  assert.match(popup.START_NOT_UP_HINT, /JuraCore's log/);
  assert.equal(popup.el("start-server").disabled, false);
});

// The launcher may name the log it opened; a launch that failed at once has its reason only there.
test("past the deadline the detail names the log the launcher opened", async () => {
  const log = "/srv/juracore/juracore.log";
  const popup = loadPopup((msg) => (msg.type === "startServerStatus" ? { starting: true, log, deadline: Date.now() - 1 } : offline));
  await popup.resumeStart();
  assert.equal(popup.startFlow.log, log);
  await popup.checkCore(false);
  assert.equal(popup.el("server-detail").textContent, popup.startNotUpHint(log));
  assert.match(popup.el("server-detail").textContent, /look at \/srv\/juracore\/juracore\.log before/);
});

// The launcher's `starting` (the background's `loading`): a JuraCore launched, by an earlier click
// or by hand, that does not answer yet. The deadline must not blame the address.
test("a JuraCore the launcher finds still starting is waited for like a launched one", async () => {
  const deadline = Date.now() + 50000;
  const popup = loadPopup((msg) => (msg.type === "startServer" ? { ok: true, started: false, already: true, loading: true, log: null, deadline } : offline));
  await popup.startServerFromPopup();
  assert.equal(popup.startFlow.state, "waiting");
  assert.equal(popup.startFlow.loading, true);
  assert.equal(popup.el("server-status").textContent, "Starting JuraCore");
  assert.equal(popup.el("server-detail").textContent, "still starting by the launcher's account, waiting for it to answer");
  assert.equal(popup.el("start-server").disabled, true);
  popup.startFlow.deadline = Date.now() - 1;
  await popup.checkCore(false);
  assert.equal(popup.startFlow.state, "failed");
  assert.equal(popup.el("server-detail").textContent, popup.START_NOT_UP_HINT);
  assert.equal(popup.el("start-server").disabled, false);
});

test("a JuraCore the launcher finds running, and this popup does not, points at the address", async () => {
  const popup = loadPopup((msg) => (msg.type === "startServerStatus" ? { starting: true, already: true, loading: false, log: null, deadline: Date.now() - 1 } : offline));
  await popup.resumeStart();
  assert.equal(popup.el("server-detail").textContent, "already running by the launcher's account, waiting for it to answer");
  await popup.checkCore(false);
  assert.equal(popup.startFlow.state, "failed");
  assert.equal(popup.el("server-detail").textContent, popup.START_ELSEWHERE_HINT);
  assert.notEqual(popup.START_ELSEWHERE_HINT, popup.START_NOT_UP_HINT);
});

// Chrome takes four suggested shortcuts and the build drops the fifth, Alt+Shift+H, whichever
// way it was installed: the store install gets the Start button, not the key.
test("the Alt+Shift+H hint shows in Firefox and not on Chrome, whose build has no key for it", async () => {
  for (const [url, hidden] of [["moz-extension://test/", false], ["chrome-extension://test/", true], [CHROME_STORE_URL, true]]) {
    const bg = formBackground({});
    const popup = loadPopup(bg.answer, url);
    await popup.init();
    await settle();
    assert.equal(popup.el("statusBadgeKey").hidden, hidden, url);
    assert.equal(popup.el("statusBadge").checked, true, "the switch itself is there in both");
  }
});

// The launcher is registered for the Chrome Web Store install's origin alone. An unpacked build
// has an id derived from its folder's path, and the button there would answer "launcher not
// registered" with a hint that registers nothing Chrome would let that id reach.
test("on an unpacked Chrome build the button stays hidden while JuraCore is offline", async () => {
  for (const url of ["chrome-extension://test/", "chrome-extension://abcdefghijklmnopabcdefghijklmnop/"]) {
    const popup = loadPopup((msg) => (msg.type === "startServerStatus" ? { starting: false } : offline), url);
    assert.equal(popup.START_AVAILABLE, false, url);
    await popup.resumeStart();
    await popup.checkCore(true);
    assert.equal(popup.el("server-status").textContent, "JuraCore offline");
    assert.equal(popup.el("server-detail").textContent, popup.OFFLINE_HINT);
    assert.equal(popup.el("start-server").hidden, true, url);
  }
});

test("the Chrome Web Store install offers the button, and the click asks for nativeMessaging first", async () => {
  const sent = [];
  const popup = loadPopup((msg) => {
    sent.push(msg.type);
    if (msg.type === "startServerStatus") return { starting: false };
    if (msg.type === "startServer") return { ok: true, started: true, already: false, log: null, deadline: Date.now() + 90000 };
    return offline;
  }, CHROME_STORE_URL);
  assert.equal(popup.START_AVAILABLE, true);
  assert.equal(popup.ON_FIREFOX, false);
  assert.equal(`chrome-extension://${popup.CHROME_STORE_ID}/`, CHROME_STORE_URL);
  await popup.resumeStart();
  await popup.checkCore(true);
  assert.equal(popup.el("server-status").textContent, "JuraCore offline");
  assert.equal(popup.el("start-server").hidden, false);
  assert.equal(popup.el("start-server").disabled, false);
  const click = popup.startServerFromPopup();
  // Asked before the click's first await, while its user gesture lasts: Chrome refuses the prompt
  // after that, and every click would end on START_PERMISSION_HINT.
  assert.deepEqual(popup.permissionRequests, [{ permissions: ["nativeMessaging"] }]);
  await click;
  assert.deepEqual(sent.filter((type) => type === "startServer"), ["startServer"]);
  assert.equal(popup.startFlow.state, "waiting");
  // The store id's origin exactly: an id that merely contains it is another install.
  for (const url of ["chrome-extension://aecenifonpkaiccmmknpbllbebbfigjnm/", "chrome-extension://ecenifonpkaiccmmknpbllbebbfigjnma/"]) {
    assert.equal(loadPopup(() => offline, url).START_AVAILABLE, false, url);
  }
});

// Both browsers demand the user gesture for the prompt, and the answer decides: a refusal ends on
// the hint without a word to the background, whose native host Chrome would not let it reach.
// Chrome binds sendNativeMessage only into pages loaded after the grant: the popup whose click made
// it loads itself again and carries the start over, then sends the background's native messages.
test("a popup without sendNativeMessage after its grant reloads and starts, then relays for the worker", async () => {
  const plain = (v) => JSON.parse(JSON.stringify(v)); // across the sandbox's realm
  const store = new Map();
  const sessionStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
  let reloads = 0;
  const sent = [];
  const bg = (msg) => { sent.push(msg.type); return msg.type === "startServer" ? { ok: true, started: true, deadline: Date.now() + 90000 } : offline; };
  const first = loadPopup(bg, CHROME_STORE_URL, { sessionStorage, location: { reload: () => reloads++ } });
  await first.startServerFromPopup();
  assert.equal(reloads, 1);
  assert.equal(store.get(first.START_AFTER_RELOAD), "1");
  assert.deepEqual(sent.filter((t) => t === "startServer"), [], "nothing is started from the page that cannot relay");
  // The reloaded page: the flag is taken once, no second prompt, the start goes to the background.
  const calls = [];
  const second = loadPopup(bg, CHROME_STORE_URL, { sessionStorage, location: { reload: () => reloads++ },
    sendNativeMessage: async (host, message) => { calls.push([host, message]); return { ok: true, started: true }; } });
  await second.init();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(store.has(second.START_AFTER_RELOAD), false);
  assert.deepEqual(second.permissionRequests, []);
  assert.deepEqual(sent.filter((t) => t === "startServer"), ["startServer"]);
  assert.equal(reloads, 1);
  // The relay: the two launchers alone, never for a tab, the browser's error as text.
  assert.deepEqual(plain(await second.relayNativeMessage({ type: "nativeRelay", host: "juracore", message: { cmd: "start" } }, {})), { answer: { ok: true, started: true } });
  assert.deepEqual(calls, [["juracore", { cmd: "start" }]]);
  assert.equal(second.relayNativeMessage({ type: "nativeRelay", host: "other", message: {} }, {}), undefined);
  assert.equal(second.relayNativeMessage({ type: "nativeRelay", host: "juracore", message: {} }, { tab: { id: 1 } }), undefined);
  assert.equal(first.relayNativeMessage({ type: "nativeRelay", host: "juracore", message: {} }, {}), undefined, "a page without the method stays silent");
  const failing = loadPopup(bg, CHROME_STORE_URL, { sendNativeMessage: async () => { throw new Error("Specified native messaging host not found."); } });
  assert.deepEqual(plain(await failing.relayNativeMessage({ type: "nativeRelay", host: "juracore", message: {} }, {})), { relayError: "Specified native messaging host not found." });
});

test("the click asks for nativeMessaging before its first await, and a refusal starts nothing", async () => {
  for (const url of ["moz-extension://test/", CHROME_STORE_URL]) {
    const sent = [];
    const popup = loadPopup((msg) => (sent.push(msg.type), offline), url, { grant: false });
    const click = popup.startServerFromPopup();
    assert.deepEqual(popup.permissionRequests, [{ permissions: ["nativeMessaging"] }], url);
    await click;
    assert.equal(popup.startFlow.state, "failed", url);
    assert.equal(popup.el("server-detail").textContent, popup.START_PERMISSION_HINT, url);
    assert.equal(popup.el("start-server").disabled, false, url);
    assert.deepEqual(sent.filter((type) => type === "startServer"), [], url);
  }
});

test("JuraCore answering ends the wait and hides the button", async () => {
  let core = offline;
  const popup = loadPopup((msg) => (msg.type === "startServerStatus" ? { starting: true, deadline: Date.now() + 50000 } : msg.type === "coreStatus" ? core : { ok: false }));
  await popup.resumeStart();
  await popup.checkCore(false);
  assert.equal(popup.el("server-status").textContent, "Starting JuraCore");
  core = online;
  await popup.checkCore(false);
  assert.equal(popup.startFlow.state, "idle");
  assert.equal(popup.el("server-status").textContent, "JuraCore online");
  assert.equal(popup.el("start-server").hidden, true);
});

test("the click sends one startServer and follows the deadline the background answers", async () => {
  const deadline = Date.now() + 90000;
  const sent = [];
  const popup = loadPopup((msg) => {
    sent.push(msg.type);
    if (msg.type === "startServer") return { ok: true, started: true, already: false, log: null, deadline };
    return offline;
  });
  await Promise.all([popup.startServerFromPopup(), popup.startServerFromPopup()]); // a double click
  assert.equal(sent.filter((type) => type === "startServer").length, 1);
  assert.equal(popup.startFlow.state, "waiting");
  assert.equal(popup.startFlow.deadline, deadline);
  assert.equal(popup.el("start-server").disabled, true);
});

test("a refusal from the background puts its reason and hint on the detail line", async () => {
  const popup = loadPopup((msg) => (msg.type === "startServer" ? { ok: false, error: "launcher not registered", hint: "Install JuraCore" } : offline));
  await popup.startServerFromPopup();
  assert.equal(popup.startFlow.state, "failed");
  assert.equal(popup.el("server-detail").textContent, "launcher not registered. Install JuraCore");
  assert.equal(popup.el("start-server").disabled, false);
});

// ------------------------------------------------------------------ access and the contract

// What the status line says for each answer about access: waiting for the viewer is no failure and
// offers nothing to click; a no, or a question nobody answered, offers "Ask again"; JuraCore's
// "ask later" disables it with the seconds left.
test("the status line names the access state, and offers Ask again only where asking helps", async () => {
  const cases = [
    [coreWith({ state: "pending", expiresIn: 570 }, { accessText: "JuraCore asks you to allow Shisu-ko" }), "Waiting for access", "JuraCore asks you to allow Shisu-ko (10 min left)", true, false],
    [coreWith({ state: "denied" }, { accessText: "JuraCore was told not to allow Shisu-ko" }), "No access", "JuraCore was told not to allow Shisu-ko", false, false],
    [coreWith({ state: "expired" }, { accessText: "Nobody answered" }), "No access", "Nobody answered", false, false],
    [coreWith({ state: "limited", retryIn: 42 }, { accessText: "JuraCore asks to wait" }), "No access", "JuraCore asks to wait (42 s)", false, true],
    [{ reachable: true, compatible: false, info: { ...INFO, contract: "2.0" }, error: "JuraCore speaks contract 2.0" }, "JuraCore incompatible", "JuraCore speaks contract 2.0", true, false],
  ];
  for (const [core, word, detail, askHidden, askDisabled] of cases) {
    const popup = loadPopup((msg) => (msg.type === "coreStatus" ? core : offline));
    await popup.checkCore(true);
    assert.equal(popup.el("server-status").textContent, word, word);
    assert.equal(popup.el("server-detail").textContent, detail, word);
    assert.equal(popup.el("ask-access").hidden, askHidden, word);
    assert.equal(popup.el("ask-access").disabled, askDisabled, word);
    assert.equal(popup.el("start-server").hidden, true, `${word}: JuraCore is running`);
  }
});

test("online says which JuraCore and contract, a once-grant, and what it cannot do", async () => {
  let core = online;
  const popup = loadPopup((msg) => (msg.type === "coreStatus" ? core : { ok: false }));
  await popup.checkCore(true);
  assert.equal(popup.el("server-status").textContent, "JuraCore online");
  assert.equal(popup.el("server-status").className, "badge ok");
  assert.equal(popup.el("server-detail").textContent, "JuraCore 0.1.0 · contract 1.0");
  core = coreWith({ state: "approved", scopes: ALL_SCOPES, kind: "once" }, { missing: ["transcription"], missingText: "JuraCore cannot transcribe (it has no transcription engine) yet" });
  await popup.checkCore(false);
  assert.equal(popup.el("server-detail").textContent, "JuraCore 0.1.0 · contract 1.0 · allowed once · JuraCore cannot transcribe (it has no transcription engine) yet");
});

// Something answers at the address but cannot prove it is the viewer's own JuraCore: the
// background sends it no token, and the popup says so instead of "online", asking nothing more.
test("a server that fails the proof reads JuraCore not verified, and its models are not asked for", async () => {
  const sent = [];
  const popup = loadPopup((msg) => {
    sent.push(msg.type);
    if (msg.type === "coreStatus") return coreWith({ state: "approved", scopes: ALL_SCOPES, kind: "always" }, { verified: false, verifiedText: "JuraCore could not be verified" });
    return { ok: false };
  });
  await popup.checkCore(true);
  assert.equal(popup.el("server-status").textContent, "JuraCore not verified");
  assert.equal(popup.el("server-status").className, "badge bad");
  assert.equal(popup.el("server-detail").textContent, "JuraCore could not be verified");
  assert.equal(popup.el("start-server").hidden, true);
  assert.equal(sent.includes("models"), false);
});

test("Ask again sends a new access request and paints its answer", async () => {
  const sent = [];
  const popup = loadPopup((msg) => {
    sent.push(msg.type);
    if (msg.type === "coreStatus") return coreWith({ state: "denied" }, { accessText: "no" });
    if (msg.type === "requestAccess") return coreWith({ state: "pending", expiresIn: 600 }, { accessText: "asked" });
    return offline;
  });
  await popup.checkCore(true);
  assert.equal(popup.el("ask-access").hidden, false);
  await popup.askAccessFromPopup();
  assert.deepEqual(sent.filter((t) => t === "requestAccess"), ["requestAccess"]);
  assert.equal(popup.el("server-status").textContent, "Waiting for access");
  assert.equal(popup.el("server-detail").textContent, "asked (10 min left)");
  assert.equal(popup.el("ask-access").hidden, true);
});

// The models scope is part of the access request: before the answer, a model question would only
// be told "no access".
test("the model list is asked for only once JuraCore let Shisu-ko in", async () => {
  let core = coreWith({ state: "pending", expiresIn: 600 });
  const sent = [];
  const popup = loadPopup((msg) => {
    sent.push(msg.type);
    if (msg.type === "coreStatus") return core;
    if (msg.type === "models") return { ok: true, default: "large-v3", models: [] };
    return offline;
  });
  await popup.checkCore(true);
  await settle();
  assert.equal(sent.includes("models"), false);
  core = online;
  await popup.checkCore(false);
  await settle();
  assert.equal(sent.filter((t) => t === "models").length, 1);
});

// ------------------------------------------------------------------ model and template

// A popup whose JuraCore let it in and lists `models` (the background's listModels answer).
async function modelPopup(models) {
  const popup = loadPopup((msg) => (msg.type === "coreStatus" ? online : msg.type === "models" ? models : offline));
  await popup.checkCore(true);
  await settle();
  return popup;
}

test("the model hint says what JuraCore says about the name in the field, or its default", async () => {
  const popup = await modelPopup({ ok: true, default: "large-v3", models: [
    { name: "large-v3", state: "loaded", held: 1, progress: null, error: null },
    { name: "owner/fetching", state: "downloading", held: 0, progress: 0.426, error: null },
    { name: "medium", state: "loading", held: 0, progress: null, error: null },
    { name: "broken", state: "failed", held: 0, progress: null, error: "no such repo" },
  ] });
  const field = popup.el("model");
  const hint = popup.el("model-hint");
  const read = (value) => {
    field.value = value;
    popup.renderModelHint();
    return [hint.textContent, hint.className];
  };
  assert.deepEqual(read(""), [popup.MODEL_HINT, "hint"], "the loaded default");
  assert.deepEqual(read("../x"), [popup.MODEL_NAME_HINT, "hint warn"]);
  assert.deepEqual(read("broken"), ["no such repo", "hint error"]);
  assert.deepEqual(read("owner/fetching"), ["Downloading owner/fetching… 43%", "hint"]);
  assert.deepEqual(read("medium"), ["Loading medium…", "hint"]);
  assert.deepEqual(read("small"), [popup.MODEL_HINT, "hint"], "a name JuraCore has not listed is asked for as it is");
  assert.equal(field.placeholder, "large-v3 (JuraCore default)");
  // The suggestions are the registry's names, and nothing else.
  assert.deepEqual(popup.el("model-suggestions").options.map((o) => o.value), ["large-v3", "owner/fetching", "medium", "broken"]);
});

test("a JuraCore without a model registry says so under the field, and suggests nothing", async () => {
  const popup = await modelPopup({ ok: false, reason: "unsupported", error: "JuraCore cannot list its models yet" });
  popup.renderModelHint();
  assert.match(popup.el("model-hint").textContent, /JuraCore does not list its models yet/);
  assert.deepEqual(popup.el("model-suggestions").options, []);
  assert.equal(popup.el("model").placeholder, "");
  assert.doesNotMatch(HTML, /<datalist id="model-suggestions">\s*<option/, "no built-in suggestions in the page");
});

test("the card template hint: empty fills the newest card, a valid name creates from it, anything else is refused", () => {
  const popup = loadPopup(() => offline);
  const field = popup.el("mineTemplate");
  const hint = popup.el("template-hint");
  field.value = "";
  popup.renderTemplateHint();
  assert.match(hint.textContent, /fills the newest card/);
  field.value = " default ";
  popup.renderTemplateHint();
  assert.equal(hint.textContent, "Alt+Shift+M creates a card from JuraCore's template default.");
  assert.equal(hint.className, "hint");
  field.value = "My Template";
  popup.renderTemplateHint();
  assert.equal(hint.className, "hint warn");
});

// ------------------------------------------------------------------ the form

// A background for the form: coreStatus from `state.core` (a function is called, so an answer can
// be held back), models and deckStatus from `state.models` and `state.deck` (values or functions),
// the settings from `state.settings` over the defaults with saveSettings merging its patch in, as
// background.js does, and writing it back to the popup's storage listener the way the browser
// would, and the other messages answered from `state` and recorded.
function formBackground(state) {
  const sent = [];
  const value = (v) => (typeof v === "function" ? value(v()) : v);
  const answer = (msg) => {
    sent.push(msg);
    switch (msg.type) {
      case "coreStatus":
        return state.core === undefined ? offline : value(state.core);
      case "requestAccess":
        return value(state.asked || state.core || offline);
      case "models":
        return state.models === undefined ? { ok: false, reason: "offline", error: "JuraCore is not running" } : value(state.models);
      case "deckStatus":
        return state.deck === undefined ? deckUnavailable : value(state.deck);
      case "getSettings":
        return Object.assign({}, DEFAULTS, state.settings || {});
      case "saveSettings": {
        if (state.failSave) throw new Error("storage write failed");
        state.settings = Object.assign({}, DEFAULTS, state.settings || {}, msg.settings || {});
        const settings = state.settings;
        // `onSave` plays the store's echo of the write. A promise it returns holds the reply: the
        // store notifies the popup before the background's set() resolves and the reply goes out.
        const echoed = state.onSave ? state.onSave(settings) : undefined;
        return echoed && typeof echoed.then === "function" ? echoed.then(() => settings) : settings;
      }
      case "startServerStatus":
        return { starting: false };
      default:
        return { ok: false };
    }
  };
  return { answer, sent, types: () => sent.map((m) => m.type) };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The popup as init() leaves it: the form filled from `state.settings`, every listener in place,
// the first coreStatus answered. `saves()` lists the patches the background got, in order.
async function openForm(state, opts) {
  const bg = formBackground(state);
  const popup = loadPopup(bg.answer, undefined, opts);
  state.onSave = popup.fireStorage;
  await popup.init();
  await settle();
  // The patches come out of the sandbox; a JSON round trip makes them deepEqual's own objects.
  const saves = () => JSON.parse(JSON.stringify(bg.sent.filter((m) => m.type === "saveSettings").map((m) => m.settings)));
  // A write by another writer (the content script, the other copy of this form): the store
  // changes and the popup's storage listener hears of it.
  const elsewhere = (patch) => {
    state.settings = Object.assign({}, state.settings, patch);
    popup.fireStorage(Object.assign({}, DEFAULTS, state.settings));
  };
  return { popup, bg, state, saves, elsewhere };
}

test("an edit saves the field it changed and nothing else, and a change made elsewhere lands in the form", async () => {
  const state = { core: offline, settings: {} };
  const { popup, saves, elsewhere } = await openForm(state);
  assert.equal(popup.storageListeners.length, 1);
  assert.equal(popup.el("enabled").checked, true);
  assert.equal(popup.el("enabled-label").textContent, "On");
  assert.equal(popup.el("fontScaleOut").textContent, "100%");
  // Alt+Shift+S and Alt+Shift+L on the video, and a model chosen in the other copy of this form.
  elsewhere({ enabled: false, showTranscript: true, model: "large-v3-turbo" });
  assert.equal(popup.el("enabled").checked, false);
  assert.equal(popup.el("enabled-label").textContent, "Off");
  assert.equal(popup.el("showTranscript").checked, true);
  assert.equal(popup.el("model").value, "large-v3-turbo");
  // Ticking a box saves that box, and puts nothing back.
  popup.el("subOutline").checked = true;
  popup.el("subOutline").dispatch("input");
  popup.el("fontScale").value = 1.2;
  popup.el("fontScale").dispatch("input");
  assert.equal(popup.el("fontScaleOut").textContent, "120%");
  assert.deepEqual(saves(), [], "the save is debounced");
  await wait(200);
  assert.deepEqual(saves(), [{ subOutline: true, fontScale: 1.2 }]);
  assert.equal(state.settings.enabled, false);
  assert.equal(state.settings.showTranscript, true);
  assert.equal(state.settings.model, "large-v3-turbo");
  assert.equal(state.settings.subOutline, true);
  // The save's own echo changed nothing, and a second edit starts a new patch.
  assert.equal(popup.el("fontScale").value, 1.2);
  popup.el("subOutline").checked = false;
  popup.el("subOutline").dispatch("input");
  await wait(200);
  assert.deepEqual(saves()[1], { subOutline: false });
});

test("a change from elsewhere leaves a field with an edit of its own alone", async () => {
  const state = { core: offline, settings: {} };
  const { popup, saves, elsewhere } = await openForm(state);
  const family = popup.el("subFontFamily");
  const slider = popup.el("fontScale");
  const box = popup.el("subOutline");
  popup.document.activeElement = family;
  family.value = "Yu Go"; // being typed
  family.dispatch("input");
  slider.value = 1.4; // waiting for its save
  slider.dispatch("input");
  popup.document.activeElement = box; // a checkbox keeps the focus, and is not being typed in
  elsewhere({ subFontFamily: "Meiryo", fontScale: 0.8, lingerSeconds: 1, subOutline: true });
  assert.equal(family.value, "Yu Go");
  assert.equal(slider.value, 1.4);
  assert.equal(popup.el("lingerSeconds").value, 1);
  assert.equal(popup.el("lingerSecondsOut").textContent, "1.0 s");
  assert.equal(box.checked, true);
  await wait(200);
  assert.deepEqual(saves(), [{ subFontFamily: "Yu Go", fontScale: 1.4 }]);
  assert.equal(state.settings.lingerSeconds, 1);
  assert.equal(state.settings.fontScale, 1.4);
  // The model field is being typed in when a change lands: the typing stays, the rest lands.
  const model = popup.el("model");
  popup.document.activeElement = model;
  model.value = "large-v3-tur";
  elsewhere({ model: "small", clipFormat: "wav" });
  assert.equal(model.value, "large-v3-tur");
  assert.equal(popup.el("clipFormat").value, "wav");
});

// The flush clears `dirty` as it sends, and the store's echo of that write is one storage round
// trip away. An echo of an earlier write landing in between (another writer's save, queued in the
// background just before the popup's; this form's own previous save, still being written when the
// next edit was flushed) carries the value from before the edit: the field waits for its own echo
// instead of being put back for a round trip. A write that failed has no echo coming; its reply
// ends the wait.
test("a field keeps the value it sent until the store echoes it, and an earlier write's echo does not put it back", async () => {
  const state = { core: offline, settings: {} };
  const { popup, saves } = await openForm(state);
  // Every write from here on is held: its echo and, behind it, its reply.
  const held = [];
  state.onSave = (settings) => new Promise((release) => held.push({ settings: Object.assign({}, settings), release }));
  const echo = (i) => {
    popup.fireStorage(held[i].settings);
    held[i].release();
  };
  const slider = popup.el("fontScale");
  const out = popup.el("fontScaleOut");
  // Alt+Shift+S on the video, its save written just before the popup's: its echo still carries
  // the slider from before the drag.
  state.settings = Object.assign({}, DEFAULTS, state.settings, { enabled: false });
  held.push({ settings: Object.assign({}, state.settings), release: () => {} });
  slider.value = 1.4;
  slider.dispatch("input");
  await wait(200);
  assert.deepEqual(saves(), [{ fontScale: 1.4 }]);
  assert.equal(held.length, 2, "the flush wrote, and its echo is on its way");
  assert.equal(state.settings.fontScale, 1.4);
  echo(0);
  assert.equal(slider.value, 1.4, "the earlier write's echo does not put the slider back");
  assert.equal(out.textContent, "140%");
  assert.equal(popup.el("enabled").checked, false, "what that write changed lands");
  echo(1);
  assert.equal(slider.value, 1.4);
  assert.equal(out.textContent, "140%");
  await settle();
  // Its own echo ended the wait: the next change from elsewhere lands.
  state.settings = Object.assign({}, state.settings, { fontScale: 0.8 });
  popup.fireStorage(Object.assign({}, state.settings));
  assert.equal(slider.value, 0.8);
  assert.equal(out.textContent, "80%");
  // This form's own previous save, still being written when the next edit is flushed.
  slider.value = 1.2;
  slider.dispatch("input");
  await wait(200);
  slider.value = 1.4;
  slider.dispatch("input");
  await wait(200);
  assert.deepEqual(saves().slice(1), [{ fontScale: 1.2 }, { fontScale: 1.4 }]);
  assert.equal(held.length, 4);
  echo(2);
  await settle();
  assert.equal(slider.value, 1.4, "the echo of the previous save does not put the slider back");
  assert.equal(out.textContent, "140%");
  echo(3);
  assert.equal(slider.value, 1.4);
  await settle();
  state.settings = Object.assign({}, state.settings, { fontScale: 1 });
  popup.fireStorage(Object.assign({}, state.settings));
  assert.equal(slider.value, 1, "the wait ended with the echo of the last save");
  // A write that fails has no echo: the reply ends the wait, and the next change lands.
  const box = popup.el("subOutline");
  state.failSave = true;
  box.checked = true;
  box.dispatch("input");
  await wait(200);
  assert.deepEqual(saves().slice(3), [{ subOutline: true }]);
  assert.equal(held.length, 4, "nothing was written");
  await settle();
  state.failSave = false;
  state.settings = Object.assign({}, state.settings, { subOutline: false });
  popup.fireStorage(Object.assign({}, state.settings));
  assert.equal(box.checked, false, "the failed write's reply ended the wait");
});

// The popup closes with a click outside it; the text field's change event fires on that blur and
// the document is gone within the millisecond, before the debounce could run.
test("a text edit still on its way when the popup closes is saved from pagehide, before anything is awaited", async () => {
  const state = { core: offline, settings: {} };
  const { popup, saves } = await openForm(state);
  const field = popup.el("ankiSentenceField");
  assert.deepEqual([...field.listeners.keys()], ["change"], "a text field saves once the edit is done");
  field.value = "Sentence";
  field.dispatch("change");
  assert.deepEqual(saves(), [], "the debounce is running");
  popup.window.dispatch("pagehide");
  assert.deepEqual(saves(), [{ ankiSentenceField: "Sentence" }], "sent synchronously");
  await wait(200);
  assert.deepEqual(saves(), [{ ankiSentenceField: "Sentence" }], "and not again by the timer");
  assert.equal(state.settings.ankiSentenceField, "Sentence");
  // A page put out of view (the options page's tab) saves the same way.
  popup.el("coreUrl").value = "http://127.0.0.1:8791";
  popup.el("coreUrl").dispatch("change");
  popup.document.hidden = true;
  popup.document.dispatch("visibilitychange");
  assert.deepEqual(saves()[1], { coreUrl: "http://127.0.0.1:8791" });
  await wait(200);
  assert.equal(saves().length, 2);
});

// The viewer's own known words and the katakana switch: two settings like any other, the list a
// textarea that saves once the edit is done (a save recolours every tab's lines), stored one word
// per line with the blanks and the spaces out, the way the content script reads it.
test("the known words and the katakana switch load into the form, and save trimmed, one word per line", async () => {
  const state = { core: offline, settings: { knownWords: "食べる\n日本語", katakanaKnown: true } };
  const { popup, saves, elsewhere } = await openForm(state);
  const list = popup.el("knownWords");
  assert.equal(list.type, "textarea");
  assert.equal(list.value, "食べる\n日本語");
  assert.equal(popup.el("katakanaKnown").checked, true);
  assert.deepEqual([...list.listeners.keys()], ["change"], "the list saves once the edit is done, not per keystroke");
  list.value = "  食べる  \n\n 東京駅\n日本語\n   \n";
  list.dispatch("change");
  popup.el("katakanaKnown").checked = false;
  popup.el("katakanaKnown").dispatch("input");
  await wait(200);
  assert.deepEqual(saves(), [{ knownWords: "食べる\n東京駅\n日本語", katakanaKnown: false }]);
  assert.equal(state.settings.knownWords, "食べる\n東京駅\n日本語");
  // Alt+Shift+K on the video added a word: it lands in the list, unless the list is being typed in.
  elsewhere({ knownWords: "食べる\n東京駅\n日本語\n来る" });
  assert.equal(list.value, "食べる\n東京駅\n日本語\n来る");
  popup.document.activeElement = list;
  list.value = "食べる\n東京";
  elsewhere({ knownWords: "食べる" });
  assert.equal(list.value, "食べる\n東京", "a list being typed in keeps its typing");
  popup.document.activeElement = null;
  // The legend names the blue of a place name or Latin text beside the four card states, and says
  // it is a switch.
  assert.match(HTML, /<span class="sw proper"><\/span>names and Latin text, when switched on/);
  assert.ok(cssDeclarations(".sw.proper,\n.sw.heiban").includes("background: #4da3ff"));
});

// The options page lives for hours, and the focus stays in the list it was last clicked into
// while the viewer is on YouTube marking words with Alt+Shift+K. The focus alone is no typing:
// those marks land in the list, and the viewer's next edit saves them with it instead of
// putting the list from before them back.
test("a focused known-words list nobody is typing in takes the marks made on the video, and its next edit keeps them", async () => {
  const state = { core: offline, settings: { knownWords: "食べる" } };
  const { popup, saves, elsewhere } = await openForm(state);
  const list = popup.el("knownWords");
  popup.document.activeElement = list; // clicked into, then off to the video
  elsewhere({ knownWords: "食べる\n猫" });
  elsewhere({ knownWords: "食べる\n猫\n犬" });
  assert.equal(list.value, "食べる\n猫\n犬");
  // Back in the tab, one word typed at the end, and the field left: the whole list is saved.
  list.value = "食べる\n猫\n犬\n鳥";
  // Typing now: a mark landing meanwhile waits, the typing stays.
  elsewhere({ knownWords: "食べる\n猫\n犬\n馬" });
  assert.equal(list.value, "食べる\n猫\n犬\n鳥");
  list.dispatch("change");
  await wait(200);
  assert.deepEqual(saves(), [{ knownWords: "食べる\n猫\n犬\n鳥" }]);
  assert.equal(state.settings.knownWords, "食べる\n猫\n犬\n鳥");
  // What was sent is the list as the field holds it: still focused, the next mark lands again.
  elsewhere({ knownWords: "食べる\n猫\n犬\n鳥\n魚" });
  assert.equal(list.value, "食べる\n猫\n犬\n鳥\n魚");
  // A model name the field was given is no typing either (the same rule for every text field).
  const model = popup.el("model");
  popup.document.activeElement = model;
  elsewhere({ model: "small" });
  assert.equal(model.value, "small");
  popup.document.activeElement = null;
});

// The particle switch: off for a viewer who never touched it, a checkbox like any other, above the
// katakana one. The legend no longer promises green particles; the switch says it.
test("the particle switch loads unchecked by default, sits above the katakana one, and saves when ticked", async () => {
  const state = { core: offline, settings: {} };
  const { popup, saves, elsewhere } = await openForm(state);
  const box = popup.el("particlesKnown");
  assert.equal(box.type, "checkbox");
  assert.equal(box.checked, false);
  assert.equal(popup.el("katakanaKnown").checked, false);
  box.checked = true;
  box.dispatch("input");
  await wait(200);
  assert.deepEqual(saves(), [{ particlesKnown: true }]);
  assert.equal(state.settings.particlesKnown, true);
  // Unticked again in the other copy of the form: it lands here.
  elsewhere({ particlesKnown: false });
  assert.equal(box.checked, false);
  assert.match(HTML, /<input type="checkbox" id="particlesKnown">\s*<span>Particles count as known<\/span>/);
  assert.ok(HTML.indexOf('id="particlesKnown"') < HTML.indexOf('id="katakanaKnown"'));
  assert.doesNotMatch(HTML, /particles green/);
});

// The name switch: off for a viewer who never touched it, a checkbox like any other, after the
// katakana one.
test("the name switch loads unchecked by default, sits after the katakana one, and saves when ticked", async () => {
  const state = { core: offline, settings: {} };
  const { popup, saves, elsewhere } = await openForm(state);
  const box = popup.el("properNames");
  assert.equal(box.type, "checkbox");
  assert.equal(box.checked, false);
  box.checked = true;
  box.dispatch("input");
  await wait(200);
  assert.deepEqual(saves(), [{ properNames: true }]);
  assert.equal(state.settings.properNames, true);
  // Unticked again in the other copy of the form: it lands here.
  elsewhere({ properNames: false });
  assert.equal(box.checked, false);
  assert.match(HTML, /<input type="checkbox" id="properNames">\s*<span>Names and Latin text in blue<\/span>/);
  assert.ok(HTML.indexOf('id="katakanaKnown"') < HTML.indexOf('id="properNames"'));
});

// What colours without a card sits in a drawer of the Word colours section, closed like every
// other drawer: the particle, katakana and name switches and the known-words list with its hint.
// The section itself keeps the card colours, the deck and the pitch accent.
test("the switches that colour without a card and the known words sit in a closed drawer of the Word colours section", () => {
  const section = HTML.slice(HTML.indexOf("<h2>Word colours</h2>"), HTML.indexOf("<h2>Display</h2>"));
  const open = section.indexOf("<details>");
  const close = section.indexOf("</details>");
  assert.ok(open > 0 && close > open, "the section holds a drawer");
  assert.match(section.slice(open, close), /^<details>\s*<summary>More word colour options<\/summary>\s*<div class="drawer">/);
  const drawer = section.slice(open, close);
  for (const id of ["particlesKnown", "katakanaKnown", "properNames", "knownWords"]) {
    assert.ok(drawer.includes(`id="${id}"`), `${id} is in the drawer`);
    assert.equal(HTML.split(`id="${id}"`).length, 2, `${id} appears once`);
  }
  assert.match(drawer, /<p class="hint">Drawn as learned whatever their card says/);
  for (const id of ["cardStatus", "cardStatusDeck", "deck-hint", "pitchAccent"]) {
    const at = section.indexOf(`id="${id}"`);
    assert.ok(at > 0 && at < open, `${id} stays in the section, above the drawer`);
  }
  // Closed by default, and no script opens it: the drawers keep no state.
  assert.doesNotMatch(section.slice(open, open + 20), /open/);
  assert.doesNotMatch(POPUP_JS, /\bdetails\b|\.open\s*=/);
  // Nested in a section, the drawer takes the section's padding and line rather than its own.
  assert.ok(cssDeclarations("section details").includes("border-bottom: none"));
});

// updateOutputs() runs for every event of every control; the font probe (a canvas, a context and
// six measurements) and the outputs' text must not run with it.
test("the font probe runs once per name, and a slider drag redraws neither the sample nor an unchanged output", async () => {
  const state = { core: offline, settings: { subFontFamily: "Meiryo" } };
  const { popup, saves } = await openForm(state, { installedFonts: ["Meiryo"] });
  const sample = popup.el("font-sample");
  const hint = popup.el("font-hint");
  assert.equal(popup.canvas.canvases, 1);
  assert.equal(hint.textContent, "Meiryo is installed on this computer");
  assert.match(sample.style.fontFamily, /^"Meiryo", "Noto Sans JP"/);
  assert.equal(sample.style.fontWeight, "400");
  const slider = popup.el("fontScale");
  const linger = popup.el("lingerSecondsOut");
  assert.equal(linger.textContent, "0.3 s");
  const writes = linger.writes;
  for (let i = 1; i <= 100; i++) {
    slider.value = 1 + i * 0.01;
    slider.dispatch("input");
  }
  assert.equal(popup.el("fontScaleOut").textContent, "200%");
  assert.equal(slider.style.getPropertyValue("--fill"), `${((2 - 0.6) / (2.2 - 0.6)) * 100}%`);
  assert.equal(popup.canvas.canvases, 1, "no probe for a slider position");
  assert.equal(popup.canvas.contexts, 1);
  assert.equal(linger.writes, writes, "an unchanged output is left alone");
  assert.equal(hint.textContent, "Meiryo is installed on this computer");
  // A name is probed once, however often it is typed; the sample and the hint follow every change.
  const family = popup.el("subFontFamily");
  family.value = "Klee";
  family.dispatch("input");
  assert.equal(popup.canvas.canvases, 2);
  assert.equal(hint.textContent, "Klee was not found on this computer; the preset is used");
  assert.equal(hint.className, "hint warn");
  assert.match(sample.style.fontFamily, /^"Klee", "Noto Sans JP"/);
  family.value = "Meiryo";
  family.dispatch("input");
  family.value = "Klee";
  family.dispatch("input");
  assert.equal(popup.canvas.canvases, 2);
  assert.equal(hint.textContent, "Klee was not found on this computer; the preset is used");
  const preset = popup.el("subFont");
  preset.value = "mincho";
  preset.dispatch("change");
  assert.match(sample.style.fontFamily, /^"Klee", "Noto Serif JP".*serif$/);
  family.value = "";
  family.dispatch("input");
  assert.equal(hint.textContent, "Leave empty to use the preset.");
  assert.doesNotMatch(sample.style.fontFamily, /Klee/);
  assert.equal(popup.canvas.canvases, 2);
  await wait(200);
  assert.deepEqual(saves(), [{ fontScale: 2, subFontFamily: "", subFont: "mincho" }]);
});

test("the dock select shows the stored dock, saves a new one alone, and follows a drag on the video", async () => {
  const state = { core: offline, settings: { subDock: "video-left" } };
  const { popup, saves, elsewhere } = await openForm(state);
  const dock = popup.el("subDock");
  assert.equal(dock.value, "video-left");
  dock.value = "window-bottom";
  dock.dispatch("change");
  await wait(200);
  assert.deepEqual(saves(), [{ subDock: "window-bottom" }]);
  assert.equal(state.settings.subDock, "window-bottom");
  // The content script saves the dock a drag ended on; the open form shows it.
  elsewhere({ subDock: "video-right" });
  assert.equal(dock.value, "video-right");
  assert.equal(saves().length, 1, "an echo is not saved again");
});


// The mousedown on the button blurs the text field, whose change event starts the 150 ms save;
// the click lands well inside them.
test("Reset style takes an edit still on its way with it, and runs the check it asked for", async () => {
  const state = { core: offline, settings: { subPosition: 30, subFont: "mincho" } };
  const { popup, bg, saves } = await openForm(state);
  assert.equal(popup.el("subPosition").value, 30);
  const checks = () => bg.sent.filter((m) => m.type === "coreStatus").length;
  const before = checks();
  const pending = [];
  state.core = () => new Promise((resolve) => pending.push(resolve));
  const field = popup.el("coreUrl");
  field.value = "http://127.0.0.1:8781";
  field.dispatch("change");
  await popup.resetStyle();
  assert.equal(popup.el("subPosition").value, 11);
  assert.equal(popup.el("subPositionOut").textContent, "11%");
  assert.deepEqual(saves(), [
    { subDock: "video-bottom", subPosition: 11, subFixedBottom: false, subFont: "default", subFontFamily: "", subTextColor: "#ffffff", subBackgroundOpacity: 72, subOutline: false, showSubtitleGrip: true, showMiningButtons: true, transcriptSide: "right", coreUrl: "http://127.0.0.1:8781" },
  ]);
  assert.equal(state.settings.coreUrl, "http://127.0.0.1:8781");
  assert.equal(state.settings.subFont, "default");
  assert.equal(checks(), before + 1, "the new address is checked, and the check starts over");
  assert.equal(bg.sent.filter((m) => m.type === "coreStatus").at(-1).fresh, true);
  assert.equal(popup.el("server-status").textContent, "Checking JuraCore");
  pending[0](offline);
  await settle();
  assert.equal(popup.el("server-status").textContent, "JuraCore offline");
  await wait(200);
  assert.equal(saves().length, 1, "the debounced save was folded in, not run as well");
});

// A mistyped address holds a request open for the request timeout; the corrected one must not
// wait behind it, and the old address's answer is not this JuraCore's.
test("a first check overtakes a refresh the old address holds up, and drops its answer", async () => {
  const pending = [];
  const state = { core: () => new Promise((resolve) => pending.push(resolve)) };
  const bg = formBackground(state);
  const popup = loadPopup(bg.answer);
  const refresh = popup.checkCore(false); // the interval's tick, to the old address
  assert.equal(pending.length, 1);
  const first = popup.checkCore(true); // the corrected address, after its save
  assert.equal(pending.length, 2, "asked at once");
  assert.equal(popup.el("server-status").textContent, "Checking JuraCore");
  pending[0](online); // the old address, at last
  await refresh;
  await settle();
  assert.equal(popup.el("server-status").textContent, "Checking JuraCore", "the old address's answer is dropped");
  pending[1](offline);
  await first;
  await settle();
  assert.equal(popup.el("server-status").textContent, "JuraCore offline");
  // A refresh still waits for the request under way, and the next one goes out after it.
  const again = popup.checkCore(false);
  const more = popup.checkCore(false);
  assert.equal(pending.length, 3);
  pending[2](online);
  await again;
  await more;
  await settle();
  assert.equal(popup.el("server-status").textContent, "JuraCore online");
  const later = popup.checkCore(false);
  assert.equal(pending.length, 4);
  pending[3](offline);
  await later;
  assert.equal(popup.el("server-status").textContent, "JuraCore offline");
});


// popup.html is the options page too, alive in a tab for as long as the tab is: the poll is for
// a status line somebody looks at.
test("the poll skips a page out of view and catches up when it is back", async () => {
  const state = { core: offline, settings: {} };
  const { popup, bg } = await openForm(state);
  assert.equal(popup.intervals.length, 2, "the status refresh and the deck retry");
  assert.equal(popup.intervals[0].ms, popup.STATUS_REFRESH_MS);
  assert.equal(popup.STATUS_REFRESH_MS, 2000);
  const polls = () => bg.sent.filter((m) => m.type === "coreStatus").length;
  const before = polls();
  popup.intervals[0].fn();
  await settle();
  assert.equal(polls(), before + 1);
  popup.document.hidden = true;
  popup.document.dispatch("visibilitychange");
  for (let i = 0; i < 10; i++) popup.intervals[0].fn();
  await settle();
  assert.equal(polls(), before + 1, "nothing while out of view");
  popup.document.hidden = false;
  popup.document.dispatch("visibilitychange");
  await settle();
  assert.equal(polls(), before + 2, "one check on return");
  popup.intervals[0].fn();
  await settle();
  assert.equal(polls(), before + 3);
});

// Every tick of the poll paints the status line again, and nothing on it changes while JuraCore's
// answer does not: a text set to its own value is left alone (setText), and so must be the model
// field's placeholder and the suggestions, since an attribute set to its own value is a mutation
// all the same.
test("an unchanged answer is painted once per tick and rewrites no placeholder", async () => {
  const state = { core: online, settings: {}, models: { ok: true, default: "large-v3", models: [{ name: "large-v3", state: "loaded" }, { name: "small", state: "available" }] } };
  const { popup } = await openForm(state);
  const model = popup.el("model");
  const button = popup.el("start-server");
  const list = popup.el("model-suggestions");
  assert.equal(model.placeholder, "large-v3 (JuraCore default)");
  assert.equal(list.options.map((o) => o.value).join(), "large-v3,small");
  const placeholderWrites = model.attrWrites;
  const paints = button.toggles;
  const options = list.options;
  for (let i = 0; i < 5; i++) {
    popup.intervals[0].fn();
    await settle();
  }
  assert.equal(model.attrWrites, placeholderWrites, "the placeholder it already has is left alone");
  assert.equal(button.toggles, paints + 5, "one paint per tick");
  assert.equal(list.options, options, "the same suggestions are not built again");
  // A new default is still written.
  state.models = { ok: true, default: "small", models: [{ name: "small", state: "loaded" }] };
  popup.intervals[0].fn();
  await settle();
  assert.equal(model.placeholder, "small (JuraCore default)");
  assert.equal(model.attrWrites, placeholderWrites + 1);
  assert.equal(list.options.map((o) => o.value).join(), "small");
});

// The outcome of a wait belongs to the address it waited at: "no answer after 90 s", or the hint
// that names the very address the viewer has just changed, must not stand in for the offline hint
// at the new address.
test("a new address drops the verdicts reached at the old one", async () => {
  const state = { core: offline, settings: {} };
  const bg = formBackground(state);
  const popup = loadPopup((msg) => (msg.type === "startServerStatus" ? { starting: true, already: true, loading: false, deadline: Date.now() - 1 } : bg.answer(msg)));
  state.onSave = popup.fireStorage;
  await popup.init();
  await settle();
  assert.equal(popup.startFlow.state, "failed");
  assert.equal(popup.el("server-detail").textContent, popup.START_ELSEWHERE_HINT);
  const field = popup.el("coreUrl");
  field.value = "http://127.0.0.1:8781";
  field.dispatch("change");
  await wait(200);
  await settle();
  assert.equal(popup.startFlow.state, "idle");
  assert.equal(popup.el("server-status").textContent, "JuraCore offline");
  assert.equal(popup.el("server-detail").textContent, popup.OFFLINE_HINT);
  assert.equal(popup.el("start-server").hidden, false);
  assert.equal(popup.el("start-server").disabled, false);
  // The new address answers: its own JuraCore, online.
  state.core = online;
  field.value = "http://127.0.0.1:8782";
  field.dispatch("change");
  await wait(200);
  await settle();
  assert.equal(popup.el("server-status").textContent, "JuraCore online");
  assert.equal(popup.el("server-detail").textContent, "JuraCore 0.1.0 · contract 1.0");
});

// The detail line and the hints carry text JuraCore wrote: a repo id in the model hint (up to 193
// characters, with no character a browser breaks after), an error's message (a URL, a path). One
// such word must wrap, not widen the 360 px popup and push the switch off it.
test("a word from JuraCore without spaces wraps in the status detail and the hints", () => {
  for (const selector of [".detail", ".hint", ".sample"]) {
    assert.ok(cssDeclarations(selector).includes("overflow-wrap: anywhere"), `${selector} does not wrap anywhere`);
  }
});

// ------------------------------------------------------------------ word colours

// The answers the deckStatus message can carry.
const deckOk = (deck) => ({ ok: true, reason: "ok", deck, automatic: false, error: null });
const deckPending = { ok: false, reason: "pending", deck: null, automatic: false, error: null };
const deckOffline = { ok: false, reason: "offline", deck: null, automatic: false, error: "AnkiConnect did not answer" };
const deckUnavailable = { ok: false, reason: "unavailable", deck: null, automatic: false, error: "JuraCore is not running" };
const OFFLINE_DECK_HINT = "Anki does not answer JuraCore: AnkiConnect did not answer";

// A popup with a background that answers getSettings from `settings` over the defaults and
// deckStatus from `deck` (a value or a function; a test that changes the answer as it goes hands
// in a function reading its own variable, which may hold a function in turn), recording every
// message type and every settings patch saved.
function deckPopup(settings, deck, core = offline) {
  const sent = [];
  const saves = [];
  const answer = (value) => (typeof value === "function" ? answer(value()) : value);
  const popup = loadPopup((msg) => {
    sent.push(msg.type);
    if (msg.type === "getSettings") return Object.assign({}, DEFAULTS, settings);
    if (msg.type === "deckStatus") return answer(deck);
    // The patches come out of the sandbox; a JSON round trip makes them deepEqual's own objects.
    if (msg.type === "saveSettings") saves.push(JSON.parse(JSON.stringify(msg.settings)));
    if (msg.type === "startServerStatus") return { starting: false };
    if (msg.type === "coreStatus") return answer(core);
    return { ok: false };
  });
  return { popup, sent, saves };
}
// The debounced save is 150 ms behind the edit.
const saved = () => new Promise((resolve) => setTimeout(resolve, 250));
const asks = (sent) => sent.filter((t) => t === "deckStatus").length;

test("the deck field is a text field: JuraCore lists no decks, so the viewer names one", () => {
  assert.match(HTML, /<input type="text" id="cardStatusDeck" spellcheck="false" placeholder="automatic: the deck of the last mined card">/);
  assert.doesNotMatch(HTML, /<select id="cardStatusDeck">/);
});

test("refreshDecks paints the hint for each of JuraCore's answers", async () => {
  let deck = deckOk("Mining::JP");
  const { popup, sent } = deckPopup({}, () => deck);
  const hint = popup.el("deck-hint");
  popup.el("cardStatus").checked = true; // the hint is about the colours: painted while a feature is on
  const read = async () => {
    await popup.refreshDecks();
    return [hint.textContent, hint.className];
  };
  assert.deepEqual(await read(), ["Looking at Mining::JP", "hint"]);
  assert.deepEqual(sent, ["deckStatus"]);
  deck = deckPending;
  assert.deepEqual(await read(), ["Waiting for JuraCore to read the deck", "hint"]);
  deck = { ok: false, reason: "no_deck", error: "No card mined yet; pick a deck in the popup" };
  assert.deepEqual(await read(), ["No card mined yet; pick a deck in the popup", "hint warn"]);
  deck = { ok: false, reason: "no_deck", error: null };
  assert.deepEqual(await read(), [popup.DECK_NONE_HINT, "hint warn"]);
  deck = deckOffline;
  assert.deepEqual(await read(), [OFFLINE_DECK_HINT, "hint warn"]);
  deck = { ok: false, reason: "offline", error: null };
  assert.deepEqual(await read(), ["Anki does not answer JuraCore: is Anki running with AnkiConnect?", "hint warn"]);
  deck = deckUnavailable;
  assert.deepEqual(await read(), ["JuraCore is not running", "hint warn"]);
  // A message that fails outright reads the same way on the hint.
  deck = () => {
    throw new Error("Could not establish connection");
  };
  assert.deepEqual(await read(), ["Could not establish connection", "hint warn"]);
});

test("an answer overtaken by a later question does not overwrite the hint", async () => {
  let releaseFirst;
  const held = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let n = 0;
  const { popup } = deckPopup({}, async () => {
    if (++n === 1) {
      await held;
      return deckOk("Default");
    }
    return deckOk("Vocab");
  });
  popup.el("cardStatus").checked = true;
  const first = popup.refreshDecks();
  await popup.refreshDecks();
  assert.equal(popup.el("deck-hint").textContent, "Looking at Vocab");
  releaseFirst();
  await first;
  assert.equal(popup.el("deck-hint").textContent, "Looking at Vocab");
});

test("init asks about the deck only when a word-colour feature is on, and keeps the stored deck either way", async () => {
  const off = deckPopup({ cardStatus: false, pitchAccent: false, cardStatusDeck: "Mining::JP" }, deckOk("Vocab"));
  await off.popup.init();
  await settle();
  assert.equal(asks(off.sent), 0, "no ask for a viewer who never uses the feature");
  assert.equal(off.popup.el("cardStatusDeck").value, "Mining::JP");
  assert.equal(off.popup.el("deck-hint").textContent, "");

  const status = deckPopup({ cardStatus: true, pitchAccent: false, cardStatusDeck: "" }, deckOk("Vocab"));
  await status.popup.init();
  await settle();
  assert.equal(asks(status.sent), 1);
  assert.equal(status.popup.el("deck-hint").textContent, "Looking at Vocab");

  const pitch = deckPopup({ cardStatus: false, pitchAccent: true, cardStatusDeck: "Mining::JP" }, deckOffline);
  await pitch.popup.init();
  await settle();
  assert.equal(asks(pitch.sent), 1);
  assert.equal(pitch.popup.el("cardStatusDeck").value, "Mining::JP", "an offline Anki does not lose the stored deck");
  assert.equal(pitch.popup.el("deck-hint").textContent, OFFLINE_DECK_HINT);
});

// The options page is the same popup.html and lives for hours: a verdict from the one ask at
// init would stay long after Anki was started, while the tab's colours, asking on their own clock,
// already work. init() sets a slow clock that asks again while the newest answer failed and a
// feature is on; a deck JuraCore is still reading is asked about on the status refresh's clock.
const retryClock = (popup) => popup.intervals.find((clock) => clock.ms === popup.DECKS_RETRY_MS);
const fastClock = (popup) => popup.intervals.find((clock) => clock.ms === popup.STATUS_REFRESH_MS);

test("a failed deck verdict is asked again on the slow clock, so Anki started after the page opened reaches the hint", async () => {
  let deck = deckOffline;
  const { popup, sent } = deckPopup({ cardStatus: true, pitchAccent: false, cardStatusDeck: "" }, () => deck);
  const hint = popup.el("deck-hint");
  await popup.init();
  await settle();
  assert.equal(asks(sent), 1);
  assert.equal(hint.textContent, OFFLINE_DECK_HINT);
  assert.equal(popup.DECKS_RETRY_MS, 30000);
  const clock = retryClock(popup);
  assert.ok(clock, "init sets the deck retry clock");
  // The fast clock leaves a failure to the slow one.
  fastClock(popup).fn();
  await settle();
  assert.equal(asks(sent), 1);
  // Anki still away: asked again, the same verdict painted again.
  clock.fn();
  await settle();
  assert.equal(asks(sent), 2);
  assert.equal(hint.textContent, OFFLINE_DECK_HINT);
  // JuraCore stopped meanwhile: the same, for its verdict.
  deck = deckUnavailable;
  clock.fn();
  await settle();
  assert.equal(asks(sent), 3);
  assert.equal(hint.textContent, "JuraCore is not running");
  // Up since: the next tick brings the deck it looks at.
  deck = deckOk("Vocab");
  clock.fn();
  await settle();
  assert.equal(asks(sent), 4);
  assert.equal(hint.textContent, "Looking at Vocab");
  // A good answer is left alone: the viewer's own edits ask for what changes it.
  clock.fn();
  fastClock(popup).fn();
  await settle();
  assert.equal(asks(sent), 4);
});

test("a deck JuraCore is still reading is asked about again on the fast clock", async () => {
  let deck = deckPending;
  const { popup, sent } = deckPopup({ cardStatus: true }, () => deck);
  await popup.init();
  await settle();
  assert.equal(popup.el("deck-hint").textContent, "Waiting for JuraCore to read the deck");
  deck = deckOk("Vocab");
  fastClock(popup).fn();
  await settle();
  assert.equal(asks(sent), 2);
  assert.equal(popup.el("deck-hint").textContent, "Looking at Vocab");
  fastClock(popup).fn();
  await settle();
  assert.equal(asks(sent), 2);
});

// Before JuraCore let Shisu-ko in, the deck answer only says "no access"; the approval must not
// leave that verdict standing for the slow clock's thirty seconds.
test("the approval asks about the deck again at once", async () => {
  let core = coreWith({ state: "pending", expiresIn: 600 });
  let deck = { ...deckUnavailable, error: "JuraCore asks you to allow Shisu-ko" };
  const { popup, sent } = deckPopup({ cardStatus: true }, () => deck, () => core);
  await popup.init();
  await settle();
  assert.equal(asks(sent), 1);
  assert.equal(popup.el("deck-hint").textContent, "JuraCore asks you to allow Shisu-ko");
  core = online;
  deck = deckOk("Mining");
  fastClock(popup).fn();
  await settle();
  assert.equal(asks(sent), 2);
  assert.equal(popup.el("deck-hint").textContent, "Looking at Mining");
  // Still approved on the next tick: nothing more asked.
  fastClock(popup).fn();
  await settle();
  assert.equal(asks(sent), 2);
});

// The deck retry follows the status refresh's rule (see "the poll skips a page out of view"): a
// hint nobody sees is not worth a knock at Anki every thirty seconds, and a page back in view
// catches up now.
test("the deck retry skips a page out of view and catches up when it is back", async () => {
  let deck = deckOffline;
  const { popup, sent } = deckPopup({ cardStatus: true, pitchAccent: false, cardStatusDeck: "" }, () => deck);
  const hint = popup.el("deck-hint");
  await popup.init();
  await settle();
  assert.equal(asks(sent), 1);
  const clock = retryClock(popup);
  popup.document.hidden = true;
  popup.document.dispatch("visibilitychange");
  for (let i = 0; i < 10; i++) clock.fn();
  await settle();
  assert.equal(asks(sent), 1, "nothing while out of view");
  assert.equal(hint.textContent, OFFLINE_DECK_HINT);
  deck = deckOk("Vocab");
  popup.document.hidden = false;
  popup.document.dispatch("visibilitychange");
  await settle();
  assert.equal(asks(sent), 2, "one ask on return");
  assert.equal(hint.textContent, "Looking at Vocab");
  popup.document.hidden = true;
  popup.document.dispatch("visibilitychange");
  popup.document.hidden = false;
  popup.document.dispatch("visibilitychange");
  await settle();
  assert.equal(asks(sent), 2);
});

test("the deck retry asks nothing with both features off, nothing while an ask is still out, and nothing after a good answer", async () => {
  let deck = deckOffline;
  const { popup, sent } = deckPopup({ cardStatus: true, pitchAccent: false, cardStatusDeck: "" }, () => deck);
  const checkbox = popup.el("cardStatus");
  const hint = popup.el("deck-hint");
  await popup.init();
  await settle();
  const clock = retryClock(popup);
  assert.equal(asks(sent), 1);
  checkbox.checked = false;
  popup.onChange({ target: checkbox });
  await saved();
  assert.equal(hint.textContent, "");
  clock.fn();
  await settle();
  assert.equal(asks(sent), 1, "no ask for a viewer who uses neither feature");
  let release;
  deck = () =>
    new Promise((resolve) => {
      release = () => resolve(deckOk("Vocab"));
    });
  checkbox.checked = true;
  popup.onChange({ target: checkbox });
  await saved();
  assert.equal(asks(sent), 2);
  clock.fn();
  await settle();
  assert.equal(asks(sent), 2, "an ask still out is waited for, not doubled");
  release();
  await settle();
  assert.equal(hint.textContent, "Looking at Vocab");
  clock.fn();
  await settle();
  assert.equal(asks(sent), 2, "a good answer is left alone");
  const off = deckPopup({ cardStatus: false, pitchAccent: false, cardStatusDeck: "" }, deckOffline);
  await off.popup.init();
  await settle();
  retryClock(off.popup).fn();
  await settle();
  assert.equal(asks(off.sent), 0);
});

test("a checkbox turned on or another deck asks after the save; a checkbox turned off does not", async () => {
  const { popup, sent } = deckPopup({}, deckOk("Mining"));
  const checkbox = popup.el("cardStatus");
  checkbox.checked = true;
  popup.onChange({ target: checkbox });
  await saved();
  assert.deepEqual(sent, ["saveSettings", "deckStatus"]);
  assert.equal(popup.el("deck-hint").textContent, "Looking at Mining");
  checkbox.checked = false;
  popup.onChange({ target: checkbox });
  await saved();
  assert.deepEqual(sent, ["saveSettings", "deckStatus", "saveSettings"]);
  assert.equal(popup.el("deck-hint").textContent, "", "nothing to say once both features are off");
  const pitch = popup.el("pitchAccent");
  pitch.checked = true;
  popup.onChange({ target: pitch });
  await saved();
  assert.deepEqual(sent.slice(3), ["saveSettings", "deckStatus"]);
  const field = popup.el("cardStatusDeck");
  field.value = "Vocab";
  popup.onChange({ target: field });
  await saved();
  assert.deepEqual(sent.slice(5), ["saveSettings", "deckStatus"]);
  assert.equal(field.value, "Vocab");
  popup.onChange({ target: popup.el("pauseOnHover") });
  await saved();
  assert.deepEqual(sent.slice(7), ["saveSettings"]);
});

// A double click on a checkbox lands both edits inside the 150 ms debounce: the save writes the
// feature off, and an ask then would have Anki asked about a deck for a viewer who uses neither.
test("a feature turned on and off again inside the debounce is saved off and asks nothing", async () => {
  const { popup, sent, saves } = deckPopup({}, deckOk("Mining"));
  const checkbox = popup.el("cardStatus");
  checkbox.checked = true;
  popup.onChange({ target: checkbox });
  checkbox.checked = false;
  popup.onChange({ target: checkbox });
  await saved();
  assert.deepEqual(sent, ["saveSettings"]);
  assert.deepEqual(saves[0], { cardStatus: false }, "the save carries the edited field alone");
  assert.equal(popup.el("deck-hint").textContent, "");
  // The same double click with the other feature on: the colours are in use, so the ask stands.
  const pitch = popup.el("pitchAccent");
  pitch.checked = true;
  popup.onChange({ target: pitch });
  await saved();
  assert.deepEqual(sent.slice(1), ["saveSettings", "deckStatus"]);
  checkbox.checked = true;
  popup.onChange({ target: checkbox });
  checkbox.checked = false;
  popup.onChange({ target: checkbox });
  await saved();
  assert.deepEqual(sent.slice(3), ["saveSettings", "deckStatus"]);
  // A deck change inside the same debounce keeps its ask whatever the checkboxes say.
  const field = popup.el("cardStatusDeck");
  field.value = "Vocab";
  popup.onChange({ target: field });
  pitch.checked = false;
  popup.onChange({ target: pitch });
  await saved();
  assert.deepEqual(sent.slice(5), ["saveSettings", "deckStatus"]);
});

// The hint is about the colours: with both features off it says nothing, and an answer landing
// after the untick paints nothing.
test("both features off leave no deck hint: an untick clears the last verdict, and an answer landing after it paints none", async () => {
  let deck = deckOffline;
  const { popup } = deckPopup({}, () => deck);
  const checkbox = popup.el("cardStatus");
  const pitch = popup.el("pitchAccent");
  const hint = popup.el("deck-hint");
  checkbox.checked = true;
  popup.onChange({ target: checkbox });
  await saved();
  assert.equal(hint.textContent, OFFLINE_DECK_HINT);
  checkbox.checked = false;
  popup.onChange({ target: checkbox });
  await saved();
  assert.equal(hint.textContent, "");
  assert.equal(hint.className, "hint");
  // The other feature keeps the hint: one of the two is enough for the colours to matter.
  deck = deckOk("Mining");
  pitch.checked = true;
  popup.onChange({ target: pitch });
  await saved();
  assert.equal(hint.textContent, "Looking at Mining");
  checkbox.checked = true;
  popup.onChange({ target: checkbox });
  await saved();
  checkbox.checked = false;
  popup.onChange({ target: checkbox });
  await saved();
  assert.equal(hint.textContent, "Looking at Mining", "pitch accent is still on");
  // An ask out while the viewer unticks: the answer lands under two off features and paints nothing.
  let release;
  deck = () =>
    new Promise((resolve) => {
      release = () => resolve(deckOk("Vocab"));
    });
  pitch.checked = false;
  popup.onChange({ target: pitch });
  await saved();
  assert.equal(hint.textContent, "");
  pitch.checked = true;
  popup.onChange({ target: pitch });
  await saved();
  pitch.checked = false;
  popup.onChange({ target: pitch });
  await saved();
  release();
  await settle();
  assert.equal(hint.textContent, "");
  assert.equal(hint.className, "hint");
});

// Reset style takes an edit still on its way with it: the deck ask that edit carried follows that
// one save, and does not survive to the next, unrelated edit.
test("Reset style takes a pending deck edit with it, and the ask it carried follows that one save", async () => {
  const { popup, sent, saves } = deckPopup({}, deckOk("Vocab"));
  const field = popup.el("cardStatusDeck");
  const hint = popup.el("deck-hint");
  field.value = "Vocab";
  popup.onChange({ target: field });
  await popup.resetStyle();
  await settle();
  assert.deepEqual(sent, ["saveSettings", "deckStatus"], "one save, the deck edit folded into the reset's, and the ask it carried");
  assert.equal(saves[0].cardStatusDeck, "Vocab");
  assert.equal(saves[0].subPosition, DEFAULTS.subPosition);
  assert.equal(hint.textContent, "", "both features off: no hint");
  await saved();
  assert.deepEqual(sent, ["saveSettings", "deckStatus"], "the debounced save was folded in, not run as well");
  popup.onChange({ target: popup.el("pauseOnHover") });
  await saved();
  assert.deepEqual(sent, ["saveSettings", "deckStatus", "saveSettings"], "an unrelated edit asks nothing");
});

// The options page and the toolbar popup are two copies of this form. The word colours edited in
// one land in the other by the rules of an edit made here (onChange), less the save, which is the
// other copy's; the popup's own save, echoed, asks nothing more.
test("the word colours edited in the other copy of the form land in the field and the hint", async () => {
  const state = { core: offline, settings: {}, deck: deckOk("Mining::JP") };
  const { popup, bg, elsewhere } = await openForm(state);
  const field = popup.el("cardStatusDeck");
  const hint = popup.el("deck-hint");
  const asked = () => bg.types().filter((t) => t === "deckStatus").length;
  assert.equal(asked(), 0, "both features off: nothing asked at init");
  elsewhere({ cardStatusDeck: "Vocab" });
  assert.equal(field.value, "Vocab");
  assert.equal(asked(), 1);
  await settle();
  assert.equal(hint.textContent, "", "both features off: no hint");
  elsewhere({ cardStatus: true });
  assert.equal(popup.el("cardStatus").checked, true);
  assert.equal(asked(), 2);
  await settle();
  assert.equal(hint.textContent, "Looking at Mining::JP");
  state.deck = deckOffline;
  elsewhere({ cardStatusDeck: "" });
  assert.equal(field.value, "");
  assert.equal(asked(), 3);
  await settle();
  assert.equal(hint.textContent, OFFLINE_DECK_HINT);
  // The feature turned off elsewhere: the hint goes, and nothing is asked.
  elsewhere({ cardStatus: false });
  assert.equal(asked(), 3);
  assert.equal(hint.textContent, "");
  // A change elsewhere to anything else asks nothing, and neither does the echo of this form's
  // own edit: its save asked already.
  elsewhere({ fontScale: 1.2, ankiSentenceField: "Sentence" });
  assert.equal(asked(), 3);
  state.deck = deckOk("Mining::JP");
  popup.el("pitchAccent").checked = true;
  popup.el("pitchAccent").dispatch("input");
  await wait(200);
  await settle();
  assert.equal(state.settings.pitchAccent, true);
  assert.equal(asked(), 4, "once, from the save");
  assert.equal(hint.textContent, "Looking at Mining::JP");
  elsewhere({ cardStatus: true });
  assert.equal(asked(), 5);
  elsewhere({ cardStatus: false });
  assert.equal(asked(), 5, "an untick with the other feature on asks nothing");
  await settle();
  assert.equal(hint.textContent, "Looking at Mining::JP", "pitch accent is still on");
  elsewhere({ pitchAccent: false });
  assert.equal(asked(), 5);
  assert.equal(hint.textContent, "", "both off: the hint goes without an ask");
});

// ------------------------------------------------------------------ bridge: the old server's updates

// 0.27.2's tests of the update banner (legacy-popup.js), unchanged but for the question they
// answer: coreStatus, which carries the old server's /health while it answers in JuraCore's place.
// The offline cases default to a platform where the old server is still the one to run.
// Delete with the bridge.

const LATEST = { version: "0.9.0", tag: "v0.9.0", url: "https://github.com/Multysquid/shisu-ko/releases/tag/v0.9.0", xpi: null };
const healthOf = (version, launcher) => ({ ok: true, data: { version, launcher, model: "large-v3", device: "cuda", compute_type: "float16" } });

// A background for the update flow and the form: /health from `state.health` (a function is
// called, so an answer can be held back), updateStatus judged from the /health answer the popup
// sends with the question (the way background.js does, in short), the settings from
// `state.settings` over the defaults with saveSettings merging its patch in, as background.js
// does, and writing it back to the popup's storage listener the way the browser would, and the
// other messages answered from `state` and recorded.
function updateBackground(state) {
  const sent = [];
  const answer = (msg) => {
    sent.push(msg);
    switch (msg.type) {
      // bridge: the old server's /health, as coreStatus carries it while that server answers.
      case "coreStatus":
        return Promise.resolve(typeof state.health === "function" ? state.health() : state.health).then((h) =>
          h && h.ok ? { reachable: true, backend: "legacy", health: h.data, nag: !!state.nag }
            : { reachable: false, backend: "none", coreSupported: state.coreSupported === undefined ? false : state.coreSupported, error: "Start the Shisu-ko server" });
      case "getSettings":
        return Object.assign({}, DEFAULTS, state.settings || {});
      case "saveSettings": {
        if (state.failSave) throw new Error("storage write failed");
        state.settings = Object.assign({}, DEFAULTS, state.settings || {}, msg.settings || {});
        const settings = state.settings;
        // `onSave` plays the store's echo of the write. A promise it returns holds the reply: the
        // store notifies the popup before the background's set() resolves and the reply goes out.
        const echoed = state.onSave ? state.onSave(settings) : undefined;
        return echoed && typeof echoed.then === "function" ? echoed.then(() => settings) : settings;
      }
      case "startServerStatus":
        return { starting: false };
      case "updateStatus": {
        const health = msg.health;
        const server = health ? { version: typeof health.version === "string" ? health.version : null, launcher: typeof health.launcher === "boolean" ? health.launcher : null } : null;
        const latest = state.latest === undefined ? LATEST : state.latest;
        let verdict = "unknown";
        if (latest) {
          if (!server) verdict = "offline";
          else if (server.version === null) verdict = "unknown";
          else if (server.version >= latest.version) verdict = "current";
          else if (server.launcher === null) verdict = "behind";
          else verdict = server.launcher ? "newer" : "cannot";
        }
        return {
          latest,
          checkedAt: state.checkedAt === undefined ? Date.now() - 3 * 60000 : state.checkedAt,
          error: state.error || null,
          server,
          decision: { server: verdict, extension: state.extension || "current" },
          snoozed: state.snoozed || null,
          updating: state.updating || null,
          extensionVersion: "0.9.0",
        };
      }
      case "updateServer":
        return typeof state.update === "function" ? state.update() : state.update;
      case "snoozeUpdate":
        state.snoozed = msg.version;
        return { ok: true };
      default:
        return offline;
    }
  };
  return { answer, sent, types: () => sent.map((m) => m.type) };
}

async function open(state, runtimeURL) {
  const bg = updateBackground(state);
  const popup = loadPopup(bg.answer, runtimeURL);
  await popup.resumeStart();
  await popup.checkCore(true);
  await settle();
  return { popup, bg, state };
}

test("a newer release than the server runs is offered in the banner", async () => {
  const { popup, bg } = await open({ health: healthOf("0.8.0", true) });
  assert.equal(popup.el("server-status").textContent, "Server online");
  assert.equal(popup.el("update-banner").hidden, false);
  assert.equal(popup.el("update-text").textContent, "Shisu-ko 0.9.0 is available — the server runs 0.8.0.");
  assert.equal(popup.el("update-now").hidden, false);
  assert.equal(popup.el("update-now").disabled, false);
  assert.equal(popup.el("update-now").textContent, "Update");
  assert.equal(popup.el("update-later").hidden, false);
  assert.equal(popup.el("update-release").hidden, true);
  // The poll asks again only when the server's answer changes; no question asks for a check.
  const asked = bg.sent.filter((m) => m.type === "updateStatus");
  assert.equal(asked.length, 1);
  assert.equal(asked[0].check, undefined);
  assert.deepEqual(asked[0].health, healthOf("0.8.0", true).data);
  await popup.checkCore(false);
  await settle();
  assert.equal(bg.sent.filter((m) => m.type === "updateStatus").length, 1);
  assert.equal(popup.el("update-result").textContent, "Newest release: 0.9.0, the server checked 3 min ago");
});

// A restart alone does not update Docker or Nix, so the banner names their commands.
const CANNOT_UPDATE_TEXT = "Shisu-ko 0.9.0 is available — the server runs 0.8.0 and was not started by run.cmd / run.sh, so it cannot update itself; restart it by hand (Docker: update the folder, then docker compose up -d --build; Nix: nix run --refresh github:Multysquid/shisu-ko)";

test("a server not started by the launcher gets the explanation and no Update button", async () => {
  const { popup } = await open({ health: healthOf("0.8.0", false) });
  assert.equal(popup.el("update-banner").hidden, false);
  assert.equal(popup.el("update-text").textContent, CANNOT_UPDATE_TEXT);
  assert.equal(popup.el("update-now").hidden, true);
  assert.equal(popup.el("update-later").hidden, false);
});

test("a server from before the launcher flag gets a banner that names the release and no Update button", async () => {
  // Every 0.8.0 server: /health carries the version and nothing about the launcher.
  const { popup } = await open({ health: { ok: true, data: { version: "0.8.0", model: "large-v3", device: "cuda", compute_type: "float16" } } });
  assert.equal(popup.el("server-status").textContent, "Server online");
  assert.equal(popup.el("update-banner").hidden, false);
  assert.equal(popup.el("update-text").textContent, "Shisu-ko 0.9.0 is available — the server runs 0.8.0, which cannot be updated from here; restart it by hand to update (run.cmd / run.sh update it at start)");
  assert.equal(popup.el("update-now").hidden, true);
  assert.equal(popup.el("update-release").hidden, true);
  assert.equal(popup.el("update-later").hidden, false);
});

test("an extension behind the release is sent to the release page", async () => {
  const { popup } = await open({ health: healthOf("0.9.0", true), extension: "newer", latest: { ...LATEST, xpi: "https://github.com/Multysquid/shisu-ko/releases/download/v0.9.0/shisu_ko-0.9.0.xpi" } });
  assert.equal(popup.el("update-text").textContent, "A newer extension (0.9.0) is on the release page (the addons.mozilla.org listing may get it later)");
  assert.equal(popup.el("update-now").hidden, true);
  assert.equal(popup.el("update-release").hidden, false);
  popup.openReleasePage();
  await settle();
  assert.deepEqual(popup.opened, [LATEST.url]);
});

// The release is there before its signed .xpi: Firefox is not sent to a page it cannot install
// from, an unpacked Chrome build (whose zip is there from the start) is, and is not told about a
// listing on addons.mozilla.org, which never updates a Chrome install.
test("an extension behind a release without its signed .xpi yet is told so, and not sent to the page in Firefox", async () => {
  const { popup } = await open({ health: healthOf("0.9.0", true), extension: "newer" });
  assert.equal(popup.el("update-text").textContent, "A newer extension (0.9.0) is out; its signed .xpi reaches the release page once addons.mozilla.org has signed it");
  assert.equal(popup.el("update-release").hidden, true);
  assert.equal(popup.el("update-later").hidden, false);
  const onChrome = await open({ health: healthOf("0.9.0", true), extension: "newer" }, "chrome-extension://test/");
  assert.equal(onChrome.popup.el("update-text").textContent, "A newer extension (0.9.0) is on the release page; an unpacked build does not update itself");
  assert.equal(onChrome.popup.el("update-release").hidden, false);
});

// Chrome updates a store install from the Chrome Web Store, after the store's review: the popup
// says so and offers no release page, whose unpacked build would be a second extension, under an
// id the launcher does not answer (no Start button there).
test("a Chrome Web Store install behind the release is told the store updates it, and not sent to the page", async () => {
  const TEXT = "A newer extension (0.9.0) is out; the Chrome Web Store updates this one once it has reviewed that version, which can take days after the GitHub release";
  for (const latest of [LATEST, { ...LATEST, xpi: "https://github.com/Multysquid/shisu-ko/releases/download/v0.9.0/shisu_ko-0.9.0.xpi" }]) {
    const { popup } = await open({ health: healthOf("0.9.0", true), extension: "newer", latest }, CHROME_STORE_URL);
    assert.equal(popup.el("update-banner").hidden, false);
    assert.equal(popup.el("update-text").textContent, TEXT);
    assert.equal(popup.el("update-now").hidden, true);
    assert.equal(popup.el("update-release").hidden, true);
    assert.equal(popup.el("update-later").hidden, false);
  }
  // Every server banner (newer, cannot, behind) comes first there as anywhere: the store says
  // nothing about the server, and a server that needs a restart by hand must still say so.
  const server = await open({ health: healthOf("0.8.0", true), extension: "newer" }, CHROME_STORE_URL);
  assert.equal(server.popup.el("update-text").textContent, "Shisu-ko 0.9.0 is available — the server runs 0.8.0.");
  assert.equal(server.popup.el("update-now").hidden, false);
  const cannot = await open({ health: healthOf("0.8.0", false), extension: "newer" }, CHROME_STORE_URL);
  assert.equal(cannot.popup.el("update-text").textContent, CANNOT_UPDATE_TEXT);
  assert.equal(cannot.popup.el("update-release").hidden, true);
  const behind = await open({ health: { ok: true, data: { version: "0.8.0", model: "large-v3", device: "cuda", compute_type: "float16" } }, extension: "newer" }, CHROME_STORE_URL);
  assert.equal(behind.popup.el("update-text").textContent, "Shisu-ko 0.9.0 is available — the server runs 0.8.0, which cannot be updated from here; restart it by hand to update (run.cmd / run.sh update it at start)");
  assert.equal(behind.popup.el("update-release").hidden, true);
  // An offline server has no line of its own (its next start updates it); the store's stays,
  // beside the Start button the store install has.
  const serverOff = await open({ health: offline, extension: "newer" }, CHROME_STORE_URL);
  assert.equal(serverOff.popup.el("server-status").textContent, "Server offline");
  assert.equal(serverOff.popup.el("start-server").hidden, false);
  assert.equal(serverOff.popup.el("update-text").textContent, TEXT);
  assert.equal(serverOff.popup.el("update-release").hidden, true);
  // "Not now" hides it for the session, as it does the release page's banner.
  const snoozed = await open({ health: healthOf("0.9.0", true), extension: "newer", snoozed: "0.9.0" }, CHROME_STORE_URL);
  assert.equal(snoozed.popup.el("update-banner").hidden, true);
  // Nothing newer: no banner at all.
  const current = await open({ health: healthOf("0.9.0", true) }, CHROME_STORE_URL);
  assert.equal(current.popup.el("update-banner").hidden, true);
});

test("no banner while the server is offline, and none for a server that says no version", async () => {
  const { popup } = await open({ health: offline });
  assert.equal(popup.el("server-status").textContent, "Server offline");
  assert.equal(popup.el("update-banner").hidden, true);
  assert.equal(popup.el("update-result").textContent, "Newest release: 0.9.0, the server checked 3 min ago");
  // Nothing newer, and no release known at all.
  const current = await open({ health: healthOf("0.9.0", true) });
  assert.equal(current.popup.el("update-banner").hidden, true);
  const none = await open({ health: healthOf("0.9.0", true), latest: null });
  assert.equal(none.popup.el("update-banner").hidden, true);
  assert.equal(none.popup.el("update-result").textContent, "No release found, the server checked 3 min ago");
});

test("the status line says a model out of memory loads when a video needs it, and a loading one as before", async () => {
  const unloaded = { ok: true, data: { model: "large-v3", device: "cuda", compute_type: null, model_loaded: false } };
  const idle = await open({ health: unloaded });
  assert.equal(idle.popup.el("server-status").textContent, "Server online"); // the smoke test's exact words
  assert.equal(idle.popup.el("server-detail").textContent, "large-v3 · cuda · loads when a video needs it");
  const loaded = await open({ health: { ok: true, data: { ...unloaded.data, compute_type: "float16", model_loaded: true } } });
  assert.equal(loaded.popup.el("server-detail").textContent, "large-v3 · cuda · float16");
  const loading = await open({ health: { ok: true, data: { ...unloaded.data, model_loading: "large-v3" } } });
  assert.equal(loading.popup.el("server-status").textContent, "Loading model");
  assert.equal(loading.popup.el("server-detail").textContent, "large-v3");
});

test("an answer overtaken by a later question is dropped", async () => {
  // The popup opens while the server is offline and its first question is slow to come back; the
  // server comes online and the second question puts the banner up. The first answer, "offline",
  // then lands and must not take it down.
  const state = { health: offline, latest: LATEST };
  const bg = updateBackground(state);
  let releaseFirst;
  const held = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  const questions = []; // the updateStatus questions in the order they were asked
  const popup = loadPopup(async (msg) => {
    if (msg.type !== "updateStatus") return bg.answer(msg);
    questions.push(msg);
    const answer = bg.answer(msg);
    if (questions.length === 1) await held;
    return answer;
  });
  await popup.resumeStart();
  await popup.checkCore(true);
  await settle();
  assert.equal(popup.el("update-banner").hidden, true);
  state.health = healthOf("0.8.0", true);
  await popup.checkCore(false);
  await settle();
  assert.equal(popup.el("update-banner").hidden, false);
  assert.equal(popup.el("update-text").textContent, "Shisu-ko 0.9.0 is available — the server runs 0.8.0.");
  releaseFirst();
  await settle();
  assert.equal(popup.el("update-banner").hidden, false, "the late answer is dropped");
  assert.equal(popup.el("update-now").hidden, false);
  assert.equal(questions.length, 2, "nothing is asked again");
  // The same server again asks nothing more, and the banner is still up.
  await popup.checkCore(false);
  await settle();
  assert.equal(questions.length, 2);
  assert.equal(popup.el("update-banner").hidden, false);
});

test("a new check in the server's /health is a new question, and the banner follows it", async () => {
  // The server's daily check found 0.9.1 while the popup was open: the version and the launcher
  // flag are the same, `latest` is not.
  const NEWER = { version: "0.9.1", tag: "v0.9.1", url: "https://github.com/Multysquid/shisu-ko/releases/tag/v0.9.1", xpi: null };
  const withCheck = (version, checked) => ({ ok: true, data: { ...healthOf("0.8.0", true).data, latest: { version, url: null, xpi: null, published: null, checked, error: null } } });
  const state = { health: withCheck("0.9.0", 1), latest: LATEST };
  const { popup, bg } = await open(state);
  assert.equal(popup.el("update-text").textContent, "Shisu-ko 0.9.0 is available — the server runs 0.8.0.");
  await popup.checkCore(false);
  await settle();
  assert.equal(bg.sent.filter((m) => m.type === "updateStatus").length, 1, "the same check asks nothing");
  state.health = withCheck("0.9.1", 2);
  state.latest = NEWER;
  await popup.checkCore(false);
  await settle();
  const asked = bg.sent.filter((m) => m.type === "updateStatus");
  assert.equal(asked.length, 2);
  assert.equal(asked[1].health.latest.version, "0.9.1", "the question carries the server's check");
  assert.equal(popup.el("update-text").textContent, "Shisu-ko 0.9.1 is available — the server runs 0.8.0.");
});

test("Not now hides the banner for the session and tells the background", async () => {
  const { popup, bg, state } = await open({ health: healthOf("0.8.0", true) });
  await popup.snoozeUpdateFromPopup();
  assert.equal(popup.el("update-banner").hidden, true);
  assert.deepEqual(JSON.parse(JSON.stringify(bg.sent.filter((m) => m.type === "snoozeUpdate"))), [{ type: "snoozeUpdate", version: "0.9.0" }]);
  assert.equal(state.snoozed, "0.9.0");
  // A reopened popup is told the same and shows nothing.
  const again = await open(state);
  assert.equal(again.popup.el("update-banner").hidden, true);
});

test("Update asks the background, then watches /health until the new version answers", async () => {
  const state = { health: healthOf("0.8.0", true) };
  const { popup, bg } = await open(state);
  const requestedAt = Date.now();
  state.update = { ok: true, restarting: true, from: "0.8.0", to: "0.9.0", requestedAt, deadline: requestedAt + 120000 };
  await popup.updateServerFromPopup();
  assert.equal(bg.types().filter((t) => t === "updateServer").length, 1);
  assert.equal(popup.updateFlow.state, "updating");
  assert.equal(popup.el("server-status").textContent, "Updating server");
  assert.equal(popup.el("server-status").className, "badge");
  assert.equal(popup.el("server-detail").textContent, "Restarting with 0.9.0…");
  assert.equal(popup.el("update-banner").hidden, false, "the banner stays while the update runs");
  assert.equal(popup.el("update-now").disabled, true);
  assert.equal(popup.el("update-now").textContent, "Updating…");
  assert.equal(popup.el("update-later").hidden, true);
  assert.equal(popup.el("start-server").hidden, true);
  // The old server still answers for a moment, then nobody does, then the new one.
  await popup.checkCore(false);
  assert.equal(popup.updateFlow.state, "updating");
  state.health = offline;
  await popup.checkCore(false);
  assert.equal(popup.updateFlow.state, "updating");
  assert.equal(popup.updateFlow.down, true);
  assert.equal(popup.el("server-status").textContent, "Updating server");
  state.health = healthOf("0.9.0", true);
  await popup.checkCore(false);
  await settle();
  assert.equal(popup.updateFlow.state, "done");
  assert.equal(popup.el("server-status").textContent, "Server online");
  assert.equal(popup.el("server-status").className, "badge ok");
  assert.equal(popup.el("server-detail").textContent, "Updated to 0.9.0");
  assert.equal(popup.el("update-banner").hidden, true, "nothing is newer any more");
});

test("the old version back after the restart says update.py could not update, and the banner stays", async () => {
  const state = { health: healthOf("0.8.0", true) };
  const { popup } = await open(state);
  const requestedAt = Date.now();
  state.update = { ok: true, restarting: true, from: "0.8.0", to: "0.9.0", requestedAt, deadline: requestedAt + 120000 };
  await popup.updateServerFromPopup();
  state.health = offline;
  await popup.checkCore(false);
  state.health = healthOf("0.8.0", true);
  await popup.checkCore(false);
  await settle();
  assert.equal(popup.updateFlow.state, "stale");
  assert.equal(popup.el("server-status").textContent, "Server online");
  assert.equal(popup.el("server-detail").textContent, "The server restarted but still runs 0.8.0; look at its window: update.py said why");
  assert.equal(popup.el("update-banner").hidden, false);
  assert.equal(popup.el("update-now").disabled, false);
});

test("an old version long after the request counts as the restarted server even when no poll saw it down", async () => {
  const state = { health: healthOf("0.8.0", true) };
  const { popup } = await open(state);
  const requestedAt = Date.now() - 11000;
  state.update = { ok: true, restarting: true, from: "0.8.0", to: "0.9.0", requestedAt, deadline: requestedAt + 120000 };
  await popup.updateServerFromPopup();
  await popup.checkCore(false);
  assert.equal(popup.updateFlow.state, "stale");
  assert.equal(popup.el("server-detail").textContent, popup.stillOldHint("0.8.0"));
});

test("past the deadline without an answer the detail points at the log and the button is back", async () => {
  const state = { health: healthOf("0.8.0", true) };
  const { popup } = await open(state);
  state.update = { ok: true, restarting: true, from: "0.8.0", to: "0.9.0", requestedAt: Date.now(), deadline: Date.now() - 1 };
  await popup.updateServerFromPopup();
  state.health = offline;
  await popup.checkCore(false);
  await settle();
  assert.equal(popup.updateFlow.state, "lost");
  assert.equal(popup.el("server-status").textContent, "Server offline");
  assert.equal(popup.el("server-detail").textContent, popup.UPDATE_LOST_HINT);
  assert.match(popup.UPDATE_LOST_HINT, /120 s/);
  assert.equal(popup.el("start-server").hidden, false);
  assert.equal(popup.el("start-server").disabled, false);
  assert.equal(popup.el("update-banner").hidden, true, "offline: the next start updates");
});

test("a refusal from the server shows its reason in the banner without the Update button", async () => {
  const state = { health: healthOf("0.8.0", true), update: { ok: false, error: "started with --no-update", refused: true, offline: false } };
  const { popup } = await open(state);
  await popup.updateServerFromPopup();
  assert.equal(popup.updateFlow.state, "failed");
  assert.equal(popup.el("update-text").textContent, "Shisu-ko 0.9.0 is available — the server runs 0.8.0. The server cannot update itself: started with --no-update");
  assert.equal(popup.el("update-now").hidden, true);
  assert.equal(popup.el("server-status").textContent, "Server online");
  // A request that did not get through keeps the button for another try.
  const gone = await open({ health: healthOf("0.8.0", true), update: { ok: false, error: "Server unreachable", refused: false, offline: true } });
  await gone.popup.updateServerFromPopup();
  assert.equal(gone.popup.el("update-text").textContent, "Shisu-ko 0.9.0 is available — the server runs 0.8.0. The update failed: Server unreachable");
  assert.equal(gone.popup.el("update-now").hidden, false);
  assert.equal(gone.popup.el("update-now").disabled, false);
});

test("a reopened popup resumes an update the background reports", async () => {
  const requestedAt = Date.now() - 5000;
  const state = { health: offline, updating: { from: "0.8.0", to: "0.9.0", requestedAt, deadline: requestedAt + 120000, down: true } };
  const { popup } = await open(state);
  assert.equal(popup.updateFlow.state, "updating");
  assert.equal(popup.updateFlow.down, true);
  assert.equal(popup.el("server-status").textContent, "Updating server");
  assert.equal(popup.el("server-detail").textContent, "Restarting with 0.9.0…");
  assert.equal(popup.el("start-server").hidden, true);
  state.health = healthOf("0.9.0", true);
  await popup.checkCore(false);
  assert.equal(popup.updateFlow.state, "done");
});

// The day's check failed (GitHub blackholed) but kept the release, so the banner offered Update;
// the viewer clicked it and reopened the popup while update.py runs. The first updateStatus
// answer now waits ten seconds on GitHub; the record must reach the popup before that, with the
// startServerStatus answer, or its first paint offers a start on top of the launcher's restart.
test("a reopened popup learns of an update from startServerStatus, before a slow first updateStatus", async () => {
  const requestedAt = Date.now() - 5000;
  const updating = { from: "0.8.0", to: "0.9.0", requestedAt, deadline: requestedAt + 120000, down: false };
  const state = { health: offline, updating };
  const bg = updateBackground(state);
  let releaseFirst;
  const held = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  const popup = loadPopup(async (msg) => {
    if (msg.type === "startServerStatus") return { starting: false, updating };
    const answer = bg.answer(msg);
    if (msg.type === "updateStatus" && msg.check) await held;
    return answer;
  });
  await popup.resumeStart();
  assert.equal(popup.updateFlow.state, "updating");
  assert.equal(popup.el("server-status").textContent, "Updating server");
  await popup.checkCore(popup.startFlow.state === "idle" && popup.updateFlow.state === "idle");
  await settle();
  assert.equal(popup.el("server-status").textContent, "Updating server");
  assert.equal(popup.el("server-detail").textContent, "Restarting with 0.9.0…");
  assert.equal(popup.el("start-server").hidden, true);
  assert.equal(popup.updateFlow.down, true);
  await popup.startServerFromPopup();
  assert.equal(bg.types().includes("startServer"), false, "no start while the update runs");
  // The slow answer lands and changes nothing; the new version then ends the update.
  releaseFirst();
  await settle();
  await settle();
  assert.equal(popup.updateFlow.state, "updating");
  assert.equal(popup.el("start-server").hidden, true);
  state.health = healthOf("0.9.0", true);
  await popup.checkCore(false);
  assert.equal(popup.updateFlow.state, "done");
  assert.equal(popup.el("server-detail").textContent, "Updated to 0.9.0");
});

test("a start under way disables Update, and an update hides Start", async () => {
  const state = { health: offline, latest: LATEST };
  const bg = updateBackground(state);
  const popup = loadPopup((msg) => (msg.type === "startServerStatus" ? { starting: true, deadline: Date.now() + 50000 } : bg.answer(msg)));
  await popup.resumeStart();
  await popup.checkCore(false);
  await settle();
  assert.equal(popup.startFlow.state, "waiting");
  // Offline shows no banner; the button's state is still kept right for the moment it shows.
  assert.equal(popup.el("update-now").disabled, true);
  await popup.updateServerFromPopup();
  assert.equal(bg.types().includes("updateServer"), false, "no update while a start is under way");
});

test("the result line shows the server's check, or its failure", async () => {
  const state = { health: healthOf("0.9.0", true) };
  const { popup } = await open(state);
  assert.equal(popup.el("update-result").textContent, "Newest release: 0.9.0, the server checked 3 min ago");
  assert.equal(popup.el("update-result").className, "hint");
  state.error = "could not reach GitHub";
  state.health = healthOf("0.9.0", false); // a changed answer: the popup asks again
  await popup.checkCore(false);
  await settle();
  assert.equal(popup.el("update-result").textContent, "The server's update check failed: could not reach GitHub (last seen: 0.9.0)");
  assert.equal(popup.el("update-result").className, "hint warn");
});

// The move to JuraCore: a banner on Linux while the old server answers, none elsewhere, none with
// JuraCore; and with nothing answering, the line names the server this system runs.
test("on Linux the old server answering puts up the move to JuraCore, with a link to the steps", async () => {
  const { popup, bg } = await open({ health: healthOf("0.27.2", true), nag: true, latest: null });
  assert.equal(popup.el("server-status").textContent, "Server online");
  assert.equal(popup.el("juracore-banner").hidden, false);
  popup.legacyInit();
  popup.el("juracore-how").dispatch("click");
  await settle();
  assert.ok(bg.types().includes("openMigration"));
  for (const state of [{ health: healthOf("0.27.2", true), nag: false, latest: null }, { health: offline, coreSupported: true }]) {
    const other = await open(state);
    assert.equal(other.popup.el("juracore-banner").hidden, true, JSON.stringify(state));
  }
  const juracore = loadPopup((msg) => (msg.type === "coreStatus" ? online : { ok: false }));
  await juracore.checkCore(true);
  assert.equal(juracore.el("juracore-banner").hidden, true);
  assert.equal(juracore.el("server-status").textContent, "JuraCore online");
});

test("nothing answering: JuraCore on supported systems, otherwise the old server", async () => {
  const linux = await open({ health: offline, coreSupported: true });
  assert.equal(linux.popup.el("server-status").textContent, "JuraCore offline");
  assert.equal(linux.popup.el("server-detail").textContent, linux.popup.OFFLINE_HINT);
  assert.equal(linux.popup.el("start-server").textContent, "Start JuraCore");
  assert.equal(linux.popup.el("update-banner").hidden, true, "no old server's banner on Linux");
  const unsupported = await open({ health: offline, coreSupported: false });
  assert.equal(unsupported.popup.el("server-status").textContent, "Server offline");
  assert.equal(unsupported.popup.el("server-detail").textContent, "Start the Shisu-ko server");
  assert.equal(unsupported.popup.el("start-server").textContent, "Start server");
});

test("the Mining hint names the old server while it answers, JuraCore otherwise", async () => {
  const { popup } = await open({ health: healthOf("0.27.2", true), latest: null });
  assert.equal(popup.el("mining-server").textContent, "The Shisu-ko server");
  assert.equal(popup.el("template-field").hidden, true, "no card template on the old server");
  const juracore = loadPopup((msg) => (msg.type === "coreStatus" ? online : { ok: false }));
  await juracore.checkCore(true);
  assert.equal(juracore.el("mining-server").textContent, "JuraCore");
  assert.equal(juracore.el("template-field").hidden, false);
  assert.equal(juracore.el("mining-context-field").hidden, true);
  assert.equal(popup.el("mining-context-field").hidden, false);
});

// ------------------------------------------------------------------ someone else's server

// A popup whose background answers /health with `health` and launcherStatus with `launcher`,
// recording every message type.
function launcherPopup(health, launcher, runtimeURL) {
  const sent = [];
  const popup = loadPopup((msg) => {
    sent.push(msg.type);
    if (msg.type === "launcherStatus") return typeof launcher === "function" ? launcher() : launcher;
    if (msg.type === "startServerStatus") return { starting: false };
    if (msg.type === "coreStatus") {
      const res = typeof health === "function" ? health() : health;
      return res.ok ? { reachable: true, backend: "legacy", health: res.data } : { reachable: false, backend: "none", coreSupported: false };
    }
    return offline;
  }, runtimeURL);
  return { popup, sent, asked: () => sent.filter((type) => type === "launcherStatus").length };
}
const oldServer = { ok: true, data: { version: "0.2.1", model: "large-v3", device: "cuda", compute_type: "float16", language: "ja" } };

// The old Docker container through WSL held 127.0.0.1:8790 with the viewer's server off: the
// popup said "Server online", hid the Start button, and a browser restart was the only way out.
test("a server run.cmd did not start is asked about once, and someone else's is named as such", async () => {
  const { popup, asked } = launcherPopup(oldServer, { ok: true, running: true, starting: false, other: true });
  await popup.checkCore(false);
  await settle();
  assert.equal(asked(), 1);
  assert.equal(popup.el("server-status").textContent, "Other server");
  assert.equal(popup.el("server-status").className, "badge bad");
  assert.equal(popup.el("server-detail").textContent, popup.otherServerText(oldServer.data));
  assert.match(popup.el("server-detail").textContent, /^Shisu-ko 0\.2\.1 answers here, not this computer's own: an old copy or the Docker container/);
  assert.equal(popup.el("start-server").hidden, true, "starting this computer's server would only find the port taken");
  await popup.checkCore(false);
  await settle();
  assert.equal(asked(), 1, "once per server seen");
  assert.equal(popup.el("server-status").textContent, "Other server");
});

test("once someone else's server is gone, the popup is offline with the button, and asks again about the next one", async () => {
  let health = oldServer;
  let other = true;
  const { popup, asked } = launcherPopup(() => health, () => ({ ok: true, running: !!health.ok, other }));
  await popup.checkCore(false);
  await settle();
  assert.equal(popup.el("server-status").textContent, "Other server");
  health = offline;
  await popup.checkCore(false);
  await settle();
  assert.equal(popup.el("server-status").textContent, "Server offline");
  assert.equal(popup.el("start-server").hidden, false);
  // This computer's own server, started by hand (no launcher flag): the launcher holds it for its own.
  health = { ok: true, data: { version: "0.29.0", launcher: false, model: "large-v3", device: "cuda", compute_type: "float16" } };
  other = false;
  await popup.checkCore(false);
  await settle();
  assert.equal(asked(), 2);
  assert.equal(popup.el("server-status").textContent, "Server online");
});

test("someone else's server replaced by this computer's own, with no gap between, is online at the very next answer", async () => {
  let health = oldServer;
  const { popup, asked } = launcherPopup(() => health, { ok: true, running: true, other: true });
  await popup.checkCore(false);
  await settle();
  assert.equal(popup.el("server-status").textContent, "Other server");
  health = { ok: true, data: { version: "0.29.0", launcher: true, model: "large-v3", device: "cuda", compute_type: "float16" } };
  await popup.checkCore(false); // no settle: the paint of this very answer
  assert.equal(popup.el("server-status").textContent, "Server online");
  assert.equal(asked(), 1, "a server run.cmd started is not asked about");
});

test("a server run.cmd started is not asked about, and no verdict leaves the line as it was", async () => {
  const ours = { ok: true, data: { version: "0.29.0", launcher: true, model: "large-v3", device: "cuda", compute_type: "float16" } };
  const own = launcherPopup(ours, () => assert.fail("a server run.cmd started is the launcher's own"));
  await own.popup.checkCore(false);
  await settle();
  assert.equal(own.asked(), 0);
  assert.equal(own.popup.el("server-status").textContent, "Server online");
  // No permission, no host, an old host: no verdict, and the line says online as before.
  for (const answer of [{ ok: false, error: "permission missing" }, { ok: true, running: true }, null]) {
    const unknown = launcherPopup(oldServer, answer);
    await unknown.popup.checkCore(false);
    await settle();
    assert.equal(unknown.asked(), 1);
    assert.equal(unknown.popup.el("server-status").textContent, "Server online", JSON.stringify(answer));
  }
});

test("no question where the button is not, or with a server URL that is not the launcher's", async () => {
  for (const url of ["chrome-extension://test/", "safari-web-extension://test/"]) {
    const unpacked = launcherPopup(oldServer, () => assert.fail("no launcher here"), url);
    await unpacked.popup.checkCore(false);
    await settle();
    assert.equal(unpacked.asked(), 0, url);
  }
  for (const [value, asks] of [["http://127.0.0.1:8791", 0], ["http://192.168.1.5:8790", 0], ["http://localhost:8790/", 1], ["HTTP://127.0.0.1:8790", 1]]) {
    const { popup, asked } = launcherPopup(oldServer, { ok: true, running: true, other: false });
    popup.el("serverUrl").value = value;
    await popup.checkCore(false);
    await settle();
    assert.equal(asked(), asks, value);
  }
});

// ------------------------------------------------------------------ Start server options

test("the Start server options' hint says what the button passes, or the word it refuses", () => {
  const popup = loadPopup(() => offline);
  const field = popup.el("startOptions");
  const hint = popup.el("start-options-hint");
  popup.renderStartOptionsHint();
  assert.equal(hint.textContent, popup.START_OPTIONS_NONE);
  field.value = "--lyrics OFF  --beam-size=1";
  popup.renderStartOptionsHint();
  assert.equal(hint.textContent, "The Start server button passes --lyrics off --beam-size 1 to the next server it starts; one already running keeps its own");
  assert.equal(hint.className, "hint");
  field.value = "--host 0.0.0.0";
  popup.renderStartOptionsHint();
  assert.equal(hint.textContent, "--host is not an option the Start button passes");
  assert.equal(hint.className, "hint error");
});

test("a click with options off the list is refused before the browser asks for anything", async () => {
  const sent = [];
  const popup = loadPopup((msg) => {
    sent.push(msg.type);
    if (msg.type === "coreStatus") return { backend: "none", coreSupported: false, reachable: false };
    return msg.type === "startServer" ? assert.fail("nothing is started") : offline;
  });
  await popup.checkCore(true);
  popup.el("startOptions").value = "--port 8791";
  await popup.startServerFromPopup();
  assert.deepEqual(popup.permissionRequests, []);
  assert.deepEqual(sent.filter((type) => type === "startServer"), []);
  assert.equal(popup.startFlow.state, "failed");
  assert.equal(popup.el("server-detail").textContent,
    "Start server options: --port is not an option the Start button passes. Fix them under Start server options, or empty the field");
  assert.equal(popup.el("start-server").disabled, false);
});

test("a click right after an options edit saves the edit before it asks the background to start", async () => {
  const sent = [];
  const saves = [];
  const popup = loadPopup((msg) => {
    sent.push(msg.type);
    if (msg.type === "saveSettings") saves.push(JSON.parse(JSON.stringify(msg.settings)));
    if (msg.type === "startServer") return { ok: true, started: true, already: false, log: null, deadline: Date.now() + 90000 };
    return offline;
  });
  const field = popup.el("startOptions");
  field.value = "--lyrics off";
  popup.onChange({ target: field }); // the change event the click fired: the field gave the focus to the button
  await popup.startServerFromPopup();
  assert.deepEqual(saves, [{ startOptions: "--lyrics off" }]);
  assert.ok(sent.indexOf("saveSettings") < sent.indexOf("startServer"), sent.join(", "));
  assert.deepEqual(popup.permissionRequests, [{ permissions: ["nativeMessaging"] }]);
  assert.equal(popup.startFlow.state, "waiting");
});

test("the Start server options are there only where the button is", async () => {
  for (const [url, hidden] of [["moz-extension://test/", false], [CHROME_STORE_URL, false], ["chrome-extension://test/", true]]) {
    const popup = loadPopup((msg) => {
      if (msg.type === "getSettings") return { ...DEFAULTS, startOptions: "--no-update" };
      if (msg.type === "startServerStatus") return { starting: false };
      return offline;
    }, url);
    await popup.init();
    assert.equal(popup.el("start-options-section").hidden, hidden, url);
    assert.equal(popup.el("startOptions").value, "--no-update");
    assert.match(popup.el("start-options-hint").textContent, /passes --no-update/);
    // The (?) list is in the same section: built, and closed until the (?) is clicked.
    assert.equal(popup.el("start-options-table").options.length, 2 * Object.keys(popup.SHISUKO_START_OPTIONS).length, url);
    assert.equal(popup.el("start-options-list").classList.contains("hidden"), true, url);
  }
  // The field, the (?) and its list sit in the section init() hides where there is no button:
  // nothing else hides the (?), and the fake document above holds no nesting to show it.
  const at = HTML.indexOf('<details id="start-options-section">');
  const section = HTML.slice(at, HTML.indexOf("</details>", at));
  for (const id of ["startOptions", "start-options-help", "start-options-hint", "start-options-list", "start-options-table"]) {
    assert.ok(at > 0 && section.includes(`id="${id}"`), `${id} is in the Start server options section`);
    assert.equal(HTML.split(`id="${id}"`).length, 2, `${id} appears once`);
  }
});

// An element's text as a real DOM's textContent gives it, and as a copy, a braille display or a
// screen reader's line reads it: its children's text joined, with nothing for a margin between.
// The fake holds an element's children in `options` and its own text in textContent.
const textOf = (node) => (node.options.length ? node.options.map(textOf).join("") : node.textContent);

// The rows of the (?) list as text: [option, what follows it or "", what it does] per option.
// What follows an option is its span's text after the space that parts the two; what it does is
// its dd's text, whether the dd holds it alone or in spans (a line with Japanese in it).
function listRows(popup) {
  const children = popup.el("start-options-table").options;
  const rows = [];
  for (let i = 0; i < children.length; i += 2) {
    const [term, what] = [children[i], children[i + 1]];
    assert.equal(term.tagName, "DT");
    assert.equal(what.tagName, "DD");
    const [code, values] = term.options;
    assert.equal(code.tagName, "CODE");
    if (values) assert.equal(values.className, "soft");
    rows.push([code.textContent, values ? values.textContent.replace(/^ /, "") : "", textOf(what)]);
  }
  return rows;
}

test("the (?) beside the field opens and closes the list of every option the button takes", async () => {
  const popup = loadPopup((msg) => {
    if (msg.type === "getSettings") return { ...DEFAULTS };
    if (msg.type === "startServerStatus") return { starting: false };
    return offline;
  });
  await popup.init();
  const button = popup.el("start-options-help");
  const list = popup.el("start-options-list");
  assert.equal(button.tagName, "BUTTON");
  assert.equal(button.type, "button");
  assert.equal(button.getAttribute("aria-controls"), "start-options-list");
  assert.equal(button.getAttribute("aria-expanded"), "false");
  // The class the markup gives the list is what hides it (.hidden in popup.css): the click takes
  // that off. The list's `hidden` property would not: the class would keep it display: none.
  assert.equal(list.classList.contains("hidden"), true);
  button.dispatch("click");
  assert.equal(button.getAttribute("aria-expanded"), "true");
  assert.equal(list.classList.contains("hidden"), false);
  // Every option of the table, in its order, and nothing else; each with its help line.
  const rows = listRows(popup);
  assert.deepEqual(rows.map(([name]) => name), Object.keys(popup.SHISUKO_START_OPTIONS));
  for (const [name, values, what] of rows) {
    assert.equal(values, popup.startOptionValues(popup.SHISUKO_START_OPTIONS[name]), name);
    assert.equal(what, popup.SHISUKO_START_OPTION_HELP[name], name);
    assert.ok(what.length > 0, name);
  }
  assert.ok(rows.some(([name]) => name === "--lookahead"));
  assert.ok(rows.some(([name]) => name === "--language-patience"));
  assert.ok(rows.some(([name]) => name === "--model-idle-minutes"));
  button.dispatch("click");
  assert.equal(button.getAttribute("aria-expanded"), "false");
  assert.equal(list.classList.contains("hidden"), true);
});

test("the (?) list says what follows each option: one of its words, a range, or nothing", () => {
  const popup = loadPopup(() => offline);
  assert.equal(popup.startOptionValues(["auto", "cuda", "mlx", "cpu"]), "auto | cuda | mlx | cpu");
  assert.equal(popup.startOptionValues({ min: 1, max: 16, int: true }), "1–16");
  assert.equal(popup.startOptionValues({ min: 0, max: 86400 }), "0–86400");
  assert.equal(popup.startOptionValues(null), "");
  popup.renderStartOptionsList();
  const rows = new Map(listRows(popup).map(([name, values, what]) => [name, { values, what }]));
  assert.equal(rows.get("--device").values, "auto | cuda | mlx | cpu");
  assert.equal(rows.get("--lookahead").values, "0–86400");
  assert.equal(rows.get("--model-idle-minutes").values, "0–10080");
  assert.equal(rows.get("--language-patience").values, "0–3600");
  assert.equal(rows.get("--no-update").values, "");
  // A flag gets its name alone: no empty span beside it.
  const flag = popup.el("start-options-table").options.find((child) => child.tagName === "DT" && child.options[0].textContent === "--no-update");
  assert.equal(flag.options.length, 1);
});

test("the (?) list parts each option from what follows it with a space in the text", () => {
  // A margin alone parted them on the screen only: the row's text, what a copy, a braille display
  // and a screen reader get, read "--deviceauto | cuda | mlx | cpu" and "--mine-pictureon | off".
  const popup = loadPopup(() => offline);
  popup.renderStartOptionsList();
  const terms = popup.el("start-options-table").options.filter((child) => child.tagName === "DT");
  const texts = new Map(terms.map((term) => [term.options[0].textContent, textOf(term)]));
  assert.deepEqual([...texts.keys()], Object.keys(popup.SHISUKO_START_OPTIONS));
  for (const [name, text] of texts) {
    const values = popup.startOptionValues(popup.SHISUKO_START_OPTIONS[name]);
    assert.equal(text, values ? `${name} ${values}` : name, name);
  }
  assert.equal(texts.get("--device"), "--device auto | cuda | mlx | cpu");
  assert.equal(texts.get("--mine-picture"), "--mine-picture on | off");
  assert.equal(texts.get("--no-update"), "--no-update");
});

// A dd's parts as [tag, lang, text]: "" for a part without a lang.
const helpParts = (dd) => dd.options.map((part) => [part.tagName, part.lang || "", part.textContent]);

test("a help line's Japanese goes in spans of its own marked lang=\"ja\", the rest in spans beside them", () => {
  const popup = loadPopup(() => offline);
  const line = "where a sentence ending (よね, です, か) meets a pause";
  const dd = popup.document.createElement("dd");
  popup.setHelpLine(dd, line);
  assert.deepEqual(helpParts(dd), [
    ["SPAN", "", "where a sentence ending ("],
    ["SPAN", "ja", "よね"],
    ["SPAN", "", ", "],
    ["SPAN", "ja", "です"],
    ["SPAN", "", ", "],
    ["SPAN", "ja", "か"],
    ["SPAN", "", ") meets a pause"],
  ]);
  assert.equal(textOf(dd), line);
  // Japanese at either end leaves no empty span, and the long mark stays with its word.
  const ends = popup.document.createElement("dd");
  popup.setHelpLine(ends, "カタカナー or 漢字");
  assert.deepEqual(helpParts(ends), [["SPAN", "ja", "カタカナー"], ["SPAN", "", " or "], ["SPAN", "ja", "漢字"]]);
  // A line with no Japanese is the dd's text alone, as it was.
  const plain = popup.document.createElement("dd");
  popup.setHelpLine(plain, "How much the server logs");
  assert.deepEqual(plain.options, []);
  assert.equal(plain.textContent, "How much the server logs");
});

test("the (?) list marks the Japanese in its help lines as Japanese, and nothing else", () => {
  // The popup is English without saying so, and a screen reader reads a run of Japanese nothing
  // marks (the endings the --sentence-ends line names) with its English voice, which drops or
  // misreads it.
  const popup = loadPopup(() => offline);
  popup.renderStartOptionsList();
  const names = Object.keys(popup.SHISUKO_START_OPTIONS);
  const lines = popup.el("start-options-table").options.filter((child) => child.tagName === "DD");
  assert.equal(lines.length, names.length);
  const KANA_OR_KANJI = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u;
  lines.forEach((dd, i) => {
    const name = names[i];
    const help = popup.SHISUKO_START_OPTION_HELP[name];
    assert.equal(textOf(dd), help, name);
    assert.notEqual(dd.lang, "ja", name);
    // Every Japanese run of the line in a span of its own, and no Japanese anywhere else. A dd
    // that holds its text alone is one part without a lang.
    const parts = dd.options.length ? helpParts(dd) : [["", "", dd.textContent]];
    const japanese = help.match(/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}ー]+/gu) || [];
    assert.deepEqual(parts.filter(([, lang]) => lang === "ja").map(([, , text]) => text), japanese, name);
    for (const [tag, lang, text] of parts) {
      if (dd.options.length) assert.equal(tag, "SPAN", name);
      if (lang !== "ja") assert.doesNotMatch(text, KANA_OR_KANJI, name);
    }
  });
});

test("the (?) list is closed by .hidden: none of its own rules sets a display", () => {
  // .hidden is a single class: a display on any rule whose subject is the list ties it (.optlist,
  // later in the file) or beats it (#start-options-list, .drawer .optlist, div.optlist). The
  // subject is a selector's last compound; .optlist dl and its like style what the list holds.
  const list = /\.optlist(?![\w-])|#start-options-list(?![\w-])/;
  for (const block of CSS.split("}")) {
    const brace = block.lastIndexOf("{");
    if (brace < 0) continue;
    const subjects = block.slice(0, brace).split(",").map((s) => s.trim().split(/[\s>+~]+/).pop());
    if (subjects.some((s) => list.test(s))) assert.doesNotMatch(block.slice(brace + 1), /\bdisplay\s*:/, block.slice(0, brace).trim());
  }
  assert.match(HTML, /<div id="start-options-list" class="optlist hidden">/);
  // The label names its field and holds no control: the (?) shares the field's row, outside it.
  assert.match(HTML, /<label class="lead" for="startOptions">[^<]*<span class="soft">[^<]*<\/span><\/label>/);
});
