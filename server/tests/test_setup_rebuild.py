"""setup.cmd and setup.sh make the environment anew only when it cannot work, and never wipe one that can.

0.30.0 raised the oldest Python setup takes to 3.11 (yt-dlp has needed it since 2026.10.26), and
setup now rebuilds an environment made with an older Python, or one without pip, with
`venv --clear`: that empties ~/.shisu-ko/venv, PyTorch and the CUDA wheels included. These tests
run the scripts' own lines (cut out of the real files) against stub Pythons, so an edit that
inverts the probe, loses the `pip` in it or drops a guard fails here rather than on a viewer's
machine.
"""
from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

SERVER_DIR = Path(__file__).resolve().parent.parent
WINDOWS = os.name == "nt"
BASH = shutil.which("bash") if not WINDOWS else None


# --------------------------------------------------------------------------- setup.sh

def sh_rebuild_lines() -> str:
    """setup.sh from need_ensurepip() to the end of the branch that creates a missing environment."""
    text = (SERVER_DIR / "setup.sh").read_text(encoding="utf-8")
    start = text.index("need_ensurepip() {")
    create = text.index('if [ ! -x "${VENV}/bin/python" ]; then', start)
    return text[start:text.index("\nfi\n", create) + len("\nfi\n")]


# The probe setup.sh asks an existing environment's Python: is it 3.11 or newer, with pip.
SH_PROBE = "import sys, pip; sys.exit(sys.version_info < (3, 11))"


def run_sh(tmp_path, state, ensurepip=True):
    """Run those lines with VENV in `state` (none, healthy, old, no-pip-or-python, dangling); returns
    (the finished process, PY's -m venv calls, whether the marker in VENV survived)."""
    venv, log = tmp_path / "venv", tmp_path / "py.log"
    py = tmp_path / "py"  # the Python setup found: logs its calls; a venv call makes bin/python
    py.write_text(
        "#!/bin/sh\n"
        f'echo "$*" >> "{log}"\n'
        f'if [ "$1" = "-c" ] && [ "$2" = "import ensurepip" ]; then exit {0 if ensurepip else 1}; fi\n'
        'if [ "$1" = "-m" ] && [ "$2" = "venv" ]; then\n'
        '  for last; do :; done\n'
        '  mkdir -p "$last/bin"; printf "#!/bin/sh\\nexit 0\\n" > "$last/bin/python"; chmod +x "$last/bin/python"\n'
        "fi\n", encoding="utf-8")
    py.chmod(0o755)
    if state != "none":
        venv.mkdir()
        (venv / "pyvenv.cfg").write_text("home = /usr/bin\n", encoding="utf-8")
        (venv / "marker").write_text("keep me", encoding="utf-8")
        if state != "dangling":  # dangling: bin/python points at a Python that is gone
            (venv / "bin").mkdir()
            stub = venv / "bin" / "python"
            # The stand-in answers setup.sh's own probe and nothing else: a probe that loses its pip
            # or its floor reaches exit 97, so the healthy environment is rebuilt and the test fails.
            stub.write_text("#!/bin/sh\n" f'[ "$1" = "-c" ] && [ "$2" = "{SH_PROBE}" ] || exit 97\n'
                            f"exit {0 if state == 'healthy' else 1}\n", encoding="utf-8")
            stub.chmod(0o755)
    script = f'set -euo pipefail\nVENV="{venv}"\nPY="{py}"\n{sh_rebuild_lines()}echo END\n'
    done = subprocess.run([BASH, "-c", script], capture_output=True, text=True, timeout=60)
    calls = [line for line in (log.read_text(encoding="utf-8").splitlines() if log.exists() else []) if "venv" in line]
    return done, calls, (venv / "marker").exists()


@pytest.mark.skipif(BASH is None, reason="setup.sh is the Linux and macOS setup")
def test_setup_sh_keeps_an_environment_that_works(tmp_path):
    done, calls, kept = run_sh(tmp_path, "healthy")
    assert done.returncode == 0 and "END" in done.stdout, done.stderr
    assert calls == [] and kept


@pytest.mark.skipif(BASH is None, reason="setup.sh is the Linux and macOS setup")
@pytest.mark.parametrize("state", ["old", "dangling"])
def test_setup_sh_makes_an_old_or_broken_environment_anew(tmp_path, state):
    done, calls, _ = run_sh(tmp_path, state)
    assert done.returncode == 0 and "END" in done.stdout, done.stderr
    assert calls == [f"-m venv --clear {tmp_path / 'venv'}"]
    assert "Making it again" in done.stdout


@pytest.mark.skipif(BASH is None, reason="setup.sh is the Linux and macOS setup")
def test_setup_sh_creates_a_missing_environment_without_clearing(tmp_path):
    done, calls, _ = run_sh(tmp_path, "none")
    assert done.returncode == 0 and "END" in done.stdout, done.stderr
    assert calls == [f"-m venv {tmp_path / 'venv'}"] and "Making it again" not in done.stdout


@pytest.mark.skipif(BASH is None, reason="setup.sh is the Linux and macOS setup")
@pytest.mark.parametrize("state", ["old", "none"])
def test_setup_sh_touches_nothing_with_a_python_that_cannot_make_one(tmp_path, state):
    # Debian and Ubuntu ship ensurepip apart (python3.X-venv): venv would stop halfway and leave
    # an environment with no pip, after --clear had already emptied the old one.
    done, calls, kept = run_sh(tmp_path, state, ensurepip=False)
    assert done.returncode == 1 and "END" not in done.stdout
    assert "sudo apt install" in done.stdout and "-venv" in done.stdout
    assert calls == []
    assert kept or state == "none"


# --------------------------------------------------------------------------- setup.cmd

def cmd_rebuild_lines() -> str:
    """setup.cmd from the rebuild's flag to the line after the branch that creates a missing environment."""
    text = (SERVER_DIR / "setup.cmd").read_bytes().decode("ascii")
    start = text.index('set "REMAKE_VENV="')
    return text[start:text.index("echo Installing Python packages", start)]


def run_cmd(tmp_path, state, clear_fails=False):
    """Run those lines with VENV in `state` (none, healthy, no-pip, broken); returns (the finished
    process, PY's venv calls, whether the marker in VENV survived)."""
    venv, log = tmp_path / "venv", tmp_path / "py.log"
    logger = tmp_path / "py.py"  # PY: logs its arguments; a venv call leaves a Scripts\python.exe
    logger.write_text(
        "import pathlib, sys\n"
        f"pathlib.Path({str(log)!r}).open('a').write(' '.join(sys.argv[1:]) + '\\n')\n"
        f"if {clear_fails!r} and '--clear' in sys.argv: sys.exit(1)\n"
        "scripts = pathlib.Path(sys.argv[-1]) / 'Scripts'\n"
        "scripts.mkdir(parents=True, exist_ok=True)\n"
        "(scripts / 'python.exe').write_bytes(b'')\n", encoding="utf-8")
    if state in ("healthy", "no-pip"):
        extra = ["--system-site-packages"] if state == "healthy" else []  # pip comes from the base Python
        subprocess.run([sys.executable, "-m", "venv", "--without-pip", *extra, str(venv)], check=True, timeout=300)
    elif state == "broken":  # its Python was uninstalled: python.exe does not start
        (venv / "Scripts").mkdir(parents=True)
        (venv / "Scripts" / "python.exe").write_bytes(b"not a program")
    if venv.exists():
        (venv / "marker").write_text("keep me", encoding="utf-8")
    driver = tmp_path / "driver.cmd"
    driver.write_bytes(("@echo off\r\nsetlocal\r\n"
                        f'set "VENV={venv}"\r\n'
                        f'set PY="{sys.executable}" "{logger}"\r\n'
                        f"{cmd_rebuild_lines()}echo END\r\n").encode("mbcs"))
    done = subprocess.run(["cmd.exe", "/c", str(driver)], stdin=subprocess.DEVNULL, capture_output=True,
                          text=True, timeout=120)
    calls = log.read_text().splitlines() if log.exists() else []
    return done, calls, (venv / "marker").exists()


@pytest.mark.skipif(not WINDOWS, reason="setup.cmd is the Windows setup")
def test_setup_cmd_keeps_an_environment_that_works(tmp_path):
    done, calls, kept = run_cmd(tmp_path, "healthy")
    assert "END" in done.stdout, done.stdout + done.stderr
    assert calls == [] and kept


@pytest.mark.skipif(not WINDOWS, reason="setup.cmd is the Windows setup")
@pytest.mark.parametrize("state", ["no-pip", "broken"])
def test_setup_cmd_makes_an_environment_that_cannot_install_anew(tmp_path, state):
    done, calls, _ = run_cmd(tmp_path, state)
    assert "END" in done.stdout, done.stdout + done.stderr
    assert calls == [f"-m venv --clear {tmp_path / 'venv'}"]
    assert "Making it again" in done.stdout


@pytest.mark.skipif(not WINDOWS, reason="setup.cmd is the Windows setup")
def test_setup_cmd_creates_a_missing_environment_without_clearing(tmp_path):
    done, calls, _ = run_cmd(tmp_path, "none")
    assert "END" in done.stdout, done.stdout + done.stderr
    assert calls == [f"-m venv {tmp_path / 'venv'}"] and "Making it again" not in done.stdout


@pytest.mark.skipif(not WINDOWS, reason="setup.cmd is the Windows setup")
def test_setup_cmd_stops_when_the_environment_cannot_be_made_again(tmp_path):
    done, calls, _ = run_cmd(tmp_path, "no-pip", clear_fails=True)
    assert done.returncode == 1 and "END" not in done.stdout
    assert "Could not make the environment again" in done.stdout
    assert calls == [f"-m venv --clear {tmp_path / 'venv'}"]
