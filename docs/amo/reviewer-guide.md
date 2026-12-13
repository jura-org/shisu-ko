FULL REVIEWER GUIDE for the Shisu-ko version this file is tagged with. The notes submitted with a
version (reviewer-notes.md, AMO takes at most 3,000 characters) are a summary that links here.

WHAT THE ADD-ON IS

Since 0.31.0 the extension can use JuraCore (x86-64 Windows and Linux), a local daemon on
http://127.0.0.1:8780. At each
check the extension asks JuraCore's /v1/info first and the server's /health only when JuraCore
does not answer, and uses whichever answered (JuraCore when both do). JuraCore lets the extension
in only after the user approves it (`juracore clients approve`), and gets its key only after it
proved itself with a nonce. Everything below about the server holds for the server path; with
JuraCore the same data goes to JuraCore's API v1 instead (docs/amo/privacy-policy.md lists it).
addon/legacy-server.js and addon/legacy-popup.js hold the server path and go when the server
does. For the JuraCore test, follow the install guide (docs/juracore.md) when the installer is
available, then open the popup ("Waiting for access"), and approve the request in the tray or run
`juracore clients approve <id> --always`. The popup reads "JuraCore online". You can also test
subtitles with the Shisu-ko server as below. The extension has no control over JuraCore's own
terminal updater.

Shisu-ko shows live Japanese subtitles on YouTube. It is one half of a two-part program: a
companion server (server/server.py in the same repository, Python, Apache-2.0) runs on the user's own
computer, listens on http://127.0.0.1:8790, downloads the audio track of the video the user is
watching with yt-dlp and transcribes it with Whisper (faster-whisper). The extension sends the
video id, the current playback position and the name of the Whisper model chosen in the popup
(a faster-whisper size or a Hugging Face repo id; empty for the server's default) to that server
once per second while a video plays, receives subtitle cues back and renders them over the
player as plain DOM text (textContent), so
popup dictionaries such as Yomitan can scan them. Sentence mining is the server's: the
extension passes the user's Anki field names and clip settings to it inside the same request, and
the viewer's Alt+Shift+M as a field of the next one; the server writes the line's audio and a
frame of the video into Anki through the AnkiConnect add-on (http://127.0.0.1:8765). The
extension never writes to Anki, never contacts AnkiConnect, and saves files only when there is
no Anki to mine into (downloads, below). Two further
options, off by default, colour the words of a line that have a card by the card's state and draw
an overbar in the colour of the card's pitch accent; the server reads that deck from Anki and
sends each card's word, state and pitch accent back with the cues. The text stays text nodes,
inside inline spans that carry only two data attributes.

Nothing is sent to us or to any third party. The extension only ever contacts youtube.com (as a
content script), the local server and, after permission, the native launchers "juracore" and "shisuko"; it makes no remote request at all. Its one WebSocket is
JuraCore's event stream on loopback (ws://127.0.0.1:8780/v1/events, at the address the popup
holds to 127.0.0.1 or localhost), read only for the toast that says a mined card got its audio
and picture. The manifest states content_security_policy.extension_pages as script-src 'self'
alone: Firefox's default for MV3 pages adds upgrade-insecure-requests, and Firefox applies that
to a WebSocket even on loopback, so the socket was dialled as wss:// and closed at once. The
extension loads nothing remote, so the upgrade protected nothing. The update check is
the server's (one anonymous GET of GitHub's public API a day, see PERMISSIONS), reported to the
extension in /health. It contains no remote code, no
minified or generated code, no third-party libraries and no build step: the uploaded zip is the
source, identical to the addon/ folder of https://github.com/Multysquid/shisu-ko (tag v<version>)
but for the version line below.

The uploaded zip is dist/firefox, built from the tag by .github/workflows/amo-listing.yml
(scripts/build.mjs): the addon/ folder without its tests, with one line changed, the manifest's
version, which reads <version>.1 (scripts/amo-xpi.mjs listing). Every release is signed for
self-distribution under its own number and attached to its GitHub release, and AMO takes a
version number once, in either channel, so the listed build of the same code carries the ".1".

HOW TO TEST (about 10 minutes, no GPU or account needed)

The demo recording in the README shows the expected behaviour: https://github.com/Multysquid/shisu-ko

1. Get the server (Ubuntu 24.04, Python 3.11+, Deno 2.3+ or Node 22+ on PATH for yt-dlp):
     git clone https://github.com/Multysquid/shisu-ko && cd shisu-ko
     bash server/setup.sh          # creates ~/.shisu-ko/venv and installs faster-whisper, yt-dlp, numpy
                                   # (if it stops at "venv": sudo apt install python3-venv);
                                   # it then asks "Which model should the server use?":
                                   # type 2 (small, about 500 MB), and it downloads that model into
                                   # ~/.shisu-ko/models with a progress bar and keeps the choice in
                                   # ~/.shisu-ko/config.json; where Firefox is installed it asks
                                   # first whether to send Firefox's YouTube cookies: type N
     server/run.sh --device cpu    # "small" is now the default model, from config.json
   The server is ready when it prints "Listening on http://127.0.0.1:8790".
   (--model base or --model tiny are faster still; Japanese accuracy is lower but subtitles
   appear the same way. On CPU a 20-second window takes roughly 5-15 s with "small". If setup's
   download failed or was interrupted, the server fetches the chosen model itself when the first
   video needs it, without the progress bar.)

2. Install the extension: about:debugging#/runtime/this-firefox > Load Temporary Add-on > the zip.

3. Click the toolbar icon. The popup shows "Server online" and a banner asking for access to
   youtube.com; click "Allow on YouTube" (host permissions are optional in Manifest V3, so the
   content script only runs after this grant).

4. Open any YouTube video with Japanese speech, for example one from
   https://www.youtube.com/@cijapanese. A badge in the top-left corner of the player goes from
   "Loading model small..." (the server loads its model when a video first needs it, and again
   after a minute without one) and "Fetching audio..." through "Decoding audio..." to
   "Transcribing...", and the first subtitles appear after 10-30 s on CPU. Hovering a subtitle pauses the video and shows a pickaxe at its
   right edge; moving the pointer away resumes it. Alt+Shift+L opens the transcript panel;
   clicking a timestamp seeks the video. Alt+Shift+H hides the badge in the top-left corner,
   whatever it says (the red "server offline" too), and shows it again; the popup's "Status
   badge on the video, errors too" switch is the same setting.

5. Mining (needs Anki with AnkiConnect running beside the server, and a note added today): press
   Alt+Shift+M while a subtitle is shown. The next /sync carries the request; the server attaches
   shisuko_<video>_<time>.mp3 and .jpg to the newest note and the toast on the player says what
   it filled. With Yomitan installed, the server attaches them by itself, within seconds, to a
   card created from a subtitle. No file is saved by the extension, and without Anki nothing is
   mined.

6. Live streams: any live stream with DVR (for example one on
   https://www.youtube.com/@ANNnewsCH/streams). Subtitles trail the sound by a few seconds.

7. The switch in the popup header (Alt+Shift+S) turns everything off: no overlay, no requests to
   the server or to Anki, no key handling, until it is switched on again.

8. Optional, the "Start server" button: stop the server (Ctrl+C in its terminal) and open the
   popup. The status line says "Server offline" and shows "Start server". Clicking it asks for
   the optional nativeMessaging permission ("Exchange messages with programs other than
   Firefox"); after "Allow", the extension asks the native-messaging host "shisuko" (registered
   by setup.sh in step 1, ~/.mozilla/native-messaging-hosts/shisuko.json) to run server/run.sh
   with the popup's "Start server options" (empty unless entered there), and the status line
   goes to "Starting server". With the field empty the server starts with server.py's
   defaults: the model chosen at setup (config.json; "small" after
   step 1, already on disk) and --device auto, which falls back to the CPU on a machine without
   a GPU. The status line reaches "Server online" once server.log prints "Listening on
   http://127.0.0.1:8790" (the server's output goes there when the button started it), within
   seconds: the model loads when the first video needs it. Had large-v3 been chosen at setup
   instead, that load would take minutes on a machine without a GPU, shown on the video as
   "Loading model large-v3...". A server that does not answer within the 90 s the popup waits
   makes the status line fall back to "Server offline" with the hint "No answer from the server
   after 90 s: look at /home/<user>/.shisu-ko/server.log before starting it again" and the
   button returns. Clicking it again is harmless: the host sees the server's lock file and
   answers that it is already starting, so nothing is launched twice and the popup waits again. The model can be changed in the popup's "Transcription model" field,
   for example to "base", without restarting. Declining the permission only puts a hint on the
   status line. To try the options, stop the server again, expand "Start server options" (the
   "?" beside the field lists every option it takes, built from start-options.js with
   textContent) and enter "--lyrics off --beam-size 1": the line under the field says what the button will pass,
   and the next click starts run.sh with exactly those words. "--host 0.0.0.0" (or any option
   off the list, or a value off its rule) is refused under the field and on the status line,
   and the browser is not even asked for the permission.

9. Optional, the update check: expand "Anki, clips and server" in the popup. The line at its
   bottom reads "Newest release: <release>, the server checked <when>" (or why the server's
   check failed, offline); a server with no check from the last day checks soon after it starts.
   With a server older than that release the popup shows a banner
   "Shisu-ko <release> is available — the server runs <server's version>." with "Update" and
   "Not now", and the toolbar icon gets a badge. "Update" sends POST /update to the server;
   the server exits, run.sh runs the project's own update.py (git fast-forward) and starts it
   again, and the status line reads "Updating server" until the new version answers (up to
   two minutes). A server started without run.sh, or with
   --no-update, answers 409 and the banner says it cannot update itself. With a checkout at
   the newest release and the extension of that release nothing but the result line shows. The
   listing gets releases by hand and can trail GitHub: when a release newer than <version>
   exists, the banner reads "A newer extension (<release>) is on the release page (the
   addons.mozilla.org listing may get it later)" with a button that opens the release page. That
   is the update check working, not a fault of the build under review.

10. Optional, the word colours (needs Anki with AnkiConnect and a deck with a few Japanese
    words in it): in the popup's "Word colours" section tick "Colour words by their Anki card"
    and pick the deck in the "Deck" select (the list comes from the server, GET
    /health?decks=1, and the hint under the select reads "Looking at <deck>" for the automatic
    entry, or nothing for a chosen one). Left on "Automatic", the deck is the one the last card
    the server mined in step 5 went to (the server asks Anki for it), and nothing is looked up
    before a card was mined. On the
    video, every word of a subtitle that has a card in that deck turns green (a card in review),
    yellow (learning), orange (suspended) or red (new), in the transcript panel as well; a verb
    is found in its conjugations. The server reads the deck again every 30 s while a video is
    open and sends only what changed, so suspending a card in Anki changes its colour within a
    minute. "Overbar by pitch accent"
    draws a line over each such word in the colour of the pattern in the card's pitch accent
    field (blue heiban, red atamadaka, orange nakadaka, green odaka), if the note has one. With
    both off, /sync asks the server for no deck. Inspecting a subtitle shows the text as
    text nodes inside <span class="shisuko-word" data-status=... data-pitch=...>, nothing else.
    Four more rules colour without a card, all under "More word colour options" in the popup's
    Word colours section: particles in green ("Particles count as known"), katakana words in
    green ("Katakana words count as known"), names and Latin text in blue ("Names and Latin text
    in blue"), the three switches off by default, and the viewer's own list of known words (a
    text box, one word per line).
    Alt+Shift+K with the pointer over a subtitle word puts it on that list, or takes it off, with
    a toast; the list is a setting like any other and never leaves the browser.

PERMISSIONS

- storage: the settings (browser.storage.local, the known-words list among them) and the last
  update check the server reported (below); browser.storage.session holds a few records for the browser
  session (the launch and update records below). The "ankiDeckSeen" record 0.22.0 kept (the
  automatic deck's name) goes to the server once, in the first /sync that asks for the deck, and
  is then removed: the server keeps the automatic deck now.
- tabs: the popup calls browser.tabs.query({url: <youtube origins>}) to reload the open YouTube
  tabs after the host permission is granted (a query filtered by URL needs this permission); the
  background script routes the keyboard commands with tabs.query({active: true}) and
  tabs.sendMessage. Tab URLs are never stored; the only URL that leaves the browser is the
  address of the YouTube page being watched, sent to the local server in /sync (below).
- host permissions *://www.youtube.com/*, *://m.youtube.com/*, *://youtube.com/*: the content
  script that draws the subtitles.
- host permissions http://127.0.0.1/* and http://localhost/*: the companion server (port 8790),
  whose URL is a setting with this default.
- notifications: three notifications, all created in background.js (ids shisuko-update,
  shisuko-updated and shisuko-update-failed). "Shisu-ko <release> is available" / "The server
  runs <server's version>. Click to update it now." when the server's check (below) names a
  newer release and the running server can update itself, at most once per release and browser
  session, and only at browser start (runtime.onStartup / onInstalled); the popup sets the badge
  and the banner and never notifies. "Shisu-ko updated to <version>" once the server answers
  with the new version after an update. "Shisu-ko could not update the server" / the error, only
  when the request set off by a click on the first notification fails. Clicking the first one
  runs the same update as the popup's Update button; a click on the other two does nothing. It
  is a required permission because the first notification comes at browser start, where no
  popup is open to ask for a grant.
- downloads: the no-Anki fallback. When the viewer mines (Alt+Shift+M or a line's pickaxe) and
  the server answers that Anki is not running (or that it mines nothing), background.js
  (saveMine) saves the line's audio, from the local server's /clip, and a frame of the video the
  content script drew onto a canvas when the viewer mined, to Downloads/shisu-ko-mining, with
  browser.downloads.download and a blob: URL created in the background page and revoked two
  minutes later. To see it: quit Anki, play a video, press Alt+Shift+M; the toast names the two
  files.
- The update check is the server's, not the extension's: server/server.py (UpdateChecker) sends
  GET https://api.github.com/repos/Multysquid/shisu-ko/releases/latest (headers Accept:
  application/vnd.github+json and User-Agent: Shisu-ko/<version>; no cookies, no token, no
  account) once a day, a restart within the day included, and keeps the answer in
  ~/.shisu-ko/update-check.json and reports it in /health as "latest" ({version, url, xpi,
  published, checked, error}); --update-check off stops it. The extension reads that field from
  the /health answers it already asks for and keeps the last one in browser.storage.local under
  "serverLatest", for while the server is offline. Its two fetch() calls, apiRequest()'s and
  saveMine's /clip, both go to the local server. Nothing downloads or installs the .xpi: the popup links to the release page, and
  the manifest has no update_url, so updates of the extension come from addons.mozilla.org.
- nativeMessaging (optional_permissions; requested with browser.permissions.request from the
  click on the popup's "Start server" button, which is shown only while the companion server
  does not answer): background.js first sends {cmd: "start"} to "juracore". The Windows and Linux hosts start the installed JuraCore with fixed arguments. If that host is unregistered, the extension asks "shisuko"
  with browser.runtime.sendNativeMessage. That host is server/native_host.py in the same
  repository (Python standard library only), registered for this extension id by the server's
  setup script, and it can do exactly one thing: start the companion server's own launcher
  (server/run.cmd or server/run.sh next to it). The message carries "options" only when the
  viewer entered "Start server options" in the popup: option names from a fixed list
  (START_OPTIONS in native_host.py, the same table as SHISUKO_START_OPTIONS in
  addon/start-options.js, which a test keeps equal), each followed by a number in its range or
  a word of a fixed set; never --host, --port, a model, an address, a path, a program, cookies
  or free text. The extension checks them (parseStartOptions()) and the host checks them again
  (check_options()) before they reach the launcher's command line, so nothing a shell or
  cmd.exe reads can come from a message. The only other message is {cmd: "status"}: when the
  popup finds a server answering at the companion server's address whose /health does not say
  that the launcher started it ("launcher" not true), it asks once per server seen, and only
  once the permission is granted (without it there is no sendNativeMessage and nothing is
  prompted); the host answers whether this computer's own server holds its lock file, so the
  popup can say "Other server" (an old copy, or a Docker container) instead of "Server online".
  The host takes no path or program from a message, answers "unknown command" to anything else,
  and is never contacted by any other part of the extension. Without the grant the button only
  shows a hint.

CODE THAT MAY NEED A WORD

- content.js, liveClock(): reads YouTube's player API through player.wrappedJSObject
  (getVideoData().isLive and getProgressState().current). Only numbers/booleans are taken from
  the page and nothing is written to it. It is needed because on a live stream the <video>
  element's currentTime restarts at an arbitrary point on every page load, while the cues are
  on the stream's media clock.
- background.js, apiRequest(): the requests to the server (saveMine's GET /clip, above, aside), POST /sync with
  {video_id, url, t, paused, since, model, anki, mined_since} and, after the viewer's mine,
  mine: {cue_id, nonce, session} until the server answers it (anki is the popup's field names,
  padding and clip format, and context: true while "Include neighbouring subtitles in a mined
  card" is on; the answer's mined lists what the server wrote, which the content
  script toasts; see docs/dev/mining.md), GET /health
  (the popup's status line, every 2 s while it is open; once at browser start and at install
  or update of the extension, from startupCheck(), for the badge and the start-up notification,
  once some server has answered the profile; and, after a click on the update notification,
  every 3 s for up to 120 s from watchUpdate(), with no popup open, to see the new version come
  up) and POST /update with an empty body
  (only from the popup's Update button or a click on the update notification; the server
  answers {ok, restarting, version} and exits so that its own launcher runs the project's
  update.py and starts it again, or 409 {ok: false, error} when it cannot). For the word
  colours (only while one of the two options is on; the "word colours" section of
  background.js): the /sync body also carries deck: {name, word, pitch, since}, the deck and the
  two field names the popup names and a token for the rows already held, and the answer's deck
  brings rows of [note id, word, reading, status, pitch], all of them the first time and the
  changed ones after that, kept in memory for every tab; the popup's deck list is GET
  /health?decks=1. The content script asks the background for the entries every 2 s, answered
  from memory. words.js, loaded before content.js, finds the words in a line; it is pure,
  without DOM.
- background.js, startServer() and launcherStatus(): the only uses of nativeMessaging (above),
  through askLauncher(). startServer() remembers a launch in browser.storage.session (the host's
  answer and a deadline 90 s ahead) so a reopened popup does not start a second server while
  the first is still loading its model; the record is ignored past its deadline, cleared by any
  answer from the server, replaced by the next launch, and gone with the browser session.
- background.js, checkFromHealth()/updateServer(): the server's update check (above) and the
  update request. Pure helpers compare versions (parseVersion, compareVersions, decideUpdate)
  and the badge (browser.action.setBadgeText "1") follows the comparison; the Update button is
  offered only when the server reports it was started by its launcher ("launcher" in /health).
  browser.storage.session holds two small records for the browser session: the version "Not
  now" was clicked for, and an update under way ({requestedAt, from, to, deadline, down}, ignored 120 s after the
  request), so a reopened popup follows the restart instead of asking for a second one;
  none of it is written to disk.
- The content script never uses innerHTML or similar: youtube.com enforces Trusted Types, so
  all DOM is built with createElement/textContent. The word colours are the one markup inside
  a subtitle's text: renderText() puts the text in as text nodes, a word with a card inside an
  inline <span class="shisuko-word"> with data-status and/or data-pitch, and content.css colours
  it; the values come from a fixed list of eight words, never from the note.

DATA COLLECTION DECLARATION

The manifest declares data_collection_permissions: none. The extension collects nothing and
transmits nothing about the user off the device: its peers besides youtube.com are two
programs on the same computer that the user installed for this purpose (the companion server
and, once the viewer allows it for the Start server button, its native-messaging host
"shisuko"), and what they receive (the server: the id and playback position of the video being
watched, and the Anki field names and clip settings it mines with; the host: the start request,
with Start server options from a fixed list, and the status question; the extension sends Anki
nothing) serves the add-on's stated primary function; what the server sends back for the word
colours (one deck's words, card states and pitch accents) stays on the device, in memory. The
extension makes no remote request; the server's anonymous release check against GitHub's public
API, described under PERMISSIONS, carries no data about the user, the browser or the videos
watched. The privacy policy on the listing describes this in full.

CONTACT

Issues and questions: https://github.com/Multysquid/shisu-ko/issues
