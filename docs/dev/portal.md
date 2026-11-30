# The phone portal

`portal/` serves a phone-sized web page from the computer that runs JuraCore: a YouTube video in
the page's own player, Shisu-ko's cues as a scrolling list with a word-by-word highlight,
dictionary lookups through the Yomitan API, and one-tap mining into Anki. It is a separate process
with no state of its own beyond `~/.shisu-ko/portal-state.json` and its JuraCore token
(`portal-juracore.json`); everything else it composes from services that already run on the
computer. It is a client of JuraCore's API v1 (the contract is `api/openapi.yaml` in the JuraCore
repository) and never talks to AnkiConnect, except through the bridge to the old Shisu-ko server
(below).

```
phone browser ──HTTP──► portal/portal.py (127.0.0.1 / LAN / Tailscale, port 8791)
                          ├─► JuraCore         127.0.0.1:8780  API v1: access, sessions and cues, the deck's rows, card templates, mining, Anki status
                          ├─► Yomitan API      127.0.0.1:19633 /tokenize, /termEntries, /ankiFields (card fields, word audio)
                          ├─► yt-dlp (in-process)              YouTube's HLS stream, proxied
                          └─► YouTube (--watch-history on)     playback and watch-time pings, the viewer's cookies
```

Files: `portal/portal.py` (the server; stdlib plus yt-dlp, imported lazily), `portal/qr.py`
(a small QR encoder for the pairing code), `portal/static/` (the page: `index.html`, `app.js`,
`app.css`; `lib.js` holds its pure helpers and every UI string; `pair.html`, `pair.js` the pairing
page; `/words.js` is the extension's `addon/words.js`, served from the checkout), `portal/tests/`. Launchers: `server/portal.cmd`, `server/portal.sh`, `nix run .#portal`. They
run the old server's Python environment (`~/.shisu-ko/venv`), which has yt-dlp. `--core host:port`
names JuraCore (default `127.0.0.1:8780`; this computer only, `core_address()` refuses any other
host).

## The bridge to the Shisu-ko server (temporary)

`update.py` moves `server/` and `portal/` of a git-clone install onto main, so a viewer still on
the old Shisu-ko server gets this portal too. Until that server leaves the repository,
`portal/legacy.py` keeps the portal working on it. Delete the file, its test
(`portal/tests/test_legacy.py`) and every hook marked "bridge to the Shisu-ko server: delete with
server/" together with `server/`.

- **Which backend.** JuraCore whenever it answers. While the access loop finds JuraCore offline
  and the old server's `/health` answers (`ok`, a `version` and the `launcher` flag, which nothing
  else on the port would give), `Services.bridged()` is true and the page's requests go to
  `Legacy`: `/api/sync`, `/api/mine`, `/api/canadd`, `/api/card`, `/api/health`, `/api/info`.
  The bridge asks JuraCore again every 5 s while it serves, so JuraCore takes over soon after it
  starts. Neither answering is JuraCore's path, offline; the home screen's hint names JuraCore on
  x86-64 Windows or Linux. Elsewhere it names the Shisu-ko server (`core_hint()`).
- **One page.** The bridge answers in the JuraCore path's shapes. The old `/sync` (always with
  `words: true`, and the model the server holds, so the portal never asks for a switch) becomes
  the cue diff: page id = the server's cue id + 1, cursor `L<next>`, `full` for `since` 0, no
  `remove` (the old server never takes a cue back). The page's `session` is `L<the server's
  session token>`: a cursor sent with another session (a restart, a model switch, the creator's
  subtitles applied) is asked again from 0. `retrying` / `retry_in`, `model_loading`,
  `model_error` and `deck` pass through; `backend: "shisuko"` lets the status line name the
  Shisu-ko server.
- **The card.** The old portal's `card` in `portal-state.json` (and portal.json's old card keys),
  shown in the setup screen as the portal's own template, with Anki's decks and note types read
  from AnkiConnect; saving the own-template form writes that `card` and leaves JuraCore's
  `mining` choice alone.
- **Mining** is 0.27.2's, ported: Yomitan's fields, the picture cut with PyAV from the HLS
  segment the phone played (else a DASH stream URL), the sentence audio from the server's `/clip`,
  and `add_note_once()` through AnkiConnect (`--anki`), never twice per job id. Anki away answers
  503 with `anki_down`.
- `--server` (default 127.0.0.1:8790) and `--anki` (default 127.0.0.1:8765) come from
  `legacy.add_arguments()`. A `Services` built without `args.server` has no bridge, so no test
  can reach a real server.

## Who may use it

Three access modes, chosen at start (`--mode`, or `PORTAL_MODE`):

| Mode | Listens on | Who gets an answer |
|---|---|---|
| `local` (default) | 127.0.0.1 | this computer only |
| `lan` | 127.0.0.1 and the LAN address (`--host` to choose; 0.0.0.0 allowed) | loopback, and devices holding a paired token |
| `tailscale` | 127.0.0.1 and `tailscale ip -4` | loopback, the tailnet devices of this computer's own Tailscale user (`tailscale status --json`), and paired devices |

`check_binds()` refuses an address that does not fit the mode: a LAN or wildcard address in local
mode, a non-Tailscale address in tailscale mode. Only lan mode, where every device must pair, may
listen on 0.0.0.0.

**Pairing (lan mode).** At start, and again after each pairing or when a code expires, the portal
prints a one-time link with a 192-bit secret, the same link as a QR code (`qr.py`), and an
8-digit code. A code works once and for 30 minutes. `GET /pair?code=` (the link) and
`POST /api/pair` (the typed code) exchange it for a device token: 256 random bits in an `HttpOnly`,
`SameSite=Strict` cookie for 400 days. Only its SHA-256 is stored (`devices` in
`portal-state.json`, with a name from the User-Agent and when it was last seen). Both pairing paths
are rate-limited: 10 tries a minute per address, 60 in all. The typed code exists because an
iPhone home-screen app keeps cookies apart from Safari, so a device paired in Safari is not paired
in the installed app. Settings lists the devices and forgets one (`POST /api/devices/forget`);
`--forget-devices` forgets every device.

<img src="../images/portal-pairing.png" width="220" alt="The pairing page: type the 8-digit code the portal shows on the computer">

**On every request**, in this order: the `Host` header must name this computer (a bind address,
localhost, its host name or `<host>.local`, its Tailscale name or addresses, or a `--host-name`);
this stops DNS rebinding. Then `authorize()`: loopback, a valid device token, or (tailscale mode)
an owner address. A refused page in lan mode is the pairing page (401); a refused API call is a 401
or 403 in JSON. Only `/pair`, `/api/pair` and the files the pairing page needs (`app.css`,
`pair.js`, the icons, the manifest) are open without a token, and those still need the Host check.
POSTs must be `application/json` and carry no foreign `Origin`, so a page on another site that the
phone visits cannot drive the portal (CSRF): it cannot send that type without a CORS preflight,
which the portal never grants, and the device cookie is `SameSite=Strict` besides.

**Threat model.** The portal assumes the computer and its user are trusted, and so are the services
on loopback. It defends against other devices on the same network (lan mode: no token, no answer),
against other people on a shared tailnet (tailscale mode: owner check), and against web pages the
phone visits (Host, Origin, JSON-only, SameSite). Traffic is plain HTTP: on a LAN anyone who can
read the network can read the pages and steal a device token; Tailscale encrypts its traffic. The
portal never proxies a URL a client names: video URLs are resolved on the computer by yt-dlp, and
the client only ever sees opaque tokens (below); the watch-history pings go only to the tracking
URLs in YouTube's own player response. Video IDs are checked against
`^[A-Za-z0-9_-]{6,20}$`; request bodies are capped at 64 KB; every upstream call has a timeout.

## JuraCore: access

The portal is a native program to JuraCore (trust.md in the JuraCore repository): it sends no
`Origin`, so its token is bound to "a program on this computer", and a browser presenting it is
refused. `Core` in `portal.py` holds the access and every request.

1. `POST /v1/clients/request` as `Shisu-ko portal`, with a description and the scopes
   `transcribe`, `anki.read` and `anki.write` (`CORE_SCOPES`). Not `media`: JuraCore cuts a card's
   clip and picture itself, and the portal fetches neither.
2. The request's id and secret go into `~/.shisu-ko/portal-juracore.json`, so a restart polls the
   same request rather than asking again. `GET /v1/clients/request/{id}` every 2 s, with the
   secret as the bearer; over TCP each poll goes only after `GET /v1/proof?request=&nonce=` matched
   (below), so a program squatting on the port never collects the secret and waits for the
   approval.
3. `approved` carries the token once: it goes into the same file, with the grant and the scopes
   the viewer allowed. The file is written 0600, through a temporary file made 0600 before its
   first byte, then renamed (`write_private_json()`). It names the JuraCore it belongs to (`core`),
   so a token is never sent to another address.
4. Until then the log says `waiting for JuraCore access: allow "Shisu-ko portal" in JuraCore, or
   run juracore clients approve <id> --always`, once per request, and the home screen's Before you
   start says the same (`/api/health`, `core_hint()`), looking again every 3 s.

**Where the token goes** (trust.md, "Proving the server"). JuraCore's Unix socket,
`<data>/juracore.sock`, when it exists, is a socket and belongs to this user (`socket_ready()`):
only this user can open it, so reaching it is the proof. The data folder is found as the daemon
finds it (`juracore_data_dir()`: `JURACORE_HOME`, else `$XDG_DATA_HOME/juracore` or
`~/.local/share/juracore` on Linux, `~/Library/Application Support/JuraCore` on macOS; no socket
on Windows); `--core-socket` overrides it, `none` turns it off. Otherwise TCP, where the token goes
only after the daemon proved itself: before the first token-bearing request, and again after any
failed connect, the portal asks `GET /v1/proof?grant=&nonce=` (the grant from the approval, a fresh
`secrets.token_hex(32)`, no token) and compares, with `hmac.compare_digest`, the answer's `mac`
with `proof_mac()`: HMAC-SHA256 keyed with the token's SHA-256 over `juracore-proof-v1`, the grant,
the nonce and the port it connected to. Anything else is the state `unverified`: "JuraCore could
not be verified" in the log, the page and the home screen, nothing sent, and only the proof asked
again (never a new access request). A 404 for the grant (revoked while JuraCore was down) drops the
token and asks again. The poll's secret is guarded the same way (`Core.proof()`): before each
poll over TCP, `GET /v1/proof?request=<id>&nonce=`, the MAC keyed with the secret's SHA-256 over
the request id; a mismatch is `unverified` with no poll sent, a 404 means JuraCore forgot the
request (a restart) and the portal asks anew. The access request itself carries nothing secret
and goes either way.

`expired` (nobody answered in 10 minutes) asks again. `denied` stops: the home screen offers Ask
again (`POST /api/juracore/ask`). A 401 on any request (a revocation, an Allow once that ran out, a
restarted JuraCore) drops the token from memory and the file and asks again at once. A 429 waits
its `retry_after`. JuraCore not answering is `offline`, tried every 2 s; a slow answer is a
`timeout`, not offline. `/v1/info` is read every minute: its `contract` must be `1.x` (else
`contract`, and nothing is asked), and its `capabilities` and its open sets gate each feature
(`Core.require()`, `Core.has()`, which reads `source_kinds:youtube`, `view_kinds:cues`,
`needs:around` and `actions:anki.mine` as words of those lists): a missing one is said (`JuraCore has no transcription engine yet`, `JuraCore cannot create cards
yet`), never waited for. The page never sees the token, the secret, a JuraCore session id or
JuraCore's address; `Core.public()` is all it gets.

## JuraCore: sessions and cues

One JuraCore session per page and video. The page names itself with a random `viewer` per watch
view; `Services.viewer_session()` opens `POST /v1/sessions` at its first `/api/sync`, in one call
from the video's descriptor (`source: {kind: youtube, id}`, which JuraCore resolves and answers as
`resolved`; the session's `source` id is kept for mining), with `model: default`, the playhead as
`need: {around, paused?}` and one view, `subs: {kind: cues, words: true}`, and keeps it under
`(viewer, video)`. Each sync states the need again (`paused: true` while the player stands still)
and reads `views: {subs: <cursor>}`. The page's leaving
closes it (`/api/session/close`, a keepalive fetch in `teardownWatch()`); so do 3 idle minutes
(`SESSION_IDLE_SECONDS`) and a 17th session, the oldest first (`SESSIONS_MAX`; JuraCore allows 32 per
grant). A sync JuraCore answers `not_found` (it closed the session: idle, revoked, restarted)
opens another.

The view's items carry string ids (`<result tag>:<cue id>`, never reused for other content).
`ViewerSession` gives each a page id it never reuses within the session, and translates each
view diff (`page_sync()`): `full` passes as it is, `remove` becomes page ids, `add` keeps
`start`, `end`, `text` and `words`. An item whose content changed comes as a remove and an add of
the same id, and the page replaces it. The page sends back the view's cursor (an opaque string,
`VIEW_CURSOR_RE`) of the last answer it applied, with the session's `key`; the portal passes it
on unchanged and sends `null` for any other key. A lost answer therefore costs one full resend,
never a wrong set. A new key (another session, a restarted portal) makes the page drop every cue
(`resetCues()`) and take the full set. The page applies a diff with `cueDiff()` in `lib.js`: a held
id is replaced only when the same diff removes it, a removed row leaves the DOM, and the rest are
slotted in by time.

The rest of the answer keeps the names the page already read: `status` (JuraCore's
`status.state`), `error` (its message), `retrying` and `retry_in` on an errored session only,
`title`, `duration`, `live`, `busy`, `language_paused` and `heard` from the language watch,
`covered` (every result's coverage, merged where spans touch: `merged_spans()`), `model_error` (a
notice no model served), and `transcription` (whether JuraCore advertises it). Beside them go
JuraCore's two closed facts, `done` and `working`. The state set is open, so the page words the
states it knows as before and lets `working` decide the rest (`statusText()`, `watchStatus()`): an
unknown state that is working reads "Transcribing…", one that is neither done nor working is said
as an error, and an errored session not working is final ("Subtitles unavailable").

## The card

A mined word becomes a card in JuraCore, from a card template (mining.md in the JuraCore
repository): a deck, a note type, the field for each role (word, reading, sentence, sentence
audio, picture, meaning, source; the sentence is required), tags, and where Anki looks for a
duplicate (`duplicate_scope`: this deck or all decks). JuraCore stores the templates and checks
each against Anki when it is saved and again before each card. There is no built-in layout: until
a template is chosen, the home screen says so and the first Mine opens the setup.

Settings > Anki picks one of JuraCore's templates (`GET /v1/anki/templates`), shown as it is, or
sets up the portal's own, `shisu-ko-portal`, as the portal always set its cards up: a deck and a
note type picked from JuraCore's lists (`GET /v1/anki/decks`, `GET /v1/anki/note-types`, behind
`anki.decks` and `anki.note_types`), tags, the duplicate scope, and for every field of the note
type a template string, seeded by `guess_fields()` from the field's name. A field gets empty, one
of the portal's sources, one of Yomitan's markers, or a custom template:

| Marker | Value | Who fills it |
|---|---|---|
| `{expression}`, `{reading}` alone | the word, its reading | JuraCore, as the role `word` / `reading` |
| `{cloze-prefix}<b>{cloze-body}</b>{cloze-suffix}` | the line, the word in bold | JuraCore, as `sentence`, bolded by `highlight` |
| `{portal-sentence}` | the line | JuraCore, as `sentence` |
| `{portal-picture}` | the frame at the line | JuraCore, as `picture` |
| `{portal-sentence-audio}` | the clip of exactly the line | JuraCore, as `sentence_audio` |
| `{popup-selection-text}` alone | the definition picked in the sheet, else the first gloss of `default_gloss_dictionary` (or of the first dictionary) | JuraCore, as `meaning` |
| any other template | Yomitan's markers (`{glossary}`, `{pitch-accents}`, `{furigana}`, ...) and the portal's own | the portal, through the Yomitan API, sent as `create.fields` |

`split_layout()` makes the template: the first field holding exactly a role's marker takes that
role, and every other field is the portal's to render. Save sends the template as
`PUT /v1/anki/templates/shisu-ko-portal` (`template_body()`: the contract's keys only, audio `mp3`
with no padding, as the portal always cut it), and JuraCore's refusal (a deck or field Anki lacks,
Anki away) shows above the form. The choice, `{template, layout, default_gloss_dictionary}`, is
`mining` in `portal-state.json`; a `card` left there from before JuraCore is never read.
`~/.shisu-ko/portal.json` fixes any of those keys (the page then shows them as fixed;
`validate_mining()`); its old card keys (`deck`, `note_model`, `fields`, `first_field`,
`sentence_field`, `tags`, `duplicate_scope`, and `auto_sync`) are warned about once at start and
ignored, and any other unknown key stops the portal.

A mine is `POST /v1/actions/anki.mine` with `kind: create` (`Services.mine_request()`): the
selection is the line's view item, anchored on the source and the view's definition (`{source,
view: {kind: cues, words: true}, item, range, text}`) with the session beside them, so a mine
outlives a session JuraCore closed; it carries no cursor, since an item id never names other
content. `create`
names the template, the word, its reading, the definition as `meaning`, `force` for Mine anyway,
`highlight` (the word's span in the line, UTF-16 units, checked by `utf16_span()`; sent unless the
sentence field asks for the plain line), the page's per-mine tags (`portal.extraTags`, at most 3)
as `tags`, and `fields`: the portal's own fields rendered at that mine (`render_extras()`:
`anki_fields()` asks Yomitan's `/ankiFields` with Yomitan's current profile, `render_template()`
fills each template), with `media`: the files those fields reference, Yomitan's word audio of the
chosen entry and the dictionary's images, as bytes from the same Yomitan answer, never a URL
(`media_for()`). Only referenced files go, at most 8, 2 MiB each and 8 MiB in all, renamed where
JuraCore would refuse the name (`media_name()`, the fields follow); a sound that does not fit is
taken out of its field, and a file that is neither audio nor jpeg, png, webp or gif (a dictionary's
SVG) stays home with its reference as written, since Yomitan names such files by their hash and a
collection Yomitan mined into usually holds them. JuraCore stores each as
`juracore_<op>_<name>`, rewrites the references, fills the roles, cuts the clip and the picture,
checks Anki's duplicate rule in the template's scope, and adds the note. A picture or clip outside
its role renders empty: JuraCore's own media go into their roles' fields. The in-deck state on the Mine button reads
the template's deck rows (`GET /v1/deck`): a word there, or the kana reading of a word usually
written in kana, is in the deck; with no deck to read, the button says Mine and JuraCore's
duplicate check decides.

## The video: an HLS proxy

The page plays the video in its own `<video playsinline>` (no YouTube UI at all). yt-dlp resolves
YouTube's HLS master playlist on the computer; googlevideo URLs only work from the address that
resolved them, so the portal proxies every byte:

- `rewrite_master()` keeps H.264 variants up to 720p, best first (where iOS starts), with the AAC-LC
  audio rendition, and rewrites their URIs to `/api/hls/<token>/<key>.m3u8`; `rewrite_media()`
  rewrites each segment to `/api/hls/<token>/<key>/<n>.ts` (video, MPEG-TS) or `.aac` (audio:
  YouTube's audio renditions are packed ADTS AAC with ID3 timestamps, not TS, and a player picks its
  demuxer by the name). No upstream URL ever reaches the page.
- The stream resolves without cookies first. With the server's YouTube cookies yt-dlp asks only
  the YouTube clients that take cookies, and those offer no HLS, so every video would fall back to
  YouTube's player. The cookies are the second try, for a video that needs a sign-in (members-only,
  age, a bot check) or that gave no HLS anonymously. When the anonymous try found no HLS and the
  signed-in one fails, the answer is still that 422, which sends the page to YouTube's player.
  googlevideo binds its URLs to the address, not the account.
- The token is random and names a video the portal resolved itself; it expires after 8 hours, or 2
  idle. A 403 from googlevideo re-resolves the stream under the same token, so the player never
  notices; network errors and 5xx retry with backoff.
- Segments are fetched when a player asks for them, so a paused or closed player costs nothing; the
  last 64 MB stay in memory, for re-requests and for `Range`. HTTP/1.1 keep-alive carries the
  hundreds of segment requests.
- `/api/media?video_id=&t=` resolves the stream (about 2 s) and pre-fetches the playlists and the
  segments at the start time, so a tap plays in about 0.2 s.
- The card's picture is JuraCore's, from its own fetch of the video; the portal cuts none (until
  0.27 it decoded the segment the phone played with PyAV).
- Live streams, a stream that cannot be resolved, yt-dlp missing, a browser without native HLS
  (desktop Firefox) or a playback error fall back to YouTube's iframe player; Settings then says
  "Using YouTube's player". That player still draws a title row and a play/pause glyph whatever
  `controls=` says; the page renders it at three times the box size, scaled down, inside a taller
  clipped frame, so most of it falls outside the picture.

Every resume (Mine, closing the sheet, the toolbar, a tap on the video) calls `play()`
synchronously inside the tap, for iOS's rule that sound may only start inside a user gesture.

A tap on a word pauses (Settings > Pause when looking up a word) and keeps the playhead of the
tap. The tap lands a second or more after the words that prompted it, so closing the sheet always
seeks back before it plays (`lookupResume()`): by default one second before the tap, never before
the line's start; with Settings > Resume after a lookup > Start of the line, to the line's start.
The line is the tapped word's when it is the line being said or the one before it, else the line
being said. Before the first line (an intro, or a tap on the line still to come) there is no line:
both settings resume one second before the tap, never at 0:00 unless the tap was within that
second. Auto-pause skips that line's end once. A sheet opened while paused resumes nothing, and one closed
without resuming (the Anki setup opening over it) leaves the playhead where it paused; a resume
already at its target does not seek.

## The YouTube watch history

Off by default. With `--watch-history on`, a video played in the portal's own player counts on the
viewer's YouTube account: it lands in the watch history, and the recommendations see the time
actually watched. The account is the one signed in to the browser whose cookies the server sends
(`cookies_from_browser` in `config.json`, `cookies_browser()`). Without such a browser, or in the
container (`SHISUKO_CONTAINER`), the switch does nothing and the log says why at start;
`/api/info`'s `watch_history` tells the page `"on"`, `"off"` or `"no-cookies"`, and Settings >
Server says it in one line (`watchHistoryText()`).

What leaves the computer, all of it to YouTube under the viewer's account, and none of it unless
the switch is on and a cookie browser is set: one signed-in extraction per video (tried again
after a failure), the playback ping once per viewing, and a watch-time ping per report (below).
Each ping carries the base URL's own parameters, a random `cpn`, the stretches played (`st`,
`et`), `cmt`, `len`, `state`, `rt` and its derivatives, `final` at the end of a viewing, the
response's client (`c`, `cver`, `cr`), the phone's browser and system (`cbr`, `cbrver`, `cos`,
`cosver`), `lact`, `volume`, `muted`, `fmt`, `afmt`, and fixed values (`ver`, `el`, `cplayer`,
`fs`, `euri`, `vis`, `idpj`, `ldpj`), sent with the browser's YouTube cookies and
`X-Goog-AuthUser: 0`. `portal/README.md` and `docs/amo/privacy-policy.md` state the same; a change here
changes them too.

- **What is captured.** The tracking URLs must come from a signed-in player response: that is
  what ties a ping to the account. The stream resolves anonymously (above), so after it
  `start_tracking()` runs one signed-in extraction per video on a thread of its own
  (`fetch_tracking()`, `process=False`; never two at once, and none when the resolve itself went
  signed in: its answer is the one that extraction would get, so no URLs there means none, logged
  once). `capture_tracking()` replaces `mark_watched` on that `YoutubeDL`'s own YouTube
  extractor instance; yt-dlp calls it with the player responses it fetched, and the override keeps
  the first response's `playbackTracking` base URLs (`videostatsPlaybackUrl`,
  `videostatsWatchtimeUrl`; `https` on a YouTube host only, `tracking_urls()`) on the `HlsVideo`
  and sends nothing. The response names `s.youtube.com`; `stats_host()` moves exactly that host to
  `www.youtube.com`, where YouTube.js and ReVanced send theirs, and keeps the rest of the URL. With
  the URLs go the web player's flush schedule (`flush_cadence()`):
  `videostatsScheduledFlushWalltimeSeconds` (a WEB response says 10, 20, 30) and
  `videostatsDefaultFlushIntervalSeconds` (40). A schedule of 1-10 rising steps at least 2 s apart
  and within 600 s is kept; anything else, or a response without one, gets those WEB values. Playback never waits for it. A failed look-up is logged once per video
  and tried again on a later report, once its backoff has passed (`TRACKING_RETRY`: 30 s, 2 min,
  then every 10 min; `tracking_pending()`, called from `Services.watched()`), so only a video that
  is being watched is looked up again.
- **What the page sends.** Our own `<video>` keeps the stretches it played (`newWatchLog()`,
  `watchAt()`, `watchClose()`, `watchDrain()` in `lib.js`): a seek, pause, rate change, the end or
  a jump of over 3 s closes one. `POST /api/watched` carries `{video_id, ranges: [[st, et], ...],
  cmt, duration, state: "playing" | "paused", final}` on YouTube's schedule: 10 s after play
  starts, then after the playing time the answer's `next` names (seconds; `watchNextMs()`); at a
  pause (the viewer's, auto-pause, a lookup, a scrub) with `state: "paused"`; and with
  `final: true` only where a viewing ends, as YouTube's player sends it: the end of the video, the
  page hidden or left, home, and the switch to YouTube's player (keepalive). The server counts the
  reports that are not final and answers each with the step to the next one, 10, 10, then 40 s
  for a WEB response; a final report does not advance it. A resume after a pause or a final
  report starts the next step afresh; a stall does not. Without an answer the page reports again
  after 40 s. YouTube's iframe player records its own watches,
  so the page sends nothing from it. With them go, each optional: `lact` (ms since the last touch
  or key on the page), `volume` (0-100), `muted`, and `client: {browser, browser_version, os,
  os_version}`, read from the User-Agent (`clientInfo()`). `parse_watch_report()` refuses (400) a
  bad video id, more than 20 ranges, a number that is not finite, any time outside 0..duration +
  5 s, a `final` that is not a boolean, and a client string beyond 1-32 of `[A-Za-z0-9._ -]`.
- **What goes to YouTube.** `WatchReporter` keeps one session per video (a random 16-character
  `cpn`, dropped after 2 idle hours; the playback ping and every watch-time ping carry the same
  one). The first played time sends the playback ping once (`ver=2`, `cpn`, `cmt`,
  `el=detailpage`), which adds the video to the history. Then a watch-time ping per report, at
  most one per video every 10 s (or the schedule's shortest step, if that is shorter:
  `WatchSession.gap()`), the stretches in between merged. A final report's ping goes as soon as
  2 s have passed since the last ping, with `final=1`, as SmartTube, YouTube.js and Grayjay end a
  viewing; a later report in the same session continues it with the same `cpn`, and the last
  report decides whether the next ping is final. The watch-time ping carries `st` and `et` as
  comma-separated lists with 3 decimals, as YouTube's own player sends them, plus `cmt`, `len`,
  `state` and `rt` (seconds since the session began). The base URL's own parameters stay.
  Both pings carry the client context YouTube's web player sends (`WatchSession.context()`), never
  a made-up value: `c`, `cver` from the signed-in response's CSI tracking params and `cr` from its
  GFEEDBACK `ipcc` (`response_client()`, captured with the URLs); `cplayer=UNIPLAYER`, `fs=0`, an
  empty `euri`; the page's `cbr`, `cbrver`, `cos`, `cosver` and `lact`; `fmt` and `afmt`, the
  itags of the variants the player last took a segment from. The watch-time ping adds `rti`
  (whole seconds of `rt`), `rtn` (`rti` + 10, as the web player's early pings carry), `idpj=-1`,
  `ldpj=-1`, and `vis=0`, `volume`, `muted` with one value per stretch, as `st` and `et`. `hl` is
  left out: the response does not say it. The
  pings run on a thread of their own through a `YoutubeDL`'s `urlopen` with the server's cookies
  (one `YoutubeDL` an hour, so the browser's cookie store is not read for every ping) and the
  header `X-Goog-AuthUser: 0`, the account the cookies sign in first, as Grayjay sends it (a brand
  account's `X-Goog-PageId` is left out: the response does not say it); a failure is
  logged once per video and never touches playback. Stretches reported while the signed-in look-up
  runs, or while a failed one waits for its retry, wait in the session and go with the first ping
  after the URLs arrive (`set_tracking()`). A video with no tracking URLs and no look-up to come
  (resolved before the switch, a signed-in resolve whose answer carried none) reports nothing.
- **What YouTube makes of it.** Every ping answers 204 and puts the video in the history. On the
  owner's account a 23-minute video's history bar showed the position of a watch-time ping (34%,
  `cmt` 481 of 1397) before `www` and `final=1` were sent; it did not follow the later pings.
  Videos under about 20 minutes show a 10% bar, YouTube's "started" placeholder, whatever the pings
  say: yt-dlp, SmartTube and YouTube.js see the same, so it is YouTube's limit on clients other than
  its own, not ours. Positions on long videos are credited; whether `final=1` makes the last one
  stick is unverified.
- **Why not yt-dlp's `mark_watched`.** It sends both pings at resolve, the watch-time one with
  `st=0` and `et` at the end: a whole video claimed watched the moment a link opens. The history
  would fill with videos opened and closed, and the recommendations would learn from time never
  watched.

## Cues, timing and language

The page heartbeats `/api/sync` (every second while playing, every 5 s paused), which the portal
turns into a sync of the page's JuraCore session ("JuraCore: sessions and cues" above). The session
asks for JuraCore's `default` model, so the portal never switches one, and opts into word timings
(`words: true`: `words: [{start, end, text}]` per cue, and `src`, which the page ignores). A line
from the creator's subtitles carries the line's own tokens there, timed from Whisper, or no words
at all when it kept the track's times.

The subtitle list highlights each word as it is spoken (`lib.js`): with `words`, a token takes the
time of the word holding its first character, interpolated inside a word that a token starts in the
middle of; otherwise an estimate, which for Japanese spreads the cue over its tokens by mora count
(from the Yomitan reading) with pauses for 、 and 。, and for any other language evenly by letters.
The clock is the presented frame's time (`requestVideoFrameCallback`) of our own player, or
YouTube's reported time run on at the playback rate for the iframe.

The session's language (JuraCore's answer to `POST /v1/sessions`, through `/api/info` and every
sync; Japanese until a session says otherwise) decides the Japanese-only parts: furigana,
the mora estimate and Japanese fonts. Lines are tokenised by Yomitan (`/tokenize`); a language it
has no dictionaries for comes back without headwords, and the page splits the line itself with
`Intl.Segmenter` (or runs of letters). When Yomitan is down, Japanese lines become tappable per
character.

A tap on a Japanese word looks up the text from the character under the finger on (12 characters),
as Yomitan's own scan does, so a token the parser started early (a particle or an expression glued
on: 雨が降っています is one token) costs nothing: a tap on 降 looks up 降る. The longest match
becomes the span, which the list lights.

Every match is a choice. `compact_entries()` answers the entries that matched the most of the text
first, in Yomitan's order, then the shorter ones (降っています: the readings of 降る, then 降って,
then 降), one per headword and reading, up to `LOOKUP_ENTRIES` (12), each with its own `matched`
length. Every offset between page and portal counts UTF-16 code units, JavaScript's own: `matched`
(`utf16_length()`) and the scan, which never ends inside one (`scanText()`), so a kanji beyond the
BMP (𠮟) moves nothing. The sheet opens on the first; with two or more, a row of tabs above the definition offers
the rest (`renderCandidates()`, `candidateTabs()`): a divider where the shorter matches start, the
reading only where a term repeats, the picked tab scrolled into view. Picking one shows its
definition, its in-deck state on the Mine button, and narrows or widens the lit span to its match
(`entrySpan()`: the span starts where the tap did), and a mine takes that entry. A token looked up whole (other languages) keeps the token as the span
for its longest matches.

No sheet draws a grabber: a bar that reads as a handle promised a drag the sheets do not need. The
drag down (or right, for the landscape mode's side panels) from content scrolled to the top still closes
one, unmarked (`makeDraggable()`). The visible ways out: a tap anywhere outside the word sheet,
and the backdrop or the round close button in the title row of Settings and the Anki setup, a
row above the sheet's scroller, so it never scrolls away. The character is the glyph
whose box (`Range.getBoundingClientRect()`) holds the point, or the nearest (`nearestBox()`); a
tap on furigana picks among its ruby base. Not `caretPositionFromPoint()`: a caret is the nearest
boundary, so the right half of a glyph answered the next one. A span that starts or ends inside a
token is lit exactly with the CSS Highlight API (`::highlight(picked)`), else whole tokens. Other
languages look up the tapped token whole.

The scrubber above the toolbar shows elapsed and remaining time (h:mm:ss only for a video of an
hour or more) and what is loaded. It updates from the frame clock with `transform: scaleX()` on its
fill and the thumb's `translateX()`, and rewrites its labels only when the second changes. A tap
seeks; a drag (pointer capture, so neither the page nor the subtitle list's swipes see it) previews
the cue at the target in the list and seeks, once, on release, which saves the position once. It is
a `role="slider"` with the time in words as `aria-valuetext`; the arrow keys step 5 s. A live
stream shows "LIVE" instead. The list centres its line in the space above it.

<img src="../images/portal-scrubber-drag.png" width="220" alt="Dragging the scrubber: the thumb grows and the list previews the line at the target">

## The landscape mode

The button in the player's bottom-right corner (`#btn-full`, the back button's twin, shown when it
shows: paused, ended, or for 3 s after a tap on the video) switches the watch view to a landscape
layout (`enterLandscape()` / `exitLandscape()` in `app.js`, `html.landscape` in `app.css`): the
video fills the view and the line being said sits low on it in a box of its own. While the controls
show, they form one row along the bottom: elapsed time, a thin bar, the time left, then the exit
button (the same corner button, a collapse icon). The line rises above that row while it shows. The
line is the subtitle list itself, so word taps, the sweep, furigana, word colours, the picked-word
highlight and mining work as in the portrait view. It holds the line being said alone; a vertical
drag on it still browses its neighbours, and a horizontal swipe on it steps a line. The dictionary
is a side panel on the right (dragged right to close), and the line moves left out of its way. The
toolbar is hidden; Settings opens from a corner button at the top right (`#btn-corner-settings`,
shown with the controls), as a side panel too, so the caption box stays in sight beside it. A swipe
or browse drag that starts anywhere on the strip the line lies in works, beside the box or in a gap
when no box shows (`bindListGestures()` on the list and, through `onStrip()`, on the video).

**Taps on the video** (`shieldTap()` and `tapZone()` in `lib.js`). These follow YouTube's app, in
both layouts:

| Where | Portrait | Landscape |
|---|---|---|
| Middle (a third in portrait, a fifth in landscape) | plays or pauses at once | plays or pauses at once |
| A side, once | paused: plays at once; playing: pauses 300 ms later, if no second tap came | shows or hides the controls 300 ms later; never pauses |
| A side, twice within 300 ms | steps a line that way | steps a line that way |
| Each further tap in time | one more line | one more line |

A run counts from the line being said when it began, read from the player's own playhead
(`lineNow()`), and each tap lands at `stepTarget()`: back is the line before wherever the playhead
sits in the line (the extension's rule), and the run clamps at the list's ends. The badge on that
side reads the lines really moved, "1 line »" or "« 3 lines", and covers exactly the side zone
(`TAP_MIDDLE`, `sideShare()`). Back on the first line replays that line from its start and
shows no badge, since no line moved; the swipe and the back button do the same. Forward on the
last line seeks nothing and shows no badge.

**Why the step is checked.** On an iPhone (26, home-screen app) a double tap showed the badge
while the line stayed put. WebKitGTK and Chromium seek correctly, so the iPhone's cause is not
reproduced; two weaknesses explain the symptom, and both are closed. First, the playhead was the
last `requestVideoFrameCallback` report plus the time since, trusted over `currentTime`. Safari can
report frames from before a seek right after it; one such report put the clock, the line and the
next step's base back on the old line. Injected into WebKit, that fault reproduces the symptom
exactly: badge shown, line unchanged 1.5 s later, and the next run counted from the wrong line. A
frame report now only refines `currentTime` (`framePlayhead()`: never while seeking, never more
than 0.5 s away). Second, a seek the browser drops is now made again once, a second later, if the
playhead is still more than a second from it (`checkSeek()`), and a playing video is no longer
asked to `play()` again right after the seek.
Play must run inside the tap, because iOS starts sound only within a gesture's own call stack. So a
lone tap that plays does so at once; only a pause, which needs no gesture, waits for the window. A
hidden state holds until the next tap, pause or end. While playing, the controls hide 3 s after the
last tap, and a scrub keeps them up 3 s more. The shield is `touch-action: manipulation`, so a
double tap never zooms. In the landscape mode only the subtitle's box takes taps (`#lyrics` is
`pointer-events: none`, its cues `auto`), so a tap beside the box reaches the video; the video
ignores the click that ends a swipe on the strip.

**The subtitle's look** follows the iPhone's own captions (Settings > Accessibility > Subtitles &
Captioning) and the broadcast guidelines:

- White text on `rgba(0, 0, 0, 0.6)` with rounded corners (0.3em), one box per cue that hugs the
  text. Over a white frame that is 5.7:1, above WCAG AA's 4.5:1. WebKit's `::cue` default is 80%
  black (`text-tracks.css`). One box per cue rather than one per line: an inline box per line
  overlaps its neighbour in darker stripes and leaves furigana outside.
- The size follows the view's height: `clamp(18px, 6.2cqh, 40px)`, with `.watch` as the size
  container. That is the BBC's line height of 7-9% of a 16:9 picture. A line is at most 68% of the
  view wide (the BBC's figure for 16:9 online), so a cue stays within two lines. Netflix allows
  Japanese 13 characters a line, which these cues outgrow.
- The list is bottom-anchored (`focusY()` and `placeTrack()`): a second row and furigana grow
  upward, and the box rests `max(14px + lift, safe bottom)` above the bottom edge. While the controls show
  it glides up above them, `transform` only, 200 ms (none with reduced motion).
- No darkening of the picture beyond the box. A soft shade sits under the controls row only while
  it shows, for the times over a bright frame.
- No `backdrop-filter`: the iPhone's captions are flat, and blurring the video under the box would
  redraw it every frame on the phone.
- On the box, the sweep's unspoken text is `rgba(235, 235, 245, 0.6)` and the picked word's light
  is 0.28, twice the portrait view's. The sweep's glow is off, since it only greys the box.

**Settings > Subtitle style** is a sub-page pushed sideways inside the Settings sheet, with a back
chevron in its title row (`showSettingsPage()`), as iOS Settings does. It sets the landscape box
only; the portrait list keeps its look.

| Setting | Choices (default bold) | Applied as |
|---|---|---|
| Background | None, 30%, 45%, **60%**, 80% | `--cap-bg`, the box's black alpha; below 45% the text gets its own shadow (`--cap-shadow`) |
| Text size | Small, **Medium**, Large | `--cap-scale`: 0.85, 1, 1.2 times each bound of the size clamp |
| Position | Lower, **Default**, Higher | `--cap-lift`: -8, 0, +24 px on the resting height, never below the safe area |

The defaults are today's look. They live with the other settings (`DEFAULTS`, localStorage);
`captionStyle()` turns any stored value that is not a listed choice into the default, and
`captionVars()` hands CSS bare numbers only, clamped, so nothing from storage reaches the
stylesheet as text. Changes apply at once. In the landscape mode the sheet is a side panel and,
while it is open, the line rests over the bare picture (no controls, no pause scrim), so the real
box is the preview. In portrait the page shows a sample box over a stand-in picture. Where the
safe area already holds the box above 14 px (an iPhone with a home indicator, held sideways with
the page unturned), Lower changes nothing.

**The corner buttons** keep 20 px from every physical screen edge and stay inside the safe area
(`--edge-*`, from the turned or plain `--safe-*`). iOS keeps the edges for itself: the status bar,
Control Center's corner, Notification Center's top edge and the home indicator. At 4 px from the
edge, as in 0.26.0, an iPhone's home-screen app took neither button. Real coordinate taps in WebKit
and Chromium, and `elementFromPoint()`, found no page element over them, so the cause lies outside
the page. Both buttons are 44 x 44 px targets, placed absolutely in the player box, not as fixed
elements.

How it gets the whole screen depends on what the browser allows, found by feature detection:

| Browser | Fullscreen | Sideways |
|---|---|---|
| Android, iPad, desktop | `requestFullscreen()` on the whole page (`document.documentElement`), so the sheet and toasts come along | `screen.orientation.lock("landscape")` once fullscreen; a refusal is ignored |
| iPhone (Safari, the home-screen app, every iOS browser) | none: the page fills the viewport (`position: fixed`); the home-screen app has no browser bars, so that is nearly the whole screen | the CSS below |

An iPhone has no element fullscreen: `requestFullscreen()` is iPad-only (MDN's compatibility data,
up to iOS 26), and the one fullscreen it has, `webkitEnterFullscreen()` on a `<video>`, opens
Apple's own player, over which no page content draws. Subtitles we can tap cannot exist there, so
the portal never uses it. Nor can a page lock the orientation on iOS (`lock()` rejects). So while
the mode is on and the viewport is taller than wide (`shouldTurn()`), the page turns itself
(`html.turned`): `body` is sized to the screen the other way round (`100dvh` x `100dvw`) and
rotated a quarter clockwise. The viewer turns the phone, with the rotation lock on or off; a phone
that does rotate the page gets a landscape viewport, and the turn goes away (the window's
`resize`, `orientationchange` and the visual viewport's `resize` meet in one animation frame,
which calls `viewChanged()` only when the window's size changed; a pinch or the keyboard re-lays
nothing). The turned body is the containing block of every fixed
bar, sheet and toast, so they turn with it; percentages in the mode's CSS are of the view, never
`vw`/`vh`, and the safe-area insets are remapped (the notch is the turned view's left).

**Pointers under the turn.** The browser hit-tests through the transform, so a tap lands on the
word drawn under the finger, and `tappedIndex()` compares glyph boxes and the tap in the same
screen coordinates. Only code that reads coordinates as directions needs the view's frame:
`viewPoint()`, `viewDelta()` and `viewRect()` in `lib.js` (screen x is the view's y, measured from
the view's bottom). They map the video's tap zones, the subtitle's swipe and browse drag, the
scrubber's tap and drag, the sheets' drag to close, and `focusY()` / `capSheet()`'s room
measurements, and the match tabs' sideways scroll (`revealTab()`).

**Leaving.** The exit button, the browser's own fullscreen exit (`fullscreenchange`: Android's
back gesture, Escape) and leaving the video by any way (`teardownWatch()`: the back button, the
video's end, a link) all end the mode the same way: the classes go, fullscreen and the orientation
lock are released, and the list is re-anchored on the same cue without motion. The playhead is
never touched. Nothing is remembered: each video starts in portrait. The YouTube iframe fallback
takes the mode as well; the iframe only grows, keeping its 3x-and-crop trick.

## Retries

- The heartbeat never stops. A failed `/api/sync` backs off 1, 2, 4, 8 ... 15 s with jitter and
  reads "Reconnecting…", or what the portal waits for (`access`: "Waiting for JuraCore access",
  "JuraCore is not running", "JuraCore refused the portal access"). An errored session reads
  "Retrying…", with JuraCore's `retry_in` countdown, and is "Subtitles unavailable" only when
  JuraCore says `retrying: false`.
- Lookups, tokenising and the in-deck check retry 3 times (300 ms, 900 ms, 2.7 s).
- A mine retries by itself 4 times over about 30 s. Its job id is JuraCore's operation id. The
  portal builds the `POST /v1/actions/anki.mine` body once and keeps it an hour, so every retry (the page's after
  a lost answer, the portal's own while JuraCore answers 202, for up to 45 s) sends the same body,
  and JuraCore answers a repeat with the operation's record, never a second card. A failed
  operation is final under its id: Retry and Mine anyway are new operations, except after an
  `uncertain` write, whose id makes JuraCore look for the note first (`final`, `retry_same`). A
  line the session no longer holds (`stale_cue`, the portal's own check) or one JuraCore no longer
  finds in its view (`stale_item`) writes nothing: the page refetches the whole set and says to tap
  the word again. Duplicates and other 4xx answers are never retried.
- Helpers: `SCHEDULES`, `backoffDelay()`, `isTransient()`, `withRetry()` in `lib.js`; `retry()`,
  `backoff_delay()` in `portal.py`.

## The Anki sync after mining

The portal runs none: JuraCore syncs Anki after new notes, the portal's included. Settings > Anki
shows JuraCore's sync from `GET /v1/anki/status` (its `sync: {state, last, error}`), read-only:
`health()` passes it on under `services.anki`, and `ankiSyncText()` in `lib.js` writes the line
("Anki sync: last 12:04", "Anki sync failed: not signed in to AnkiWeb", "Anki sync: off in
JuraCore", nothing when JuraCore cannot say). 0.20.0 and 0.21.0 had a scheduler here, a switch and
an `auto_sync` key in `portal.json`; a leftover `auto_sync` is one of the retired keys
(`RETIRED_KEYS`) warned about and ignored.

## Word colours

Settings > Word colours (off by default, like the extension's) underlines each word by the state
of its Anki card, with the extension's own matcher. JuraCore reads the deck: the page's
`/api/sync` carries `deck: {since}`, and the portal asks `GET /v1/deck` for the card template's
deck and word field (no template: JuraCore's automatic deck and the note's usual fields), with the
token, at most every 5 s per page (`deck_for()`). The answer's `deck` brings every row the first
time and the changed rows after that; JuraCore's `unchanged` sends nothing. The page builds
words.js's index from them and marks each line, cut into Yomitan's tokens. The page sends a token
only; the deck is the portal's choice. Detail: `word-colours.md`, "The portal".

## Positions and the home screen

Where each video was left is kept in `portal-state.json` (`positions`), shared by every device:
saved every 5 s while playing, on pause, seek, hide and leaving (never by a torn-down player, which
reads 0). Reopening resumes 2 s before it;
under 10 s, or finished, starts from 0; a `?t=` in the link wins (`resumeTime()`).

The resume rides on the playlist: `/api/media` hands out `master.m3u8?start=<t>`, and the playlists
then carry `EXT-X-START:TIME-OFFSET=<t>,PRECISE=YES` (`with_start()`). The page's own player never
seeks before the element's first `playing`: on iOS's native HLS such a seek never completes
(`seeking` stays true, `currentTime` stays pinned at the target while playback runs from
elsewhere), and the subtitles, word sweep and timeline froze at the resume time. A seek wanted
before then (the resume, or the viewer's step or scrub) waits and the page shows its time; the
first `playing` makes it, the viewer's over the resume's, and only when the video is more than
1.5 s away (`firstPlaySeek()`). Until the resume has landed, the position saver writes nothing far
from it (`saveAllowed()`). YouTube's player, the fallback, checks the same on its first `PLAYING`.

**Finished** has one rule, `finished()` in `lib.js`, read by the bar, Mark as watched / unwatched and
the resume: the last tenth of the video, never less than 2 s and never more than 30 s. A long video
is finished in its last 30 s (credits, an outro), a 2-minute one in its last 12 s, a 15-second clip
in its last 2 s rather than a third of it. `portal.py` holds the same rule as `finished()`;
`portal/tests/finished-cases.json` holds the two equal.

**The watch history** is the computer's: a position gains `watched` (ms) from every save that is
finished, a mark included, and a video finished again takes the newer time. A rewatch from the
start keeps it, so the video stays out of the queue; only a mark to an unfinished position (Mark as
unwatched) removes it. An entry from before `watched` existed is read as watched at its `updated`
when finished (`PortalState.load()`; no format change). The two lists are bounded apart: the queue
keeps 200 by the oldest `updated` (`POSITIONS_MAX`), the history 2000 by the oldest `watched`
(`WATCHED_MAX`), so no amount of new videos evicts what was watched. `/api/positions` answers both
in one list, newest `updated` first, as before.

The home screen lists them with thumbnails (`/api/thumb/<id>`, cached on the computer, loaded
lazily) under two tabs, an iOS tab bar fixed at the bottom of home only: **Up next** (no `watched`,
the latest played first) and **Watched** (the latest finished first), split by `splitVideos()`. The
tab outlives a video and the way back (`sessionStorage`); the arrow keys move between the tabs. The
offline copy in `localStorage` keeps 30 rows of each tab with their `watched`. Above the list it
shows what is still missing (`/api/health`: JuraCore's access and what it cannot do yet, the
Yomitan API, Anki as JuraCore sees it, yt-dlp, and the card template), each with what to do.

- **The watch bar** is YouTube's: a translucent grey track flush with the thumbnail's bottom edge,
  3 px here, and the watched part in YouTube's brand red, `#ff0033`, at least 3 px wide. Its length
  is `watchedFraction()`, the position over the duration; a finished video's bar is full. No duration, or a position of 0: no bar.
- **Swipe actions**, as in iOS Mail: a row slides left off Mark as watched and Delete, 80 px a
  slot. Pointer events, so a mouse drags too. A gesture picks its axis after 10 px (`swipeAxis()`);
  the rows are `touch-action: pan-y`, so a vertical one stays the browser's scroll. From there the
  row follows the finger 1:1, past the actions at 0.8, and right of closed on iOS's rubber band
  (`swipeShift()`). Only transforms change during a drag, once per frame; the row's width is read
  at the touch, nothing else is measured. Each action is a row-wide slab sliding in from the right
  edge, so the buttons grow with the drag (`actionOffsets()`), the icon centred in what shows and
  the label fading in. A release follows the finger's speed over its last 100 ms
  (`swipeVelocity()`): 0.4 px/ms or more to the left opens, to the right closes, however short;
  slower, past a third of the actions opens (from open, it must close by a third); past 60% of the
  row deletes (`swipeSettle()`, `SWIPE`), unless the release is that flick to the right, which
  closes first of all, as iOS Mail takes a delete back. Past that point Delete takes the whole width, with a short
  vibration where the browser has one (Android). It springs there in 300 ms on
  `cubic-bezier(0.25, 1, 0.5, 1)`; reduced motion moves it at once. One row is open at a time; a tap
  elsewhere, a scroll of over 10 px or Escape closes it, and that tap opens nothing; a swipe never
  opens the video. Mark as watched sets the position to the end (`/api/position`), so the bar reads
  full; on a watched or finished video it reads Mark as unwatched and sets 0, or where a rewatch
  stands (`watchedToggle()`). The row then belongs to the other tab and collapses out of this one. A mark is
  not a watch: it posts `keep_order: true`, so the entry keeps its `updated`, its place in the list
  and its standing against the cap of saved positions. A mark never creates an entry: on a video
  deleted on another device it answers 404, and the page drops the row. A row without
  a duration offers Delete alone. Delete drops the position here and on the computer
  (`/api/position/delete`). Edit's red minus opens the same actions, for the keyboard, a screen
  reader and the mouse.
- **The end returns home.** A video played to its end (`ended`, or YouTube's player's ended state)
  goes home after 1.5 s, its end saved first, so it has left Up next and heads Watched. The end is posted once:
  `pause`, `ended` and the way home all save it, and a save of the position posted less than 5 s
  before is skipped (`repeatsSave()`), unless that post failed. A touch, a key, a hidden
  page or an open sheet in that beat keeps the viewer on the video, and a touch or key in it does
  nothing else (`holdEnd()`): the tap on the video does not restart it, so the end stays saved and
  the bar at home stays full. The next tap plays it again from the start, a replay whose position
  is saved as it goes, as on YouTube. A live stream never returns,
  nor does an `ended` more than 2 s short of the duration (`atEnd()`, narrower than finished on
  purpose: an HLS stream may stop a segment early); a scrub to the very end is an end.

`portal-state.json` is written atomically (a temporary file and a rename).

## Tests

```
python -m pytest portal/tests          # pytest
node --test portal/tests/lib.test.js
```

CI runs both on Linux and Windows (`.github/workflows/tests.yml`, job `portal`). The JuraCore
tests (`test_juracore.py`) run against `portal/tests/fake_core.py`, a fake JuraCore that is strict
where the daemon is: a loopback `Host`, JSON bodies, no unknown field in any body, no `Origin`
from a native client. It speaks `api/openapi.yaml`'s shapes: sessions from a descriptor with a
need and views, view diffs with string ids and cursors, `status.done` / `status.working`, the
selection of `POST /v1/actions/anki.mine`, and `GET /v1/proof` for a grant or an access request.
It plays access pending then approved, denied, expired and revoked, each poll after its proof;
cursors, a lost answer, a rebuilt result, an item whose content changed, an unknown state and a
closed session; a kind `/v1/info` does not list; the deck's `unchanged`; templates refused by
field and Anki away; note types and guesses; a 202 mine asked again with the same body, the
client's `fields` (a field that is not a free field of the note type refused), `highlight` and
`tags`, a duplicate, `stale_item`, a mine after its session closed, a missing capability or
action and a narrowed grant. `conftest.py` points `SHISUKO_HOME` at a temporary folder before
`portal.py` is imported and fails the run if the real `portal-state.json`, `portal.json` or
`portal-juracore.json` changed.

The page has a browser check, run by hand, not in CI: `portal/tests/ui_check.mjs` drives it in
headless Chromium at 390x844 with touch and `--mute-audio`, against `fake_core.py` and its fake
Yomitan API, on ports of its own (18781, 18792, 19634) with a temporary `SHISUKO_HOME`. YouTube's
iframe API is a stub; the browser reaches nothing outside 127.0.0.1. How to run it is at the top of
the file. Beyond it, the proof of a change is the page in a 390x844 touch browser.

## Open

- **SVG.** JuraCore takes no SVG file, so a dictionary's SVG image is never sent; it shows only
  when the collection holds it already.
- **The highlight's offsets** are the page's line, which the page trims. JuraCore bolds the
  sentence it writes, the cue's own text; a cue with leading or trailing white space would shift
  the bold. Cues have none today.
- **words.js** is still served from this checkout (`WORDS_JS`); the plan wants it as an explicit,
  versioned dependency before the portal moves to a repository of its own.
- **The launchers** still run the old server's Python environment (`~/.shisu-ko/venv`) for yt-dlp,
  and the YouTube cookies (for `--watch-history` and a signed-in stream) still come from the old
  server's `config.json`.
- **The token's way in, against a real JuraCore** (`dev`, its trust branch merged): access
  requested, approved and used over the Unix socket with no proof asked; then over TCP, the proof
  first and the token after it; then, with JuraCore stopped and a Python program on its port that
  answered `/v1/info` and a made-up proof, the portal sent it no `Authorization` at all and stayed
  `unverified`. Requests' `origin.verified` / `origin.program` are not shown: the portal displays no
  access requests.
- **Checked against a real JuraCore** (builds of the integration branch and of `dev`, 2026-10-31,
  each on a port and data folder of its own, with no inference engine): the access request ("a
  program on this computer"), Always allow, Allow once, a revocation (the next request is 401 and
  the portal asks again at once), a deny and its one-minute backoff, a restart reusing the token, a
  session opened (`model: default`, `words: true`), synced by cursor and closed, the deck's
  `no_deck`, "no transcription engine" said, and, with Anki at a closed port, note types, decks
  and the template save answering `anki_unavailable`.
- **A card into a real Anki** (`dev` at fac697a, the real Yomitan API and Anki, a Jura Note in
  Default, tag `juracore-verify`): the portal's own template saved from guessed fields, then a
  create built by `mine_request()` with the selection's range and text but no cue, since without a
  transcription engine no cue exists. The note held the word, reading, the sentence with the word
  bold, seven Yomitan fields (glossary, pitch, its graph, frequency, furigana), and the word audio
  stored as `juracore_<op>_yomitan_audio_….mp3` with the field naming it; the clip and picture roles
  were left out (no YouTube fetch). The note and the file were deleted afterwards, and none remain.
  **Unverified:** the clip and picture, the repeat of an operation against the real daemon (the
  fake covers it), and a real phone.
- **The contract of sources, needs and views, against a real JuraCore** (`dev` at 8324322, the
  faster-whisper engine on the GPU with large-v3, models read from a Hugging Face cache, a data
  folder of its own, Anki at a closed port; the portal on a port and `SHISUKO_HOME` of its own,
  `--mode local`, over TCP with `--core-socket none`; headless Chromium at 390x844, muted). The
  poll's proof matched JuraCore's (a wrong secret `unverified`, a forgotten request 404), the
  approval came through it, the token went after its own proof. On an uncached Japanese talk video:
  the session opened from the descriptor with `need: {around}`, the first sync `full` at `c_1`,
  then diffs against each cursor; the first line two seconds after play, the active line following
  playback. A scrubber seek from 0:11 to 3:58 sent `need: {around: 238.6}`; 1.5 s later the sync read
  `ready` with coverage [238.1, 254.0] and four new lines, the active one on screen. A word tapped in the lyrics view, looked up through the real Yomitan API,
  mined with a JuraCore template: `POST /v1/actions/anki.mine` named the item JuraCore held at
  that time (`<tag>:38`, page id 39, read back from JuraCore with the same range and text), and the
  operation failed only at Anki (`anki_unavailable`), the toast saying "Anki is not running". The
  same selection with an item JuraCore never made is `stale_item`; with a `cursor` it is refused
  as an unknown field. Reopening the video resumed at its saved position, its lines from
  JuraCore's results. Word colours stayed off: the deck needs a running Anki.
