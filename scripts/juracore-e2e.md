# Running the extension against a real JuraCore

The unit tests use a fake daemon (`addon/tests/_fakeCore.js`) and the browser smoke a fixture one
(`scripts/browser-smoke.mjs`). Both follow `api/openapi.yaml` as this branch reads it. This is how
to check the extension against the real daemon instead.

## 1. Start a throwaway daemon

From a JuraCore checkout (or with its built `juracore` binary):

```
juracore serve --port 8780 --data-dir /tmp/jc-e2e
```

It prints its URL and the credential file. A separate `--data-dir` keeps your real grants and
settings out of it. Another port works too; set it as the extension's *JuraCore address*.

## 2. Load the extension

- Firefox: `about:debugging#/runtime/this-firefox` → Load Temporary Add-on → `addon/manifest.json`.
- Chromium: `npm run build:chrome`, then load `dist/chrome` unpacked, or let Playwright do it:

```
CHROMIUM_PATH=$(env -u LD_LIBRARY_PATH nix build nixpkgs#chromium --no-link --print-out-paths)/bin/chromium \
  node -e '...launchPersistentContext with --load-extension=dist/chrome --mute-audio...'
```

Always pass `--mute-audio` to a browser you launch for this.

## 3. Approve the access request

Open the popup. It must read *Waiting for access*. Then:

```
juracore clients list --data-dir /tmp/jc-e2e
juracore clients approve <r_… id> --always --data-dir /tmp/jc-e2e
```

Within two seconds the popup must read *JuraCore online* with the daemon's version and contract.

## 4. What to check, and what each proves

| Check | Proves |
|---|---|
| `juracore clients list` shows the request's origin as `moz-extension://…` / `chrome-extension://<id>` | the background's fetch carries the extension's `Origin` (the token is bound to it) |
| A YouTube video shows subtitles, or the status line names what JuraCore lacks | source resolved, session open with its need and cue view, sync with the view's cursor, capability and kind gating |
| No 403 `origin_denied` in the daemon log on GET requests | Firefox and Chrome send `Origin` on the background's GETs too; if one does not, every token-bound GET fails and this is the first thing to fix |
| With Anki and AnkiConnect running, a Yomitan card gets its audio and picture | the enrichment registration and its heartbeat |
| Alt+Shift+M fills the newest card once, even with the network slowed | `POST /v1/actions/anki.mine` on the line's view item, the 202 repeat with one operation id |
| `juracore clients revoke <grant>`: the popup goes back to *Waiting for access* | 401 drops the token and asks again |
| Word colours on: words coloured by the deck | `GET /v1/deck` with `since` |
| The model field suggests the daemon's models | `GET /v1/models` under the `models` scope |

## 5. Clean up

Stop the daemon and remove `/tmp/jc-e2e`. Remove the extension's stored token with the popup
closed: `browser.storage.local.remove("juracoreAccess")` from the extension's console, or remove
and reload the temporary add-on.

## First run (2026-10-31, Chromium 156, JuraCore 0.0.0 built from the design branch)

Capabilities advertised: `clients settings sessions sources.youtube events deck`.

| Check | Result |
|---|---|
| Popup reads *Waiting for access*; `clients list` shows "Shisu-ko", the description, `Chrome extension <id>`, the five scopes | passed |
| `approve --always`: popup reads *JuraCore online*, detail "JuraCore 0.0.0 · contract 1.0 · JuraCore cannot transcribe (it has no transcription engine) yet" | passed |
| A watch page: session opened and synced (POST), status line "JuraCore has no transcription engine yet: no subtitles will come" | passed |
| Model hint without the `models` capability: "JuraCore does not list its models yet…" | passed |
| `clients revoke`: the popup and the tab go back to *Waiting for access*, a new request is pending | passed |
| Word colours: `GET /v1/deck` | **failed: 403 `origin_denied`, "this token was granted to another origin"** |

The failure is the daemon's exact `Origin` binding (`trust.rs`, `authenticate()`): the GETs of
Chrome's service worker reach it without the extension's `Origin` (a GET to a host the extension
has permission for is not a CORS request to Chrome, which then sends none), so every
token-bound GET (`/v1/deck`, `/v1/models`, `/v1/sources/{id}/clip|frame`, `/v1/mine/{id}`) is
refused while the POSTs pass. The extension cannot set `Origin`. The fix belongs in JuraCore: accept
a request without `Origin` for a grant bound to a browser extension's origin (a web page's
request with the token always carries its own `Origin`, which stays refused; a program on this
computer is outside the threat model in trust.md). Firefox's behaviour is not yet measured.

That daemon has since been fixed: a grant bound to an extension's origin takes requests without
`Origin` (the run below).

## Second run (2026-10-31, JuraCore dev cfe6cb7 on the GPU, large-v3)

The dev bundle did not build at cfe6cb7 (the settings page's contract test finds
`ui/src/api/schema.d.ts` stale); the daemon ran from the same derivations with that one check
skipped. Data in a throwaway folder; the Anki URL pointed at a closed port except for mining.

Firefox 159, headless, through `web-ext run` with
`--arg=--headless --arg=--remote-debugging-port=<port>` and `MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1`
(so a WebDriver BiDi client can read the popup page), the popup and the video as `--start-url`s,
and `extensions.webextensions.uuids` set to fix the add-on's UUID (the JSON quotes escaped). No
window on screen and no keystrokes; BiDi `script.evaluate` reads the page's DOM.

| Check | Result |
|---|---|
| Content script before approval | "Shisu-ko: JuraCore asks you to allow Shisu-ko…"; `clients list` shows "Firefox extension, installation <uuid prefix>" and the add-on id as a claim |
| Popup | *Waiting for access*, then *JuraCore online*, "JuraCore 0.0.0 · contract 1.0" |
| First subtitle after approval | about 10 s on an uncached 3-minute video (first window, cold); 2 s on a stretch already transcribed |
| Subtitles | ordinary text in `.shisuko-subtext`, following playback (`きょう開いた会見、…`, then the next lines two seconds apart) |
| Transcript panel | 69 lines, 0:00 to 5:42, on the popup's switch |
| Forward seek to 2:00:00 (a page load with `&t=7200`) | subtitle 4.2 s after the load, from a window decoded for it |
| Master switch off | overlay hidden; no window decoded in the next 30 s (one every few seconds before). The daemon logs no session close, so the DELETE itself is shown by the unit tests |
| Master switch on again | a new session refilled the transcript (71 to 102 lines) |

YouTube's own player in headless Firefox fails about 45 s after each load or seek ("Something went
wrong"), so every check above ran within that time of a page load.

Chromium 156 through Playwright, same daemon: *Waiting for access*, approval, *JuraCore online*;
the model field suggests `large-v3` (`GET /v1/models`, so GETs pass now); on a Japanese news video
the first subtitle 8.5 s after the page load (5 s of it the script's own wait), following playback,
51 transcript lines, the active line highlighted. One video's player failed outright in headless
Chromium; there JuraCore's language pause showed ("hearing en": YouTube names that video English).

Mining, Chromium, auto-attach off so only the explicit mine writes: a note made with AnkiConnect
`addNote` (Jura Note, Default, tag `juracore-verify`), then the pickaxe on a transcript line. Toast
"Added SentenceAudio + Sentence to the newest Anki card"; the note's Sentence grew from Yomitan's
fragment to the whole cue with the `<b>` kept, and SentenceAudio got a 4.04 s clip (the cue plus
200 ms each side). **No picture was attached**, and the daemon logged nothing about it; its frame
endpoint answered a 1280x720 JPEG for the same source and time. That is JuraCore's attach, not the
extension (the registration named `Picture` and the audio came from the same registration). The note
and its media were deleted after; none remain.

## Word colours with a real deck (2026-10-31, JuraCore dev 07696ab)

The bundle built as is. Anki was the real one, read only: sync after mining and enrichment off,
no write of any kind. `GET /v1/anki/decks` listed the decks; the popup's deck field named one of
721 notes (712 learned, 5 new, 3 learning, 1 suspended), and its hint read "Looking at <deck>".
Chromium 156 on a Japanese news video: 27 transcript lines, 10 `shisuko-word` spans, every one
`data-status="learned"`, as the deck's rows say. Eight were the deck's own words (かなり, 範囲,
程度, 先ほど, 攻撃) and two were forms the matcher derives (評価して from 評価, いただきたいんです
from いただく). A line read `<span learned>かなり</span>広い<span learned>範囲</span>に…`:
the rest stayed plain text. The screenshot shows them in the learned colour in the transcript.

## Proving the server (2026-10-31, JuraCore dev d0774da)

The bundle as built, a throwaway data dir, Anki at a dead port. Chromium 156 through Playwright,
a watch page served by the harness, its video JuraCore's to fetch.

| Step | Result |
|---|---|
| Approve | the proof passed; popup *JuraCore online*; the tab's sync went through ("Fetching audio…") |
| Stop the daemon | tab "JuraCore is not running…", popup *JuraCore offline* |
| A Python squatter on 8780, answering `/v1/info` like JuraCore and `/v1/proof` with a MAC it cannot make | popup *JuraCore not verified*, tab "Shisu-ko: JuraCore could not be verified"; in 12 s it saw 24 requests (6 `/v1/info`, 18 `/v1/proof`), **none with an Authorization header** |
| Start the daemon again | proved anew, popup *JuraCore online*, the tab back to "Transcribing…" |

The extension has no events socket yet, so "prove before opening it" has nothing to guard today.

## The contract of sources, needs and views (2026-11-04, JuraCore dev 0adb43c)

The daemon built with `cargo build -p juracore`, the faster-whisper engine from the Nix store
through `JURACORE_ENGINES`, yt-dlp, Deno and ffmpeg on `PATH`, models read from the old server's
Hugging Face cache (`--hf-cache`, `--no-downloads`), a throwaway data dir, Anki at a dead port, on a
free port set as the extension's JuraCore address. Chromium 156 through Playwright, headless and
muted, a throwaway profile; the watch page a real one, its video an uncached 34-minute press
conference.

| Check | Result |
|---|---|
| Access | popup *Waiting for access*; `clients list` shows the Chrome extension's origin and the five scopes; `approve --always`; *JuraCore online*, "JuraCore 0.0.0 · contract 1.0" |
| Session | `POST /v1/sources {kind: youtube, id}`, then a session with `need: {around}` and `views: {subs: {kind: cues}}`; the first sync `views: {subs: null}` answered `full`, then diffs against the cursor sent (`c_1`, `c_2`, …) |
| First subtitle | 18.5 s after playback began (the audio fetched first); then a new line every few seconds with playback |
| Transcript panel | 52 lines, 0:15 to 3:43 |
| Seek to 25:00 in the same page | the next syncs sent `need: {around: 1500}` and read `transcribing`; the daemon decoded [1499.5, 1519.5]; the third answer brought `coverage` [1499.5, 1519.5] and a diff adding 5 items. A line on screen at the new playhead 2.5 s after the seek; the transcript jumps from 3:43 to 24:59 |
| Mine | `POST /v1/actions/anki.mine`, `attach: {newest: true}`, the selection `{session, view: subs, item: "<tag>:52", cursor: "c_43", range: [1499.52, 1504.36], text}`, the line on screen. Answer 200, `state: failed`, `error: {code: anki_unavailable, message: "Anki(Unreachable(\"Connection refused …\"))"}`; the daemon logged the same operation id as failed; the toast is the no-Anki fallback, the picture and the clip saved to Downloads |

Alt+Shift+M never reaches an extension in headless Chromium (a browser command, not a page key);
the mine went through the message the background's `onCommand` sends for it. Headless YouTube's
player stalls or fails within seconds of a seek or about 45 s after a load, so the checks ran
inside that time.

## Sessions from a descriptor, anchored mines, the poll proof (2026-11-04, JuraCore dev 8324322)

The same rig: the daemon built from dev with `cargo build -p juracore`, a fresh data dir, Anki at
a dead port, a settings file with `language_patience_seconds`. Chromium 156 through Playwright
and Firefox 159 through `web-ext run` (its temporary profile, headless, muted through prefs, no
native host), both driven headless; Firefox over WebDriver BiDi, the popup opened as a trusted tab
from the browser window's chrome scope (`MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1`), the background's
`fetch` recorded through `runtime.getBackgroundPage()`.

| Check | Chromium | Firefox |
|---|---|---|
| Access | `GET /v1/proof?request=` then the poll with the secret, the MAC recomputed apart from the extension and equal; the poll that fetched the token proved too; then the grant's proof | the same, two proof-and-poll pairs (pending, approved) |
| Session | `POST /v1/sessions` with `source: {kind: youtube, id}`, no separate resolve; status `{state, done, working}` | the same |
| Seek far past anything decoded | a line on screen at the new playhead 1.5 to 3.8 s after the seek; `transcribing`/`working` until the sync that brought the window's lines, then `ready`/`done` | 5.2 s, the same sequence |
| Mine | selection `{source, view: {kind: cues}, item, range, text, session}`, `attach: {newest, fields}`; `failed`, `anki_unavailable` | the same |
| Mine after the session closed | `DELETE /v1/sessions/<id>` (the background's own `closeAllSessions()`), then the line on screen mined naming that session: `failed`, `anki_unavailable`, no contract error; a sync of the old id answers 404 | `DELETE … 204`, then the mine: the same |

The daemon logs each failed mine with its error code now. Alt+Shift+M reaches no extension in a
headless browser; the mines went through the message the background's `onCommand` sends for it.
