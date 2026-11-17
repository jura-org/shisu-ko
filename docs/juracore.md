# Moving to JuraCore

Shisu-ko now runs on JuraCore. JuraCore is a local program that does what the Shisu-ko server
did: it fetches a video's audio, transcribes it, mines into Anki and reads your deck for the word
colours. The extension and the phone portal still show the subtitles.

**On Linux, install JuraCore.** On Windows and macOS, keep using the Shisu-ko server.

The extension works with either. It asks JuraCore first and uses the old server only when
JuraCore does not answer. Run both and JuraCore wins; the old server sits idle. A later release
drops the old server, so do not wait for that one.

## 1. Install JuraCore

The tarball requires x86-64 Linux with glibc 2.28 or later. Download
[JuraCore 0.1.0 for x86-64 Linux](https://github.com/jura-org/juracore/releases/download/v0.1.0/juracore-0.1.0-x86_64-linux.tar.gz)
and its [SHA-256 checksum](https://github.com/jura-org/juracore/releases/download/v0.1.0/juracore-0.1.0-x86_64-linux.tar.gz.sha256).
Compare the checksum, extract the tarball and run its installer:

```sh
sha256sum -c juracore-0.1.0-x86_64-linux.tar.gz.sha256
tar -xzf juracore-0.1.0-x86_64-linux.tar.gz
cd juracore-0.1.0-x86_64-linux
./install.sh
```

JuraCore's [installation guide](https://github.com/jura-org/juracore/blob/v0.1.0/docs/install.md)
lists the dependencies and covers Nix, NixOS and source builds.

The Linux installer registers the Start button for Firefox, Chrome and Chromium unless passed
`--no-browsers`. It installs a user service; `--enable` starts it now and at login. With NixOS,
set `services.juracore.startButton = true` and `programs.firefox.enable = true` for Firefox.
For Nix on another distribution or a source install,
`juracore-native-host register firefox chrome chromium` registers the installed host. Repeat
that command after a Nix update because its store path changes. The installation guide also
covers home-manager registration and confined browsers, which remain untested.

JuraCore listens on `http://127.0.0.1:8780`, on this computer only, and keeps its data in
`~/.local/share/juracore`.

## 2. Reuse the models you have

The Shisu-ko server's models are a Hugging Face cache. Point JuraCore at it and nothing is
downloaded again:

```
juracore --hf-cache ~/.shisu-ko/models
```

Without it, JuraCore's first start downloads large-v3 (3 GB) on a GPU.

## 3. Allow Shisu-ko

Open the extension's popup. It reads *Waiting for access*. Approve the request:

```
juracore clients list
juracore clients approve <request id> --always
```

The popup then reads *JuraCore online*. The phone portal asks the same way.

## 4. Set up what JuraCore does for you

JuraCore's settings live in `settings.json` in its data folder (stop it, edit, start it again):

- `cookies_from_browser`: the browser signed in to YouTube, `firefox` say. YouTube refuses some
  videos, and the stream card pictures come from, without it.
- `anki.url`: AnkiConnect, `http://127.0.0.1:8765` by default.
- `default_model`: `large-v3`, or `small` on a small GPU or a CPU.

The popup's display, mining and word-colour settings stay as they are.

## 5. Stop the old server

Close the `run.sh` window, or press Ctrl+C in it. For the container, `docker compose down`.
If you made a service for it, stop and disable that.

Keep `~/.shisu-ko`: the phone portal keeps its paired devices, positions and card setup there.

## What resets

- **The transcript cache.** JuraCore keeps its own. A video you watched is transcribed again the
  first time you open it.
- **The server's settings** in `~/.shisu-ko/config.json` (the model, the cookie browser). Set
  them in JuraCore.
- **The automatic word-colour deck.** JuraCore learns it again from your next mined card, or name
  the deck in the popup.

## What changes in the extension

- **Access.** JuraCore lets in only what you approve. If you revoke Shisu-ko, or an *Allow once*
  runs out, the popup asks again.
- **Updates.** JuraCore never updates itself and the extension never updates it. Nix updates it
  with your system. For a tarball install, run the installer from the next release. For a source
  install, pull and rebuild. The old server's update
  banner shows only while that server answers.
- **The Start button** asks JuraCore's launcher, registered by the Linux installer
  or the Nix setup above. It starts the user service when installed, else `juracore serve`.
  If the `juracore` host is not registered, the button tries the old server's launcher;
  otherwise start JuraCore by hand or as a service.
- **Card templates.** With a JuraCore card template named in the popup, Alt+Shift+M creates a
  card from it instead of filling the newest one.
- **When JuraCore lacks something** (no engine yet, no mining), the status line says what.
