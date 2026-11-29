import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const dist = join(root, "dist");
const version = JSON.parse(readFileSync(join(root, "addon/manifest.json"))).version;
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function assertZipIntegrity(path) {
  const zip = readFileSync(path);
  const end = zip.lastIndexOf(Buffer.from("PK\x05\x06"));
  assert.ok(end >= 0, `${path} has an end record`);
  const count = zip.readUInt16LE(end + 10);
  let cursor = zip.readUInt32LE(end + 16);
  for (let i = 0; i < count; i++) {
    assert.equal(zip.readUInt32LE(cursor), 0x02014b50);
    const size = zip.readUInt32LE(cursor + 24);
    const nameLength = zip.readUInt16LE(cursor + 28);
    const extraLength = zip.readUInt16LE(cursor + 30);
    const name = zip.subarray(cursor + 46, cursor + 46 + nameLength).toString();
    const local = zip.readUInt32LE(cursor + 42);
    const localNameLength = zip.readUInt16LE(local + 26);
    const localExtraLength = zip.readUInt16LE(local + 28);
    const data = zip.subarray(local + 30 + localNameLength + localExtraLength, local + 30 + localNameLength + localExtraLength + size);
    assert.equal(crc32(data), zip.readUInt32LE(cursor + 16), `${path}:${name}`);
    assert.ok(!name.startsWith(".") && !name.includes("/tests/"));
    cursor += 46 + nameLength + extraLength + zip.readUInt16LE(cursor + 32);
  }
}

test("build emits Firefox and Chrome packages from the same version", () => {
  return import("../build.mjs").then(() => {
  const firefox = JSON.parse(readFileSync(join(dist, "firefox/manifest.json")));
  const chrome = JSON.parse(readFileSync(join(dist, "chrome/manifest.json")));
  assert.equal(firefox.version, chrome.version);
  assert.ok(firefox.browser_specific_settings.gecko);
  assert.deepEqual(firefox.background.scripts, ["browser-api.js", "settings.js", "start-options.js", "legacy-server.js", "background.js"]);
  assert.equal(chrome.background.service_worker, "service-worker.js");
  assert.equal(chrome.minimum_chrome_version, "120");
  assert.equal(chrome.browser_specific_settings, undefined);
  // Firefox states its pages' policy to drop upgrade-insecure-requests; Chrome keeps its default.
  assert.equal(firefox.content_security_policy.extension_pages, "script-src 'self'");
  assert.equal(chrome.content_security_policy, undefined);
  // Chrome refuses more than four suggested shortcuts; Firefox takes every one the source names.
  const keyed = (manifest) => Object.entries(manifest.commands).filter(([, cmd]) => cmd.suggested_key).map(([name]) => name);
  assert.deepEqual(Object.keys(chrome.commands), Object.keys(firefox.commands), "every command is there");
  assert.deepEqual(keyed(firefox), Object.keys(firefox.commands));
  assert.deepEqual(keyed(chrome), Object.keys(firefox.commands).slice(0, 4));
  assert.ok(Object.keys(firefox.commands).length > 4, "the limit is exercised");
  for (const name of keyed(chrome)) assert.deepEqual(chrome.commands[name], firefox.commands[name]);
  // The extension and the old server it still serves are released together (bridge: goes with server/).
  const server = readFileSync(join(root, "server/server.py"), "utf8");
  assert.equal(server.match(/^VERSION = "([^"]+)"/m)?.[1], firefox.version);
  assert.equal(chrome.icons["128"], "icons/icon-128.png");
  for (const path of ["background.js", "start-options.js", "legacy-server.js", "legacy-popup.js", "browser-api.js", "content.js", "words.js", "settings.js", "popup.html", "icons/icon.svg"]) {
    assert.deepEqual(readFileSync(join(dist, "firefox", path)), readFileSync(join(dist, "chrome", path)), path);
  }
  assert.equal(readFileSync(join(dist, "chrome/service-worker.js"), "utf8"), "importScripts(\"browser-api.js\", \"settings.js\", \"start-options.js\", \"legacy-server.js\", \"background.js\");\n");
  });
});

// The release's Chrome zip goes to the Chrome Web Store as it is, so the manifest the build writes
// must pass the checks the store makes at upload. The store keeps the item's own key and ID and
// needs none from the package: it refuses a "key" on a new item and one that is not the item's own
// on an update, so the package carries none. It has no use for an "update_url" either (a store item
// updates from the store). It takes a name of at most 75 characters and a description of at most
// 132 (ours is 131, one short of the limit; anything past 132 would be refused at upload). The
// version is one to four dot-separated integers of at most 65535, none with a leading zero. Chrome
// draws no SVG icon, so every icon the build names must be a PNG file that is in the package, not a
// missing file or another format under a .png name.
test("the Chrome package is one the Chrome Web Store takes at upload", async () => {
  await import("../build.mjs");
  const chrome = JSON.parse(readFileSync(join(dist, "chrome/manifest.json")));
  assert.equal(chrome.key, undefined);
  assert.equal(chrome.update_url, undefined);
  assert.ok(chrome.name.length <= 75, `the name is ${chrome.name.length} characters`);
  assert.ok(chrome.description.length <= 132, `the description is ${chrome.description.length} characters`);
  assert.match(chrome.version, /^(0|[1-9]\d{0,4})(\.(0|[1-9]\d{0,4})){0,3}$/);
  for (const part of chrome.version.split(".")) assert.ok(Number(part) <= 65535, `version part ${part}`);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const icons = [...Object.values(chrome.icons), ...Object.values(chrome.action?.default_icon ?? {})];
  for (const path of icons) {
    assert.match(path, /\.png$/);
    assert.ok(existsSync(join(dist, "chrome", path)), `${path} is in the package`);
    assert.deepEqual(readFileSync(join(dist, "chrome", path)).subarray(0, png.length), png, `${path} is a PNG`);
  }
});

// The permissions are pinned to the set the Chrome Web Store has published, 0.19.1's. Any change
// in either direction, a permission added or one removed, sends a release to the store's manual
// review ("alarms" held 0.21.0 there), so this list must equal the published one and must not
// change either way without the owner's decision. Each permission kept needs a real use, since
// reviewers flag unused ones: `downloads` is the no-Anki fallback (saveMine() in background.js),
// `notifications` the notice that JuraCore waits for the viewer to allow Shisu-ko, and, while the
// old server answers, its update notification and the one notice that Shisu-ko moved to
// JuraCore. Never a side effect of a feature. The loopback hosts carry no port, so they match JuraCore's 8780 (and any
// port the viewer gives it) as they matched the old server's 8790.
const ALLOWED_PERMISSIONS = Object.freeze({
  permissions: ["storage", "downloads", "tabs", "notifications"],
  optional_permissions: ["nativeMessaging"],
  host_permissions: ["*://www.youtube.com/*", "*://m.youtube.com/*", "*://youtube.com/*", "http://127.0.0.1/*", "http://localhost/*"],
  optional_host_permissions: undefined,
});
const YOUTUBE = ["*://www.youtube.com/*", "*://m.youtube.com/*", "*://youtube.com/*"];

test("both built manifests ask for exactly the allowlisted permissions", async () => {
  await import("../build.mjs");
  for (const browser of ["firefox", "chrome"]) {
    const manifest = JSON.parse(readFileSync(join(dist, browser, "manifest.json")));
    for (const [key, allowed] of Object.entries(ALLOWED_PERMISSIONS)) {
      assert.deepEqual(manifest[key], allowed, `${browser} ${key}: edit ALLOWED_PERMISSIONS only on purpose`);
    }
    // A content script's matches grant host access as well.
    for (const script of manifest.content_scripts) assert.deepEqual(script.matches, YOUTUBE, browser);
  }
});

test("built trees contain no development tests", () => {
  for (const browser of ["firefox", "chrome"]) {
    assert.equal(existsSync(join(dist, browser, "tests")), false);
    assert.equal(existsSync(join(dist, browser, "package.json")), false);
    assert.ok(existsSync(join(dist, browser, "manifest.json")));
  }
  assertZipIntegrity(join(dist, `shisu-ko-${version}-firefox.zip`));
  assertZipIntegrity(join(dist, `shisu-ko-${version}-chrome.zip`));
});
