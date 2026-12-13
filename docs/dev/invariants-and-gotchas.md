# Invariants and gotchas in full

AGENTS.md states each rule in a line or two; this is the full text of each, with its reasons.

## Invariants (do not break these)

- Subtitles must stay ordinary DOM text (`textContent`), never canvas, never `<track>` cues,
  never shadow DOM. Yomitan and other popup dictionaries depend on it. The one markup allowed
  inside a cue's text is the word colours' inline `<span class="shisuko-word">` holding a text
  node, with `data-status` and `data-pitch` and nothing else (`renderText()` in `content.js`
  is the one writer, on the subtitle and in the transcript alike); no other element, attribute
  or wrapper goes into a line.
- Never use `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `eval` or `script.src` in the content
  script. youtube.com enforces Trusted Types; only `textContent`/`createElement` style DOM code works.
- Settings are untrusted input before they reach CSS: every style value goes through a sanitiser
  in `applyStyleSettings()` (`clampNumber`, `oneOf`, `hexColor`, `fontStack` with
  `FONT_FAMILY_RE`, which admits only letters, digits, spaces, dots, hyphens and underscores). A
  font family that fails the rule falls back to the preset; no quote, semicolon or `url(` reaches
  the stylesheet. `popup.js` keeps copies of `FONT_FAMILY_RE`, the preset stacks and
  `MODEL_NAME_RE`; `addon/tests/popup-copies.test.js` keeps them equal to the originals.
- Application code uses the `browser.*` promise API. Firefox provides it natively; the shared
  `browser-api.js` adapter supplies it on Chrome, where its internal bridge necessarily calls
  `chrome.*` callbacks. Application code must not call `chrome.*` directly.
- All overlay classes and flags use the `shisuko-` / `__shisuko` prefix.
- The subtitle has one element, `state.subWrap`, wherever it docks (`subDock`, `placeSubtitle()`).
  The player clips, so the outside docks (window-bottom, a side with room for two columns) move
  that element into `.shisuko-outside`, a fixed layer on `document.body`; moving it keeps its
  listeners and its text nodes. The layer carries the root's custom properties, so a new one goes
  on both (`applyStyleSettings()` runs for each) and a rule for the subtitle's look names both
  (`:is(.shisuko-root, .shisuko-outside)`). Fullscreen, a page with no video and `enabled` off
  bring the subtitle back inside the player, the setting unchanged. The geometry is pure
  (`dockLayout()`, `dockTargets()`, `nearestDock()`) and tested; a drag starts only on the grip,
  never on the text. Leaving a box outside the player for YouTube's page resumes a hover pause
  (`isPageElement()`); leaving it for anything else keeps the pause, as inside.
- Settings defaults live once in `addon/settings.js` (`SHISUKO_DEFAULT_SETTINGS`), loaded before
  `background.js`, `content.js` and `popup.js`. To add a setting, add it there and add the popup
  input with the same id; `addon/tests/settings.test.js` enforces both.
- The server listens on `127.0.0.1:8790`. Port 8765 belongs to AnkiConnect; never use it.
- The server never exposes anything beyond `/health`, `/sync`, `/clip`, `/sessions` and
  `POST /update`; it binds to localhost, validates `video_id` against `^[A-Za-z0-9_-]{6,20}$`,
  and answers browser requests only from the extension's own origin or from pages on loopback
  hosts (`origin_allowed()`), so arbitrary websites cannot drive downloads and transcription.
  `/update` is narrower (`update_origin_allowed()`: the extension's origin or no `Origin` header
  at all, never a page, since ending the server and making the launcher run git and pip is a
  capability only the popup has a use for) and answers 409 `{ok: false, error}` unless the
  server was started by `run.cmd` / `run.sh` (`SHISUKO_LAUNCHER=1`) without `--no-update` and
  without `SHISUKO_NO_UPDATE` (`App.update_blocker()`); otherwise it answers
  `{ok: true, restarting: true, version}` and the process exits with `EXIT_UPDATE` (4). The
  server never spawns `update.py` and never downloads a release itself; the launcher does.
- The model is in memory only while something needs it (`--model-idle-minutes`, default 1,
  `model_on_demand()`): `start_app()` builds the server's App without one, and `App.tend_model()`,
  asked by the transcriber after every `pick_work()`, loads it when a window waits or a watched
  video's audio is on its way, keeps it while a watched video, paused or not, has audio left ahead
  of its playhead (`video_unfinished()`: a pause must not free it only to load it again when the
  viewer plays on), and frees it after `idle_limit()` without a window otherwise (the idle minutes,
  never under two `--window`s). Until then every sync is answered from
  the cues the server has, cached or in memory. Only the transcriber thread loads, runs or frees a
  model, so no window ever runs on a model being freed. Every other App (`on_demand` False: the
  tools', the tests') keeps the model it was given, None included, so a test's App with no model
  never starts a load. `--model-idle-minutes 0` and the AMD engine load at the start and keep it:
  the engine's crash guard counts the starts that load a model (a start that loaded none would
  count as a crash), and on Windows no model may be freed there. On demand a switch loads the new
  model at once and it then waits out `idle_limit()` like any, a failed switch reloads nothing
  and never ends the server (the old model loads when a window needs it), a failed load
  waits `--retry-after` by name (`load_failed`: a failed switch to another name overwrites
  `model_error`), a fetch waiting between failed attempts is no audio on its way, and
  `old_record_sweep()` waits for a model instead of loading one. Measured on the owner's laptop, an
  idle model costs 4 GB of GPU memory and no power, and a load 3 to 7 s: `server-runtime.md`, "How
  the model loads on demand".
- Anki sync after mining is the server's job; no client calls AnkiConnect `sync`. The extension is
  a thin client of the server, and 0.20.0's sync in the extension needed the `alarms` permission
  (a timer dies with a stopped event page), which held 0.21.0 at the Chrome Web Store's review;
  the portal had a second copy of the same schedule. `AnkiWatcher` in `server.py` sees every new
  note, whoever made it, and syncs on one thread, so two syncs never overlap. Its query is
  `added:2`, not `added:1`: Anki's day boundary empties `added:1`, and a note made seconds before
  it would leave the query before the next look found it. Its first answer is the baseline, never
  synced for. `addon/tests/settings.test.js` holds that `addon/` names no `sync` action, no
  `alarms` and no `ankiAutoSync`; `portal/tests/test_juracore.py` that the portal names no
  AnkiConnect action at all (it is a JuraCore client, and JuraCore syncs). A stored
  `ankiAutoSync` (0.20.0, 0.21.0) is inert, and a leftover `auto_sync` in `portal.json` is one of
  the retired keys accepted with one warning (`RETIRED_KEYS`), where any other unknown key stops
  the portal.
- The server attaches; the extension never writes to Anki. `Miner` in `server.py` fills a new
  Yomitan note's empty picture and audio fields and never overwrites a filled one but the
  sentence: `grow_sentence()` replaces a fragment of the matched cue (Yomitan cuts at 。！？) with
  the cue's row, Yomitan's `<b>` kept, and leaves any other text alone, and only `/sync`'s opt-in
  `anki.context` puts the cues either side around that sentence, together with their clip (see
  `mining.md`, "The lines either side"); the viewer's
  own mine reaches it as `/sync`'s `mine`, so mining added no endpoint. `addon/tests/settings.test.js`
  holds that no file in `addon/` names `updateNoteFields`, `storeMediaFile` or `addNote`, and
  that `browser.downloads` is called from `downloadBytes()` alone, for `saveMine()`: the no-Anki
  fallback (`mining.md`, "The no-Anki fallback").
- The server reads Anki; the extension makes no AnkiConnect call (0.23.0). The word colours' deck
  is `DeckIndexes` in `server.py`, sent as rows with `/sync`'s opt-in `deck`; the extension lost
  its AnkiConnect client, its permission dialog, its deck caches and the `ankiUrl` setting, and
  `background.test.js` greps `addon/` for AnkiConnect's port and actions. The server's note
  reading is a port of words.js's (`plainWord()` ... `statusOf()`) and must stay equal to it: the
  golden test and the random-field run in `test_deck_index.py` hold that. The matcher and the
  particle ruling stay in words.js alone (see `word-colours.md`).
- The extension's permissions are pinned to the set the Chrome Web Store has published, 0.19.1's
  (`storage`, `downloads`, `tabs`, `notifications`; optional `nativeMessaging`), by
  `ALLOWED_PERMISSIONS` in `scripts/tests/build.test.mjs`, for both built manifests, host
  permissions and content-script matches included. A change in either direction, a permission
  added or one removed, sends a release to the store's manual review: never add or remove one
  without the owner's decision. Each needs a real use, since reviewers flag unused ones:
  `downloads` is `saveMine()`, `notifications` the update notification. 0.22.0 to 0.23.0
  shipped without `downloads`, which was wrong; 0.24.0 has it back. The `docs/amo/` texts list
  the same set.
- The add-on never installs itself: no `update_url` in the manifest, no `.xpi` download or
  install (`addon/tests/settings.test.js` enforces the manifest); its updates come from
  addons.mozilla.org. The extension makes no remote request: its two `fetch()` calls,
  `apiRequest()`'s and `fetchClip()`'s, go to the server's address (127.0.0.1 by default), and the release page is a
  link it opens in a tab when the viewer clicks (`addon/tests/settings.test.js` holds both, and
  `scripts/browser-smoke.mjs` logs every request the browser makes). The update check is the
  server's: `UpdateChecker`'s anonymous `GET` of
  `https://api.github.com/repos/Multysquid/shisu-ko/releases/latest`, at most once a day, never
  with a token, cookie or identifier, and nothing else; `/health` reports it as `latest`, and
  the server never downloads or installs from it (the launcher's `update.py` does, through
  `POST /update`). The extension tells of a newer release with the toolbar badge, one
  notification at browser start and the popup's banner, all fed from `latest`. The privacy policy, description and reviewer notes in
  `docs/amo/` state exactly this, so a change here changes them too. On Chrome, the package carries no
  `update_url` and no `key`: the Chrome Web Store keeps the item's own key, and refuses a key on
  a new item and one that is not the item's own on an update (`scripts/tests/build.test.mjs`
  holds the built Chrome package the store receives, `addon/tests/settings.test.js` the source
  manifest). A Chrome Web Store install (`CHROME_STORE_ID` in `popup.js`) is updated from the
  store, which adds its own update URL to the package it serves, and an unpacked Chrome build
  (the release's zip, `dist/chrome`) only by the viewer loading a newer one. That has no
  counterpart in `docs/amo/`: those texts go to addons.mozilla.org, which lists the Firefox build
  only.
- The native host (`server/native_host.py`, name `shisuko`) answers only `status` and `start`.
  It never takes a path or a program from a message: the only thing it can run is the
  checkout's own `server/run.cmd` / `server/run.sh` (root = the parent of the folder the host
  file lives in). The one thing a message adds to that launcher's command line is `start`'s
  `options`, the popup's Start server options (the `startOptions` setting): option names from
  `START_OPTIONS`, each followed by what its rule allows, a number in a range written as ASCII
  digits with at most one point, or one word of a fixed set (`check_options()`, which refuses
  the whole request at the first wrong word, before `/health` or the lock is asked). So no
  space and none of `& | < > ^ % ! " ( )` can reach `cmd.exe /c start ... .\run.cmd` or
  `bash run.sh` from a message. `--host`, `--port` (the button's server is the one on
  127.0.0.1:8790, which the popup and `lock_state()` look at), `--model` (the popup's model
  field picks the model; only the operator's `--model` may name a folder), everything that takes
  an address, a path, a program, a browser's cookies, code from the network or free text
  (`--anki-url`, `--cookies`, `--cookies-from-browser`, `--save-cookies-from-browser`,
  `--js-runtime`, `--allow-remote-ejs`, `--initial-prompt`, `--language`) and the options that
  exit instead of serving stay off the list. `addon/start-options.js` holds the same table as a
  JSON object literal (`SHISUKO_START_OPTIONS`) with the parser the popup's hint and the
  background share (`parseStartOptions()`), and one help line per option for the popup's (?)
  list (`SHISUKO_START_OPTION_HELP`); `test_native_host.py` reads both, keeps the two tables
  equal, checks that `server.py`'s `parse_args()` takes every option with every value its rule
  allows, and that each help line names the default `parse_args()` gives it. A request without options is the bare `{cmd: "start"}`, which a launcher from
  before the options still understands; one with them gets "unknown command" from such a
  launcher, which the background words as `OLD_LAUNCHER_HINT`. The instance lock also tells
  this computer's own server from another (`lock_state()`: `held`, `free`, or `unknown` for a lock
  that cannot be tried, which claims neither): a `/health` answer while the lock is free is
  someone else's server (an old copy without the lock, the Docker container through WSL, a
  server with another `SHISUKO_HOME`), `status` says `other` and `start` refuses with
  `OTHER_SERVER_ERROR` instead of launching a server that would find the port taken. The popup
  asks `status` (`launcherStatus`) only where the button is, at the launcher's address, for a
  server whose `/health` lacks `launcher: true` (a server run.cmd or run.sh started has it,
  unless started with `--no-update` or `SHISUKO_NO_UPDATE`, which say `false` like a start by
  hand), once per server seen, and only with the permission granted: without it the background has no
  `sendNativeMessage` and nothing prompts. The host registers only under the user's own
  profile, never system-wide:
  for Firefox (`HKCU\Software\Mozilla\NativeMessagingHosts`, `~/.mozilla/native-messaging-hosts`,
  `~/Library/Application Support/Mozilla/NativeMessagingHosts`) and for Chrome
  (`HKCU\Software\Google\Chrome\NativeMessagingHosts`, `~/.config/google-chrome/NativeMessagingHosts`,
  `~/Library/Application Support/Google/Chrome/NativeMessagingHosts`), plus Chromium on Linux
  (`~/.config/chromium/NativeMessagingHosts`; `$CHROME_CONFIG_HOME`, else `$XDG_CONFIG_HOME`,
  replaces `~/.config` for both, as it does for Chrome itself). Firefox's manifest allows the
  gecko id (`allowed_extensions`), Chrome's the Chrome Web Store install's origin alone
  (`allowed_origins`, `CHROME_ORIGIN`): never a wildcard, and never an unpacked build's id,
  which Chrome derives from the folder it was loaded from. The popup shows the button for
  Firefox and for the store id (`START_AVAILABLE`: `runtime.getURL("")` is `moz-extension:` or
  exactly `chrome-extension://<CHROME_STORE_ID>/`, and `test_native_host.py` keeps
  `CHROME_STORE_ID` equal to `CHROME_EXTENSION_ID`), never for an unpacked build. Another
  Chromium-based browser holding the store install can give the same URL, and the host is
  registered only in the folders above, so a browser that reads a folder of its own (Chromium
  outside Linux; on Linux and macOS Chrome Beta, Dev and Canary, whose folders carry the
  channel's name, `google-chrome-beta` or `Google/Chrome Beta`; Brave, Edge and the like; on
  Windows every Chrome channel reads the one key) can show the button and answer "launcher not
  registered" with a hint that cannot help: those browsers are deliberately left out.
  `nativeMessaging` stays in `optional_permissions`, requested by the popup's click handler
  before its first `await` and by nothing else; the button is not a setting.
- A model name from a client (`model` in `/sync`) must match `MODEL_NAME_RE`
  (`^[A-Za-z0-9][A-Za-z0-9._-]{0,95}(/[A-Za-z0-9][A-Za-z0-9._-]{0,95})?$`) and contain no `..`;
  anything else is answered with `MODEL_NAME_HINT` and never stored. A valid name is reduced to
  its canonical alias (`canonical_model_name()`: `large`, `Systran/faster-whisper-large-v3` and
  `large-v3` are one model) and resolved through `faster_whisper.download_model()` before it is
  loaded. A raw client string must never reach `WhisperModel()`, which also opens local
  directories; only the operator's `--model` may be a folder, and it skips the download. A
  Kitsune name (`kitsune_name()`: a `KITSUNE_REPOS` base plus an optional precision) is reduced to
  `base` or `base-<short precision>` and resolved through `kitsune_download_plan()` to its repo and
  folder; `kitsune_engine.load()` gets only the folder that download returned, or the operator's
  `--model` folder (`is_kitsune_model()` reads its `config.json`).
- `server.py` imports without PyTorch (it touches torch only lazily: `kitsune_runtime_line()` for
  `--check`, `release_torch_memory()` through `sys.modules`). The models' code lives in `server/kitsune_engine.py`,
  loaded by path (`kitsune_engine()`, registered in `sys.modules` before `exec_module`), which
  imports them only inside the functions that load and run a model: its pure helpers (unpacking,
  timings, chunks, segments) and `test_kitsune.py` need numpy alone, as CI has.
  `server/kitsune_setup.py` is stdlib only and never imports `server.py`. Without torch a Kitsune
  name is refused before its download (`kitsune_runtime_missing()`, `KITSUNE_INSTALL_HINT`).
- A Kitsune model is Japanese only: `load_kitsune_model()` refuses another `--language`, and the
  model says `detects_language`, `sings` and `takes_prompt` are False. `process()` then skips the
  language watch, never takes the lyrics path nor decodes a talk window whole, and
  `transcribe_options()` passes no initial prompt, so `retry_prompt_skips()` never decodes twice;
  `dump_words.py` reads the same flags and helper. Quantised weights are unpacked at load (16-bit
  on a GPU, fp32 on the CPU), so every precision runs everywhere and the W8A8 / W4A4 activations stay 16-bit; the
  `-w8a8` and `-w8a16` spellings (byte-identical files) are one model and one cue cache.
- `enabled` in the settings is the master switch (the header toggle in the popup, Alt+Shift+S). Off
  must mean nothing happens on YouTube pages: no `/sync`, no overlay, no native-caption hiding, no
  arrow-key handling, no mining (no `/sync` means no session the server attaches for; and the cues
  outlive the switch, so Alt+Shift+M would still find one to send as `mine`), no known word marked (Alt+Shift+K, `markKnown()`, would find one in them too and
  write the setting), no status badge switched (Alt+Shift+H), no `cardStatus` asks for the word
  colours' deck index (`wordColoursOn()` in `content.js` includes `enabled`, and the poll runs
  from `syncTick()`), so no request reaches Anki from a YouTube tab. Only the toggle command
  itself keeps working: the command listener in `content.js` returns for every other command
  while `enabled` is false.
- The overlay lives in the page's DOM, where any script on youtube.com can dispatch events on
  it, so its handlers (`onMineClick`, `onTranscriptClick`, `onSubtitleEnter`, `onSubtitleLeave`,
  the transcript's close button) act only on trusted events (`ev.isTrusted`): a synthetic click
  must not ask for a card, seek or pause. The keyboard commands arrive through the
  browser, not the page. Server text is written into Anki's HTML fields only through
  `escape_html()` in `server.py`; the overlay shows it through `textContent`.
- Live streams run on the stream's media clock, `getProgressState().current` of YouTube's player
  (read through `wrappedJSObject`, Firefox only), never on `video.currentTime`, which restarts at
  an arbitrary point on every page load. Every place the content script reads or seeks the
  playhead goes through `playhead()` / `seekPlayhead()`.
- Model text reaches a cue only through `absolute_words()`, which runs every word through
  `clean_model_text()` and drops a word left with nothing, so the time it spanned is a gap that
  `punctuate_words()` reads as a pause. Gone are the private use areas (Co), code points with no
  character (Cn, by the running Python's Unicode tables, and the noncharacters), lone surrogates
  (Cs), controls (Cc), the line and paragraph separators (Zl, Zp), the format controls (Cf) and
  U+FFFD. Whisper spells a character its tokenizer has no token for in UTF-8 bytes, and the bytes
  can make one no font has: large-v3 wrote U+F7ED (171 253 255) into s1UVis0tPiE three times,
  faster-whisper's word splitter passed it on as a word (it only waits out U+FFFD), and Firefox
  drew a box reading F7 ED. A control is a box as well, and a `"\n"` is a row break, which only
  the cue builder writes; a format control draws nothing but sits in the text Yomitan scans and on
  the card, and a bidi override reverses what follows it. The gates judge `segment_text()`, the
  segment's text cleaned the same way, so a sign-off with such a character inside still meets the
  blocklist. `unheard_runs()` counts the cleaned word list, so `splice_segments()` takes a piece's
  words from `cleaned_words()`, never by index from `seg.words`. A cached cue is cleaned in
  `load_cache()` (`clean_cached_cue()`: its own `"\n"` kept, its words cut to match, a cue left
  empty dropped) on every load, and nothing is written back from there: the file changes when the
  session is saved, which a record covered to its end may never be. Never by a `CACHE_FORMAT`
  bump, which drops every record whole (`cue-building.md`, "Model text").
- Runtime data: see `cue-building.md`, "Runtime data and the cue cache". The experimental AMD
  engine adds to it (`server-runtime.md`, "Where it lives"): `rocm/`, its side folder, with the
  marker `shisuko-rocm.json` that names the CTranslate2 and ROCm versions, the Python tag and the
  platform it was installed for; `rocm-starts`, the crash guard's count; `next-model`, the model
  a switch with the engine on Windows restarts the server into; while `amd_setup.py` installs,
  `rocm.new`, `rocm.old` and `cache/rocm-download`; and `config.json`'s `"engine"`, whose value
  `"rocm"` turns the engine on and which only a `server.py --probe-gpu` that passed writes (a
  probe drops it before it loads anything, and `amd_setup.py` drops it whenever it switches the
  engine off). `SHISUKO_ENGINE=rocm|default` in the environment decides over `config.json`. The
  venv's own CTranslate2 is never replaced, and the Docker image (`in_container()`) and a Python
  from the Nix store never take the engine, even from a shared data folder.
- The AMD engine on Windows (`rocm_on_windows()`) ends every process through `hard_exit()` or
  `finish()`, and never frees a model. CTranslate2's ROCm build hangs there when a model is freed
  (#2038), when the interpreter exits (#2085) and in destructors or `os._exit()` inside its DLL
  detach (#2101); the maintainer's PC reproduced the hang with the real build on the CPU, and a
  launcher waiting on such a process never restarts it. Both helpers flush the log handlers and
  stdio and call `TerminateProcess`; everywhere else they are `os._exit()` and `sys.exit()` as
  before, so the NVIDIA and CPU paths do not change. So there is no `os._exit()`, `sys.exit()`,
  `raise SystemExit` or interpreter exit anywhere else in `server.py` (`test_rocm.py` holds by the
  syntax tree that the two helpers hold the only exit calls, and that the script runs
  `entry_point()`, which ends whatever still leaves `main()` through them); `load_model()` keeps
  every model it builds there in `KEPT_MODELS`; a Ctrl+C or Ctrl+Break while a model loads ends
  the process from a signal handler (`end_on_ctrl_c()`) instead of unwinding the frame that holds
  it; and a model switch is a restart (`restart_for_model()`: `next-model`, exit 3, `run.cmd`
  starts the server again), refused before its download without `run.cmd` (`restart_blocker()`).
  Programs that only import `server.py` keep the default engine on Windows for the same reason.
- `rocm_engine()` sets `CT2_CUDA_ALLOCATOR=cub_caching` (`setdefault`) at import time, before
  anything imports ctranslate2, and only when the AMD engine is on: CTranslate2's default
  allocator on Linux loses text silently or aborts on AMD cards (CTranslate2 #2090, #2021), and
  the setting counts only before the first allocation. The NVIDIA build keeps its own allocator.
- The AMD engine's pins (versions, URLs, sizes and SHA-256 digests of every file it installs from)
  live only in `PINS` at the top of `server/amd_setup.py`; a digest that is not 64 hex characters
  is refused before anything is downloaded, and every download is checked against its size and
  digest. `amd_setup.py` is stdlib only and never imports `server.py`, so what both must agree on
  is written in both (`ROCM_GUARD_LIMIT` / `GUARD_LIMIT`, `ROCM_LINUX_LIBRARIES` /
  `LINUX_LIBRARIES`, `ROCM_PLATFORMS` / `platform_key()`, `python_tag()`, `gfx_target()` /
  `gfx_name()`, the marker check of `rocm_engine_state()` / `marker_usable()`), and
  `test_amd_setup.py` and `test_rocm.py` hold each pair equal.
- `amd_setup.py` without `--yes` or `--probe` always exits 0, and `setup.cmd` / `setup.sh` call it
  after the model download on a line of its own whose exit code nothing reads (`|| true` under
  `set -e`): the setup never fails on the AMD engine. `test_setup_model.py` holds both call sites
  and `scripts/launcher-smoke.sh` runs `setup.sh` with an `amd_setup.py` that fails.
- The tests never touch the real `~/.shisu-ko`. `server.py` fixes every path at import, so
  `server/tests/_serverlib.py` (`isolate_home()`) points `SHISUKO_HOME` at a fresh temporary folder
  before the import unless the caller set one (each pytest-xdist worker gets one of its own), and
  `conftest.py` calls it before any test module is collected, so the child processes the tests start
  inherit it; `conftest.py` also lists the real folder before the session and fails the run when it
  changed (`server.log` and `server-<port>.lock` left out: the viewer's own server writes them).
  `load_server()` imports `server.py` with `SHISUKO_ENGINE=default`, so an AMD engine installed on
  the machine never changes what the tests see.
- No absolute personal paths, no secrets and no `.env` in tracked files. `.env` is machine-specific
  and ignored; `.env.example` documents it.
- Line endings: LF everywhere, CRLF only for `*.cmd` (`.gitattributes` enforces this).

## Gotchas learned the hard way

- addons.mozilla.org checks the listing texts only when a version is submitted to the listing,
  which `amo-listing.yml` does when it is run for a released tag: release notes and reviewer
  notes over 3,000 characters each are refused then ("Ensure this field has no more than 3000
  characters"), as 0.14.0 was when the tag workflow still submitted every tag. `make_metadata.py` and `scripts/tests/amo-metadata.test.mjs` hold
  that limit on every push; the long reviewer text lives in `docs/amo/reviewer-guide.md`.
- The Chrome Web Store API v1.1 stops on 2026-10-15. `scripts/cws.mjs` speaks v2 alone
  (`chromewebstore.googleapis.com/v2/` and `/upload/v2/`, the item under the publisher's path),
  and `scripts/tests/cws.test.mjs` holds those URLs; nothing may go back to v1.1.
- The Chrome Web Store takes a version only above the one before, compared as numbers part by
  part (0.14.6 is above 0.5.0, which a string comparison gets wrong), and it refuses the same
  version twice. When an upload went in and its publish failed, the draft holds that version and
  every later upload of it is refused: submit that draft in the Developer Dashboard by hand. So
  `cws-listing.yml` uploads only the release with the highest version, and a version the store
  rejected is fixed forward with the next patch version.
- The Chrome Web Store takes one service account per publisher: the one whose JSON key is the
  repository secret `CWS_SERVICE_ACCOUNT_JSON`. It is linked in the Developer Dashboard on
  PUBLISHER > Settings of the publisher that owns Shisu-ko, picked in the Publisher pull-down at
  the top right, the page that also shows the Publisher ID that `CWS_PUBLISHER_ID` holds. Not
  ACCOUNT > Profile: its "Create a new publisher" makes a second, empty publisher that links
  nothing to Shisu-ko's, and a Google account may create one only once (`docs/cws/README.md`,
  step 6).
- The Developer Dashboard allows six review cancellations a day. `cws-listing.yml` withdraws a
  waiting review only when a run by hand asks for it (`cancel_review`), never by itself, and
  `cws.mjs submit --cancel-review` cancels nothing when no review waits.
- `workflow_run` knows the release workflow only by its `name:` ("Release extensions"): renamed in
  `release.yml` alone, every release would wait for the next run of `cws-schedule.yml`, up to
  three hours, without a word, so `scripts/tests/release-workflows.test.mjs` holds the two equal.
  It matches by the name alone, and a pull request from a fork can give a workflow of its own the
  same one: `cws-listing.yml` acts only on a successful tag push in this repository.
- GitHub switches off a public repository's workflow that has a schedule after 60 days without
  activity in the repository, and a workflow switched off starts for nothing, not even for a
  `workflow_run`. That is why the store's schedule is `cws-schedule.yml` and `cws-listing.yml` has
  none: a release after a long pause still reaches the store, and only the catch-up of releases
  held back behind an older review waits until `gh workflow enable cws-schedule.yml`.
  `amo-xpi.yml`'s schedule stops the same way.
- Windows command lines are limited to about 32 KB. Put long scripts in files instead of
  inline heredocs when running tools from a shell.
- PyAV 19 dropped `av.open()`'s `metadata_errors`, which faster-whisper 1.2.1's `decode_audio()`
  still passes, so `decode_audio()` raises `TypeError` there (a fresh install gets PyAV 19: CI's
  Python 3.12 and 3.13 did). The server and the tools decode through `decode_audio_file()` (the
  tools' float32) and `decode_track()` (the fetch's int16), which run faster-whisper's own steps on
  a file opened without the option where PyAV refuses it; never call `decode_audio()` directly.
- CTranslate2 files a converted model's `alignment_heads` (`config.json`) by decoder layer without
  a bounds check, at every word-timed decode. kotoba-whisper's `-faster` conversions (v1.0,
  bilingual v1.0, v2.0) list large-v3's heads, layers 7 to 25, for a 2-layer decoder: the warm-up
  decodes without word timings and passed, and the first window ended the server with an access
  violation (exit code -1073741819). `load_model()` settles the model's folder first and
  `safe_alignment_heads()` rewrites such a list, from the decoder `ct2_decoder_shape()` reads in
  `model.bin`, to every head of the decoder's second half, CTranslate2's own default. See
  `server-runtime.md`, "A converted model's word-timing heads".
- The vertical docks set `text-orientation: upright`. Whisper writes digits, `?` and `!` in ASCII
  (in the cue cache about sixty times as often as `？`), and `mixed` lays those on their side. The
  presets' Japanese fonts give `…`, `ー` and the brackets their vertical forms upright as well; a
  Latin font a viewer puts in front can draw its own `…` across the column. `text-transform:
  full-width` would turn ASCII alone, but Chrome 152 still lacks it, and setting two digits
  side by side (tate-chu-yoko) needs a span of its own, which `renderText()`'s one-span rule leaves
  out.
- Hugging Face's xet transfer backend stalled on Windows; the server sets `HF_HUB_DISABLE_XET=1`.
  It also sets `HF_HUB_VERBOSITY=error` and `HF_HUB_DISABLE_SYMLINKS_WARNING=1` before the
  library is imported: the Hub's "set a HF_TOKEN" nag arrives as an `X-HF-Warning` header that
  huggingface_hub logs through its own bare handler and ours (twice on screen), and Windows
  without Developer Mode gets a symlink `UserWarning` per model. Download failures still reach
  the viewer through `friendly_model_error()`.
- yt-dlp needs a JavaScript runtime for YouTube, at a version it supports: Deno 2.3+ (preferred)
  or Node.js 22+ since 2026.06.09 (Bun 1.2.11+ works too). An older one is skipped as if it were
  missing. The Docker image ships Deno; the native setup relies on what is installed, and
  `--check` prints each runtime's version and whether yt-dlp takes it (`js_runtime_lines()`).
- `http.server` sets `SO_REUSEADDR`, and on Windows that option does not mean what it means on
  POSIX: a socket that sets it may bind an address and port that another socket with the option
  already listens on, and both then listen, each getting some of the connections (on POSIX only
  `SO_REUSEPORT` allows that), so another listener on 127.0.0.1:8790 could sit beside the
  native server unnoticed. WSL's relay for the old 0.2.1 Docker container held that address in
  November 2026, and the popup said "Server online" (0.2.1's model and device) with no server
  window open and no Start button, until a browser restart seemed the only way out; with the
  native server off nothing shares anything, and only the native host's `other` (above) tells
  that server apart. `OwnPortHTTPServer` leaves the option off on Windows,
  as `socket.create_server()` does: Windows binds over the old server's connections in TIME_WAIT
  without it (run.cmd's restart 5 s after a crash), and without it a socket that did not set
  `SO_EXCLUSIVEADDRUSE` is still not joined by one that sets `SO_REUSEADDR` (WSAEACCES), so the
  server that comes second fails with "address in use" and says so (`main()`: "Cannot listen on
  ..."). `test_own_port.py` holds all three on Windows. The popup names a server it finds there
  that is not this computer's own "Other server" (the native host's `other`, above).
- YouTube answers some addresses (the owner's, since September 2026) with "Sign in to confirm
  you're not a bot" for every video until the download carries a signed-in browser's cookies.
  The popup's Start button passes no cookie option (no Start server option names one), so the
  browser is `config.json`'s `cookies_from_browser` (setup, `--save-cookies-from-browser`), the
  default of every start.
  Firefox is the one to offer on Windows: Chrome and Edge encrypt their cookies there so that
  yt-dlp decrypts none. The Docker image never takes the configured browser (`in_container()`,
  which is `SHISUKO_CONTAINER` only); toolbox and distrobox do, since they share the home folder
  and its Firefox profile, so `/.dockerenv` and `/run/.containerenv` must not count.
- On Windows the CUDA libraries come from the `nvidia-cublas-cu12` / `nvidia-cudnn-cu12` wheels;
  `add_nvidia_dll_dirs()` must run before `ctranslate2` is imported.
- GPU memory is often shared with games or wallpaper apps. `load_model()` reads free VRAM with
  `nvidia-smi` (with the AMD engine, amdgpu's sysfs files on Linux and nothing on Windows, which
  means `float16`) and picks `int8_float16` below 4.5 GB; a driver reset shows up as a process
  death without a traceback (Windows LiveKernelEvent 141). The launchers restart the server; exit
  code 2 means a startup error that must not be retried. Exit code 3 asks for a restart: a broken
  GPU context (`gpu_context_broken()`, which knows ROCm's words too), a failed model switch after
  which the previous model could not be reloaded, which would leave the server running without
  any model, and with the AMD engine a model switch on Windows (a restart into `next-model`) and
  an engine whose CTranslate2 does not load or sees no AMD GPU (the crash guard set to its limit,
  so the restart runs on the default engine). Exit code 4 (`EXIT_UPDATE`) asks the launcher to run
  `update.py` before starting again; only `POST /update` produces it.
- The AMD engine (experimental, not yet tested on AMD hardware by the maintainer;
  `server-runtime.md`, "How the AMD engine works"). CTranslate2's ROCm wheels are not on PyPI and
  carry the PyPI wheels' file names, so pip takes them for the same distribution: they go into a
  side folder with `pip install --target`, never into the venv, where they would replace the
  NVIDIA build and `update.py`'s `pip install -r requirements.txt` could put that back. To
  CTranslate2 and faster-whisper a HIP build is still `device="cuda"`. A card or driver the build
  cannot use kills the process without a Python exception ("Memory access fault by GPU", a C++
  terminate), so `load_model()`'s CPU fallback never sees it: hence the test in a child process
  (`--probe-gpu`) before `config.json` turns the engine on, and the crash guard (`rocm-starts`)
  that leaves it off after two starts that did not get a model onto the GPU. AMD's Windows runtime
  has no rocBLAS kernels for gfx1030, so the RX 6800/6900 runs on Linux only. Linux's dynamic loader
  reads `LD_LIBRARY_PATH` only when a process starts, so `rocm_engine()` starts the server once
  more with `$ROCM_PATH/lib` on it (`SHISUKO_ROCM_REEXEC=1` stops a third start). A `ROCM_PATH`,
  `HSA_OVERRIDE_GFX_VERSION` or `HIP_VISIBLE_DEVICES` exported in a terminal is not in the Start
  button's environment: every start needs it in the login shell's profile (a user environment
  variable on Windows). The engine runs on HIP device 0, which on a machine with an AMD
  processor's graphics and an AMD card may be the integrated one; `HIP_VISIBLE_DEVICES` picks the
  card.
- AnkiConnect: send requests without a `Content-Type` header and without an `Origin`: AnkiConnect
  then takes the request as a local program's and asks no `requestPermission`, which only browser
  origins need (the server's `anki_connect()`). Find the newest card with `findNotes("added:1")`.
- `data_collection_permissions` in the manifest requires `strict_min_version` 140 or later.
- Firefox's default policy for an MV3 extension's pages carries `upgrade-insecure-requests`, and
  Firefox applies it to a WebSocket even on loopback (`fetch()` to loopback is exempt): the
  background's `ws://127.0.0.1` became `wss://` and closed with 1015. The manifest states
  `content_security_policy.extension_pages` as `script-src 'self'` alone; the Chrome build drops
  the key and keeps Chrome's default (`settings.test.js`, `build.test.mjs`).
- GitHub allows sixty unauthenticated API requests an hour per address, shared with everything
  else on the connection: hence the server's one check a day, cached in
  `~/.shisu-ko/update-check.json` so restarts ask nothing, and a backoff after a failure (15 min,
  1 h, 6 h). Never add a token. The extension asks GitHub nothing.
- `notifications` is a required permission, not an optional one: the update notification is
  created from the start-up check, where no popup is open to ask for a grant.
- `browser.downloads.download()` refuses `data:` URLs in Firefox (bug 1622986): `downloadBytes()`
  builds a Blob and passes `URL.createObjectURL()` from the background page, revoked two minutes
  later. Chrome's service worker has no `URL.createObjectURL` and takes the `data:` URL.
- Regular Firefox only keeps signed add-ons; unsigned builds are temporary installs only.
- An update or reload kills Firefox's content script without running another line of it, then
  injects a fresh one into the open tabs. The dead instance's overlay stays in the player, frozen
  on its last cue, under the fresh one's: `ensureOverlay()` removes every `.shisuko-root`, and
  every `.shisuko-outside` layer on the body, before it builds its own. Its `shisuko-hide-native` class needs nothing, since the boot's
  `applySettings()` sets or clears it from the settings. Chrome's orphans keep running with a
  dead runtime and tear themselves down (`runtimeAlive()`, `shutdown()`).
- A mined card's picture comes from YouTube's stream through yt-dlp (`FrameGrabber`), not from the
  browser: a DRM-protected video, or one yt-dlp cannot resolve, gets the audio alone. A DRM,
  live or no-stream verdict is kept for the stream's 4 hours; any other failed resolve for
  `FRAME_RETRY` (10 min). A direct URL can answer 403 while the same video's HLS playlist serves
  the frame (two of four anonymous resolves of one video on 2026-11-28, the same frame byte for
  byte): the grabber then cuts the picture from the HLS segment at that time (`mining.md`).
- The native server and the container both use port 8790; run one at a time.
- Firefox runs a `.cmd` native host through `cmd.exe /s /c "<host> <manifest path> <extension id>"`,
  Chrome through `cmd.exe` too, with the extension's origin and, on Windows,
  `--parent-window=<handle>` as its arguments. stdout is the protocol, so the wrapper must not
  `echo`, `pause` or print anything (`@echo off` first), and the host has to accept those
  arguments. Firefox keeps the host in a job object: a child that does not
  `CREATE_BREAKAWAY_FROM_JOB` dies with the host. And cmd.exe splits a quoted path holding `&`,
  `(` or `^`: name the launcher relative to `cwd`.
- Chrome puts `chrome.runtime.sendNativeMessage` only into pages and workers that start after the
  optional `nativeMessaging` is granted. The popup grants it while the service worker runs, and
  neither of them ever gets the method: measured on Chromium 156 and Chrome for Testing 153, the
  first Start click read "permission missing" right after Allow, and so did every click until the
  idle worker was stopped. A page loaded after the grant has it. So the popup whose click made
  the grant loads itself again, the start carried in `sessionStorage` (`START_AFTER_RELOAD`), and
  answers the background's `nativeRelay` messages with its own `sendNativeMessage`
  (`relayNativeMessage()`); the background relays only while the permission is held and its own
  method is missing (`relayNative()`), and an error comes back as the browser's words, so the
  launcher-missing fallback still reads it. `browser-api.js` keeps looking the method up at each
  use: a worker started after the grant has it and sends itself.
- `scripts/browser-smoke.mjs` waits for `#server-status` to read exactly `Server offline` and
  then `Server online`; keep those badge texts.
- The toolbar popup's document dies with the click outside it that closes it, and a text field's
  `change` event fires on that very close: `flushSave()` in `popup.js` sends the save before any
  `await`, from `pagehide` and `visibilitychange` as well as the 150 ms debounce, and sends only
  the fields edited since the last save (`dirty`), because the form is not the only writer (the
  content script saves `enabled`, `showTranscript` and `knownWords` for the commands) and a
  whole-form save would put back what another writer changed; `browser.storage.onChanged` brings
  such changes into the form, a focused text field included unless the viewer is typing in it
  (`typing()`, `typedBaseline`). `saveSettings()` in `background.js` is a read-modify-write, so it
  runs one save at a time (`saveChain`): two in flight would drop a patch.
- YouTube's SPA keeps the watch page in the DOM when it leaves it: on a Short reached from a
  watch page `#movie_player` still exists, hidden, with its video, so `findPlayer()` asks for
  `#shorts-player` on `/shorts/` addresses first, or the Short would be fetched and transcribed
  on the hidden video's clock. An ad runs on a clock of its own: `/sync` still goes out during
  one (the server hears of a new video only through it, and a pre-roll ad used to hold up the
  fetch by its whole length), carrying `state.contentPlayhead`, the video's position as of the
  last request outside an ad, or the link's `t=` before the first.
- The player's focused controls (the volume slider, the settings menu, the radios and lists of
  its dialogs) take the arrow keys themselves; `KEY_SKIP_SELECTOR` names them by ARIA role,
  except the progress bar, whose arrows are the five second seek the subtitle jump replaces.
  `jumpTarget()` answers null, leaving YouTube's own seek alone, when there is no cue at all or
  the playhead and the target do not sit in the same covered range (`coveredRange()`): the last
  known line before an untranscribed stretch is not the previous line.
- Left steps one line back wherever the playhead sits in the current line: inside a line, the line
  before it; in the gap after one, that line again. It used to replay the current line past
  `CUE_REPLAY_S` (1 s) into it, asbplayer's rule, but a line runs three to six seconds, so that
  was nearly always and Left restarted what was already playing. And `leadIn()` takes the previous
  cue's end as a floor: `normalise_gaps` closes every gap under 0.5 s to 0.1 s, shorter than the
  0.15 s lead-in, so the old unclamped seek landed inside the previous line and flashed its last
  frames before sweeping back into the line the viewer had just left. The lead-in may eat silence
  and nothing else.
