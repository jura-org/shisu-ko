# Moving to JuraCore

Shisu-ko now runs on JuraCore. JuraCore is a local program that does what the Shisu-ko server
did: it fetches a video's audio, transcribes it, mines into Anki and reads your deck for the word
colours. The extension and the phone portal still show the subtitles.

**On Linux, move now.** JuraCore ships for Linux first. **On Windows and macOS, keep the Shisu-ko
server** for now: JuraCore's installers for those come later, and this page will say when.

The extension works with either. It asks JuraCore first and uses the old server only when
JuraCore does not answer. Run both and JuraCore wins; the old server sits idle. A later release
drops the old server, so do not wait for that one.

## 1. Install JuraCore

Source: [github.com/jura-org/juracore](https://github.com/jura-org/juracore).

**Nix:**

```
nix run github:jura-org/juracore              # NVIDIA GPU (CUDA)
nix run github:jura-org/juracore#juracore-cpu # no GPU
```

**NixOS**, as your user's service, started at login:

```nix
# flake inputs: juracore.url = "github:jura-org/juracore";
imports = [ juracore.nixosModules.default ];
services.juracore.enable = true;
# services.juracore.package = juracore.packages.${system}.juracore-cpu;  # no GPU
```

**Any other Linux.** There are no prebuilt binaries yet. Build the daemon with a recent stable
Rust, install `ffmpeg`, `yt-dlp` and `deno` with your package manager (yt-dlp needs Deno to read
YouTube), then let JuraCore build its engine:

```
git clone https://github.com/jura-org/juracore && cd juracore
cargo build --release
install -m 755 target/release/juracore ~/.local/bin/
juracore engines build faster-whisper      # NVIDIA GPU: about 3 GB
juracore engines build faster-whisper-cpu  # no GPU: about 500 MB
juracore
```

`packaging/systemd/juracore.service` in JuraCore's repository runs it as a user service.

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
  with your system; a source install, with `git pull` and a new build. The old server's update
  banner shows only while that server answers.
- **The Start button** asks JuraCore's launcher, which JuraCore's installer will register. Until
  it does, the button starts the old server if its launcher is registered; otherwise start
  JuraCore by hand or as a service.
- **Card templates.** With a JuraCore card template named in the popup, Alt+Shift+M creates a
  card from it instead of filling the newest one.
- **When JuraCore lacks something** (no engine yet, no mining), the status line says what.
