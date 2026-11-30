"""server/native_host.py: the native-messaging host behind the popup's "Start server" button.

The protocol is driven through in-memory streams, the launcher through a recorded
subprocess.Popen (and, on Windows, a real `start` on stub checkouts: on CI, or with
SHISUKO_TEST_CONSOLES=1), and the registration into a temp home with a recorded winreg. Nothing
here touches the real registry, Firefox or the real checkout's launchers: the checkout's wrappers
are run for `status` only, which starts nothing.
"""
from __future__ import annotations

import errno
import http.server
import importlib.util
import io
import json
import os
import re
import struct
import subprocess
import sys
import threading
from pathlib import Path

import pytest

_HOST_PATH = Path(__file__).resolve().parent.parent / "native_host.py"
SERVER_DIR = _HOST_PATH.parent
ROOT = SERVER_DIR.parent
WINDOWS = sys.platform == "win32"
windows_only = pytest.mark.skipif(not WINDOWS, reason="Windows launch and registry")
posix_only = pytest.mark.skipif(WINDOWS, reason="POSIX launch and manifest folder")
# A real `start` opens a console window, in Windows Terminal on Windows 11, in front of whatever
# the viewer is doing, and nothing the test could pass hides it: cmd.exe makes that console, and
# one handed over hidden is dropped by Windows Terminal before run.cmd runs. CI runs it; a local
# run does with SHISUKO_TEST_CONSOLES=1.
opens_consoles = pytest.mark.skipif(
    os.environ.get("CI") != "true" and os.environ.get("SHISUKO_TEST_CONSOLES") != "1",
    reason="opens console windows; runs on CI, or with SHISUKO_TEST_CONSOLES=1")


def load_host():
    name = "shisuko_native_host"
    cached = sys.modules.get(name)
    if cached is not None:
        return cached
    spec = importlib.util.spec_from_file_location(name, _HOST_PATH)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


nh = load_host()


def frame(obj) -> bytes:
    data = json.dumps(obj).encode("utf-8")
    return struct.pack("<I", len(data)) + data


def unframe(data: bytes) -> list:
    """Every message on a stream of framed answers."""
    out, i = [], 0
    while i < len(data):
        (n,) = struct.unpack("<I", data[i:i + 4])
        out.append(json.loads(data[i + 4:i + 4 + n].decode("utf-8")))
        i += 4 + n
    assert i == len(data), "trailing bytes after the last frame"
    return out


# --- framing -----------------------------------------------------------------------------------

def test_messages_round_trip_through_the_length_prefix():
    out = io.BytesIO()
    nh.write_message(out, {"ok": True, "text": "日本語", "n": None})
    raw = out.getvalue()
    assert struct.unpack("<I", raw[:4])[0] == len(raw) - 4
    assert nh.read_message(io.BytesIO(raw)) == {"ok": True, "text": "日本語", "n": None}


def test_read_message_returns_eof_at_the_end_even_mid_message_but_not_for_null():
    assert nh.read_message(io.BytesIO(b"")) is nh.EOF
    assert nh.read_message(io.BytesIO(b"\x05\x00")) is nh.EOF
    assert nh.read_message(io.BytesIO(struct.pack("<I", 10) + b"{}")) is nh.EOF
    assert nh.read_message(io.BytesIO(frame(None))) is None, "a JSON null is a message, not the end"


def test_read_message_refuses_oversize_frames_without_reading_them():
    stream = io.BytesIO(struct.pack("<I", nh.MAX_MESSAGE_BYTES + 1) + b"x")
    with pytest.raises(nh.MessageTooLarge):
        nh.read_message(stream)
    assert stream.tell() == 4, "only the header was consumed"
    assert nh.read_message(io.BytesIO(frame("x" * 100))) == "x" * 100


def test_read_message_raises_on_bad_json_after_consuming_the_frame():
    stream = io.BytesIO(struct.pack("<I", 3) + b"{ab" + frame({"cmd": "status"}))
    with pytest.raises(ValueError):
        nh.read_message(stream)
    assert nh.read_message(stream) == {"cmd": "status"}


# --- handle() ----------------------------------------------------------------------------------

def never_launch(root, options=()):
    raise AssertionError(f"launch() must not run for this request (root {root})")


def lock_is(state):
    return lambda: state


def test_status_reports_running_version_and_root(tmp_path):
    answer = nh.handle({"cmd": "status"}, running=lambda: True, launch=never_launch, root=tmp_path, lock=lock_is(nh.HELD))
    assert answer == {"ok": True, "running": True, "starting": False, "other": False, "version": nh.VERSION,
                      "root": str(tmp_path)}
    assert nh.handle({"cmd": "status"}, running=lambda: False, launch=never_launch, lock=lock_is(nh.FREE))["running"] is False
    assert nh.handle({"cmd": "status"}, running=lambda: False, launch=never_launch, lock=lock_is(nh.FREE))["root"] == str(ROOT)


@pytest.mark.parametrize("up, state, starting, other", [
    (True, nh.HELD, False, False),     # this computer's server answers
    (True, nh.FREE, False, True),      # an answer while nobody holds this data folder's lock: someone else's
    (True, nh.UNKNOWN, False, False),  # no usable lock: taken for this computer's own, as before
    (False, nh.HELD, True, False),     # launched, still loading
    (False, nh.FREE, False, False),
    (False, nh.UNKNOWN, False, False),
])
def test_status_tells_this_computers_server_from_another(up, state, starting, other):
    answer = nh.handle({"cmd": "status"}, running=lambda: up, launch=never_launch, lock=lock_is(state))
    assert (answer["running"], answer["starting"], answer["other"]) == (up, starting, other)


def test_start_launches_only_when_the_server_is_down(tmp_path):
    calls = []

    def launch(root, options=()):
        calls.append((root, options))
        return {"ok": True, "started": True, "log": None}

    assert nh.handle({"cmd": "start"}, running=lambda: True, launch=launch, lock=lock_is(nh.HELD)) == {
        "ok": True, "already": True}
    assert nh.handle({"cmd": "start"}, running=lambda: True, launch=launch, lock=lock_is(nh.UNKNOWN)) == {
        "ok": True, "already": True}
    assert calls == []
    assert nh.handle({"cmd": "start"}, running=lambda: False, launch=launch, root=tmp_path, lock=lock_is(nh.FREE)) == {
        "ok": True, "started": True, "log": None}
    assert calls == [(tmp_path, ())]


def test_start_names_another_server_on_the_port_instead_of_launching_into_it():
    """The old Docker container through WSL, a copy without the lock: the launcher's server would find the port taken."""
    answer = nh.handle({"cmd": "start"}, running=lambda: True, launch=never_launch, lock=lock_is(nh.FREE))
    assert answer == {"ok": False, "other": True, "error": nh.OTHER_SERVER_ERROR}
    assert "127.0.0.1:8790" in nh.OTHER_SERVER_ERROR


def test_start_waits_for_a_launched_server_that_is_still_loading():
    """The model load keeps /health silent for a while; the lock says a server is on its way."""
    answer = nh.handle({"cmd": "start"}, running=lambda: False, launch=never_launch, lock=lock_is(nh.HELD))
    assert answer == {"ok": True, "already": True, "starting": True}


def test_start_turns_a_launch_failure_into_one_line():
    def launch(root, options=()):
        raise FileNotFoundError("run.cmd is missing\nsecond line")

    answer = nh.handle({"cmd": "start"}, running=lambda: False, launch=launch, lock=lock_is(nh.FREE))
    assert answer == {"ok": False, "error": "run.cmd is missing second line"}


def test_lock_state_follows_the_instance_lock(tmp_path):
    data = tmp_path / "data"
    env = {"SHISUKO_HOME": str(data)}
    assert nh.lock_state(environ=env) == nh.FREE
    held = nh.try_lock(data / nh.LOCK_NAME)
    assert held is not None
    try:
        assert nh.lock_state(environ=env) == nh.HELD
        assert nh.try_lock(data / nh.LOCK_NAME) is None
    finally:
        held.close()
    assert nh.lock_state(environ=env) == nh.FREE
    (tmp_path / "file").write_text("")
    assert nh.lock_state(environ={"SHISUKO_HOME": str(tmp_path / "file")}) == nh.UNKNOWN, "no usable lock"


def lock_call_raises(monkeypatch, code: int) -> None:
    """Make the platform's non-blocking lock call fail with `code`, the file itself opening fine."""
    def raise_(*args):
        raise OSError(code, os.strerror(code))
    if WINDOWS:
        monkeypatch.setattr(nh.msvcrt, "locking", raise_)
    else:
        monkeypatch.setattr(nh.fcntl, "flock", raise_)


def test_lock_state_reads_only_a_held_lock_as_held(tmp_path, monkeypatch):
    """ENOLCK (an NFS home without a lock manager), EOPNOTSUPP, EINVAL: the file cannot be locked at all.

    Read as held, every "start" would answer "already" without launching: a button that never works.
    Read as free, every answering server would be someone else's: a button that refuses the viewer's own.
    """
    env = {"SHISUKO_HOME": str(tmp_path / "data")}
    lock_call_raises(monkeypatch, errno.ENOLCK)
    with pytest.raises(OSError):
        nh.try_lock(tmp_path / "data" / nh.LOCK_NAME)
    assert nh.lock_state(environ=env) == nh.UNKNOWN
    lock_call_raises(monkeypatch, errno.EACCES if WINDOWS else errno.EWOULDBLOCK)
    assert nh.try_lock(tmp_path / "data" / nh.LOCK_NAME) is None, "what a held lock raises"
    assert nh.lock_state(environ=env) == nh.HELD


def test_the_lock_is_the_one_server_py_holds_while_it_loads(tmp_path, monkeypatch):
    from _serverlib import load_server

    server = load_server()
    data = tmp_path / "data"
    monkeypatch.setattr(server, "APP_DIR", data)
    monkeypatch.setattr(server, "INSTANCE_LOCK", None)
    assert server.instance_lock_path(nh.PORT) == data / nh.LOCK_NAME
    assert server.hold_instance_lock(nh.PORT) is True
    try:
        assert nh.lock_state(environ={"SHISUKO_HOME": str(data)}) == nh.HELD
    finally:
        server.INSTANCE_LOCK.close()
    assert nh.lock_state(environ={"SHISUKO_HOME": str(data)}) == nh.FREE


# --- start options -----------------------------------------------------------------------------

def test_start_hands_checked_options_to_the_launcher():
    calls = []

    def launch(root, options=()):
        calls.append(options)
        return {"ok": True, "started": True, "log": None}

    options = ["--lyrics", "off", "--beam-size", "1", "--no-update", "--window", "45.5", "--log-level", "DEBUG"]
    answer = nh.handle({"cmd": "start", "options": options}, running=lambda: False, launch=launch, lock=lock_is(nh.FREE))
    assert answer == {"ok": True, "started": True, "log": None}
    assert calls == [tuple(options)]
    assert nh.handle({"cmd": "start", "options": []}, running=lambda: False, launch=launch, lock=lock_is(nh.FREE))["ok"]
    assert calls[-1] == ()


@pytest.mark.parametrize("options, says", [
    (["--host", "0.0.0.0"], "--host is not an option"),
    (["--port", "8791"], "--port is not an option"),
    (["--model", "large-v3"], "--model is not an option"),
    (["--anki-url", "http://evil:1"], "--anki-url is not an option"),
    (["--cookies-from-browser", "chrome"], "--cookies-from-browser is not an option"),
    (["--js-runtime", "node:C:\\evil.exe"], "--js-runtime is not an option"),
    (["--initial-prompt", "x"], "--initial-prompt is not an option"),
    (["--allow-remote-ejs"], "--allow-remote-ejs is not an option"),
    (["--check"], "--check is not an option"),
    (["--mod", "x"], "--mod is not an option"),  # argparse would take an abbreviation; the list does not
    (["--lyrics=off"], "--lyrics=off is not an option"),
    (["off"], "off is not an option"),
    (["--beam-size"], "--beam-size needs a value"),
    (["--beam-size", "0"], "--beam-size takes a whole number from 1 to 16"),
    (["--beam-size", "17"], "--beam-size takes a whole number from 1 to 16"),
    (["--beam-size", "1.5"], "--beam-size takes a whole number"),
    (["--beam-size", "-1"], "--beam-size takes a whole number"),
    (["--window", "1e3"], "--window takes a number from 2 to 600"),
    (["--window", "\uff11\uff10"], "--window takes a number"),  # fullwidth digits: float() reads them, the rule does not
    (["--window", "10 & calc"], "--window takes a number"),
    (["--window", "nan"], "--window takes a number"),
    (["--lyrics", "maybe"], "--lyrics takes auto or off"),
    (["--lyrics", "OFF"], "--lyrics takes auto or off"),
    (["--lyrics", "off&calc"], "--lyrics takes auto or off"),
    (["--log-level", "debug"], "--log-level takes DEBUG or INFO or WARNING or ERROR"),
    (["--no-update", "yes"], "yes is not an option"),
    ([42], "int is not an option"),
    (["--lyrics", 1], "--lyrics needs a value"),
    ("--lyrics off", "not a list"),
    ({"--lyrics": "off"}, "not a list"),
    (["--no-update"] * (nh.MAX_OPTION_TOKENS + 1), "not a list"),
])
def test_start_refuses_options_outside_the_list_before_anything_else(options, says):
    answer = nh.handle({"cmd": "start", "options": options}, running=lambda: pytest.fail("refused before /health"),
                       launch=never_launch, lock=lambda: pytest.fail("refused before the lock"))
    assert answer["ok"] is False and says in answer["error"], answer


def test_every_value_the_rules_allow_is_one_no_command_line_reads_into():
    # cmd.exe parses the launcher's command line (start, then run.cmd's %*): & | < > ^ % ! " ( ) and
    # spaces must never reach it from a message. Every rule's words and number shapes stay in this set.
    safe = re.compile(r"[A-Za-z0-9._-]+")
    for name, rule in nh.START_OPTIONS.items():
        assert safe.fullmatch(name) and name.startswith("--"), name
        if isinstance(rule, list):
            assert all(safe.fullmatch(word) for word in rule), name
        elif rule is not None:
            assert set(rule) <= {"min", "max", "int"} and rule["min"] <= rule["max"], name
    for value in ("0", "600", "45.5", "1.125"):
        assert safe.fullmatch(value) and nh.NUMBER_RE.fullmatch(value)


def sample_values(rule):
    if rule is None:
        return [None]
    if isinstance(rule, list):
        return list(rule)
    whole = rule.get("int")
    low, high = rule["min"], rule["max"]
    return [str(low), str(high)] + ([] if whole else [f"{low + 0.5:g}" if low + 0.5 <= high else str(low)])


def test_every_start_option_is_one_server_py_accepts_with_every_value_its_rule_allows():
    from _serverlib import load_server

    server = load_server()
    for name, rule in nh.START_OPTIONS.items():
        for value in sample_values(rule):
            argv = [name] if value is None else [name, value]
            nh.check_options(argv)
            try:
                server.parse_args(argv)
            except SystemExit:
                pytest.fail(f"server.py refuses {argv}")


def test_the_extension_checks_the_same_options():
    """addon/start-options.js holds the table the popup's hint and the background check with."""
    text = (ROOT / "addon" / "start-options.js").read_text(encoding="utf-8")
    match = re.search(r"const SHISUKO_START_OPTIONS = Object\.freeze\((\{.*?\})\);", text, re.S)
    assert match, "SHISUKO_START_OPTIONS is a JSON object literal in addon/start-options.js"
    assert json.loads(match.group(1)) == nh.START_OPTIONS
    assert f"MAX_OPTION_TOKENS = {nh.MAX_OPTION_TOKENS};" in text


def popup_help_lines() -> dict:
    """The (?) list's line for each option: SHISUKO_START_OPTION_HELP in addon/start-options.js,
    read as the JSON object literal it is written as."""
    text = (ROOT / "addon" / "start-options.js").read_text(encoding="utf-8")
    match = re.search(r"const SHISUKO_START_OPTION_HELP = Object\.freeze\((\{.*?\})\);", text, re.S)
    assert match, "SHISUKO_START_OPTION_HELP is a JSON object literal in addon/start-options.js"
    return json.loads(match.group(1))


def load_update():
    """server/update.py, the launcher's look for a newer version, by the name test_update.py gives it."""
    name = "shisuko_update"
    cached = sys.modules.get(name)
    if cached is not None:
        return cached
    spec = importlib.util.spec_from_file_location(name, SERVER_DIR / "update.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def test_the_popup_list_names_the_default_server_py_has_for_every_option():
    """The (?) list beside the popup's field (SHISUKO_START_OPTION_HELP in addon/start-options.js)
    has one line per option of the table, and each names the default parse_args() gives it: a set's
    as "word (default)", a number's as "(default N)", --lookahead's for each group of backends
    default_lookahead_for() tells apart."""
    from _serverlib import load_server

    server = load_server()
    lines = popup_help_lines()
    assert list(lines) == list(nh.START_OPTIONS)
    defaults = vars(server.parse_args([]))
    for name, rule in nh.START_OPTIONS.items():
        line, value = lines[name], defaults[name[2:].replace("-", "_")]
        if rule is None:
            assert value is False and "(default" not in line, name
        elif isinstance(rule, list):
            # --anki-sync and --mine stay None until main() settles them: auto, except in the Docker
            # image without --anki-url, which the Start button never starts.
            word = "auto" if value is None else value
            assert word in rule and f"{word} (default)" in line, (name, line)
        elif name == "--lookahead":
            # App.settle_lookahead() asks default_lookahead_for() for the backend it runs on, and
            # the AMD engine's card is "cuda" to the server as well (test_rocm.py); a Kitsune
            # model never runs on that card (test_the_popup_list_says_where_a_kitsune_model_runs).
            assert value is None, "the lookahead's default is the device's"
            cuda, mlx, cpu = (server.default_lookahead_for(device) for device in ("cuda", "mlx", "cpu"))
            assert mlx == cpu, "the line names the Apple GPU and the CPU together"
            assert (f"(default {cuda:g} on an NVIDIA GPU or the AMD engine's GPU, "
                    f"{mlx:g} on the Apple GPU or the CPU)") in line, line
        else:
            assert re.search(rf"\(default {re.escape(f'{value:g}')}(?![\d.])", line), (name, value, line)


def test_the_popup_list_names_the_amd_engine_beside_every_nvidia_gpu():
    """With the AMD engine the server's "cuda" device is the AMD card (load_model() in test_rocm.py):
    --device auto runs a Whisper model there, the lookahead is the CUDA one, and on Linux
    int8_float16 comes below LOW_VRAM_MB free (gpu_memory_mb()). So a (?) line that says what an
    NVIDIA GPU gets says what the AMD engine gets too; a Kitsune model, which PyTorch runs on an
    NVIDIA GPU or the CPU alone, is the device line's own exception
    (test_the_popup_list_says_where_a_kitsune_model_runs)."""
    nvidia = {name: line for name, line in popup_help_lines().items() if "NVIDIA" in line}
    assert nvidia, "the device, precision and lookahead lines say what an NVIDIA GPU gets"
    for name, line in nvidia.items():
        assert "the AMD engine" in line, (name, line)


def fake_torch(cuda: bool, bf16: bool = True):
    """What kitsune_engine's pick_device() and pick_dtype() ask of PyTorch, with or without CUDA."""
    from types import SimpleNamespace

    return SimpleNamespace(cuda=SimpleNamespace(is_available=lambda: cuda, is_bf16_supported=lambda: bf16),
                           float16="float16", bfloat16="bfloat16", float32="float32")


def test_the_popup_list_says_where_a_kitsune_model_runs(monkeypatch):
    """load_model() hands a Kitsune name to load_kitsune_model() before resolve_device() is asked,
    and kitsune_engine's pick_device() takes PyTorch's CUDA device or the CPU, whatever --device
    says. PyTorch has CUDA from an NVIDIA GPU alone (kitsune_setup.py installs its CUDA build or its
    CPU one), so on the Apple GPU and with the AMD engine the model runs on the CPU, with the CPU's
    lookahead; and pick_dtype() gives it bfloat16, float16 or float32, never int8_float16. The
    device, precision and lookahead lines say so."""
    from _serverlib import load_server

    server = load_server()
    engine = server.kitsune_engine()
    monkeypatch.setattr(server, "resolve_device", lambda device: pytest.fail("a Kitsune model never asks resolve_device()"))
    monkeypatch.setattr(server, "load_kitsune_model", lambda args, name, path=None, strict=False: ("kitsune", args.device))
    assert server.load_model(server.parse_args(["--device", "mlx"]), "kitsune-0.3b") == ("kitsune", "mlx")
    monkeypatch.setitem(sys.modules, "torch", fake_torch(cuda=False))  # a Mac, or the AMD engine's machine
    assert {engine.pick_device(device) for device in ("auto", "cuda", "mlx", "cpu")} == {"cpu"}
    assert server.default_lookahead_for("cpu") == server.SLOW_LOOKAHEAD != server.CUDA_LOOKAHEAD
    monkeypatch.setitem(sys.modules, "torch", fake_torch(cuda=True))  # an NVIDIA GPU
    assert engine.pick_device("auto") == "cuda" and engine.pick_device("mlx") == "cpu"
    for bf16 in (True, False):
        monkeypatch.setitem(sys.modules, "torch", fake_torch(cuda=True, bf16=bf16))
        for device in ("cuda", "cpu"):
            for weights in ("bf16", "fp16"):
                for compute in ("auto", "int8_float16", "int8"):
                    assert engine.pick_dtype(compute, device, weights) in ("bfloat16", "float16", "float32")
    lines = popup_help_lines()
    assert "a Kitsune model runs on an NVIDIA GPU or the CPU only" in lines["--device"], lines["--device"]
    assert "a Whisper model gets int8_float16" in lines["--compute-type"], lines["--compute-type"]
    assert "on an NVIDIA GPU or the AMD engine's GPU," in lines["--lookahead"], lines["--lookahead"]


def test_the_popup_list_says_a_kitsune_model_has_no_lyrics_path():
    """choose_path() sends no window down the lyrics path for a model whose `sings` is False, which a
    Kitsune model's is (its gates have none of Whisper's confidence figures): with it, --lyrics auto
    leaves a song the speech detector hears nothing in as blank as off does (test_kitsune.py). The
    option's line says so."""
    from types import SimpleNamespace

    from _serverlib import load_server

    server = load_server()
    kitsune = server.kitsune_engine().KitsuneModel
    assert kitsune.sings is False
    worker = SimpleNamespace(app=SimpleNamespace(args=SimpleNamespace(lyrics="auto"), model=kitsune.__new__(kitsune)))
    s = server.Session(video_id="abcdefabcdef", url="u", status="ready", duration=60.0)
    # Decided before the audio is looked at: a window without speech is no lyrics window either.
    assert server.Transcriber.choose_path(worker, s, None, [], 0.0, 20.0) == (False, [])
    line = popup_help_lines()["--lyrics"]
    assert "under stricter checks (not with a Kitsune model)" in line, line


def test_the_popup_list_says_how_long_the_model_stays_in_memory(monkeypatch):
    """--model-idle-minutes frees the model after that long without a window, but never sooner than
    two --window lengths after the last one (App.idle_limit()), and never on the AMD engine, which
    loads it at the start and keeps it (model_on_demand()). The option's line says both."""
    from types import SimpleNamespace

    from _serverlib import load_server

    server = load_server()
    line = popup_help_lines()["--model-idle-minutes"]
    app = SimpleNamespace(model_idle=60.0, args=SimpleNamespace(window=300.0))
    assert server.App.idle_limit(app) == 600.0, "two windows of 300 s outlast one idle minute"
    assert "never under two --window lengths" in line, line
    args = server.parse_args(["--model-idle-minutes", "5"])
    monkeypatch.setattr(server, "ROCM_ACTIVE", False)
    assert server.model_on_demand(args)
    monkeypatch.setattr(server, "ROCM_ACTIVE", True)
    assert not server.model_on_demand(args), "the AMD engine loads its model at the start and keeps it"
    assert "as the AMD engine always does" in line, line


def test_the_popup_list_tells_the_two_looks_for_a_newer_version_apart():
    """Two things ask whether there is a newer Shisu-ko, and the Start button's options reach both:
    run.cmd / run.sh hand them to update.py, which --no-update alone skips, before server.py, whose
    daily UpdateChecker --update-check off alone stops. So --update-check's line names --no-update
    for the look at each start, and --no-update's says that it skips that look."""
    from _serverlib import load_server

    server = load_server()
    update = load_update()
    for launcher, passes in (("run.cmd", '"%~dp0update.py" %*'), ("run.sh", '"${HERE}/update.py" "$@"')):
        assert passes in (SERVER_DIR / launcher).read_text(encoding="utf-8"), launcher
    assert not update.skipped(["--update-check", "off"], environ={})
    assert update.skipped(["--no-update"], environ={})
    assert not server.resolve_update_check(server.parse_args(["--update-check", "off"]), environ={})
    assert server.resolve_update_check(server.parse_args(["--no-update"]), environ={})
    lines = popup_help_lines()
    assert "unless --no-update" in lines["--update-check"], lines["--update-check"]
    assert lines["--no-update"].startswith("Start without looking for a newer version"), lines["--no-update"]


def test_the_popup_list_says_what_the_popup_offers_a_server_started_with_no_update(monkeypatch):
    """Under run.cmd / run.sh too, App.update_blocker() gives --no-update as a reason, since the
    launcher would restart the server without updating it, so /health's `launcher` is false, as for
    a server they did not start: decideUpdate() in legacy-server.js calls that "cannot", and
    renderUpdate() in legacy-popup.js offers no Update button for it, only a banner saying the server was
    not started by run.cmd / run.sh. Nothing is offered, so nothing is refused; the option's line
    says what the viewer sees, and changes with that banner."""
    from types import SimpleNamespace

    from _serverlib import load_server

    server = load_server()
    monkeypatch.setenv("SHISUKO_LAUNCHER", "1")
    monkeypatch.delenv("SHISUKO_NO_UPDATE", raising=False)
    assert server.App.update_blocker(SimpleNamespace(args=server.parse_args([]))) is None
    assert "--no-update" in server.App.update_blocker(SimpleNamespace(args=server.parse_args(["--no-update"])))
    assert '"launcher": self.update_blocker() is None,' in (SERVER_DIR / "server.py").read_text(encoding="utf-8")
    background = (ROOT / "addon" / "legacy-server.js").read_text(encoding="utf-8")
    assert 'else if (serverLauncher === false) decision.server = "cannot";' in background
    popup = (ROOT / "addon" / "legacy-popup.js").read_text(encoding="utf-8")
    cannot = re.search(r'\} else if \(decision\.server === "cannot"\) \{(.*?)\} else if', popup, re.S)
    assert cannot, "renderUpdate() has a branch for a server that cannot update itself"
    assert "showUpdate" not in cannot.group(1), cannot.group(1)
    assert "was not started by run.cmd / run.sh" in cannot.group(1), cannot.group(1)
    line = popup_help_lines()["--no-update"]
    assert ("the popup then offers no Update button, and its banner says the server was not started by "
            "run.cmd / run.sh") in line, line


def test_the_popup_list_says_a_video_s_audio_goes_at_a_sync():
    """--idle-minutes' audio goes in App.maybe_evict(), and only App.sync() calls it: while no tab
    syncs, a video's audio stays however long ago its last sync was (a live stream's follower lets
    its own go, in LiveFollower.run()). The option's line says so; a server that lets a video's
    audio go by itself fails this, and the line can say less."""
    import ast

    tree = ast.parse((SERVER_DIR / "server.py").read_text(encoding="utf-8"))
    parent = {child: node for node in ast.walk(tree) for child in ast.iter_child_nodes(node)}

    def where(node) -> str:
        names = []
        while node in parent:
            node = parent[node]
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                names.append(node.name)
        return ".".join(reversed(names))

    callers = {where(node) for node in ast.walk(tree) if isinstance(node, ast.Call)
               and isinstance(node.func, ast.Attribute) and node.func.attr == "maybe_evict"}
    assert callers == {"App.sync"}, callers
    line = popup_help_lines()["--idle-minutes"]
    assert "at the next sync of any video" in line and "a live stream's goes on its own" in line, line


def test_the_popup_list_says_youtube_names_a_video_s_language_first():
    """--language-patience counts the foreign speech the language watch hears, which needs a model
    with a language head (Whisper's; a Kitsune model has none), and process() asks it only where
    YouTube does not name --language: a video it names so never reaches the detector, and one it
    names another language is refused before its audio whatever the number above 0, so raising it
    keeps no such video and the watch is left the videos YouTube names nothing for
    (test_declared_language.py). language_vote() pauses the subtitles and lifts the pause as soon
    as the language is heard again; at 0 neither the watch nor the refusal runs. The option's line
    says so."""
    from _serverlib import load_server

    server = load_server()
    s = server.Session(video_id="abcdefabcdef", url="u")
    assert not server.language_vote(s, "en", 60.0, "ja", 60.0) and s.language_paused
    assert server.language_vote(s, "ja", 5.0, "ja", 60.0) and not s.language_paused, "Japanese heard again lifts the pause"
    s = server.Session(video_id="abcdefabcdef", url="u")
    assert server.language_vote(s, "en", 3600.0, "ja", 0.0) and not s.language_paused
    line = popup_help_lines()["--language-patience"]
    assert "Whisper hears" in line, line
    assert "before subtitles pause, if YouTube names no language" in line, line
    assert "a video YouTube itself names another language stops at once, whatever the number" in line, line
    assert line.endswith("0: no check at all"), line


def test_the_popup_list_says_where_the_creator_s_subtitles_give_a_line_its_text():
    """assist_cues() puts a line of the creator's track in where it agrees with what Whisper heard
    (HUMAN_MIN_SIMILARITY), timed by Whisper, or on the track's own times over audio Whisper wrote
    nothing for; a line that disagrees leaves Whisper's text (test_human_subtitles.py). The
    option's line says so."""
    from _serverlib import load_server

    assert 0 < load_server().HUMAN_MIN_SIMILARITY < 1
    line = popup_help_lines()["--human-subtitles"]
    assert "where Whisper heard the same (timed by Whisper) or nothing (on the track's times)" in line, line
    assert "elsewhere Whisper's text stays" in line, line


def test_the_popup_list_says_how_short_a_step_may_be():
    """plan_window() decodes no span under 1.5 s: it marks it covered and moves on, a gap that short
    being worth no Whisper call, and pick_work() writes that to the cue cache, which is forever.
    With a --window or --first-window that short every such step is one of those, never
    transcribed and blank for good (a step of exactly 1.5 now and then too, as start + 1.5 - start
    can come out a hair under it). So both ranges start at 2, and the launcher refuses a shorter
    step from the browser; a start by hand may still name one."""
    import random
    import threading
    from types import SimpleNamespace

    from _serverlib import load_server

    server = load_server()

    def plan(window, first_window, covered, t):
        s = server.Session(video_id="abcdefabcdef", url="u", status="ready", audio=object(), duration=3600.0,
                           want_t=t, covered=[list(span) for span in covered])
        args = SimpleNamespace(window=window, first_window=first_window, lookahead=180.0)
        return server.plan_window(s, args), s.covered

    # Under 1.5 s, after a stretch Whisper has seen and at a seek: covered, with no window to decode.
    assert plan(1.4, 20.0, [[0.0, 20.0]], 10.0) == (None, [[0.0, 20.0 + 1.4]])
    assert plan(30.0, 1.2, [], 50.0) == (None, [[49.5, 49.5 + 1.2]])
    # Exactly 1.5 is not enough everywhere; 2 is a window wherever it starts.
    assert plan(1.5, 20.0, [[0.0, 0.8]], 0.5)[0] is None, "0.8 + 1.5 - 0.8 is under 1.5"
    rng = random.Random(7)
    for start in (round(rng.uniform(1.0, 3500.0), 2) for _ in range(500)):
        assert plan(2.0, 20.0, [[0.0, start]], start - 1.0)[0] == (start, start + 2.0), start
        span = plan(30.0, 2.0, [], start)[0]
        assert span is not None and span[1] - span[0] >= 1.5, (start, span)
    # pick_work() saves a stretch covered that way, as it saves every gap it tidies.
    s = server.Session(video_id="abcdefabcdef", url="u", status="ready", audio=object(), duration=3600.0,
                       want_t=10.0, covered=[[0.0, 20.0]])
    saved = []
    app = SimpleNamespace(args=SimpleNamespace(client_timeout=30.0, window=1.4, first_window=20.0, lookahead=180.0),
                          lock=threading.Lock(), sessions={s.video_id: s},
                          save_cache=lambda session: saved.append([list(span) for span in session.covered]))
    assert server.App.pick_work(app) is None
    assert saved == [[[0.0, 20.0 + 1.4]]], saved
    for name in ("--window", "--first-window"):
        assert nh.START_OPTIONS[name]["min"] >= 2, (name, "a step under 1.5 s is never transcribed")
        with pytest.raises(ValueError, match="takes a number from 2 to 600"):
            nh.check_options([name, "1.5"])


def test_the_popup_list_gives_the_cue_sizes_as_where_lines_are_cut():
    """--max-cue-chars and --max-cue-seconds are where build_cues() cuts a line Whisper heard, and
    --min-cue-seconds what it grows a short one to where it can; none is a limit every line keeps.
    The beat after the speech keeps a line up past --max-cue-seconds, a word Whisper split is
    rejoined up to CueLimits' own cross_chars and cross_ceiling, a short line before another stays
    short (down to hard_min_seconds), and a line of the creator's subtitles is split only past
    max_lines rows of characters, and never by time (split_long_line()). The three lines say so."""
    from _serverlib import load_server

    server = load_server()
    limits = server.cue_limits(server.parse_args([]))
    assert limits.cross_chars > limits.max_chars and limits.cross_ceiling > limits.max_seconds
    assert limits.hard_min_seconds < limits.min_seconds
    assert limits.max_lines == 2, "the line says twice --max-cue-chars"
    # Speech just short of --max-cue-seconds, then silence: one cue, up for longer than that.
    words = [server.Word("はい", float(i), i + 0.95) for i in range(7)]
    cues = server.build_cues(words, [[0.0, 6.95]], limits)
    assert len(cues) == 1 and cues[0]["end"] - cues[0]["start"] > limits.max_seconds, cues
    sentence = "あ" * 9 + "。"
    rows = [0.0, 6.0, sentence * (limits.max_lines * limits.max_chars // len(sentence))]
    assert server.split_long_line(rows, limits) == [rows], "two rows' worth of the creator's line stay whole"
    assert len(server.split_long_line([0.0, 7.0, rows[2] + sentence], limits)) > 1
    lasting = [0.0, 3 * limits.max_seconds, sentence * 2]
    assert server.split_long_line(lasting, limits) == [lasting], "a creator's line lasting past --max-cue-seconds stays whole"
    lines = popup_help_lines()
    chars, longest, shortest = lines["--max-cue-chars"], lines["--max-cue-seconds"], lines["--min-cue-seconds"]
    assert "A word Whisper split may be rejoined past it" in chars and "cut only past twice this" in chars, chars
    assert "may keep it up longer" in longest and "not cut by time" in longest, longest
    assert "extended or merged where there is room" in shortest, shortest


@pytest.mark.parametrize("request_", [
    {"cmd": "stop"},
    {"cmd": "start", "path": "C:\\evil.exe"},
    {"cmd": "start", "args": ["--model", "x"]},
    {"cmd": "start", "options": [], "path": "x"},
    {"cmd": "status", "options": []},
    {"cmd": ["start"]},
    {"cmd": None},
    {"command": "start"},
    {},
    ["start"],
    "start",
    42,
    None,
    True,
])
def test_anything_but_a_bare_command_is_unknown(request_):
    answer = nh.handle(request_, running=lambda: pytest.fail("running() must not be asked"), launch=never_launch)
    assert answer == {"ok": False, "error": "unknown command"}


# --- serve() -----------------------------------------------------------------------------------

def test_serve_answers_each_message_in_order_and_stops_at_eof(monkeypatch):
    monkeypatch.setattr(nh, "server_running", lambda: False)
    monkeypatch.setattr(nh, "lock_state", lambda: nh.FREE)
    monkeypatch.setattr(nh, "launch", lambda root, options=(): {"ok": True, "started": True, "log": None})
    nested = b"[" * 50000 + b"]" * 50000  # well under MAX_MESSAGE_BYTES, past json's recursion limit
    stdin = io.BytesIO(frame({"cmd": "status"}) + struct.pack("<I", 3) + b"{ab" + frame("junk") + frame(None)
                       + struct.pack("<I", len(nested)) + nested + frame({"cmd": "start"}))
    stdout = io.BytesIO()
    assert nh.serve(stdin, stdout) == 0
    answers = unframe(stdout.getvalue())
    assert [a["ok"] for a in answers] == [True, False, False, False, False, True]
    assert answers[0]["running"] is False and answers[0]["version"] == nh.VERSION
    assert answers[1:5] == [{"ok": False, "error": "unknown command"}] * 4
    assert answers[5] == {"ok": True, "started": True, "log": None}


def test_serve_stops_after_an_oversize_frame(monkeypatch):
    monkeypatch.setattr(nh, "launch", never_launch)
    stdin = io.BytesIO(struct.pack("<I", 2 * nh.MAX_MESSAGE_BYTES) + frame({"cmd": "start"}))
    stdout = io.BytesIO()
    assert nh.serve(stdin, stdout) == 1
    (answer,) = unframe(stdout.getvalue())
    assert answer["ok"] is False and "exceeds" in answer["error"]


# --- launch() ----------------------------------------------------------------------------------

class RecordedPopen:
    """Stands in for subprocess.Popen: records the call, starts nothing."""

    def __init__(self, calls, fail_first=None):
        self.calls, self.fail_first = calls, fail_first

    def __call__(self, argv, **kwargs):
        if self.fail_first is not None and not self.calls:
            self.calls.append((argv, kwargs))
            raise self.fail_first
        self.calls.append((argv, kwargs))
        return object()


def fake_checkout(tmp_path: Path) -> Path:
    root = tmp_path / "checkout"
    (root / "server").mkdir(parents=True)
    (root / "server" / "run.cmd").write_bytes(b"@echo off\r\n")
    (root / "server" / "run.sh").write_bytes(b"#!/usr/bin/env bash\n")
    return root


@windows_only
def test_launch_on_windows_opens_a_console_with_the_repo_launcher_and_nothing_else(tmp_path, monkeypatch):
    root = fake_checkout(tmp_path)
    calls = []
    monkeypatch.setattr(nh.subprocess, "Popen", RecordedPopen(calls))
    assert nh.launch(root) == {"ok": True, "started": True, "log": None}
    (argv, kwargs), = calls
    server_dir = root / "server"
    # Relative to cwd, never the full path: cmd.exe splits a checkout path holding & ^ ( even in quotes.
    assert argv == ["cmd.exe", "/c", "start", "Shisu-ko server", ".\\run.cmd"]
    assert kwargs["cwd"] == str(server_dir)
    flags = kwargs["creationflags"]
    assert flags & subprocess.DETACHED_PROCESS and flags & subprocess.CREATE_NEW_PROCESS_GROUP
    assert flags & subprocess.CREATE_BREAKAWAY_FROM_JOB, "the first try leaves Firefox's job object"
    assert kwargs["stdin"] == kwargs["stdout"] == kwargs["stderr"] == subprocess.DEVNULL
    assert kwargs["close_fds"] is True


@windows_only
def test_launch_on_windows_puts_the_options_after_the_launcher(tmp_path, monkeypatch):
    root = fake_checkout(tmp_path)
    calls = []
    monkeypatch.setattr(nh.subprocess, "Popen", RecordedPopen(calls))
    nh.launch(root, options=("--lyrics", "off", "--no-update"))
    (argv, _), = calls
    assert argv == ["cmd.exe", "/c", "start", "Shisu-ko server", ".\\run.cmd", "--lyrics", "off", "--no-update"]


@windows_only
def test_launch_on_windows_retries_without_breakaway_when_the_job_forbids_it(tmp_path, monkeypatch):
    root = fake_checkout(tmp_path)
    calls = []
    monkeypatch.setattr(nh.subprocess, "Popen", RecordedPopen(calls, fail_first=PermissionError(13, "denied")))
    assert nh.launch(root)["started"] is True
    assert len(calls) == 2 and calls[0][0] == calls[1][0]
    assert calls[1][1]["creationflags"] == subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.DETACHED_PROCESS
    assert calls[1][1]["cwd"] == str(root / "server")


@windows_only
@opens_consoles
def test_launch_on_windows_runs_the_launcher_from_a_path_cmd_would_split(tmp_path, monkeypatch):
    """A real `start` in checkouts named like `R&D space`: the argv above is what makes them work."""
    import time

    monkeypatch.delenv("NoDefaultCurrentDirectoryInExePath", raising=False)  # a `.\\` path needs no lookup anyway
    # Every launch happens before any window closes: Windows Terminal, the default console host
    # on Windows 11, loses a console handed to it while it is closing its last tab (the process
    # never runs, about one `start` in eight when the previous stub exits at the same moment),
    # so the stubs keep their window open a few seconds and the markers are checked afterwards.
    markers = []
    for name in ("R&D space", "shisu-ko (1)", "plain"):
        root = tmp_path / name
        (root / "server").mkdir(parents=True)
        (root / "server" / "run.cmd").write_bytes(
            b'@echo off\r\necho ran> "%~dp0marker.txt"\r\nping -n 6 127.0.0.1 > nul\r\nexit\r\n')
        assert nh.launch(root)["started"] is True
        markers.append((name, root / "server" / "marker.txt"))
    for name, marker in markers:
        for _ in range(100):
            if marker.exists():
                break
            time.sleep(0.1)
        assert marker.exists(), f"run.cmd never ran in {name!r}"


@posix_only
def test_launch_on_posix_starts_the_repo_launcher_in_a_new_session_logging_to_the_data_dir(tmp_path, monkeypatch):
    root = fake_checkout(tmp_path)
    home = tmp_path / "data"
    calls = []
    monkeypatch.setattr(nh.subprocess, "Popen", RecordedPopen(calls))
    answer = nh.launch(root, environ={"SHISUKO_HOME": str(home)})
    (argv, kwargs), = calls
    # Through bash: run.sh is tracked without its executable bit, and a zip update drops it anyway.
    assert argv == ["bash", str(root / "server" / "run.sh")]
    assert kwargs["cwd"] == str(root / "server")
    assert kwargs["start_new_session"] is True and kwargs["close_fds"] is True
    assert kwargs["stdin"] == subprocess.DEVNULL and kwargs["stderr"] == subprocess.STDOUT
    assert Path(kwargs["stdout"].name) == home / "server.log" and "a" in kwargs["stdout"].mode
    assert kwargs["stdout"].closed, "the host does not keep the log open"
    assert answer == {"ok": True, "started": True, "log": str(home / "server.log")}


@posix_only
def test_launch_on_posix_puts_the_options_after_the_launcher(tmp_path, monkeypatch):
    root = fake_checkout(tmp_path)
    calls = []
    monkeypatch.setattr(nh.subprocess, "Popen", RecordedPopen(calls))
    nh.launch(root, environ={"SHISUKO_HOME": str(tmp_path / "data")}, options=("--beam-size", "1"))
    (argv, _), = calls
    assert argv == ["bash", str(root / "server" / "run.sh"), "--beam-size", "1"]


@posix_only
def test_launch_on_posix_logs_under_the_home_when_shisuko_home_is_unset(tmp_path, monkeypatch):
    root = fake_checkout(tmp_path)
    calls = []
    monkeypatch.setattr(nh.subprocess, "Popen", RecordedPopen(calls))
    answer = nh.launch(root, environ={"HOME": str(tmp_path)})
    assert answer["log"] == str(tmp_path / ".shisu-ko" / "server.log")


def test_launch_refuses_a_checkout_without_the_launcher(tmp_path, monkeypatch):
    calls = []
    monkeypatch.setattr(nh.subprocess, "Popen", RecordedPopen(calls))
    with pytest.raises(FileNotFoundError):
        nh.launch(tmp_path, environ={"SHISUKO_HOME": str(tmp_path / "data")})
    assert calls == []
    answer = nh.handle({"cmd": "start"}, running=lambda: False, launch=nh.launch, root=tmp_path, lock=lock_is(nh.FREE))
    assert answer["ok"] is False and "missing" in answer["error"]


def test_the_default_launcher_is_the_checkouts_own():
    assert nh.ROOT == ROOT
    assert nh.wrapper_path(platform="win32") == SERVER_DIR / "native-host.cmd"
    assert nh.wrapper_path(platform="linux") == SERVER_DIR / "native-host.sh"
    assert nh.wrapper_path(platform="darwin") == SERVER_DIR / "native-host.sh"
    assert (SERVER_DIR / "run.cmd").is_file() and (SERVER_DIR / "run.sh").is_file()


def test_the_host_reports_the_version_of_server_py(tmp_path):
    """One version per checkout: the host has no constant of its own to forget at a release."""
    text = (SERVER_DIR / "server.py").read_text(encoding="utf-8")
    assert nh.VERSION == re.search(r'^VERSION\s*=\s*"([^"]+)"', text, re.MULTILINE).group(1)
    assert nh.VERSION == nh.server_version() != "unknown"
    assert nh.server_version(tmp_path) == "unknown"


# --- server_running() --------------------------------------------------------------------------

class _Health(http.server.BaseHTTPRequestHandler):
    def do_GET(self):  # noqa: N802
        body = b'{"ok": true}'
        self.send_response(200 if self.path == "/health" else 404)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


def test_server_running_asks_health_and_never_raises():
    httpd = http.server.HTTPServer(("127.0.0.1", 0), _Health)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        port = httpd.server_address[1]
        assert nh.server_running(f"http://127.0.0.1:{port}/health", timeout=2) is True
        assert nh.server_running(f"http://127.0.0.1:{port}/other", timeout=2) is False
    finally:
        httpd.shutdown()
        httpd.server_close()
    assert nh.server_running(f"http://127.0.0.1:{port}/health", timeout=0.5) is False


# --- registration ------------------------------------------------------------------------------

def test_manifest_names_the_host_the_wrapper_and_the_extension(tmp_path):
    wrapper = tmp_path / "native-host.sh"
    assert nh.manifest(wrapper) == nh.manifest(wrapper, nh.FIREFOX) == {
        "name": "shisuko",
        "description": "Starts the Shisu-ko transcription server",
        "path": str(wrapper),
        "type": "stdio",
        "allowed_extensions": ["shisu-ko@multysquid.github.io"],
    }
    # Chrome's manifest takes origins, not ids, and no wildcards: the store install's alone.
    for browser in (nh.CHROME, nh.CHROMIUM):
        assert nh.manifest(wrapper, browser) == {
            "name": "shisuko",
            "description": "Starts the Shisu-ko transcription server",
            "path": str(wrapper),
            "type": "stdio",
            "allowed_origins": ["chrome-extension://ecenifonpkaiccmmknpbllbebbfigjnm/"],
        }
    # The only extension the host answers is the add-on itself: a gecko id changed on one side
    # gets "No such native application" from Firefox, which no re-run of setup can fix.
    addon = json.loads((ROOT / "addon" / "manifest.json").read_text(encoding="utf-8"))
    assert nh.EXTENSION_ID == addon["browser_specific_settings"]["gecko"]["id"]
    # The same for Chrome: the popup offers the button to the store id it keeps a copy of, and
    # Chrome refuses every origin the host manifest does not name. A Chrome id is 32 of a-p.
    popup = (ROOT / "addon" / "popup.js").read_text(encoding="utf-8")
    assert re.search(r'^const CHROME_STORE_ID = "([a-p]{32})";$', popup, re.MULTILINE).group(1) == nh.CHROME_EXTENSION_ID
    assert nh.CHROME_ORIGIN == f"chrome-extension://{nh.CHROME_EXTENSION_ID}/"


def test_the_host_is_registered_for_firefox_and_chrome_and_on_linux_chromium():
    assert nh.browsers("win32") == nh.browsers("darwin") == ("Firefox", "Chrome")
    assert nh.browsers("linux") == ("Firefox", "Chrome", "Chromium")
    assert nh.REGISTRY_KEY == r"Software\Mozilla\NativeMessagingHosts\shisuko"
    assert nh.CHROME_REGISTRY_KEY == r"Software\Google\Chrome\NativeMessagingHosts\shisuko"
    assert nh.REGISTRY_KEYS == {"Firefox": nh.REGISTRY_KEY, "Chrome": nh.CHROME_REGISTRY_KEY}


def test_manifest_path_per_platform(tmp_path):
    home = tmp_path / "home"
    env = {"HOME": str(home), "USERPROFILE": str(home)}
    assert nh.manifest_path(environ=env, platform="win32") == home / ".shisu-ko" / "native-messaging" / "shisuko.json"
    assert nh.manifest_path(environ=env, platform="linux") == home / ".mozilla" / "native-messaging-hosts" / "shisuko.json"
    assert nh.manifest_path(environ=env, platform="darwin") == (
        home / "Library" / "Application Support" / "Mozilla" / "NativeMessagingHosts" / "shisuko.json")
    data = tmp_path / "elsewhere"
    assert nh.manifest_path(environ=dict(env, SHISUKO_HOME=str(data)), platform="win32") == data / "native-messaging" / "shisuko.json"
    assert nh.manifest_path(environ=dict(env, SHISUKO_HOME=str(data)), platform="linux") == home / ".mozilla" / "native-messaging-hosts" / "shisuko.json"
    assert nh.manifest_path(home=home, environ={}, platform="linux") == home / ".mozilla" / "native-messaging-hosts" / "shisuko.json"


def test_manifest_path_for_chrome_and_chromium(tmp_path):
    home = tmp_path / "home"
    env = {"HOME": str(home), "USERPROFILE": str(home)}

    def where(platform, browser, **extra):
        return nh.manifest_path(environ=dict(env, **extra), platform=platform, browser=browser)

    # Windows: next to Firefox's in the data folder, a file of its own; the registry names it.
    assert where("win32", nh.CHROME) == home / ".shisu-ko" / "native-messaging" / "shisuko-chrome.json"
    assert where("win32", nh.CHROME, SHISUKO_HOME=str(tmp_path / "data")) == tmp_path / "data" / "native-messaging" / "shisuko-chrome.json"
    assert where("darwin", nh.CHROME) == (
        home / "Library" / "Application Support" / "Google" / "Chrome" / "NativeMessagingHosts" / "shisuko.json")
    # Linux: Chrome's profile folder, which follows XDG_CONFIG_HOME; Firefox's does not.
    assert where("linux", nh.CHROME) == home / ".config" / "google-chrome" / "NativeMessagingHosts" / "shisuko.json"
    assert where("linux", nh.CHROMIUM) == home / ".config" / "chromium" / "NativeMessagingHosts" / "shisuko.json"
    xdg = tmp_path / "xdg"
    assert where("linux", nh.CHROME, XDG_CONFIG_HOME=str(xdg)) == xdg / "google-chrome" / "NativeMessagingHosts" / "shisuko.json"
    assert where("linux", nh.CHROMIUM, XDG_CONFIG_HOME=str(xdg)) == xdg / "chromium" / "NativeMessagingHosts" / "shisuko.json"
    assert where("linux", nh.CHROME, XDG_CONFIG_HOME="") == home / ".config" / "google-chrome" / "NativeMessagingHosts" / "shisuko.json"
    assert where("linux", nh.FIREFOX, XDG_CONFIG_HOME=str(xdg)) == home / ".mozilla" / "native-messaging-hosts" / "shisuko.json"
    # CHROME_CONFIG_HOME goes before XDG_CONFIG_HOME, as in Chrome's own lookup (chrome_paths_linux.cc):
    # a manifest under XDG_CONFIG_HOME would never be read, and --status would call it registered.
    chrome_config = tmp_path / "chrome-config"
    assert where("linux", nh.CHROME, CHROME_CONFIG_HOME=str(chrome_config), XDG_CONFIG_HOME=str(xdg)) == (
        chrome_config / "google-chrome" / "NativeMessagingHosts" / "shisuko.json")
    assert where("linux", nh.CHROMIUM, CHROME_CONFIG_HOME=str(chrome_config)) == (
        chrome_config / "chromium" / "NativeMessagingHosts" / "shisuko.json")
    assert where("linux", nh.CHROME, CHROME_CONFIG_HOME="", XDG_CONFIG_HOME=str(xdg)) == (
        xdg / "google-chrome" / "NativeMessagingHosts" / "shisuko.json")
    assert where("linux", nh.FIREFOX, CHROME_CONFIG_HOME=str(chrome_config)) == home / ".mozilla" / "native-messaging-hosts" / "shisuko.json"
    assert where("darwin", nh.CHROME, CHROME_CONFIG_HOME=str(chrome_config)) == (
        home / "Library" / "Application Support" / "Google" / "Chrome" / "NativeMessagingHosts" / "shisuko.json")
    # Every one of them under the user's own profile, never a system folder.
    for platform in ("win32", "darwin", "linux"):
        for browser in nh.browsers(platform):
            assert where(platform, browser).is_relative_to(home), (platform, browser)


class FakeWinreg:
    """Just enough of winreg to record what register()/unregister() do to HKCU."""
    HKEY_CURRENT_USER = "HKCU"
    REG_SZ = 1

    class Key:
        def __init__(self, reg, sub):
            self.reg, self.sub = reg, sub

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    def __init__(self):
        self.values, self.calls = {}, []

    def CreateKey(self, hive, sub):  # noqa: N802
        self.calls.append(("create", hive, sub))
        self.values.setdefault(sub, None)
        return self.Key(self, sub)

    def OpenKey(self, hive, sub):  # noqa: N802
        if sub not in self.values:
            raise FileNotFoundError(sub)
        return self.Key(self, sub)

    def SetValueEx(self, key, name, reserved, kind, value):  # noqa: N802
        self.calls.append(("set", key.sub, name, kind, value))
        self.values[key.sub] = (value, kind)

    def QueryValueEx(self, key, name):  # noqa: N802
        assert name == ""
        value = self.values[key.sub]
        if value is None:
            raise FileNotFoundError(name)
        return value

    def DeleteKey(self, hive, sub):  # noqa: N802
        if sub not in self.values:
            raise FileNotFoundError(sub)
        self.calls.append(("delete", hive, sub))
        del self.values[sub]


@pytest.fixture
def home(tmp_path, monkeypatch):
    """A temp home and a recorded registry in place of winreg, with the host's Windows switch on.

    The registry branch is what registers the host on the project's main platform, and CI runs
    on Linux: nothing in register()/unregister()/registered() touches the platform beyond that
    switch, so the branch runs everywhere. The manifests still land where this platform's
    browsers look (manifest_path() and browsers() key on sys.platform), so on Linux Chromium's
    is written too, without a registry key.
    """
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setattr(nh, "winreg", FakeWinreg())
    monkeypatch.setattr(nh, "WINDOWS", True)
    return home


def env_for(home: Path, **extra) -> dict:
    return {"HOME": str(home), "USERPROFILE": str(home), **extra}


def test_register_writes_a_manifest_where_each_browser_looks(home, tmp_path):
    root = fake_checkout(tmp_path)
    env = env_for(home)
    for browser in nh.browsers():
        assert nh.registered(environ=env, browser=browser) is None
    paths = nh.register(root, environ=env)
    assert list(paths) == list(nh.browsers())
    for browser, path in paths.items():
        assert path == nh.manifest_path(environ=env, browser=browser)
        assert path.is_relative_to(home)
        data = json.loads(path.read_text(encoding="utf-8"))
        assert data == nh.manifest(nh.wrapper_path(root), browser)
        assert Path(data["path"]).name == ("native-host.cmd" if WINDOWS else "native-host.sh")
        assert nh.registered(environ=env, browser=browser) == path
    assert len(set(paths.values())) == len(paths), "one manifest per browser, none shared"
    assert "allowed_extensions" in json.loads(paths["Firefox"].read_text(encoding="utf-8"))
    assert "allowed_origins" in json.loads(paths["Chrome"].read_text(encoding="utf-8"))
    reg = nh.winreg
    assert reg.values[nh.REGISTRY_KEY] == (str(paths["Firefox"]), reg.REG_SZ)
    assert reg.values[nh.CHROME_REGISTRY_KEY] == (str(paths["Chrome"]), reg.REG_SZ)
    assert reg.calls == [
        ("create", "HKCU", nh.REGISTRY_KEY), ("set", nh.REGISTRY_KEY, "", reg.REG_SZ, str(paths["Firefox"])),
        ("create", "HKCU", nh.CHROME_REGISTRY_KEY), ("set", nh.CHROME_REGISTRY_KEY, "", reg.REG_SZ, str(paths["Chrome"])),
    ]
    if not WINDOWS:
        assert paths["Firefox"].parent.name == ("NativeMessagingHosts" if sys.platform == "darwin" else "native-messaging-hosts")
        assert paths["Chrome"].parent.name == "NativeMessagingHosts"
    assert nh.register(root, environ=env) == paths, "registering twice is fine"


def test_register_honours_shisuko_home_on_windows_only(home, tmp_path):
    root = fake_checkout(tmp_path)
    data = tmp_path / "data"
    env = env_for(home, SHISUKO_HOME=str(data))
    paths = nh.register(root, environ=env)
    if WINDOWS:
        assert paths == {"Firefox": data / "native-messaging" / "shisuko.json",
                         "Chrome": data / "native-messaging" / "shisuko-chrome.json"}
    else:
        for path in paths.values():
            assert path.is_relative_to(home), "the browsers read their own folders, SHISUKO_HOME cannot move them"
    for browser, path in paths.items():
        assert nh.registered(environ=env, browser=browser) == path


def test_one_browser_that_cannot_be_registered_keeps_the_others(home, tmp_path):
    """A Chrome manifest that cannot be written (here: a folder in its place) must not cost
    Firefox its button; the failure is still raised, naming the browser, after the rest."""
    root = fake_checkout(tmp_path)
    env = env_for(home)
    nh.manifest_path(environ=env, browser=nh.CHROME).mkdir(parents=True)
    with pytest.raises(nh.RegistrationError) as caught:
        nh.register(root, environ=env)
    assert str(caught.value).startswith("Chrome: ")
    assert "Firefox" in caught.value.done and "Chrome" not in caught.value.done
    assert list(caught.value.done) == [b for b in nh.browsers() if b != "Chrome"]
    assert nh.registered(environ=env, browser=nh.FIREFOX) == caught.value.done["Firefox"]
    assert nh.registered(environ=env, browser=nh.CHROME) is None
    assert nh.CHROME_REGISTRY_KEY not in nh.winreg.values, "no registry value for a manifest that was not written"


def test_unregister_takes_everything_away_again(home, tmp_path):
    root = fake_checkout(tmp_path)
    env = env_for(home)
    assert nh.unregister(environ=env) is False
    paths = nh.register(root, environ=env)
    assert nh.unregister(environ=env) is True
    for browser, path in paths.items():
        assert not path.exists()
        assert nh.registered(environ=env, browser=browser) is None
    assert nh.REGISTRY_KEY not in nh.winreg.values and nh.CHROME_REGISTRY_KEY not in nh.winreg.values
    assert nh.winreg.calls[-2:] == [("delete", "HKCU", nh.REGISTRY_KEY), ("delete", "HKCU", nh.CHROME_REGISTRY_KEY)]
    assert nh.unregister(environ=env) is False
    # A registration from before Chrome's: Firefox's alone is taken away just the same.
    nh.register(root, environ=env)
    nh.manifest_path(environ=env, browser=nh.CHROME).unlink()
    del nh.winreg.values[nh.CHROME_REGISTRY_KEY]
    assert nh.unregister(environ=env) is True
    assert nh.registered(environ=env) is None


def test_windows_registration_needs_both_the_registry_value_and_the_file(home, tmp_path):
    root = fake_checkout(tmp_path)
    env = env_for(home)
    for browser, key in nh.REGISTRY_KEYS.items():
        path = nh.register(root, environ=env)[browser]
        path.unlink()
        assert nh.registered(environ=env, browser=browser) is None, f"{browser}: a dangling registry value is not a registration"
        nh.register(root, environ=env)
        del nh.winreg.values[key]
        assert nh.registered(environ=env, browser=browser) is None, f"{browser}: a manifest nobody points at is not one either"
        assert all(nh.registered(environ=env, browser=b) for b in nh.browsers() if b != browser), "the others stay registered"


@posix_only
def test_register_gives_the_wrapper_its_executable_bit_back(tmp_path):
    """Firefox and Chrome execute native-host.sh themselves; a zip update writes it without the bit."""
    root = fake_checkout(tmp_path)
    wrapper = root / "server" / "native-host.sh"
    wrapper.write_bytes(b"#!/usr/bin/env bash\n")
    wrapper.chmod(0o644)
    env = env_for(tmp_path / "home")
    paths = nh.register(root, environ=env)
    assert wrapper.stat().st_mode & 0o111 == 0o111
    for path in paths.values():
        assert json.loads(path.read_text(encoding="utf-8"))["path"] == str(wrapper)
    (root / "server" / "native-host.sh").unlink()
    assert nh.register(root, environ=env) == paths, "a missing wrapper is --status's business, not a crash here"


def test_same_file_sees_through_two_spellings_of_one_path(tmp_path):
    # macOS and Windows keep the case of a name but ignore it when looking one up, so the very
    # same wrapper can be registered under a spelling that does not compare equal to this
    # checkout's; comparing the strings alone would send the viewer off to re-register.
    wrapper = tmp_path / "native-host.sh"
    wrapper.write_bytes(b"#!/usr/bin/env bash\n")
    assert nh.same_file(str(wrapper), str(wrapper))
    assert nh.same_file("/x/server/native-host.cmd", "/x/server/native-host.cmd"), "equal strings need no disk"

    other_case = tmp_path / "Native-Host.sh"
    if other_case.exists():  # a case-insensitive filesystem: one file, two spellings
        assert nh.same_file(str(wrapper), str(other_case))
    else:  # elsewhere a hard link is the same file under another name, which is the same question
        link = tmp_path / "linked.sh"
        os.link(wrapper, link)
        assert nh.same_file(str(wrapper), str(link))

    second = tmp_path / "other-checkout.sh"
    second.write_bytes(b"#!/usr/bin/env bash\n")
    assert not nh.same_file(str(wrapper), str(second)), "two files that exist are not one file"
    missing = str(tmp_path / "gone.sh")
    assert not nh.same_file(str(wrapper), missing) and not nh.same_file(missing, str(wrapper))
    assert not nh.same_file(None, str(wrapper)) and not nh.same_file(str(wrapper), None)


@posix_only
def test_status_text_accepts_the_same_checkout_reached_by_another_path(home, tmp_path):
    # A registration that points at this very wrapper is this checkout's, whatever the path looks
    # like; only a manifest naming another file is another checkout's.
    root = fake_checkout(tmp_path)
    wrapper = nh.wrapper_path(root)
    wrapper.write_bytes(b"#!/usr/bin/env bash\n")
    env = env_for(home)
    paths = nh.register(root, environ=env)
    link = tmp_path / "checkout-link"
    link.symlink_to(root)
    text = nh.status_text(link, environ=env)
    for browser, path in paths.items():
        assert f"{browser} registered at {path}" in text
    # Neither another checkout's nor out of date: the manifest's own spelling of the path is the one
    # thing same_file() has already judged, so the staleness check must not compare it as text again.
    assert "points at" not in text and "out of date" not in text
    assert "points at" in nh.status_text(fake_checkout(tmp_path / "elsewhere"), environ=env)


def test_status_text_says_where_and_whether(home, tmp_path):
    root = fake_checkout(tmp_path)
    env = env_for(home)
    assert nh.status_text(root, environ=env) == "not registered (run setup or start the server once)"
    paths = nh.register(root, environ=env)
    assert nh.status_text(root, environ=env) == "; ".join(f"{b} registered at {p}" for b, p in paths.items())
    other = fake_checkout(tmp_path / "other")
    text = nh.status_text(other, environ=env)
    for browser, path in paths.items():
        assert f"{browser} registered at {path} (points at {nh.wrapper_path(root)}; run native_host.py --register" in text
    # A registration from before Chrome's: Firefox's is found, Chrome's is missing and says so.
    nh.manifest_path(environ=env, browser=nh.CHROME).unlink()
    text = nh.status_text(root, environ=env)
    assert text.startswith(f"Firefox registered at {paths['Firefox']}; Chrome not registered (run setup")
    # A manifest for this checkout that no longer says what --register writes (another origin).
    nh.register(root, environ=env)
    stale = nh.manifest(nh.wrapper_path(root), nh.CHROME) | {"allowed_origins": ["chrome-extension://abcdefghijklmnopabcdefghijklmnop/"]}
    paths["Chrome"].write_text(json.dumps(stale), encoding="utf-8")
    assert f"Chrome registered at {paths['Chrome']} (out of date; run native_host.py --register)" in nh.status_text(root, environ=env)


def test_status_text_reports_the_others_when_one_browser_folder_cannot_be_entered(home, tmp_path, monkeypatch):
    """A profile folder left root's (a browser once started through sudo) makes is_file() raise
    EACCES on Python 3.10-3.13, where register() goes on to the next browser; --status and
    server.py --check must too, instead of a traceback or "could not check" for all of them."""
    root = fake_checkout(tmp_path)
    env = env_for(home)
    paths = nh.register(root, environ=env)
    locked = paths["Chrome"]
    real_is_file = Path.is_file

    def is_file(self, *args, **kwargs):
        if self == locked:
            raise PermissionError(errno.EACCES, "Permission denied", str(self))
        return real_is_file(self, *args, **kwargs)

    monkeypatch.setattr(Path, "is_file", is_file)
    text = nh.status_text(root, environ=env)
    assert text.startswith(f"Firefox registered at {paths['Firefox']}; Chrome could not be checked ([Errno 13] Permission denied")
    assert "not registered" not in text, "a folder that cannot be entered is not a missing registration"
    for browser in nh.browsers():
        if browser not in ("Firefox", "Chrome"):
            assert f"{browser} registered at {paths[browser]}" in text
    paths["Firefox"].unlink()
    for browser in nh.browsers()[2:]:
        paths[browser].unlink()
    text = nh.status_text(root, environ=env)
    assert text.startswith("Firefox not registered (run setup or start the server once); Chrome could not be checked (")


# --- entry point -------------------------------------------------------------------------------

def test_main_status_prints_one_line(monkeypatch, capsys):
    monkeypatch.setattr(nh, "status_text", lambda: "registered at /x/shisuko.json")
    assert nh.main(["--status"]) == 0
    assert capsys.readouterr().out == "Start button launcher: registered at /x/shisuko.json\n"


def test_main_register_is_quiet_unless_verbose(monkeypatch, capsys):
    calls = []
    done = {"Firefox": Path("x") / "shisuko.json", "Chrome": Path("y") / "shisuko.json"}
    monkeypatch.setattr(nh, "register", lambda: calls.append("register") or done)
    monkeypatch.setattr(nh, "unregister", lambda: calls.append("unregister") or True)
    assert nh.main(["--register"]) == 0
    assert capsys.readouterr() == ("", "")
    assert nh.main(["--register", "--verbose"]) == 0
    assert capsys.readouterr().out == (
        f"registered the Start button launcher for Firefox at {done['Firefox']}\n"
        f"registered the Start button launcher for Chrome at {done['Chrome']}\n")
    assert nh.main(["--verbose", "--unregister"]) == 0
    assert "removed" in capsys.readouterr().out
    assert calls == ["register", "register", "unregister"]


def test_main_reports_a_failed_registration_on_stderr(monkeypatch, capsys):
    def boom():
        raise PermissionError("registry is read-only")

    monkeypatch.setattr(nh, "register", boom)
    assert nh.main(["--register"]) == 1
    out, err = capsys.readouterr()
    assert out == "" and "registry is read-only" in err


def test_main_reports_a_partial_registration_and_what_did_register(monkeypatch, capsys):
    def partial():
        raise nh.RegistrationError(["Chrome: [Errno 13] Permission denied"], {"Firefox": Path("x") / "shisuko.json"})

    monkeypatch.setattr(nh, "register", partial)
    assert nh.main(["--register", "--verbose"]) == 1
    out, err = capsys.readouterr()
    assert out == f"registered the Start button launcher for Firefox at {Path('x') / 'shisuko.json'}\n"
    assert "could not register the Start button launcher (Chrome: [Errno 13] Permission denied)" in err
    assert nh.main(["--register"]) == 1
    assert capsys.readouterr().out == "", "quiet without --verbose, failure or not"


def test_main_refuses_two_actions_and_a_terminal_without_one(monkeypatch, capsys):
    monkeypatch.setattr(nh, "serve", lambda stdin, stdout: pytest.fail("must not serve"))
    assert nh.main(["--register", "--status"]) == 2
    monkeypatch.setattr(sys.stdin, "isatty", lambda: True)  # a person at a keyboard, never a browser
    assert nh.main([]) == 2
    assert nh.main(["--start"]) == 2, "a mistyped flag gets the usage, not a host waiting for input"
    assert capsys.readouterr().err.count("usage") == 3


def test_main_without_flags_serves_the_protocol(monkeypatch):
    seen = []
    monkeypatch.setattr(nh, "serve", lambda stdin, stdout: seen.append((stdin, stdout)) or 0)
    monkeypatch.setattr(sys.stdin, "isatty", lambda: False)  # also under pytest -s
    assert nh.main([]) == 0, "pytest's captured stdin has no descriptor; the binary-mode step must shrug"
    assert seen == [(sys.stdin.buffer, sys.stdout.buffer)]


FIREFOX_ARGS = [r"C:\Users\x\.shisu-ko\native-messaging\shisuko.json", nh.EXTENSION_ID]
CHROME_ARGS = [f"chrome-extension://{'a' * 32}/", "--parent-window=123456"]


@pytest.mark.parametrize("argv", [FIREFOX_ARGS, CHROME_ARGS, [*FIREFOX_ARGS, "--verbose"]])
def test_main_serves_with_the_arguments_a_browser_passes(monkeypatch, argv):
    """Firefox hands every host its manifest path and the extension id; they are not flags."""
    seen = []
    monkeypatch.setattr(nh, "serve", lambda stdin, stdout: seen.append(1) or 0)
    monkeypatch.setattr(sys.stdin, "isatty", lambda: False)
    assert nh.main(argv) == 0
    assert seen == [1]


def test_the_host_answers_over_a_real_pipe():
    """The whole thing as Firefox drives it: a process with the manifest path and the extension id
    as arguments, framed stdin, framed stdout, EOF."""
    requests = frame({"cmd": "status"}) + frame({"cmd": "nope"}) + frame(["start"]) + frame(None)
    argv = [sys.executable, str(_HOST_PATH), str(nh.manifest_path()), nh.EXTENSION_ID]
    done = subprocess.run(argv, input=requests, capture_output=True, timeout=30)
    assert done.returncode == 0, done.stderr
    answers = unframe(done.stdout)
    assert answers[0]["ok"] is True and answers[0]["version"] == nh.VERSION and answers[0]["root"] == str(ROOT)
    assert isinstance(answers[0]["running"], bool)
    assert answers[1:] == [{"ok": False, "error": "unknown command"}] * 3


def test_the_wrapper_forwards_the_browsers_arguments_to_the_host():
    """The checkout's own wrapper, started the way Firefox starts it, answers a framed request."""
    wrapper = nh.wrapper_path()
    args = [str(nh.manifest_path()), nh.EXTENSION_ID]
    if WINDOWS:
        # Firefox runs a .cmd host as cmd.exe /s/c "<host> <args>", quoting what holds whitespace.
        quoted = " ".join(f'"{a}"' if re.search(r'[\s"]', a) else a for a in (str(wrapper), *args))
        command = f'cmd.exe /s /c "{quoted}"'
    else:
        command = [str(wrapper), *args]  # executed directly: the checkout's bit must be set
    done = subprocess.run(command, input=frame({"cmd": "status"}), capture_output=True, timeout=60)
    assert done.returncode == 0, done.stderr
    (answer,) = unframe(done.stdout)
    assert answer["ok"] is True and answer["version"] == nh.VERSION and answer["root"] == str(ROOT)


# --- the wrappers and the launchers ------------------------------------------------------------

def test_wrappers_run_the_host_and_nothing_else():
    cmd = (SERVER_DIR / "native-host.cmd").read_bytes()
    assert cmd.startswith(b"@echo off\r\n") and b"\n" not in cmd.replace(b"\r\n", b"")
    # The venv first (Firefox's PATH may hold no usable python, e.g. the Store alias stub), then
    # whatever find-python.cmd finds before setup ran; the venv paths are the ones setup.cmd /
    # setup.sh create. The probe helper must be as silent as the wrapper: stdout is the protocol.
    assert b'set "PY=%USERPROFILE%\\.shisu-ko\\venv\\Scripts\\python.exe"\r\n' in cmd
    assert b'if exist "%PY%" goto run\r\n' in cmd
    assert b'call "%~dp0find-python.cmd"\r\n' in cmd and b'if not defined PY exit /b 1\r\n' in cmd
    assert b'%PY% "%~dp0native_host.py" %*' in cmd
    assert b"echo " not in cmd.lower().replace(b"@echo off", b""), "a .cmd host may not print"
    probe = (SERVER_DIR / "find-python.cmd").read_bytes()
    assert probe.startswith(b"@echo off\r\n") and b"\n" not in probe.replace(b"\r\n", b"")
    assert not re.search(rb"(?im)^\s*setlocal", probe), "PY is set for the caller, so no setlocal"
    assert b"echo " not in probe.lower().replace(b"@echo off", b""), "the probe may not print either"
    assert b'for %%C in ("py -3" "python" "python3")' in probe
    assert b"sys.version_info < (3, 11)" in probe  # YTDLP_MIN_PYTHON (test_ytdlp_version.py)
    sh = (SERVER_DIR / "native-host.sh").read_bytes()
    assert sh.startswith(b"#!/usr/bin/env bash\n") and b"\r" not in sh
    assert b'PY="${HOME}/.shisu-ko/venv/bin/python"\n' in sh
    assert b'[ -x "$PY" ] || PY=python3\n' in sh
    assert b'exec "$PY" "$(dirname "$0")/native_host.py" "$@"' in sh
    assert b"echo" not in sh, "a shell host may not print"


def test_setup_cmd_uses_the_python_the_probe_found():
    """setup.cmd used to trust `where python`, which the Microsoft Store's python.exe shortcut
    satisfies while answering "Python was not found" to every command; now the probe decides."""
    setup = (SERVER_DIR / "setup.cmd").read_bytes()
    assert b"\n" not in setup.replace(b"\r\n", b"")
    assert b"where python" not in setup
    assert b'call "%~dp0find-python.cmd"\r\n' in setup and b'\r\nif not defined PY (\r\n' in setup
    # A Python that runs but is too old gets words of its own, not the Store shortcut's.
    assert b'if not defined PY if defined OLDPY (' in setup and b'%OLDPY% --version' in setup
    assert b"App execution aliases" in setup, "the message names the Windows setting that hides Python"
    assert b'%PY% -m venv "%VENV%"' in setup and b'python -m venv' not in setup


def _probe_with(path_env, tmp_path):
    """Runs find-python.cmd under a PATH of our choosing and returns what it put in PY."""
    driver = tmp_path / "driver.cmd"
    driver.write_bytes(
        b'@echo off\r\nsetlocal enabledelayedexpansion\r\n'
        + f'call "{SERVER_DIR / "find-python.cmd"}"\r\n'.encode() + b'echo PY=[!PY!]\r\n')
    env = dict(os.environ, PATH=path_env)
    done = subprocess.run(["cmd.exe", "/c", str(driver)], capture_output=True, text=True, env=env, timeout=60)
    assert done.returncode == 0, done.stderr
    assert done.stderr == "" and done.stdout.count("PY=[") == 1, "the probe printed something"
    return done.stdout.strip()[len("PY=["):-1]


@pytest.mark.skipif(not WINDOWS, reason="find-python.cmd is the Windows probe")
def test_find_python_runs_the_candidates_instead_of_trusting_where(tmp_path):
    stub = tmp_path / "stub"
    stub.mkdir()
    # The Microsoft Store shortcut: found on the PATH as python, answers every call with a
    # message and exit code 9009, and would have created no venv.
    (stub / "python.cmd").write_bytes(
        b"@echo Python was not found; run without arguments to install from the Microsoft Store, "
        b"or disable this shortcut from Settings ^> Apps ^> Advanced app settings ^> App execution aliases.\r\n"
        b"@exit /b 9009\r\n")
    assert _probe_with(str(stub), tmp_path) == "", "a python that does not run must not be chosen"
    # A real interpreter reachable only as `python` (no py launcher on this PATH) is chosen.
    (stub / "python.cmd").write_bytes(f'@"{sys.executable}" %*\r\n'.encode())
    assert _probe_with(str(stub), tmp_path) == "python"
    # One that runs but is older than 3.11 is refused like a missing one.
    (stub / "python.cmd").write_bytes(b'@if "%~1"=="-c" exit /b 1\r\n@exit /b 0\r\n')
    assert _probe_with(str(stub), tmp_path) == ""
    # With the machine's own PATH something runs, and the launcher wins when it is there.
    found = _probe_with(os.environ["PATH"], tmp_path)
    assert found in ("py -3", "python", "python3")


def test_launchers_refuse_to_run_without_their_siblings():
    """Explorer shows a zip as a folder and, on a double-click, extracts only the clicked file into
    a temporary place; the launcher then runs alone and every python it calls fails on a missing
    file. Each launcher checks for server.py next to itself before anything else."""
    for name in ("run.cmd", "setup.cmd"):
        text = (SERVER_DIR / name).read_bytes()
        guard = text.index(b'if not exist "%~dp0server.py" (')
        assert guard < text.index(b"%VENV%"), f"{name}: the guard comes before the venv is looked at"
        assert b"Extract the whole zip first" in text and f"server\\{name}".encode() in text
    for name in ("run.sh", "setup.sh"):
        text = (SERVER_DIR / name).read_text(encoding="utf-8")
        guard = text.index('[ -f "${HERE}/server.py" ] ||')
        assert guard < text.index("${VENV}/bin/python"), f"{name}: the guard comes before the venv is looked at"
        assert "extract the whole zip first" in text and f"server/{name}" in text


def _alone(name, tmp_path):
    """Copies one launcher into an empty folder and runs it there, as a zip double-click does."""
    copy = tmp_path / name
    copy.write_bytes((SERVER_DIR / name).read_bytes())
    if name.endswith(".cmd"):
        # stdin from NUL so the trailing `pause` returns at once instead of waiting for a key
        command = f'cmd.exe /c ""{copy}" < NUL"'
        done = subprocess.run(command, capture_output=True, text=True, cwd=tmp_path, timeout=60)
    else:
        done = subprocess.run(["bash", str(copy)], capture_output=True, text=True, cwd=tmp_path, timeout=60)
    return done


@pytest.mark.skipif(not WINDOWS, reason="the .cmd launchers run under cmd.exe")
@pytest.mark.parametrize("name", ["run.cmd", "setup.cmd"])
def test_cmd_launcher_alone_explains_the_zip_and_stops(name, tmp_path):
    done = _alone(name, tmp_path)
    assert done.returncode == 1, done.stdout + done.stderr
    assert "Extract the whole zip first" in done.stdout
    assert f"server\\{name}" in done.stdout
    assert "venv" not in done.stdout.lower(), "nothing beyond the guard ran"


@pytest.mark.skipif(WINDOWS, reason="bash launchers run on POSIX")
@pytest.mark.parametrize("name", ["run.sh", "setup.sh"])
def test_sh_launcher_alone_explains_the_zip_and_stops(name, tmp_path):
    done = _alone(name, tmp_path)
    assert done.returncode == 1, done.stdout + done.stderr
    assert "extract the whole zip first" in done.stdout and f"server/{name}" in done.stdout


def test_launchers_register_the_host():
    run_cmd = (SERVER_DIR / "run.cmd").read_bytes().decode("utf-8")
    assert '"%~dp0native_host.py" --register' in run_cmd
    lines = run_cmd.replace("\r\n", "\n").split("\n")
    register = next(i for i, line in enumerate(lines) if "native_host.py" in line)
    update = next(i for i, line in enumerate(lines) if "update.py" in line and "goto loop" in line)
    assert register < update, "the register call precedes the update line that may replace run.cmd"
    assert '"%~dp0native_host.py" --register' in (SERVER_DIR / "setup.cmd").read_text(encoding="utf-8")
    for name in ("run.sh", "setup.sh"):
        assert '"${HERE}/native_host.py" --register' in (SERVER_DIR / name).read_text(encoding="utf-8")
