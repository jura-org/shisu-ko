# AGENTS.md

Guidance for AI coding agents (and new contributors) working in this repository.
Read this before changing code; the README, `portal/README.md` and the user pages in `docs/`
(`install.md`, `guide.md`, `server.md`, `amd.md`, `troubleshooting.md`, `how-it-works.md`) are the
user-facing documents.
The detail behind every section lives in `docs/dev/` (index: `docs/dev/README.md`).

## What this project is

Shisu-ko shows live Japanese subtitles on YouTube in Firefox and Chrome. A local Python server transcribes
the video's audio with Whisper (faster-whisper / CTranslate2, or MLX on the Apple GPU), or with a
Kitsune-Transcribe student (PyTorch, `server/kitsune_engine.py`), a little ahead of the playhead; the
extension renders the cues as real DOM text so Yomitan can scan them, and can mine a screenshot
plus sentence audio into the newest Anki card via AnkiConnect.

```
addon/        Firefox source extension, Manifest V3, plain JS; directly loadable without a build
              (words.js, the word colours' matcher, is loaded before content.js and served to
              the phone portal)
server/       server.py (single file) + setup/run scripts + update.py; runtime data in ~/.shisu-ko
              native_host.py: the native-messaging host behind the popup's "Start server" button
              (stdlib only); Firefox and Chrome run it through native-host.cmd / native-host.sh
              amd_setup.py: installs and tests the experimental AMD GPU engine (stdlib only;
              setup runs it after the model download)
              mlx_beam.py: the beam search mlx-whisper lacks; server.py loads it by path on the
              Apple GPU and nowhere else
              kitsune_engine.py: the Kitsune-Transcribe models on PyTorch (loaded by path, torch
              imported lazily); kitsune_setup.py installs PyTorch + requirements-kitsune.txt
              (stdlib only; setup runs it for a Kitsune pick, before the download)
portal/       the phone portal: portal.py (stdlib server; yt-dlp and PyAV imported lazily), qr.py
              (the pairing QR code), static/ (the page; lib.js holds its pure helpers and every UI
              string), tests/; started by server/portal.cmd / portal.sh or `nix run .#portal`
docker/       Windows wrappers for docker compose, WSL Docker Engine installer
docs/         the user pages the README links: install.md, guide.md, server.md, amd.md,
              troubleshooting.md, how-it-works.md (the portal's is portal/README.md)
docs/dev/     developer docs: the full design of each subsystem, its reasons and measurements
docs/cws/     Chrome Web Store setup: the service account and publisher id cws-listing.yml needs
Dockerfile, compose.yaml, compose.cpu.yaml, .env.example
flake.nix        Nix package/app/dev shell for the server and the extension build
sign-addon.cmd   signs a local build through addons.mozilla.org, unlisted (manual fallback, owner's API key)
publish-addon.cmd  submits a release to the public AMO listing by hand, the fallback for
                 amo-listing.yml (see "Release"); docs/amo/ holds the listing text and assets
```

## Invariants (do not break these)

Full text and reasons: `docs/dev/invariants-and-gotchas.md`.

- Subtitles stay ordinary DOM text (`textContent`): never canvas, `<track>` cues or shadow DOM, since
  Yomitan depends on it. The one markup allowed in a cue's text is `<span class="shisuko-word">`
  holding a text node, with `data-status` and `data-pitch` only; `renderText()` in `content.js` is
  its one writer.
- Never use `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `eval` or `script.src` in the content
  script. youtube.com enforces Trusted Types.
- Settings are untrusted input before they reach CSS: every style value goes through a sanitiser in
  `applyStyleSettings()` (`clampNumber`, `oneOf`, `hexColor`, `fontStack` with `FONT_FAMILY_RE`). No
  quote, semicolon or `url(` reaches the stylesheet. `popup.js` keeps copies of `FONT_FAMILY_RE`,
  the preset stacks and `MODEL_NAME_RE`; `addon/tests/popup-copies.test.js` keeps them equal.
- Application code uses the `browser.*` promise API; only `browser-api.js`, the Chrome adapter,
  calls `chrome.*`.
- All overlay classes and flags use the `shisuko-` / `__shisuko` prefix.
- The subtitle is one element (`state.subWrap`) on every dock (`subDock`, `placeSubtitle()`); the
  outside docks move it into `.shisuko-outside`, a fixed layer on `document.body` that carries the
  root's custom properties (style rules name both). Fullscreen, a page with no video and `enabled`
  off bring it back inside the player. `isPageElement()` decides a hover pause left outside it.
- Settings defaults live once in `addon/settings.js` (`SHISUKO_DEFAULT_SETTINGS`). A new setting goes
  there plus a popup input with the same id; `addon/tests/settings.test.js` enforces both.
- The server listens on `127.0.0.1:8790`. Port 8765 belongs to AnkiConnect; never use it.
- The server never exposes anything beyond `/health`, `/sync`, `/clip`, `/sessions` and
  `POST /update`. It validates `video_id` against `^[A-Za-z0-9_-]{6,20}$` and answers only the
  extension's origin or loopback pages (`origin_allowed()`). `/update` is narrower
  (`update_origin_allowed()`: the extension or no `Origin` at all) and answers 409 unless the server
  was started by `run.cmd` / `run.sh` (`SHISUKO_LAUNCHER=1`) without `--no-update` or
  `SHISUKO_NO_UPDATE` (`App.update_blocker()`); else it exits with `EXIT_UPDATE` (4). The server
  never spawns `update.py` and never downloads a release itself; the launcher does. Mining added
  no endpoint: `/sync` takes the optional `anki`, `mine` and `mined_since` and answers `mined`,
  `mined_next` and `anki_error` only to a body carrying `anki` or `mined_since`, so every other
  client's answer is unchanged. Nor did the word colours: `/sync`'s optional `deck: {name, word,
  pitch, since}` is answered `deck` only when its token moved, and `/health?decks=1` alone adds
  `anki_decks`.
- The model is in memory only while something needs it (`--model-idle-minutes`, default 1,
  `model_on_demand()`): `start_app()` builds the server's App without one, and on the transcriber
  thread, the only one that loads, runs or frees a model, `App.tend_model()` loads it when a window
  waits or a watched video's audio is on its way, keeps it while a watched video has audio left
  ahead of its playhead (`video_unfinished()`, paused or not), and frees it after `idle_limit()`
  without a window otherwise (the idle minutes, never under two `--window`s). Until then every sync
  is answered from the cues the server has. Every other App (`on_demand` False: the tools', the
  tests') keeps the model it was given, None included; `--model-idle-minutes 0` and the AMD engine
  (its crash guard counts starts that load a model, and Windows may never free one) load at the
  start and keep it. On demand a switch loads the new model at once (it then waits out
  `idle_limit()` like any), a failed switch reloads nothing and never ends the server, a failed
  load waits `--retry-after` by name (`load_failed`), and `old_record_sweep()` waits for a model
  rather than load one. Detail: `docs/dev/server-runtime.md`, "How the model loads on demand".
- A cue's word timings (`words`) and source (`src`, `"human"` on a line from the creator's
  subtitles) are opt-in on `/sync`: only a body with `"words": true` gets them, and the default
  response never changes (`without_words()`, `OPT_IN_CUE_FIELDS`). Their texts join to the cue's text
  exactly or the cue carries none; the field is optional in the cache, never a reason to bump
  `CACHE_FORMAT`. Detail: `docs/dev/cue-building.md`, "Word timings".
- Model text reaches a cue only through `absolute_words()`, which cleans every word
  (`clean_model_text()`: Co, Cn (by the running Python's Unicode tables), Cs, Cc, Cf, Zl, Zp and
  U+FFFD go; a word left empty goes, its time a gap); the gates judge `segment_text()`, cleaned the
  same way. An index into that list counts
  `cleaned_words()`, never `seg.words` (`splice_segments()`). Only the cue builder writes a `"\n"`.
  Cached cues are cleaned in `load_cache()` (`clean_cached_cue()`, a cue's own `"\n"` kept), never
  by a `CACHE_FORMAT` bump. Detail: `docs/dev/cue-building.md`, "Model text".
- A failed audio fetch is retried by the server with exponential backoff (`retry_delay()`: 2 s
  doubling, harder after a 429, never longer than `--retry-after`, with jitter) only while a client
  syncs the video, and only when `record_failure()` leaves it transient: that is
  `fetch_error_kind()`'s verdict, except that the first `PlayerUnreadable` in a row gets the
  ordinary retry (`PLAYER_STRIKES`, `Session.unreadable`). A permanent error (private, removed,
  members-only, a sign-in wall with no cookies sent, a YouTube player this yt-dlp cannot read on
  the second attempt in a row) is never retried automatically, and the language refusal stays a
  `ready` session, never an error. `/sync` adds `retrying` and `retry_in` to an errored session's
  answer only. Detail: `docs/dev/server-runtime.md`.
- `server/requirements.txt`'s yt-dlp floor is `YTDLP_MIN_VERSION` (`test_ytdlp_version.py`), and
  it is how a release brings a newer yt-dlp: `update.py` installs the requirements when the file
  changes and at any update step that finds an older yt-dlp (`ensure_ytdlp()`; `--no-update` and
  `SHISUKO_NO_UPDATE` skip it with the rest). Raise it when YouTube outruns the installed one,
  together with the flake's `ytDlpVersion` and its hash while the locked nixpkgs is older. yt-dlp
  has needed Python 3.11 since 2026.10.26: setup, `update.py` (`MIN_PYTHON`) and CI's oldest Python
  follow `YTDLP_MIN_PYTHON`. But environments made before 0.30.0 may run 3.10 until setup runs
  again, and the launchers start `update.py` and `server.py` with it: both must keep loading on
  3.10, to say how to get out (CI's `old-environment` job).
- The add-on never installs itself: no `update_url`, no `.xpi` download or install
  (`addon/tests/settings.test.js`); its updates come from addons.mozilla.org. The extension makes
  no remote request: its `fetch()` calls go to the server (`apiRequest()`, `fetchClip()`), and the release page
  is a link the popup opens on a click (`settings.test.js`, and `scripts/browser-smoke.mjs`'s
  request log). The server's daily anonymous `GET` of GitHub's `releases/latest` (`UpdateChecker`,
  reported as `/health`'s `latest`; `--update-check off`, `SHISUKO_NO_UPDATE_CHECK`) is the only
  update check, never with a token, cookie or identifier, and it downloads nothing. The extension
  tells of a newer release with the toolbar badge, one start-up notification and the popup's
  banner, all fed from that `latest`. `docs/amo/` states exactly this, so a change here changes them too. On Chrome, the package carries no `key` or
  `update_url` (`scripts/tests/build.test.mjs`), a Web Store install is updated by the store
  (`CHROME_STORE_ID` in `popup.js`) and an unpacked build (the release's zip, `dist/chrome`) only
  by the viewer loading a newer one; this has no counterpart in `docs/amo/`, which is the AMO
  listing's text.
- The native host (`server/native_host.py`, name `shisuko`) answers only `status` and `start`. It
  never takes a path or program from a message; it runs only the checkout's own
  `server/run.cmd` / `server/run.sh`, and the one thing a message adds to that command line is
  `start`'s `options`, the popup's Start server options (`startOptions`): names from
  `START_OPTIONS`, each followed by a number in its range or a word of its set (`check_options()`),
  so no space and nothing cmd.exe or a shell reads can come from a message. Never on the list:
  `--host`, `--port`, `--model`, and whatever takes an address, a path, a program, a browser's
  cookies, code from the network or free text, or exits instead of serving.
  `addon/start-options.js` (`SHISUKO_START_OPTIONS`, `parseStartOptions()`) holds the same table
  for the popup and the background, kept equal by `test_native_host.py`, which also holds the
  defaults that the popup's (?) list (`SHISUKO_START_OPTION_HELP`) names to `parse_args()`'s; a message without
  options stays the bare `{cmd: "start"}` every launcher understands. `status`'s `other` and
  `start`'s refusal (`OTHER_SERVER_ERROR`) are a `/health` answer while nobody holds this data
  folder's instance lock (`lock_state()`: `held` / `free` / `unknown`, and `unknown` claims
  neither); the popup asks `status` (`launcherStatus`) only for a server whose `/health` lacks
  `launcher: true`, at the launcher's address, once per server seen. The host registers only under
  the user's own profile, for Firefox
  (`allowed_extensions`: the gecko id) and Chrome, plus Chromium on Linux (`allowed_origins`: the
  Chrome Web Store id `CHROME_EXTENSION_ID` alone, never a wildcard or an unpacked build's id).
  The popup offers the button on Firefox and under that store id (`START_AVAILABLE`,
  `CHROME_STORE_ID` in `popup.js`; `test_native_host.py` keeps the two ids equal), never to an
  unpacked build. Other Chromium browsers holding the store install read host folders of their
  own and are deliberately left out.
  `nativeMessaging` stays in `optional_permissions`, requested by the popup's click handler before
  its first `await` and by nothing else; without the grant nothing sends to the host and nothing
  prompts.
- On Windows the server binds its port without `SO_REUSEADDR` (`OwnPortHTTPServer`): there the
  option lets any other socket that sets it too listen on the same address, each taking some of
  the connections, so another listener on 127.0.0.1:8790 (WSL's relay for a Docker container,
  a second server) could sit beside it unnoticed. Without it the one that binds second fails
  ("Cannot listen on ..."), and a restart still binds over the old server's TIME_WAIT
  (`test_own_port.py`). POSIX keeps the option.
- A client's model name (`model` in `/sync`) must match `MODEL_NAME_RE` and contain no `..`, else it
  gets `MODEL_NAME_HINT` and is never stored. A valid name is reduced by `canonical_model_name()`
  and resolved through `download_model_files()` — faster-whisper's own download, the MLX repo's on
  the Apple GPU, or, for a Kitsune name, `KITSUNE_REPOS` and `kitsune_download_plan()` — before it
  is loaded. A raw client string must never reach `WhisperModel()` or `kitsune_engine.load()`; only
  the operator's `--model` may be a folder, and it skips the download. `load_model()` hands
  `WhisperModel()` a folder, never a name (the operator's other `--model` values are downloaded
  the same way), once `safe_alignment_heads()` has made its `config.json` fit the decoder.
- A transcription backend is `transcribe()` and `detect_language()`, and nothing else in the server
  may know which one is loaded. `--device` names it, `resolve_device()` is the single place `auto`
  becomes one of `cuda`, `mlx` and `cpu`, and `canonical_model_name()` gives one set of weights one
  name whatever backend holds them, so neither the cue cache nor the popup splits by backend. The
  built-in `--model` is the backend's, not the machine's alone: `default_model_for()` answers
  `MLX_DEFAULT_MODEL` (large-v3-turbo) on the Apple GPU and `DEFAULT_MODEL` (large-v3) elsewhere,
  and a model chosen at setup outranks both. Detail: `docs/dev/server-runtime.md`, "How the Apple
  GPU works".
- A video's language is settled before its audio, not after. `declared_language(info)` reads
  YouTube's own `language` field; a video it names as something other than `--language` is refused
  in `Fetcher.download_once()` before a byte is downloaded, and one it names as `--language` never
  reaches the audio detector. The detector is the fallback for a video YouTube names nothing for.
  A refusal writes the same session state the detector writes and nothing to the cache.
  `--language-patience 0` must switch all of it off, the metadata refusal included.
- `server.py` imports without torch: PyTorch and transformers live in `server/kitsune_engine.py`,
  which `kitsune_engine()` loads by path and which imports torch only inside the functions that
  load and run a model (its pure helpers and `test_kitsune.py` need numpy alone). A Kitsune model
  is Japanese only (another `--language` is refused), has no language watch, no lyrics path and no
  initial prompt (`detects_language`, `sings`, `takes_prompt` are False); `process()` and
  `dump_words.py` read those flags, and `transcribe_options()` builds both callers' options.
  Quantised weights are unpacked at load (16-bit on a GPU, fp32 on the CPU): every precision runs on every machine, and
  `-w8a8` / `-w8a16` spellings (byte-identical files) are one model.
- The creator's subtitles (`--human-subtitles auto`, Japanese only): only yt-dlp's
  `info["subtitles"]` counts as a person's track, never `automatic_captions` (`ja-orig` among
  them) and never an upload that reads as recognition output (`human_subtitle_lines()`); a video
  YouTube names as another language gets none, and a track is never language evidence
  (`declared_language()` stays the only metadata the language watch reads). The request runs on its
  own thread, once per session, with the download's cookies; the audio never waits for it and a
  failure leaves Whisper alone. `assist_cues()` takes a line's text only where it aligns with what
  Whisper heard (`HUMAN_MIN_SIMILARITY`), else Whisper's cue stays; a line on its own times never
  displaces a Whisper cue. The record's `human_subs` and a cue's `src` are optional fields, no
  `CACHE_FORMAT` bump, and `covered` still means what Whisper has seen. Detail:
  `docs/dev/cue-building.md`, "Human subtitles".
- `enabled` is the master switch (popup header toggle, Alt+Shift+S). Off means nothing happens on
  YouTube pages: no `/sync`, no overlay, no native-caption hiding, no arrow keys, no mining (no
  `/sync` means no session the server attaches for, and no `mine`), no known word marked, no status badge switched, no `cardStatus` ask
  and no `deck` asked of the server (`wordColoursOn()` includes `enabled` in `content.js` and
  `background.js`). Only the toggle command keeps working.
- Anki sync after mining is the server's job; clients never call AnkiConnect `sync`. `AnkiWatcher`
  in `server.py` looks at `findNotes` `added:2` every 15 s (the first answer is the baseline,
  never synced for) and syncs 60 s after new ids, then 30 s after each sync began while they keep
  coming, one at a time on its own thread. `--anki-sync auto|off` and `--anki-url` decide it, off
  by default in the container unless `--anki-url` is given; `/health` reports it as
  `anki_sync: {state, last, error}`. The extension's `enabled` has no say in it. Detail:
  `docs/dev/server-runtime.md`, "How the Anki sync after mining works".
- The server attaches; the extension never writes to Anki. `Miner` in `server.py` gives a note
  Yomitan made its line's audio and picture, in empty fields only. The writes into a filled field
  are two. `grow_sentence()`: a sentence that is a fragment of the matched cue (Yomitan cuts at
  。！？) becomes the cue's row, escaped, with Yomitan's `<b>` kept and never past the newline
  seam; any other text stays. And, only with `/sync`'s opt-in `anki.context`
  (`Miner.mining_context()`), that sentence, or Yomitan's own when it is the whole cue, between
  the cues either side (`mining_neighbors()`: within `MINE_CONTEXT_GAP`, none across a newline
  seam), written only together with the clip of the same span; when one of the two changed
  meanwhile, the other gets what the line alone gives. A field that changed between the first
  read and the write is never written. The viewer's own mine reaches it as `/sync`'s `mine`. `addon/tests/settings.test.js` holds that no file in `addon/` names `updateNoteFields`,
  `storeMediaFile` or `addNote`, and that `browser.downloads` is used by `saveMine()` alone: the
  no-Anki fallback, which saves the line's `/clip` audio and the frame the tab drew at the mine to
  `Downloads/shisu-ko-mining` when the server's mine answer is `unreachable` or `off`. `--mine auto|off` decides it, off by default
  in the container unless `--anki-url` is given. Detail: `docs/dev/mining.md`.
- The server reads Anki; the extension makes no AnkiConnect call, has no AnkiConnect address and
  no permission dialog. The word colours' deck is `DeckIndexes` in `server.py` (on except in the
  container without `--anki-url`, `resolve_word_colours()`); its note reading (`wc_plain_word()`,
  `wc_pitch_of()`, `wc_kana_reading_of()`, `wc_status_of()`, ...) is a line-for-line port of
  words.js's, with JavaScript's string rules, and the golden test (`deck-golden.test.js` with
  `test_deck_golden.py`) plus `test_deck_index.py`'s run over random and boundary fields hold the two equal: a
  change to one is a change to both. The matcher (`buildIndex()`, `markWords()`, the particle
  ruling) stays in words.js alone; the server never marks a line. `background.test.js` greps
  `addon/` for AnkiConnect's port and actions. Detail: `docs/dev/word-colours.md`.
- The extension's permissions are pinned to the set the Chrome Web Store has published, 0.19.1's:
  `ALLOWED_PERMISSIONS` in `scripts/tests/build.test.mjs` holds both built manifests to it
  (`storage`, `downloads`, `tabs`, `notifications`; optional `nativeMessaging`; the YouTube and
  loopback hosts). Never add or remove a permission or host permission: a change in either
  direction sends a release to the store's manual review (`alarms` held 0.21.0 there), and only
  the owner decides one. Each permission needs a real use, since reviewers flag unused ones
  (`downloads`: `saveMine()`; `notifications`: the update notification).
- Overlay handlers (`onMineClick`, `onTranscriptClick`, `onSubtitleEnter`, `onSubtitleLeave`, the
  transcript's close button) act only on `ev.isTrusted` events. Server text reaches Anki's HTML
  fields only through `escape_html()` in `server.py`; the overlay shows it through `textContent`.
- Live streams run on the stream's media clock (`getProgressState().current`), never on
  `video.currentTime`. Every read or seek of the playhead goes through `playhead()` /
  `seekPlayhead()`.
- Runtime data lives in `~/.shisu-ko` (`SHISUKO_HOME` overrides it): `venv/`, `models/`, `cache/`,
  `config.json` (`write_config()`, `read_config()`, `resolve_default_model()`,
  `resolve_default_cookies()`: `model` and `cookies_from_browser`, the browser whose YouTube
  cookies every download sends; the Docker image never takes the latter, `in_container()` is
  `SHISUKO_CONTAINER` only, since toolbox and distrobox share the home folder's Firefox; and
  `engine`, whose `"rocm"` only a passed `server.py --probe-gpu` writes), `server-<port>.lock`,
  `server.log`, `update-check.json` (`UpdateChecker`), the AMD engine's `rocm/` (with its marker `shisuko-rocm.json`), `rocm-starts` and
  `next-model`, `anki-deck.json` (the word colours' automatic deck, `DeckIndexes.save_seen()`),
  the portal's `portal-state.json` (positions, the card setup, paired devices'
  token hashes), `portal.json` (an optional card override) and `portal-thumbs/`, and, on Windows,
  `native-messaging/shisuko.json` (Firefox's host manifest) and
  `native-messaging/shisuko-chrome.json` (Chrome's). Detail: `docs/dev/cue-building.md`, "Runtime
  data and the cue cache", and `docs/dev/server-runtime.md` for the AMD engine.
- With the AMD engine on Windows (`rocm_on_windows()`) every exit goes through `hard_exit()` /
  `finish()` (TerminateProcess), never `os._exit`, `sys.exit`, `raise SystemExit` or the
  interpreter's own exit, and a model is never freed (`KEPT_MODELS`; a model switch restarts the
  server through `next-model` and exit 3): CTranslate2's ROCm build hangs there otherwise.
  `test_rocm.py` holds that the two helpers hold `server.py`'s only exit calls.
- `rocm_engine()` sets `CT2_CUDA_ALLOCATOR=cub_caching` before the first ctranslate2 import, on the
  AMD engine only: without it the Linux build loses text or aborts on AMD cards.
- The AMD engine's pins (versions, URLs, sizes, SHA-256) live only in `PINS` in
  `server/amd_setup.py`; what `server.py` and `amd_setup.py` both hold (`ROCM_GUARD_LIMIT`,
  `ROCM_LINUX_LIBRARIES`, `ROCM_PLATFORMS`, `python_tag()`, `gfx_target()`, the marker check) must
  match, and the tests hold it. `amd_setup.py` is stdlib only, never imports `server.py`, and
  without `--yes` / `--probe` always exits 0: setup never fails on it.
- The tests never touch the real `~/.shisu-ko`: `_serverlib.isolate_home()` points `SHISUKO_HOME`
  at a temporary folder (one per pytest-xdist worker) before `server.py` is imported, and
  `conftest.py` fails the run when the real folder changed.
- The cue cache is forever. `CACHE_FORMAT` (6) is the only migration: `load_cache()` drops every
  older record whole before reading anything out of it, so a geometry change bumps it. Cue caches
  are reused only when model (compared canonically) and language match. `covered` always means
  "Whisper has seen this"; what a language-paused session only listens to goes into
  `Session.probed`, which is never written to `covered` or the cache. One recheck sits beside it:
  `App.old_record_sweep()`, stepped by the idle transcriber thread of the server's own `App` only,
  deletes a record without `"unheard_rule"` (`UNHEARD_RULE`) in whose unheard stretches
  `choose_path()` would now decode speech, read from the audio on disk (never a download), and
  marks any other; it never touches a record a session holds. Detail: `docs/dev/cue-building.md`,
  "Runtime data and the cue cache".
- The phone portal (`portal/`) answers nobody but loopback by default (`--mode local`). `--mode lan`
  answers only devices holding a token from pairing (a one-time code, rate-limited; only the
  token's hash is stored) and is the only mode that may listen on 0.0.0.0; `--mode tailscale` answers
  this computer's own Tailscale user's devices (`tailscale status`) or a paired token
  (`check_binds()`, `authorize()`). Every endpoint passes the Host check and the owner/token gate,
  except `/pair`, `/api/pair` and the pairing page's own files (`OPEN_PATHS`), which still take the
  Host check; POSTs are JSON only and refuse a foreign `Origin`. The portal never fetches a URL a
  client names: video streams are resolved by yt-dlp on the computer and reach the page only as
  opaque, expiring `/api/hls/<token>/` paths. Its only requests to YouTube under the viewer's account
  beyond yt-dlp's are the watch-history pings (`WatchReporter`), sent only with `--watch-history on`
  and a cookie browser (never in the container), and built from a signed-in player response's own
  tracking URLs, never from yt-dlp's `mark_watched`; what they carry is listed in `portal/README.md`,
  `docs/dev/portal.md` and `docs/amo/privacy-policy.md`, which change with them. It talks to the server only through `/sync`, `/clip`
  and `/health`, using `/sync`'s opt-in `words` and `deck` and its `retrying` / `retry_in` fields,
  and works without them. The page's word colours run the extension's own `addon/words.js`, which
  `portal.py` serves from the checkout (`WORDS_JS`), never a copy. It has no built-in card setup: a deck, note type and fields come from the
  page (or `portal.json`) or nothing is mined. Detail: `docs/dev/portal.md`.
- No absolute personal paths, no secrets and no `.env` in tracked files. `.env.example` documents it.
- Line endings: LF everywhere, CRLF only for `*.cmd` (`.gitattributes` enforces this).

## Subsystem map

**Cue building** (`server/server.py`; read `docs/dev/cue-building.md` first). `plan_window()` picks
the next window; `process()` runs `detect_speech()`, the language watch, `wants_lyrics()`,
Whisper, `retry_prompt_skips()` and `build_window_cues()`. Inside it `repair_lead_words()`
runs first, then `punctuate_words()`, the gates (`hallucination_reason()`, or `lyrics_reason()` on
a lyrics window), `build_cues()` and `merge_segments()`. Rules that must not regress:
- `repair_lead_words()` only ever slides a head **forward**.
- `merge_segments()` runs **before** `normalise_gaps()`.
- The merges ask `breaks_word()`, never `may_break()`: wired to `may_break()`, the merge forced a
  41-character, 8.1-second cue.
- A sentence-mark seam never gives way (`ends_sentence()`), in `merge_adjacent()` and
  `merge_segments()`; a merge that cannot give both a row is refused, and so is one whose second
  row does not end what it says (`finishes()`: its own mark, a pause, or nothing after it; never a
  Whisper segment end).
- `splice_segments()` decides what the prompted decode lacks by aligning text (`unheard_runs()`),
  never by time overlap.
- `server/tools/cue_stats.py`, `retranscribe.py`, `dump_words.py` and `replay_cues.py` measure a
  change; keep them working (`dump_words.py` decides every window as `process()` does).

**Human subtitles** (`docs/dev/cue-building.md`, "Human subtitles"; measurements in
`docs/subtitle-quality.md`, (f)). `Fetcher.start_human_check()` / `check_human_subtitles()` /
`read_human_track()`, `pick_human_track()`, `parse_json3()` / `parse_srv3()` / `parse_vtt()`,
`clean_subtitle_text()`, `unmarked_track()`; `assist_cues()` with `align_line()`,
`line_similarity()`, `aligned_cue()`, `split_long_line()`, `echoes()`; in `process()`,
`human_window_end()` and `lines_in_window()`; `App.apply_human_track()` for cues made before the
track arrived. `replay_cues.py --human` and `retranscribe.py --human` measure a change.

**Server runtime** (`docs/dev/server-runtime.md`). Live streams: `Fetcher.follow_live()`,
`LiveFollower`, `DashLiveSource`, `Session.live_audio`; live sessions are never cached. Model
switching: `App.request_model()` and `App.switch_model_if_wanted()`, run before every window,
never during one. The model on demand: `model_on_demand()`, `App.tend_model()` (after every
`pick_work()`), `idle_limit()`, `video_unfinished()`, `audio_on_its_way()` (with `window_span()`,
the planner's span before any audio), `load_on_demand()`, `free_model()`, `release_mlx_memory()`;
a fetched track is int16 (`decode_track()`, faster-whisper's own decoding steps), and
`audio_slice()` hands each window out as float32.
Backends: `resolve_device()` decides `cuda` / `mlx` / `cpu` once and
`load_model()` builds either a `WhisperModel` or an `MlxWhisperModel`, which presents the same two
methods over mlx-whisper; `server/mlx_beam.py` gives that path the beam search the library lacks.
Kitsune models: `kitsune_name()`, `kitsune_download_plan()`, `load_kitsune_model()`, and in
`kitsune_engine.py` `read_package()`, `dequantize()`, `ctc_spans()`, `attention_boundaries()`,
`KitsuneModel.transcribe()`. The Start button: `startServer()`, `askLauncher()` and
`launcherStatus()` in `background.js`, `parseStartOptions()` and `SHISUKO_START_OPTION_HELP` in
`addon/start-options.js`, `renderStartOptionsHint()`, `renderStartOptionsList()` (the (?) list)
and `checkOtherServer()` in `popup.js`, the native host's `handle()`,
`check_options()`, `lock_state()` and `launch()`, the instance lock `hold_instance_lock()` /
`try_lock()`, and the port `OwnPortHTTPServer`. The update
step: `server/update.py`, `POST /update`, exit code 4. The AMD engine (experimental):
`rocm_engine()` at import, the crash guard and `check_rocm_import()`, `hard_exit()` / `finish()`
and `entry_point()`, `run_probe_gpu()`, `server/amd_setup.py`. Launcher rules that must not regress:
- `run.cmd`: the update call and `goto loop` stay on one line, `:loop` keeps its name, `:update`
  sits directly above that line, and `set "SHISUKO_LAUNCHER=1"` sits directly after `:loop`.
- `run.sh`: everything stays in `main()`, the file ends with `main "$@"; exit`, and
  `export SHISUKO_LAUNCHER=1` sits inside `main()` before the loop.
- `update.py` always exits 0: the server must start even when the update fails.
- `setup.cmd` / `setup.sh`: `amd_setup.py` runs after the model download, on a line of its own
  whose exit code nothing reads (`|| true` in `setup.sh`).

**Mining** (`docs/dev/mining.md`). `electSyncTab()` in `background.js` picks the one tab whose
`/sync` reaches the server; it never names a tab that did not ask. In `server.py`,
`AnkiWatcher.poll()` hands new note ids to `Miner.notes_added()` (every second while a client mining
has paused, every 3 s while one plays: `Miner.poll_interval()`); `Premine` makes the clip and
picture of the line at a mining client's playhead before its card exists, and keeps the last 10
lines of 3 videos; `Miner.attach_new()` matches a fresh note to a watched session's cues
(`best_cue()`, the port of 0.21.1's `match.js`, `MIN_SIMILARITY` 0.6) and `Miner.attach()` writes
its empty fields, with the media made ahead or, failing that, made then; `Miner.mine_now()` takes
`/sync`'s `mine`; `FrameGrabber` takes the picture from YouTube's stream, in bounded ranges
(`FRAME_REQUEST_SIZE`: googlevideo trickles an open-ended one), or, when that stream will not
open, from the HLS media playlist's segment at that time (`hls_frame_segments()`,
`HlsFrameSource`: one whole segment, at most `FRAME_HLS_MAX_BYTES`). A mined card gets exactly the
cue unless `anki.context` asks for the cues either side: `Miner.clip()` cuts that cue's start to
end, `grow_sentence()` grows Yomitan's fragment to that cue and no further, and cues are never
rejoined by `seg`. In `content.js`, `ankiForSync()` builds
`/sync`'s `anki`, `mineCue()` / `pendingMine()` send a mine until `takeMined()` reads its answer.

**Word colours** (`docs/dev/word-colours.md`). `DeckIndexes` / `DeckIndex` in `server.py` read
the deck (`DECK_TTL` 30 s, `notes_added()` on a new note, `note_mined()` for the automatic deck)
into rows, which `/sync`'s `deck` carries; `syncRequest()` / `takeDeck()` / `deckEntries()` in
`background.js` keep them for every tab and `cardStatus()` hands them out as entries;
`addon/words.js` (`SHISUKO_WORDS`, pure) builds the index and marks words (`buildIndex()`,
`markWords()`); `pollWordIndex()`, `renderText()` and `refreshWordMarks()` in `content.js` draw
them, and the portal's `takeDeck()` / `fillCue()` do the same in the lyrics view. A particle never takes the colour of the word
before it: 領域まで reads `[領域]まで`. That is the owner's ruling; never re-add the rule that
coloured particles with the word before them.

**Updates and release** (`docs/dev/updates-and-release.md`). `UpdateChecker`,
`fetch_latest_release()` and `start_update_check()` in `server.py`; `checkFromHealth()`,
`noteHealth()`, `decideUpdate()` and `requestUpdate()` in `background.js`; `renderUpdate()` in `popup.js`; the workflows under
`.github/workflows/`, the Chrome Web Store's `cws-listing.yml` and `cws-schedule.yml` among them,
and `scripts/cws.mjs`.

**Phone portal** (`docs/dev/portal.md`). `portal/portal.py`: `Services` (`authorize()`, `pair()`,
`card()`, `mine()`, `media()`, `health()`), `PortalState` (positions, card, devices), `HlsProxy`
(`rewrite_master()`, `rewrite_media()`, segments, `frame()` with PyAV), `guess_fields()`,
`validate_card()`, `add_note_once()`. `portal/static/app.js` drives the page; `lib.js` holds the
pure parts (link parsing, the timing estimate and `unitTimes()`, `segmentWords()`, retries, the
resume rule, `STRINGS`).

**Build and tests** (`docs/dev/build-and-test.md`). `scripts/build.mjs` derives Chrome from the
Firefox source; `_serverlib.py`, `_loadBackground.js` and `_loadContent.js` load the code under test.

## Commands

Nix (x86-64 Linux with flakes, NixOS): `nix run . -- [options]` starts the server with CUDA
(`flake.nix`; CTranslate2 comes prebuilt from `cache.nixos-cuda.org`, onnxruntime is the CPU build
because only the VAD uses it). `nix run .#check`, `nix run .#tests`, `nix build .#addon`,
`nix develop` for a shell with Python, web-ext, Node and Deno. `.#server-cpu` is the CUDA-free variant.
Native server (Windows): `server\setup.cmd` once (it asks for large-v3 or small and downloads it),
then `server\run.cmd [options]`.
Native server (Linux/macOS): `bash server/setup.sh`, then `server/run.sh`. Its first menu choice is
whatever `server.py --default-model` prints, so an Apple GPU is offered large-v3-turbo and every
other machine large-v3.
Diagnostics: `server\run.cmd --check` (also says which backend `--device auto` picks, whether the
Start button's launcher is registered and which model a bare start runs).
This machine's built-in default model: `server.py --default-model` prints it and exits, ignoring
`config.json`, which is the choice it is about to be compared with.
Music videos: `--lyrics auto` (default) or `--lyrics off`; see `docs/dev/cue-building.md`.
The model in memory only while needed: `--model-idle-minutes N` (default 1; 0 loads it at the start
and keeps it); see `docs/dev/server-runtime.md`, "How the model loads on demand".
The creator's Japanese subtitles: `--human-subtitles auto` (default) or `off`; see
`docs/dev/cue-building.md`, "Human subtitles".
Model download with a progress bar: `server.py --download-model NAME`; see
`docs/dev/server-runtime.md`.
YouTube's sign-in: `run.cmd --save-cookies-from-browser firefox` (or `none`; on Nix
`nix run . -- --save-cookies-from-browser firefox`) remembers the browser whose cookies every
start sends; setup asks through `server.py --setup-cookies`.
Start-button launcher, with the venv's Python (`run.cmd` / `setup.cmd` and their `.sh` twins do
this themselves): `~/.shisu-ko/venv/Scripts/python server/native_host.py --register --verbose`
(`venv/bin/python` on Linux/macOS), `--status`, `--unregister`.
AMD GPUs (experimental, not yet tested on AMD hardware by the maintainer): setup offers the engine
where it finds an AMD card (next to an NVIDIA GPU only with `--yes`). By hand, with the venv's
Python: `server/amd_setup.py` (look, ask, install, test), `--yes` (no question; exit 1 unless the
engine ends up working), `--ignore-old-graphics` / `--ignore_old_graphics` (also a card the support
lists `SUPPORTED_GFX` / `WINDOWS_SUPPORTED` / `WINDOWS_UNSUPPORTED` rule out; `--yes` alone never
installs on one), `--probe` (test again; exit 1 when it fails), `--status`, `--remove`
(back to the default engine); see `docs/dev/server-runtime.md`.
Kitsune-Transcribe models (Japanese only, PyTorch): setup installs PyTorch for a Kitsune pick; by
hand, with the venv's Python: `server/kitsune_setup.py` (`--cpu`, `--force`, `--status`). Names:
`kitsune-0.6b` / `-0.3b` / `-0.1b` (bf16), plus `-fp16`, `-int8`, `-fp8`, `-nvfp4`, `-mxfp4`.

Phone portal: `server\portal.cmd [--mode local|lan|tailscale]` (Windows), `server/portal.sh`, or
`nix run .#portal`, with the server's venv; `--forget-devices` revokes every paired device. See
`docs/dev/portal.md`.

Docker: `docker\up.cmd`, `docker\logs.cmd`, `docker\down.cmd` (or `docker compose up -d` etc.).
`up.cmd` keeps a minimized "Shisu-ko WSL keep-alive" window open when Docker Engine runs inside
WSL, because WSL stops the distro (and Docker) seconds after the last WSL session ends.

Extension checks and browser packages:

```
for file in addon/*.js; do node --check "$file"; done
npx web-ext lint --source-dir addon
npx web-ext build --source-dir addon --artifacts-dir dist --overwrite-dest --ignore-files "tests/**"
npm ci
npm test
npm run build
npx playwright install --with-deps chromium
npm run test:browser
python -W error -c "import ast; ast.parse(open('server/server.py', encoding='utf-8').read())"
pip install -r server/requirements-test.txt
python -m pytest server/tests
python -m pytest portal/tests
node --test portal/tests/lib.test.js
```

`addon/manifest.json` is the Firefox source and remains directly loadable from `about:debugging`.
`node scripts/build.mjs` derives Chrome from it into `dist/chrome`; it never maintains a second
application copy. Chrome keeps only the first four suggested shortcuts, so a new command goes last.

Server check: `python -W error -c "import ast; ast.parse(open('server/server.py', encoding='utf-8').read())"`.

Automated tests (also run in CI via `.github/workflows/tests.yml`, no GPU/network/Firefox needed):

```
pip install -r server/requirements-test.txt && python -m pytest server/tests
node --test addon/tests/*.test.js
python -m pytest portal/tests && node --test portal/tests/lib.test.js
```

`python -m pytest server/tests` runs on up to 8 pytest-xdist workers (`conftest.py`,
`XDIST_WORKERS`; `-n 0` for one process); a command line naming only files or test ids runs in one
process. The one test that opens console windows (a real `start`, `test_native_host.py`) runs on
CI or with `SHISUKO_TEST_CONSOLES=1`; keep any new one behind `opens_consoles`. `npm test` runs
`addon/tests` and `scripts/tests` in one `node --test`. Detail: `docs/dev/build-and-test.md`,
"Parallel runs".

Test `server.py`'s pure functions by importing the module; register it in `sys.modules` before
`exec_module` because of `from __future__ import annotations` (`server/tests/_serverlib.py` does).
When adding a new setting or a new pure helper, add a matching test rather than only exercising
it manually.

Load the extension for manual testing via `about:debugging#/runtime/this-firefox` > Load Temporary
Add-on > `addon/manifest.json`. The content script can also be exercised outside Firefox by
concatenating a small `browser.*` shim with `content.css` and `content.js` and running it on a page
that contains `#movie_player.html5-video-player > video` with `?v=<video id>` in the URL.

## Gotchas learned the hard way

Full text: `docs/dev/invariants-and-gotchas.md`.

- AMO checks the listing texts only when a version is submitted to the listing; release notes and
  reviewer notes over 3,000 characters each are refused then, as 0.14.0 was.
- Chrome Web Store: API v2 only (v1.1 stops on 2026-10-15); a store version must be higher than
  the one before, and the store refuses the same version twice (a draft holding it is submitted by
  hand in the Developer Dashboard).
- Windows command lines are limited to about 32 KB. Put long scripts in files.
- Every `server.App` starts a `Transcriber` thread that never ends. Left running after its test,
  it picked work from that test's sessions with the next tests' monkeypatches in place, and
  `test_declared_language.py` failed now and again under xdist; `conftest.py`'s autouse
  `stop_transcribers` hands each test's threads a `StoppedApp` at its teardown.
- `run_check()` imports torch and transformers where they are installed
  (`kitsune_runtime_line()`): a `--check` test puts stand-ins for them in `sys.modules`, as for
  CTranslate2, or it costs a minute on Windows and asks the CUDA driver for a GPU.
- PyAV 19 dropped `av.open()`'s `metadata_errors`, which faster-whisper 1.2.1's `decode_audio()`
  still passes, so `decode_audio()` raises `TypeError` there (a fresh install gets PyAV 19: CI's
  Python 3.12 and 3.13 did). The server and the tools decode through `decode_audio_file()` (the
  tools' float32) and `decode_track()` (the fetch's int16), which run faster-whisper's own steps on
  a file opened without the option where PyAV refuses it; never call `decode_audio()` directly.
- CTranslate2 files a converted model's `alignment_heads` (`config.json`) by decoder layer without
  a bounds check, at every word-timed decode. kotoba-whisper's `-faster` conversions list
  large-v3's heads (layers 7 to 25) for a 2-layer decoder: the first window ended the server with
  an access violation (exit code -1073741819), the warm-up having decoded without word timings.
  `safe_alignment_heads()` rewrites such a list from `model.bin`'s shape (`ct2_decoder_shape()`)
  before the load. Detail: `docs/dev/server-runtime.md`, "A converted model's word-timing heads".
- The vertical docks set `text-orientation: upright`: Whisper writes digits, `?` and `!` in ASCII,
  which `mixed` lays on their side, and the presets' Japanese fonts give `…`, `ー` and the brackets
  their vertical forms. `text-transform: full-width` would turn only ASCII, but Chrome 152 still
  lacks it, and a span for tate-chu-yoko would break `renderText()`'s one-span rule.
- Hugging Face's xet backend stalled on Windows; the server sets `HF_HUB_DISABLE_XET=1`, plus
  `HF_HUB_VERBOSITY=error` and `HF_HUB_DISABLE_SYMLINKS_WARNING=1` before the import.
- yt-dlp needs a JavaScript runtime for YouTube: Deno 2.3+ (preferred) or Node.js 22+; it skips an
  older one as if it were missing. And it has needed Python 3.11 since 2026.10.26, so setup takes
  no older one (`YTDLP_MIN_PYTHON`).
- YouTube's "Sign in to confirm you're not a bot" needs a signed-in browser's cookies: the Start
  button passes no cookie option (its Start server options cannot name one), so the browser lives in `config.json` (`cookies_from_browser`), never
  taken in the Docker image (`SHISUKO_CONTAINER`; toolbox and distrobox do take it). Offer
  Firefox: Chrome and Edge on Windows lock their cookies away.
- Reordering a beam's KV cache must skip the cross-attention half. Those keys and values come from
  the audio, so every beam of one audio holds the same ones and permuting them changes nothing; on
  large-v3 the copy is about 1.2 GB per decoded token (1.1x realtime with it, 4.1x without, both on
  an idle machine). `rearrange_self_attention_only()` in `mlx_beam.py`.
- A speed measurement taken on an idle Mac describes nothing. The Apple GPU's memory is the
  browser's memory, and the browser is where the video plays: large-v3 ran a 38 s window in 13 s
  alone and 81 s with Chrome playing one video, which is below playback speed. Every MLX figure in
  these docs says whether a browser was running, and a new one must.
- `mlx_whisper.audio.pad_or_trim()` pads with `mx.pad`, which refuses a numpy array, so anything
  shorter than the 30 s encoder window has to be an `mx.array` first. Every language probe is
  shorter, and this broke the whole language watch in silence: a detector that raises is never what
  pauses a video, so the only sign was a line in the server log.
- YouTube's `automatic_captions` says nothing about a video's language: it lists some 157 of them
  for every video, because YouTube offers to machine-translate its own transcript into all of them.
  The uploader's declared default audio track, `info["language"]`, is the field that means
  something (`declared_language()`).
- On Windows the CUDA libraries come from the `nvidia-cublas-cu12` / `nvidia-cudnn-cu12` wheels;
  `add_nvidia_dll_dirs()` must run before `ctranslate2` is imported.
- GPU memory is often shared. `load_model()` picks `int8_float16` below 4.5 GB free VRAM. Exit codes:
  2 is a startup error not to retry, 3 asks for a restart (broken GPU context, a failed switch
  with no model left, and with the AMD engine a switch on Windows or an engine that does not load
  or sees no AMD GPU), 4 (`EXIT_UPDATE`, only from `POST /update`) runs `update.py` first.
- The AMD engine: a bad card or driver kills the process without a Python exception, hence the
  test in a child process (`--probe-gpu`) and the crash guard (`rocm-starts`). No RX 6000 on
  Windows (AMD's runtime has no gfx1030 kernels). Linux reads `LD_LIBRARY_PATH` only at process
  start (one re-exec, `SHISUKO_ROCM_REEXEC=1`). `ROCM_PATH`, `HSA_OVERRIDE_GFX_VERSION` and
  `HIP_VISIBLE_DEVICES` go where every start sees them, not in a terminal. It runs on HIP device 0.
- AnkiConnect: send requests without a `Content-Type` header and without an `Origin` (the server's
  `anki_connect()`: then AnkiConnect asks no `requestPermission`), find the newest card with
  `findNotes("added:1")`.
- `data_collection_permissions` in the manifest requires `strict_min_version` 140 or later.
- GitHub allows sixty unauthenticated API requests an hour per address, hence the server's one
  check a day, kept in `~/.shisu-ko/update-check.json` so a restart asks nothing, with a backoff
  after a failure. Never add a token. The extension asks GitHub nothing.
- `notifications` is required, not optional: the start-up notification has no popup to ask for
  a grant.
- `browser.downloads.download()` refuses `data:` URLs in Firefox. Build a `Blob`, pass
  `URL.createObjectURL()` from the background page, revoke it later; Chrome's service worker has
  no `createObjectURL` and takes the `data:` URL (`downloadBytes()`).
- Regular Firefox only keeps signed add-ons; unsigned builds are temporary installs only.
- Firefox kills an updated or reloaded extension's content script without running its code; its
  overlay stays in the page, so `ensureOverlay()` removes every `.shisuko-root` and
  `.shisuko-outside` first. Chrome's
  orphans keep running and shut themselves down (`runtimeAlive()`).
- A mined card's picture comes from YouTube's stream through yt-dlp (`FrameGrabber`), not from
  the browser: a DRM-protected video, or one yt-dlp cannot resolve, gets the audio alone. A DRM,
  live or no-stream verdict is kept for the stream's 4 hours; any other failed resolve for
  `FRAME_RETRY` (10 min), so a bot check or a network blip does not cost the afternoon's pictures.
  A direct URL can answer 403 while the same video's HLS playlist serves the frame (two of four
  anonymous resolves on 2026-11-28): the grabber then cuts it from the HLS segment at that time.
- The native server and the container both use port 8790; run one at a time.
- Firefox and Chrome run a `.cmd` native host through `cmd.exe`: the wrapper must print nothing
  (`@echo off` first), the host must accept the browsers' arguments (Firefox's two, Chrome's origin
  and `--parent-window=`), a child must `CREATE_BREAKAWAY_FROM_JOB`, and the launcher is named
  relative to `cwd` (cmd.exe splits a quoted path holding `&`, `(`, `^`).
- Chrome adds `runtime.sendNativeMessage` only once `nativeMessaging` is granted, while the
  service worker runs: `browser-api.js` looks it up on `chrome.runtime` at each use, never at load.
- `scripts/browser-smoke.mjs` waits for `#server-status` to read exactly `Server offline` and then
  `Server online`; keep those badge texts.
- The toolbar popup dies with the click that closes it: `flushSave()` sends before any `await`,
  sends only the `dirty` fields, and a focused field takes outside changes unless the viewer is
  typing (`typing()`). `saveSettings()` in `background.js` runs one save at a time (`saveChain`).
- YouTube's SPA keeps the watch page in the DOM: `findPlayer()` asks for `#shorts-player` on
  `/shorts/` first. `/sync` keeps going out during an ad, carrying `state.contentPlayhead`.
- The player's focused controls take the arrow keys (`KEY_SKIP_SELECTOR`). `jumpTarget()` answers
  null when there is no cue or the target lies in another covered range (`coveredRange()`).
- Left steps one line back wherever the playhead sits in the line. `leadIn()` takes the previous
  cue's end as a floor: the lead-in may eat silence and nothing else.

## Making changes

1. Keep `server.py` a single dependency-light file (stdlib + numpy + faster-whisper + yt-dlp + PyAV);
   PyTorch and transformers in `kitsune_engine.py`, imported lazily (server.py touches them only
   lazily too: `kitsune_runtime_line()` for `--check`, `release_torch_memory()`).
2. Bump `version` in `addon/manifest.json` and `VERSION` in `server/server.py` together, inside
   the change's last commit, with its entry in `docs/amo/release-notes.md`; the release notes and
   `reviewer-notes.md` must each stay within AMO's 3,000 characters (see "Release"; `npm test`
   fails otherwise).
3. Run the checks above, then test manually on a real YouTube video: subtitles appear, hover
   pauses, transcript panel works, and (with Anki running) a Yomitan card gets its audio and
   picture from the server within seconds, and Alt+Shift+M fills the newest card with a toast.
4. Update the README and the user pages in `docs/` (and `portal/README.md`) where they describe
   changed behaviour; keep this file's invariants current, and the matching `docs/dev/` file.
5. Commit with a descriptive message; do not commit `.env`, `dist/` or anything from `~/.shisu-ko`.

## Release

Full process: `docs/dev/updates-and-release.md`.

- Pushing a tag `v<version>` (on the merge commit, matching `addon/manifest.json`) runs
  `.github/workflows/release.yml`, which makes the release and its `.xpi` and nothing more; the
  finished release then starts `cws-listing.yml`, which submits it to the Chrome Web Store (below).
- `make_metadata.py` refuses a `release-notes.md` that does not mention the manifest's version, so
  bump the version and write its notes in the same change.
- **AMO's 3,000-character limit is a must-test.** `make_metadata.py` refuses release notes or
  reviewer notes over `NOTES_LIMIT`, and `scripts/tests/amo-metadata.test.mjs` holds the limit on
  every push. 0.14.0 was refused at submission (8,920 and 18,844 characters) and reached the
  listing as 0.14.1. The full reviewer text lives in `docs/amo/reviewer-guide.md`.
- A tag AMO has signed is never moved: fix forward with the next patch version.
- The public listing is `.github/workflows/amo-listing.yml`, run by hand
  (`gh workflow run amo-listing.yml -f tag=v<version>`) for the newest release only, never by a tag.
- web-ext runs pinned to one exact version (`web-ext@10.7.0`) in every workflow and in
  `publish-addon.cmd` / `sign-addon.cmd`.
- The actions run on Node 24, one major each across the workflows: `actions/checkout@v7`,
  `actions/setup-node@v7`, `actions/setup-python@v7`, `actions/upload-artifact@v7`,
  `softprops/action-gh-release@v3`. A new action gets its first Node 24 major in
  `release-workflows.test.mjs`. setup-node sets `package-manager-cache: false` in every job that
  holds a key or writes to the releases.
- Every release goes to the Chrome Web Store by itself: `.github/workflows/cws-listing.yml` uploads
  the release's own Chrome zip (the highest release, never rebuilt) through `scripts/cws.mjs`,
  store API v2 only, with the repository secret `CWS_SERVICE_ACCOUNT_JSON` and the repository
  variable `CWS_PUBLISHER_ID` (`docs/cws/README.md`); `cws-schedule.yml` runs it every three hours
  for a release that an older review held back.
- `cws-listing.yml` finds the release workflow by `release.yml`'s `name:` (`workflow_run`): rename
  both or neither.
- `scripts/tests/release-workflows.test.mjs` holds the split between the tag and listing workflows,
  and what `cws-listing.yml` and `cws-schedule.yml` run and do for each word the store gives.
- Rebuild the Docker image with `docker compose build`.
