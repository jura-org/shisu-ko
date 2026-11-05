# Moving to JuraCore

Shisu-ko's extension now talks to JuraCore, not to the Shisu-ko server. JuraCore is a local
program that does what the server did: it fetches a video's audio, transcribes it, mines into
Anki and reads your deck for the word colours. The extension shows the subtitles, as before.

This is a clean break. Nothing carries over by itself, and nothing old keeps working beside it.

## What you do

1. **Install JuraCore** and start it. It listens on `http://127.0.0.1:8780`, on this computer only.
2. **Update the extension.** Open its popup. The status line reads *Waiting for access*.
3. **Allow Shisu-ko in JuraCore.** JuraCore shows the request: the name Shisu-ko gives, the
   extension JuraCore actually saw (its origin), and what it asks to do. Choose *Always allow*, or
   *Allow once* for this browser session. Without the tray, use the command line:
   `juracore clients list`, then `juracore clients approve <request id> --always`.
   The popup then reads *JuraCore online*.
4. **Set up mining again** in JuraCore: its Anki address, and a card template if you want
   Shisu-ko to create cards rather than fill the ones Yomitan makes.
5. **Stop the old server** (`server/run.cmd`, `server/run.sh`, the Docker container, the systemd
   unit). JuraCore and the old server can run side by side on their two ports, but the extension
   only uses JuraCore.

## What resets

- **The transcript cache.** JuraCore keeps its own. Videos you watched are transcribed again the
  first time you open them.
- **Settings in `~/.shisu-ko`** (the model, the browser cookies, the Anki address, the automatic
  deck). JuraCore has its own settings; set them there.
- **The extension's server address.** The old `serverUrl` setting is ignored. The new one,
  *JuraCore address* under *Anki, clips and JuraCore*, accepts this computer only
  (`127.0.0.1` or `localhost`, any port).
- **The model.** The popup suggests the models JuraCore lists. A name typed before still works
  if JuraCore knows it.
- **The Start button** now asks JuraCore's launcher, which JuraCore's installer registers. The old
  `shisuko` launcher is not asked.

Your Anki collection, your cards and the popup's display, mining and word-colour settings stay as
they are.

## What changed in the extension

- **Access.** The extension asks JuraCore once and keeps the token JuraCore hands out. If you
  revoke it, or an *Allow once* runs out, the extension asks again. If you deny it, it waits
  until you press *Ask again* in the popup.
- **Updates.** The extension no longer looks for updates or offers to update the server. Its own
  updates come from its store; JuraCore updates itself.
- **Mining.** Alt+Shift+M fills the newest Anki card, as before, now as one JuraCore operation
  that is never written twice. With a card template named in the popup, it creates a card from
  that template instead. If the subtitles changed under the line you mined (a model switch, the
  creator's subtitles), nothing is written and the toast says so: mine it again.
- **When JuraCore lacks something** (no transcription engine yet, no mining, no deck reading), the
  status line or the popup says what is missing instead of waiting.

## Not yet

- JuraCore's Start-button launcher (the `juracore` native host) ships with JuraCore's installer.
  Until it does, start JuraCore by hand.
- Toasts for cards JuraCore enriched by itself (the old *Added Picture + SentenceAudio* after a
  Yomitan card) need JuraCore's event stream, which the extension does not read yet. The card
  still gets its media.
- The popup's deck list: JuraCore has no endpoint that lists Anki's decks, so the deck is typed.
