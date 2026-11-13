Shisu-ko shows live Japanese subtitles on YouTube. The extension draws them; a program on the user's own computer makes them. That program is JuraCore (https://github.com/jura-org/juracore, Linux for now, http://127.0.0.1:8780) or, until the user moves, the older Shisu-ko server (server/server.py in this repository, http://127.0.0.1:8790). The extension asks JuraCore first and the old server only when JuraCore does not answer. It sends the video id and playback position, draws the cues as plain DOM text so popup dictionaries can scan them, and passes the user's Anki field names on; the local program writes into Anki. The extension never contacts AnkiConnect.

No remote, minified or generated code, no third-party libraries: the zip is the addon/ folder of https://github.com/Multysquid/shisu-ko at tag v<version>, without its tests; its manifest's version reads <version>.1. Nothing is sent to us or to any third party; the extension makes no remote request. Its one WebSocket is JuraCore's event stream (ws://127.0.0.1:8780/v1/events). The manifest's CSP is script-src 'self' alone: Firefox's default upgrade-insecure-requests turns that socket into wss:// and breaks it. legacy-server.js and legacy-popup.js serve the old server and go with it.

Full guide: https://github.com/Multysquid/shisu-ko/blob/v<version>/docs/amo/reviewer-guide.md

QUICK TEST, OLD SERVER (any OS, 10 minutes, no GPU, no account)
1. git clone https://github.com/Multysquid/shisu-ko && cd shisu-ko && bash server/setup.sh (answer 2, small; N for cookies), then server/run.sh --device cpu, ready at "Listening on".
2. about:debugging > Load Temporary Add-on > the zip. The popup says "Server online" (on Linux also a note that Shisu-ko moved to JuraCore); click "Allow on YouTube".
3. A YouTube video with Japanese speech: subtitles in 10-30 s. Hover pauses; Alt+Shift+L opens the transcript.

QUICK TEST, JURACORE (Linux)
Install and start JuraCore (docs/juracore.md), open the popup ("Waiting for access"), run juracore clients approve <id> --always; the popup says "JuraCore online", then step 3.

PERMISSIONS
storage: settings, JuraCore's access key, small session records. downloads: with no Anki to mine into, a mine saves the line's audio and a video frame. tabs: reload YouTube tabs after the host grant; key commands. Hosts: youtube.com for the content script; 127.0.0.1 and localhost for JuraCore and the old server. notifications: JuraCore waits for the user to allow Shisu-ko; the old server's newer release and update outcome; once per version on Linux, that Shisu-ko moved to JuraCore. nativeMessaging (optional, asked on the popup's Start click): {cmd: "start"} to the host "juracore", else "shisuko" (server/native_host.py); each starts only its own program.

The content script builds all DOM with createElement/textContent (Trusted Types); a subtitle's only markup is <span class="shisuko-word">. It reads YouTube's player through wrappedJSObject (numbers only) for a live stream's clock.
