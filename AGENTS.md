# AGENTS.md

Guidance for AI coding agents (and new contributors) working in this repository.
Read this before changing code; the README, `portal/README.md` and the user pages in `docs/`
(`install.md`, `guide.md`, `server.md`, `amd.md`, `troubleshooting.md`, `how-it-works.md`) are the
user-facing documents.
The detail behind every section lives in `docs/dev/` (index: `docs/dev/README.md`).

## What this project is

Shisu-ko shows live Japanese subtitles on YouTube in Firefox and Chrome. The extension is a client of
JuraCore, a local daemon on `127.0.0.1:8780` that speaks API v1 (contract in the JuraCore repository,
`api/openapi.yaml`; the move is `docs/juracore.md`). The phone portal is a JuraCore v1
client too. This repository still holds the old Python server until JuraCore replaces it, and
both clients still serve a viewer on it through a bridge, asked only when JuraCore does not
answer (see "Bridge to the Shisu-ko server" below). JuraCore has x86-64 Windows and Linux
installers. The Shisu-ko server remains available on those systems and on macOS.
The Shisu-ko server transcribes
the video's audio with Whisper (faster-whisper / CTranslate2, or MLX on the Apple GPU), or with a
Kitsune-Transcribe student (PyTorch, `server/kitsune_engine.py`), a little ahead of the playhead; the
extension renders the cues as real DOM text so Yomitan can scan them, and can mine a screenshot
plus sentence audio into the newest Anki card via AnkiConnect.

```
addon/        Firefox source extension, Manifest V3, plain JS; directly loadable without a build;
              a JuraCore v1 client (background.js holds the token and the sessions);
              legacy-server.js and legacy-popup.js: the bridge to the old server (temporary)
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
portal/       the phone portal, a JuraCore v1 client: portal.py (stdlib server; yt-dlp imported
              lazily), qr.py (the pairing QR code), static/ (the page; lib.js holds its pure helpers
              and every UI string), tests/ (fake_core.py: a fake JuraCore; ui_check.mjs: the page in
              headless Chromium); started by server/portal.cmd / portal.sh or `nix run .#portal`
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
- Bridge to the Shisu-ko server (temporary: it goes with `server/`). An updated extension must keep
  working for a viewer still on the old server, so each health check asks JuraCore first
  (`/v1/info`), then the old server's `/health` (the Shisu-ko server only: `ok`, a `version`, the
  model fields; `isShisukoHealth()`), else none (`chooseBackend()` in `legacy-server.js`; a verdict
  holds `BACKEND_TTL_MS`, "none" is never kept). JuraCore wins whenever it answers. The whole old
  path lives in `addon/legacy-server.js` (background) and `addon/legacy-popup.js` (popup), which
  answer in the shapes background.js gives for JuraCore, so `content.js` and `popup.js` stay one
  each; every hook elsewhere is marked `bridge:`. The old server gets
  `/sync` with `since` (the cursor carries the session and `next`), the viewer's mine as
  `/sync`'s `mine` until the mining log names its nonce, the deck rows on the holder's syncs,
  `/clip` for the Downloads fallback, the update badge, notification and banner (`POST /update`),
  and the Start button through the `shisuko` host when the `juracore` host is not registered.
  `serverUrl` is held to loopback as `coreUrl` is (`legacyBase()`). While the old server answers on
  x86-64 Windows or Linux, the popup's `#juracore-banner` and one notification per extension version
  (`NAG_KEY`) point to `docs/juracore.md` (`MIGRATION_URL`). Platform information
  (`runtime.getPlatformInfo()`, `supportsJuraCore()`) guides the offline text and migration prompt.
  The old server's opt-in mining context travels through `anki.context`. Tests:
  `addon/tests/legacy.test.js` with `_fakeLegacy.js`, the bridge section of `popup.test.js`, and the
  smoke's fixture old server. The portal's bridge is `portal/legacy.py` (below).
- The extension speaks JuraCore's API v1 (`addon/background.js`) and, through the bridge alone,
  the old server's API. Every JuraCore request goes
  to `coreBase()`, which keeps the `coreUrl` setting on `http://127.0.0.1` or `http://localhost`
  (any port; the pinned loopback host permissions carry none) and falls back to `:8780`. The token
  (`jct_…`, from `POST /v1/clients/request` and its poll, kept in storage.local under
  `juracoreAccess`) and the request's secret never reach the content script or the popup
  (`publicAccess()`). The token goes only to a server that proved itself (`proveServer()`: `GET
  /v1/proof` with the grant id kept from the approval and a fresh nonce, no token; the MAC checked
  with WebCrypto in constant time against the port connected to; held until a request fails to
  connect), else nothing is sent and the tab and popup say "JuraCore could not be verified". The
  access request's secret is held the same way: every poll is preceded by `GET
  /v1/proof?request=<id>&nonce=` and goes out only when the MAC, keyed by the secret's SHA-256,
  matches (`proveRequest()`); a proof the server does not know is a request gone. A 401 drops the token and asks again; a deny, a request nobody answered or a
  429 is asked again only from the popup's "Ask again". `/v1/info`'s `contract` must be `1.x` and a
  feature runs only on an advertised capability, a word of `/v1/info`'s open lists
  (`source_kinds`, `view_kinds`, `needs`, `actions`, written `source:youtube`, `view:cues`,
  `need:around`, `action:anki.mine` in `capable()`) and a granted scope (`gate()`); a missing one is
  said, never guessed around, and no version is ever compared. Request bodies are rebuilt from the contract's keys (`mineBody()`,
  `enrichmentBody()`): JuraCore refuses unknown fields. `addon/tests/_fakeCore.js` is the fake
  daemon the background tests and `scripts/browser-smoke.mjs`'s fixture follow.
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
  answer only. If yt-dlp reports expired cookies and both signed-in media requests return HTTP
  403, `download_anonymous()` tries once in a temporary directory. A failed anonymous attempt
  leaves the signed-in error and partial audio in place. Detail: `docs/dev/server-runtime.md`.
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
  no remote request: its `fetch()` calls go to JuraCore (`coreRequest()`) and, in the bridge, to the
  old server (`legacyRequest()`, `legacyClip()`), both on loopback, and its one WebSocket is
  JuraCore's event stream at `coreBase()` (`keepEvents()`); the only remote addresses in the
  code are the release page and the migration page, links opened on a click (`settings.test.js`,
  and `scripts/browser-smoke.mjs`'s request log). JuraCore's desktop program handles its own
  terminal update check. The old server's daily anonymous `GET` of GitHub's `releases/latest`
  (`UpdateChecker`, `/health`'s `latest`) feeds the bridge's badge, notification and banner while
  that server answers; `docs/amo/` states both. On Chrome, the package carries no `key` or
  `update_url` (`scripts/tests/build.test.mjs`), a Web Store install is updated by the store
  (`CHROME_STORE_ID` in `popup.js`) and an unpacked build (the release's zip, `dist/chrome`) only
  by the viewer loading a newer one; this has no counterpart in `docs/amo/`, which is the AMO
  listing's text.
- The Start button asks the native host `juracore` (`NATIVE_HOST` in `background.js`), which
  the Windows and Linux installers or Nix setup register. It launches the installed JuraCore
  with fixed arguments. See JuraCore's `docs/install.md` for registration. When
  the browser says `juracore` is not registered, the bridge asks the old native host
  (`server/native_host.py`, name `shisuko`, `LEGACY_NATIVE_HOST`). It answers only `status` and `start`. It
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
  YouTube pages: no sync, no overlay, no native-caption hiding, no arrow keys, no mining (the
  background closes every session the moment the switch goes off, `closeAllSessions()`, and with
  them their enrichment registrations; no `POST /v1/actions/anki.mine`), no known word marked, no status badge
  switched, no `cardStatus` ask and no deck asked of JuraCore (`wordColoursOn()` includes `enabled`
  in `content.js` and `background.js`). Only the toggle command keeps working.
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
  seam. With `/sync`'s opt-in `anki.context` (`Miner.mining_context()`), it places the
  sentence between nearby cues (`mining_neighbors()`, within `MINE_CONTEXT_GAP`, respecting
  newline seams). It writes the expanded sentence together with the clip of the same span.
  If either field changed meanwhile, the other gets what the cue alone gives. A field that
  changed between read and write stays as it is. The bridge sends the viewer's mine as
  `/sync`'s `mine`. With JuraCore, the extension registers the elected tab's session for enrichment (`PUT /v1/sessions/{id}/anki`, the popup's fields as `ankiForSync()`
  builds them; `DELETE` when it sends none; every sync is the heartbeat), and the viewer's own mine
  is `POST /v1/actions/anki.mine` (`mineCue()` / `pumpMine()` in `content.js`): one 128-bit hex
  operation id per user action, repeated with the same body while JuraCore answers 202, `attach:
  {newest: true}` explicitly (or `create` from the popup's `mineTemplate`, never a built-in
  layout, and with the popup's field names as `attach.fields`, since the registration ends with the
  session), the selection anchored on the video's source id and the view's definition `{kind:
  "cues"}`, the cue's item id, the times and text the viewer saw, and the session only as a hint
  (`mineBody()` / `anchorMine()`; no cursor), so a mine holds after its session closed; a 404 for
  the source after a daemon restart resolves the video again once. `stale_item` refetches the
  whole list. `addon/tests/settings.test.js` holds that no file in `addon/` names `updateNoteFields`,
  `storeMediaFile` or `addNote`, and that `browser.downloads` is used by `saveMine()` alone: the
  no-Anki fallback, which saves JuraCore's clip of the line and the frame the tab drew at the mine
  (JuraCore's frame when the tab could not draw one) to `Downloads/shisu-ko-mining` when JuraCore
  answers `anki_unavailable` or `not_implemented`, has no mining capability, or withheld
  `anki.write`. On the old server `--mine auto|off` decides it. Detail: `docs/dev/mining.md`.
- The server reads Anki; the extension makes no AnkiConnect call, has no AnkiConnect address and
  no permission dialog. With JuraCore the extension reads the rows from `GET /v1/deck` (`since` the
  token held, at most every `DECK_POLL_MS`, `refreshDeck()`), the same `[id, word, reading, status,
  pitch]` rows `deckEntries()` hands `buildIndex()`. The old server's word colours' deck is `DeckIndexes` in `server.py` (on except in the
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
  (`downloads`: `saveMine()`; `notifications`: the notice that JuraCore waits for the viewer to
  allow Shisu-ko, `ACCESS_NOTIFICATION`, and in the bridge the old server's update notification and
  the one notice of the move). The loopback hosts carry no port and so cover JuraCore's 8780 and
  the old server's 8790 both.
- Overlay handlers (`onMineClick`, `onTranscriptClick`, `onSubtitleEnter`, `onSubtitleLeave`, the
  transcript's close button) act only on `ev.isTrusted` events. Server text reaches Anki's HTML
  fields only through `escape_html()` in `server.py`; the overlay shows it through `textContent`.
- Live streams run on the stream's media clock (`getProgressState().current`), never on
  `video.currentTime`. Every read or seek of the playhead goes through `playhead()` /
  `seekPlayhead()`.
- A session opens on the video's descriptor (`{kind: "youtube", id}`), which JuraCore resolves in
  the same call and answers as `resolved`; each video's source id is kept with the sessions
  (`videoSources`) for its mines. A session's need is the playhead (`{around, paused}`,
  `aroundNeed()`), restated on every sync, and it reads one view, `cues` under the name `CUE_VIEW`
  ("subs"), which `content.js` keeps a copy of (`popup-copies.test.js`). The status line decides on
  the sync's `status.done` and `status.working` (`statusOf()`); `state` only names a known step.
- A cue on the page is a view item: its opaque string id (`cue.key`, never parsed) under a
  page-local numeric `cue.id` that is never reused (`state.nextCueId`, `state.cueKeys`). The tab
  sends the view's cursor of the last answer it applied (an opaque string) and applies the diff
  (`applyCues()`: `full` drops everything; else `remove`, then `add`, an id already held making
  way). The client half
  of the core's diff property is `content.test.js`'s "rebuilt from diffs" test. Coverage spans of
  two results that touch are one range (`coveredSpans()`).
- Runtime data lives in `~/.shisu-ko` (`SHISUKO_HOME` overrides it): `venv/`, `models/`, `cache/`,
  `config.json` (`write_config()`, `read_config()`, `resolve_default_model()`,
  `resolve_default_cookies()`: `model` and `cookies_from_browser`, the browser whose YouTube
  cookies downloads send first; the Docker image never takes the latter, `in_container()` is
  `SHISUKO_CONTAINER` only, since toolbox and distrobox share the home folder's Firefox; and
  `engine`, whose `"rocm"` only a passed `server.py --probe-gpu` writes), `server-<port>.lock`,
  `server.log`, `update-check.json` (`UpdateChecker`), the AMD engine's `rocm/` (with its marker `shisuko-rocm.json`), `rocm-starts` and
  `next-model`, `anki-deck.json` (the word colours' automatic deck, `DeckIndexes.save_seen()`),
  the portal's `portal-state.json` (positions, the mining choice, paired devices'
  token hashes), `portal-juracore.json` (its JuraCore token or pending request, 0600),
  `portal.json` (an optional mining override) and `portal-thumbs/`, and, on Windows,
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
  `docs/dev/portal.md` and `docs/amo/privacy-policy.md`, which change with them. It talks to
  JuraCore's API v1 on loopback; `portal.py` itself names no AnkiConnect action
  (`test_the_portal_talks_to_no_ankiconnect`). Bridge to the Shisu-ko server (temporary, delete with
  `server/`): while JuraCore does not answer and the old server's `/health` does (`ok`, `version`,
  `launcher`), `portal/legacy.py` serves the page from it in the JuraCore path's shapes: `/sync`
  with `words: true` and `deck`, `/clip`, the picture with PyAV, and cards through AnkiConnect
  (`--anki`) with `add_note_once()`, from the old `card` in `portal-state.json`. JuraCore wins
  whenever it answers. A `Services` without `args.server` never falls back. It is a native client (`Core`):
  it asks for `transcribe`, `anki.read` and `anki.write` as `Shisu-ko portal`, keeps the token in
  `portal-juracore.json` (0600, `write_private_json()`), sends no `Origin`, sends the token only over
  JuraCore's own Unix socket (`--core-socket`, `socket_ready()`) or over TCP after `GET /v1/proof`
  matched `proof_mac()` for a fresh nonce (else `unverified`, nothing sent; `prove()`), polls an
  access request over TCP only after `GET /v1/proof?request=` matched for its secret (`proof()`),
  drops the token on a 401 and asks again, and says "waiting for JuraCore access" in its log and on the page until allowed.
  `--core` is loopback only (`core_address()`). The phone never sees the token, the request's
  secret, a JuraCore session id or JuraCore's address, and the core is never exposed through the
  portal. A feature runs only on an advertised capability, a listed kind (`source_kinds`,
  `view_kinds`, `needs`, `actions`) and a granted scope (`Core.require()`); a missing one is said.
  Request bodies carry the contract's keys only (JuraCore refuses unknown fields; `fake_core.py`
  speaks `api/openapi.yaml` and refuses them too). One JuraCore session per page and video
  (`ViewerSession`), opened from the video's descriptor with the playhead as `need: {around}` and
  one view, `subs: {kind: cues, words: true}`; item ids become page ids never reused within it, and
  the page's own view cursor is passed on unchanged. The page branches on `status.done` /
  `status.working` for any state it has no words for. A mine is one `POST /v1/actions/anki.mine`
  create whose body is built once per job id and resent as it is while JuraCore answers 202; the
  selection is `{source, session, view: {kind: cues, words: true}, item, range, text}`, never a
  cursor, and a line the session no longer holds is `stale_cue` before anything is written
  (JuraCore's own check is `stale_item`). The page's word colours run the
  extension's own `addon/words.js`, which `portal.py` serves from the checkout (`WORDS_JS`), never
  a copy. It has no built-in card layout: a JuraCore card template, chosen or set up in the page (or
  named in `portal.json`), or nothing is mined. The portal's own template is a layout, a template
  string per field: a field holding exactly a role's marker is that role (`split_layout()`); every
  other field is rendered at the mine through the Yomitan API and sent as `create.fields`, the bold
  word as `create.highlight`, and the files those fields reference (Yomitan's word audio and
  dictionary images) as `create.media`, bytes from the same Yomitan answer, never a URL, only the
  referenced ones, within JuraCore's limits and kinds (`media_for()`); the portal never writes to
  Anki itself. Detail: `docs/dev/portal.md`.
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
`KitsuneModel.transcribe()`. The Start button: `startServer()` and
`launcherStatus()` in `background.js`, `parseStartOptions()` and `SHISUKO_START_OPTION_HELP` in
`addon/start-options.js`, `renderStartOptionsHint()`, `renderStartOptionsList()` (the (?) list)
in `popup.js`, `checkOtherServer()` in `legacy-popup.js`, the legacy native host's `handle()`,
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
rejoined by `seg`. The bridge translates the mine to `/sync`.
In `content.js`, `ankiForSync()` builds the session's enrichment registration.
`registerEnrichment()` in `background.js` sends it.
`mineCue()` / `mineRequest()` / `pumpMine()` / `takeMine()` drive one `POST /v1/actions/anki.mine` operation.

**Word colours** (`docs/dev/word-colours.md`). `DeckIndexes` / `DeckIndex` in `server.py` read
the deck (`DECK_TTL` 30 s, `notes_added()` on a new note, `note_mined()` for the automatic deck)
into rows, which JuraCore's `GET /v1/deck` answers; `refreshDeck()` / `takeDeck()` /
`deckEntries()` in `background.js` keep them for every tab and `cardStatus()` hands them out as entries;
`addon/words.js` (`SHISUKO_WORDS`, pure) builds the index and marks words (`buildIndex()`,
`markWords()`); `pollWordIndex()`, `renderText()` and `refreshWordMarks()` in `content.js` draw
them, and the portal's `takeDeck()` / `fillCue()` do the same in the lyrics view. A particle never takes the colour of the word
before it: 領域まで reads `[領域]まで`. That is the owner's ruling; never re-add the rule that
coloured particles with the word before them.

**Updates and release** (`docs/dev/updates-and-release.md`). `UpdateChecker`,
`fetch_latest_release()` and `start_update_check()` in `server.py` (the extension has no update
code any more); the workflows under
`.github/workflows/`, the Chrome Web Store's `cws-listing.yml` and `cws-schedule.yml` among them,
and `scripts/cws.mjs`.

**Phone portal** (`docs/dev/portal.md`). `portal/portal.py`: `Core` (JuraCore's access flow,
`call()`, `require()`, `public()`), `ViewerSession` and `page_sync()` (a JuraCore session as the
page sees it), `Services` (`authorize()`, `pair()`, `sync()`, `deck_for()`, `in_deck()`,
`templates()`, `mine()` / `mine_request()`, `render_extras()` / `anki_fields()`, `save_card()`,
`media()`, `health()`), `core_failure()`, `PortalState` (positions, the mining choice, devices),
`HlsProxy` (`rewrite_master()`, `rewrite_media()`, segments), `validate_mining()`,
`template_body()`, `split_layout()`, `guess_fields()`, `utf16_span()`, `media_for()`, `media_name()`. `portal/static/app.js` drives
the page; `lib.js` holds the pure parts (link parsing, the timing estimate and `unitTimes()`,
`segmentWords()`, `cueDiff()`, retries, the resume rule, `STRINGS`).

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
`nix run .#portal`, with the server's venv; `--core host:port` names JuraCore (default
`127.0.0.1:8780`); `--forget-devices` revokes every paired device. See `docs/dev/portal.md`. The
page in headless Chromium against a fake JuraCore: `portal/tests/ui_check.mjs` (how to run it is at
its top; never on ports 8780, 8790 or 8791).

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
- Firefox's default policy for an MV3 extension's pages carries `upgrade-insecure-requests`, and
  Firefox applies it to a WebSocket even on loopback (`fetch()` to loopback is exempt): the
  background's `ws://127.0.0.1` became `wss://` and closed with 1015. The manifest states
  `content_security_policy.extension_pages` as `script-src 'self'` alone; the Chrome build drops
  the key and keeps Chrome's default (`settings.test.js`, `build.test.mjs`).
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
- Chrome puts `runtime.sendNativeMessage` only into contexts started after the `nativeMessaging`
  grant: the service worker running then and the popup that asked never get it (Chromium 156,
  Chrome for Testing 153, measured). The popup loads itself again after its grant
  (`START_AFTER_RELOAD`) and relays the worker's native messages (`relayNativeMessage()`,
  `relayNative()` in `background.js`); `browser-api.js` still looks the method up at each use.
- `scripts/browser-smoke.mjs` waits for `#server-status` to read exactly `JuraCore offline`, then
  `Server online` (its fixture old server, with the move banner and notification), then
  `Waiting for access` (its fixture JuraCore approves at the first poll), then `JuraCore online`;
  keep those badge texts. It names a closed port as the old server's address until the fixture's,
  so a run never reaches a real server on 8790.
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
2. Bump `version` in `addon/manifest.json` and `VERSION` in `server/server.py` together, inside the
   change's last commit (`scripts/tests/build.test.mjs` holds them equal while the bridge lives), with its entry in
   `docs/amo/release-notes.md`; the release notes and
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
