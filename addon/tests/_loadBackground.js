"use strict";

// addon/background.js is a plain extension script (no exports): it expects a global `browser`
// WebExtension API and DOM globals like fetch/btoa. To unit-test its pure/mockable logic without
// Firefox, we run the file's source in a `vm` sandbox with those globals stubbed out. Top-level
// `function` declarations in script (non-module) code become properties of the global object even
// in strict mode, so the sandbox object ends up exposing normalizeBase, bytesToBase64, mineCue, etc.

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SETTINGS_PATH = path.join(__dirname, "..", "settings.js");
const START_OPTIONS_PATH = path.join(__dirname, "..", "start-options.js");
const SOURCE_PATH = path.join(__dirname, "..", "background.js");
// Bridge to the old Shisu-ko server: loaded before background.js, as the manifest does.
const LEGACY_PATH = path.join(__dirname, "..", "legacy-server.js");

function makeMemoryStorage(initial) {
  let store = { ...(initial || {}) };
  return {
    async get(key) {
      if (key === undefined) return { ...store };
      return Object.prototype.hasOwnProperty.call(store, key) ? { [key]: store[key] } : {};
    },
    async set(patch) {
      store = { ...store, ...patch };
    },
    async remove(key) {
      store = { ...store };
      for (const name of [].concat(key)) delete store[name];
    },
    _dump() {
      return store;
    },
  };
}

// Minimal btoa: background.js only feeds it byte-string data built from Uint8Array.
function btoa(binary) {
  return Buffer.from(binary, "binary").toString("base64");
}

// background.js caches the settings and drops the cache when storage.onChanged reports a write, so
// the sandbox has to deliver that event the way Firefox does: after every storage.local.set.
function notifyingStorage(storage, listeners) {
  return {
    get: (key) => storage.get(key),
    // A test's own storage may have no remove(): nothing to remove there.
    remove: async (key) => (typeof storage.remove === "function" ? storage.remove(key) : undefined),
    async set(patch) {
      const before = await storage.get(undefined);
      await storage.set(patch);
      const changes = {};
      for (const key of Object.keys(patch)) changes[key] = { oldValue: before[key], newValue: patch[key] };
      for (const fn of listeners.onChanged.slice()) fn(changes, "local");
    },
  };
}

function loadBackground(overrides = {}) {
  const source = fs.readFileSync(SOURCE_PATH, "utf8");
  const storage = overrides.storage || makeMemoryStorage();
  // storage.session outlives an event page but not the browser; a test hands the same store to a
  // second loadBackground to play a restarted page, or null for a browser without the area.
  const session = overrides.session === null ? undefined : overrides.session || makeMemoryStorage();
  const listeners = { onMessage: [], onCommand: [], onChanged: [], onTabRemoved: [], onStartup: [], onInstalled: [], onNotificationClicked: [],
    onTabActivated: [], onWindowFocusChanged: [] };
  // What the access nudges did: the badge calls and the notifications, in order. A test passes
  // null for `action` or `notifications` to play a browser (or a service worker) without the API.
  const badge = [];
  const notifications = [];
  // The no-Anki fallback's saves: {url, filename, ...}, with the object URLs made and revoked.
  const downloads = [];
  const opened = []; // the pages tabs.create opened (the nag's link)
  const objectUrls = { made: [], revoked: [] };
  const action = overrides.action === null ? undefined : {
    setBadgeText: async (details) => badge.push(["text", details.text]),
    setBadgeBackgroundColor: async (details) => badge.push(["color", details.color]),
  };

  const notificationsApi = overrides.notifications === null ? undefined : {
    create: async (id, options) => {
      notifications.push({ id, ...options });
      return id;
    },
    clear: async (id) => {
      notifications.push({ id, cleared: true });
      return true;
    },
    onClicked: { addListener: (fn) => listeners.onNotificationClicked.push(fn) },
  };
  const downloadsApi = {
    download: overrides.download || (async (options) => {
      downloads.push(options);
      return downloads.length;
    }),
  };
  // Firefox's event page has URL.createObjectURL; Chrome's service worker has none, which a test
  // plays with `objectUrl: false`.
  const urlApi = overrides.objectUrl === false ? undefined : {
    createObjectURL: (blob) => {
      const url = `blob:test/${objectUrls.made.length}`;
      objectUrls.made.push({ url, blob });
      return url;
    },
    revokeObjectURL: (url) => objectUrls.revoked.push(url),
  };

  const sandbox = {
    console,
    // Unref'd: a timer the code under test leaves behind (an object URL's revoke, two minutes on)
    // must not hold the test process open.
    setTimeout: overrides.setTimeout || ((fn, ms) => {
      const timer = setTimeout(fn, ms);
      timer.unref();
      return timer;
    }),
    clearTimeout,
    AbortController,
    Blob,
    atob,
    btoa,
    URL: urlApi,
    URLSearchParams,
    // The server proof's SHA-256 and HMAC, and its nonce (proveServer()).
    crypto: require("node:crypto").webcrypto,
    TextEncoder,
    fetch: overrides.fetch || (async () => {
      throw new Error("fetch() was not mocked for this test");
    }),
    // JuraCore's event stream; absent unless a test supplies one, as in a browser without it.
    ...(overrides.WebSocket ? { WebSocket: overrides.WebSocket } : {}),
    browser: {
      storage: {
        local: notifyingStorage(storage, listeners),
        session,
        onChanged: { addListener: (fn) => listeners.onChanged.push(fn) },
      },
      runtime: {
        id: overrides.runtimeId || "shisu-ko@multysquid.github.io",
        getURL: (path = "") => (overrides.runtimeURL || "moz-extension://test/") + path,
        onMessage: { addListener: (fn) => listeners.onMessage.push(fn) },
        onStartup: { addListener: (fn) => listeners.onStartup.push(fn) },
        onInstalled: { addListener: (fn) => listeners.onInstalled.push(fn) },
        // Absent unless a test supplies one: that is what Firefox shows a background page whose
        // nativeMessaging permission was never granted.
        sendNativeMessage: overrides.sendNativeMessage,
        // What reaches the extension's pages (the popup); absent unless a test supplies it.
        ...(overrides.runtimeSendMessage ? { sendMessage: overrides.runtimeSendMessage } : {}),
        // The system, for the bridge's nag and offline line; absent unless a test names one.
        ...(overrides.os ? { getPlatformInfo: async () => ({ os: overrides.os, arch: overrides.arch }) } : {}),
        getManifest: () => ({ version: overrides.extensionVersion || "0.29.0" }),
      },
      // Absent unless a test names the grants: a browser that cannot say, read as not granted.
      ...(overrides.granted ? { permissions: { contains: async (p) => (p.permissions || []).every((x) => overrides.granted.includes(x)) } } : {}),
      commands: {
        onCommand: { addListener: (fn) => listeners.onCommand.push(fn) },
      },
      tabs: {
        // The election asks which tab a window is showing; a test supplies the answer.
        query: overrides.tabsQuery || (async () => []),
        create: async (details) => {
          opened.push(details.url);
          return { id: 99 };
        },
        sendMessage: overrides.tabsSendMessage || (async () => {}),
        onRemoved: { addListener: (fn) => listeners.onTabRemoved.push(fn) },
        onActivated: { addListener: (fn) => listeners.onTabActivated.push(fn) },
      },
      windows: {
        WINDOW_ID_NONE: -1,
        onFocusChanged: { addListener: (fn) => listeners.onWindowFocusChanged.push(fn) },
      },
      action,
      notifications: notificationsApi,
      downloads: downloadsApi,
    },
  };
  sandbox.globalThis = sandbox;

  vm.createContext(sandbox);
  // settings.js defines SHISUKO_DEFAULT_SETTINGS in the shared global lexical scope, exactly as the
  // manifest loads it before background.js in Firefox.
  new vm.Script(fs.readFileSync(SETTINGS_PATH, "utf8"), { filename: SETTINGS_PATH }).runInContext(sandbox);
  new vm.Script(fs.readFileSync(START_OPTIONS_PATH, "utf8"), { filename: START_OPTIONS_PATH }).runInContext(sandbox);
  new vm.Script(fs.readFileSync(LEGACY_PATH, "utf8"), { filename: LEGACY_PATH }).runInContext(sandbox);
  new vm.Script(source, { filename: SOURCE_PATH }).runInContext(sandbox);
  // Top-level `const`/`let` (DEFAULT_SETTINGS, REQUEST_TIMEOUT_MS, START_WINDOW_MS) live in the global
  // *lexical* environment, not as globalThis properties, but that environment is shared across
  // scripts run against the same context — so a second script can still see them by name and
  // copy them onto globalThis for the test harness to read.
  new vm.Script(
    "globalThis.DEFAULT_SETTINGS = DEFAULT_SETTINGS; globalThis.REQUEST_TIMEOUT_MS = REQUEST_TIMEOUT_MS;" +
      " globalThis.NATIVE_TIMEOUT_MS = NATIVE_TIMEOUT_MS; globalThis.LAUNCHER_HINT = LAUNCHER_HINT;" +
      " globalThis.START_WINDOW_MS = START_WINDOW_MS; globalThis.deckState = () => deckState;" +
      " globalThis.HOLD_TIMEOUT_MS = HOLD_TIMEOUT_MS; globalThis.FOCUS_STALE_MS = FOCUS_STALE_MS;" +
      " globalThis.syncers = syncers; globalThis.activeTabs = activeTabs; globalThis.tabSessions = tabSessions;" +
      " globalThis.ACCESS_POLL_MS = ACCESS_POLL_MS; globalThis.DECK_POLL_MS = DECK_POLL_MS; globalThis.SCOPES = SCOPES;" +
      " globalThis.ACCESS_KEY = ACCESS_KEY; globalThis.MODEL_NAME_HINT = MODEL_NAME_HINT; globalThis.INFO_TTL_MS = INFO_TTL_MS;" +
      " globalThis.NATIVE_HOST = NATIVE_HOST; globalThis.UNVERIFIED_TEXT = UNVERIFIED_TEXT;" +
      // bridge: legacy-server.js's
      " globalThis.UPDATE_WINDOW_MS = UPDATE_WINDOW_MS; globalThis.BACKEND_TTL_MS = BACKEND_TTL_MS; globalThis.MIGRATION_URL = MIGRATION_URL;",
    { filename: SOURCE_PATH }
  ).runInContext(sandbox);

  // Firefox hands every listener the sender as the second argument; the tab id in it is what
  // the sync election goes by.
  function dispatch(msg, tabId) {
    const sender = tabId === undefined ? {} : { tab: { id: tabId } };
    for (const fn of listeners.onMessage) {
      const result = fn(msg, sender);
      if (result !== undefined) return result;
    }
    return undefined;
  }

  function closeTab(tabId) {
    for (const fn of listeners.onTabRemoved.slice()) fn(tabId, {});
  }

  // The browser starting (or the extension installed): every listener runs, and the promise
  // settles when each has done its work, which the listeners return.
  function startup(installed) {
    const fns = installed ? listeners.onInstalled : listeners.onStartup;
    return Promise.all(fns.slice().map((fn) => fn(installed ? { reason: "update" } : undefined)));
  }

  function clickNotification(id) {
    return Promise.all(listeners.onNotificationClicked.slice().map((fn) => fn(id)));
  }

  // The clock as background.js reads it (Date.now in the context, which is the sandbox's own
  // realm): a test moves it to play a restart that took longer than a poll interval.
  const setNow = new vm.Script("(at) => { Date.now = () => at; }", { filename: SOURCE_PATH }).runInContext(sandbox);

  // Switching tabs inside a window, and moving focus between windows: the two events the
  // election listens to. Firefox fires only the first when the tab selection changes.
  function activateTab(tabId, windowId) {
    for (const fn of listeners.onTabActivated.slice()) fn({ tabId, windowId });
  }

  function focusWindow(windowId) {
    return Promise.all(listeners.onWindowFocusChanged.slice().map((fn) => fn(windowId)));
  }

  return { sandbox, storage, session, listeners, dispatch, closeTab, badge, notifications, downloads, objectUrls, startup, clickNotification, setNow, opened,
    activateTab, focusWindow };
}

module.exports = { loadBackground, makeMemoryStorage };
