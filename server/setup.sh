#!/usr/bin/env bash
# One-time setup for Linux/macOS: isolated Python environment under ~/.shisu-ko
set -euo pipefail
ROOT="${HOME}/.shisu-ko"
VENV="${ROOT}/venv"
HERE="$(cd "$(dirname "$0")" && pwd)"
# A copy of this file on its own (a zip browsed as a folder, a stray copy) has no siblings.
[ -f "${HERE}/server.py" ] || { echo "This script is running on its own, without the rest of Shisu-ko: extract the whole zip first, then start server/setup.sh from the extracted folder."; exit 1; }

# A Python 3.11 or newer, which yt-dlp has needed since 2026.10.26 (YTDLP_MIN_PYTHON in server.py):
# python3 first, then the versioned names a system with an older python3 installs beside it
# (Ubuntu 22.04's python3 is 3.10, and apt has python3.11 and python3.11-venv for it).
PY=""
for candidate in python3 python3.14 python3.13 python3.12 python3.11; do
  if command -v "$candidate" >/dev/null 2>&1 && "$candidate" -c 'import sys; sys.exit(sys.version_info < (3, 11))' 2>/dev/null; then
    PY="$candidate"
    break
  fi
done
[ -n "$PY" ] || { echo "Python 3.11 or newer is required (yt-dlp needs it), and none was found as python3 or python3.11 to python3.14 (on Debian and Ubuntu: sudo apt install python3.11 python3.11-venv)."; exit 1; }
mkdir -p "${ROOT}/cache" "${ROOT}/models"
# venv seeds pip with ensurepip, which Debian and Ubuntu ship apart, in the Python's venv package:
# without it venv stops halfway and leaves an environment with no pip. Asked before VENV is touched.
need_ensurepip() {
  "$PY" -c 'import ensurepip' 2>/dev/null && return 0
  echo "${PY} cannot make a Python environment: it has no ensurepip. On Debian and Ubuntu install its venv package (sudo apt install ${PY}-venv), then run setup.sh again."
  exit 1
}
# An environment made with an older Python gets no yt-dlp that downloads from YouTube today, so it is
# made again with PY, and so is one without pip (an earlier setup stopped while making it) or whose
# Python is gone: venv --clear empties the folder and builds it anew, and the models, the cue cache
# and config.json live next to it, not in it.
if [ -e "${VENV}/pyvenv.cfg" ] && ! "${VENV}/bin/python" -c 'import sys, pip; sys.exit(sys.version_info < (3, 11))' 2>/dev/null; then
  need_ensurepip
  echo "The environment in ${VENV} runs a Python older than 3.11, which yt-dlp needs now, or cannot install packages."
  echo "Making it again with ${PY}; every package is installed anew ..."
  "$PY" -m venv --clear "${VENV}"
fi
if [ ! -x "${VENV}/bin/python" ]; then
  need_ensurepip
  "$PY" -m venv "${VENV}"
fi
"${VENV}/bin/python" -m pip install --upgrade pip
"${VENV}/bin/python" -m pip install -r "${HERE}/requirements.txt"
if command -v nvidia-smi >/dev/null 2>&1; then
  "${VENV}/bin/python" -m pip install nvidia-cublas-cu12 nvidia-cudnn-cu12
fi
# The native-messaging host behind the extension's "Start server" button, registered before
# the environment check reports whether it is; a failure here (it prints why) must not undo
# the setup that just succeeded.
"${VENV}/bin/python" "${HERE}/native_host.py" --register --verbose || true
"${VENV}/bin/python" "${HERE}/server.py" --check

# The model the server starts with, downloaded now so the first start is not the wait; the popup
# can switch to another one later. The check above said whether there is a CUDA device. The first
# choice is whatever a bare start would load here, asked of server.py rather than spelled out
# again: on the Apple GPU that is large-v3-turbo, which fits beside the browser, and elsewhere
# large-v3. An EOF on read (stdin closed or redirected from an empty file) takes it instead of
# asking forever; `yes 1 | bash setup.sh` picks it the same way.
BEST="$("${VENV}/bin/python" "${HERE}/server.py" --default-model 2>/dev/null || true)"
case "$BEST" in
  large-v3-turbo) BEST_LINE="large-v3-turbo  Whisper: about 1.6 GB, the one that keeps up on an Apple GPU beside a browser";;
  # Anything else, an answer of nothing included: a server.py too old for --default-model prints
  # nothing and exits 0, so `|| echo` would never fire and choice 1 would download the empty name.
  *)              BEST=large-v3
                  BEST_LINE="large-v3        Whisper: best quality, about 3 GB, wants a GPU with 4 GB or more free";;
esac
echo
echo "Which model should the server use? (the popup can switch later)"
echo "  1  ${BEST_LINE}"
echo "  2  small           Whisper: about 500 MB, fine on a CPU, less accurate"
echo "  3  kitsune-0.6b    Kitsune-Transcribe: Japanese only, about 1.2 GB, plus PyTorch (about 3 GB)"
echo "  4  kitsune-0.1b    Kitsune-Transcribe: Japanese only, about 200 MB, plus PyTorch, fine on a CPU"
while :; do
  read -r -p "Type 1, 2, 3 or 4: " pick || pick=1
  case "$pick" in
    1) MODEL="$BEST"; break;;
    2) MODEL=small; break;;
    3) MODEL=kitsune-0.6b; break;;
    4) MODEL=kitsune-0.1b; break;;
  esac
done
# A Kitsune model runs on PyTorch, which kitsune_setup.py installs before the model downloads: the
# CUDA build where it finds an NVIDIA GPU, else the CPU build. Whisper needs none of it.
case "$MODEL" in
  kitsune-*)
    echo
    if ! "${VENV}/bin/python" "${HERE}/kitsune_setup.py"; then
      echo "PyTorch could not be installed for the Kitsune model. Check the connection and run"
      echo "setup.sh again, or pick a Whisper model."
      exit 1
    fi;;
esac
# YouTube refuses some downloads ("Sign in to confirm you're not a bot") until they carry a
# signed-in browser's cookies. server.py asks, only where Firefox keeps a profile, and reads nothing
# before a yes; the answer goes to config.json, the default of every start, the popup's Start
# button included. An EOF leaves config.json as it is, and nothing here may end the setup. Only a
# terminal answers: a piped stdin held the model's answer, and `yes 1` would spend server.py's
# three tries on "1", so there the question gets an EOF instead.
echo
[ -t 0 ] || exec </dev/null
"${VENV}/bin/python" "${HERE}/server.py" --setup-cookies || true
echo
# Inside the if, set -e leaves the verdict to us: a failed download ends setup with a word on it.
if ! "${VENV}/bin/python" "${HERE}/server.py" --download-model "$MODEL"; then
  echo "The model could not be downloaded. Check the connection and run setup.sh again,"
  echo "or start the server (bash server/run.sh): it then downloads $MODEL itself, without a progress bar."
  exit 1
fi
# An AMD graphics card can run the server through CTranslate2's ROCm build (experimental).
# amd_setup.py looks for one, asks before it downloads anything and says what went wrong, if
# anything did; the setup that has just succeeded must not end on it. Its question reads the
# same stdin as the cookie question, so an unattended setup gets an EOF, which is a no.
echo
"${VENV}/bin/python" "${HERE}/amd_setup.py" || true
echo
echo "Setup is complete: the $MODEL model is downloaded and everything is ready."
echo "Start the server with: bash server/run.sh"
