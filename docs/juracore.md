# Moving to JuraCore

Shisu-ko now runs on JuraCore. JuraCore is a local program that does what the Shisu-ko server
did: it fetches a video's audio, transcribes it, mines into Anki and reads your deck for the word
colours. The extension and the phone portal still show the subtitles.

Shisu-ko asks JuraCore first. When JuraCore is down, the extension and phone portal continue
using the Shisu-ko server. Keep that server on macOS, on ARM or while you lack the JuraCore
installer. [Shisu-ko server setup](../README.md#shisu-ko-server)

## 1. Install JuraCore

JuraCore builds for x86-64 Windows and Linux. **The release repository is private.** If you have
access, sign in to GitHub and download the files below. For public users, keep the Shisu-ko server
until a public download is announced. [JuraCore releases](https://github.com/jura-org/juracore/releases)

### Windows x86-64

Download `juracore-<version>-x86_64-windows-setup.exe` and the adjacent `.exe.sha256` file. Compare
the hash in the checksum file with the output of this PowerShell command. Substitute the version
in your file name.

```powershell
Get-FileHash ".\juracore-<version>-x86_64-windows-setup.exe"
```

Open the installer, then open **JuraCore** from the Start menu. The installer runs under your
account and includes the CPU transcription engine. Choose the `small` model on a CPU.
The programs go in `%LOCALAPPDATA%\Programs\JuraCore` and your data in `%LOCALAPPDATA%\JuraCore`.
The installer registers Shisu-ko's Start button for Firefox and Chrome. In PowerShell, set the
command path for this session:

```powershell
$jura = "$env:LOCALAPPDATA\Programs\JuraCore\juracore.exe"
```

### Linux x86-64

Download the Debian/Ubuntu `.deb`, the Arch `.pkg.tar.zst`, or the `-x86_64-linux.tar.gz`
tarball and its matching `.sha256`. Put the files in their own directory. On Debian or Ubuntu,
run the first pair of commands. On Arch, run the second pair.

```sh
sha256sum -c juracore_*_amd64.deb.sha256 && sudo apt install ./juracore_*_amd64.deb
sha256sum -c juracore-*-x86_64.pkg.tar.zst.sha256 && sudo pacman -U ./juracore-*-x86_64.pkg.tar.zst
```

For the tarball, use glibc 2.28 or newer:

```sh
sha256sum -c juracore-*-x86_64-linux.tar.gz.sha256
tar -xzf juracore-*-x86_64-linux.tar.gz
cd juracore-*-x86_64-linux
./install.sh
```

The packages and tarball install a systemd user service. Run
`systemctl --user enable --now juracore` to start it and enable it at login. Your data stays in
`~/.local/share/juracore`.

The installer registers Shisu-ko's Start button for Firefox, Chrome and Chromium unless passed
`--no-browsers` with the tarball. For Nix or source builds, see the
[JuraCore installation guide](https://github.com/jura-org/juracore/blob/main/docs/install.md)
(requires access to the JuraCore repository).

## 2. Reuse the models you have

The Shisu-ko server's models are a Hugging Face cache. Start JuraCore with
`--hf-cache ~/.shisu-ko/models` on Linux or `--hf-cache "$env:USERPROFILE\.shisu-ko\models"` in
PowerShell on Windows to reuse matching files. JuraCore downloads missing models when a video
needs them.

## 3. Allow Shisu-ko

Open the extension's popup. It reads *Waiting for access*. Approve it in the JuraCore tray or
settings page, or run these commands. Replace `REQUEST_ID` with the ID from the list.

Windows PowerShell:

```powershell
& $jura clients list
& $jura clients approve REQUEST_ID --always
```

Linux:

```sh
juracore clients list
juracore clients approve REQUEST_ID --always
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

Close the `run.cmd` or `run.sh` window, or press Ctrl+C in it. For the container, `docker compose down`.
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
- **Updates.** While the JuraCore release repository is private, get new releases from GitHub
  while signed in. The updater in 0.1.1 and later uses the public release feed. When the feed
  is public, `& $jura update` in PowerShell or `juracore update` on Linux checks for a newer
  release and verifies its checksum before installing it. Starting an eligible installation from an interactive terminal checks once
  and asks you whether to install. To get the updater on an older release, install the current
  release once using the steps above. Nix and source builds still update through their usual
  tools. If you use a signed APT or pacman repository, update with that package manager. The
  extension only offers Shisu-ko server updates.
- **The Start button** asks JuraCore's launcher. On Linux it starts the user service when
  installed, or runs `juracore serve`. On Windows you can also open JuraCore from the Start menu.
  If the JuraCore launcher is missing, Shisu-ko tries the old server's launcher.
- **Card templates.** With a JuraCore card template named in the popup, Alt+Shift+M creates a
  card from it instead of filling the newest one.
- **When JuraCore lacks something** (no engine yet, no mining), the status line says what.
