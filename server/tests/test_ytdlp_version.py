"""yt-dlp has to keep up with YouTube, and the server says so when it has not.

The incident behind it (0.30.0): YouTube rolled out new players in November 2026 (b485e332 and
others), yt-dlp's challenge solver crashed on them in Deno ("a.addOnDisposeCallback is not a
function"), every format went missing and each download ended in "The page needs to be
reloaded", which the viewer saw on the video and the server retried every 30 s for ever. yt-dlp
2026.11.23 reads those players. requirements.txt names the release floor, update.py installs it
(test_update.py), and the server tells an unsolved challenge from other failures: it is
permanent, and its message says to update yt-dlp, not to reload the page.
"""
from __future__ import annotations

import importlib.util
import logging
import re
import sys
import types
from pathlib import Path
from types import SimpleNamespace

import pytest

from _serverlib import load_server

server = load_server()
SERVER_DIR = Path(__file__).resolve().parent.parent
ROOT = SERVER_DIR.parent
VIDEO = "PyVzaqPHjbw"


def load_update():
    """server/update.py under the name test_update.py loads it with, once per process."""
    name = "shisuko_update"
    if name not in sys.modules:
        spec = importlib.util.spec_from_file_location(name, SERVER_DIR / "update.py")
        module = importlib.util.module_from_spec(spec)
        sys.modules[name] = module
        spec.loader.exec_module(module)
    return sys.modules[name]


update = load_update()


@pytest.fixture(autouse=True)
def plain_hint(monkeypatch):
    """The install's own command, whatever runs the tests (a venv, Nix, a container)."""
    monkeypatch.setattr(server, "ytdlp_update_hint", lambda: '"python" -m pip install -U "yt-dlp[default]"')

# What yt-dlp 2026.10.26 said on the reporter's server, word for word up to the stack trace.
JSC_ERROR = ('[youtube] [jsc] Error solving n challenge request using "deno" provider: Error running deno process '
             '(returncode: 1): error: Uncaught (in promise) TypeError: a.addOnDisposeCallback is not a function\n'
             '    at Object.g.X (eval at <anonymous> (file:///C:/x/$deno$stdin.js:58:6268), <anonymous>:4345:7)\n'
             "         input = NChallengeInput(player_url='https://www.youtube.com/s/player/b485e332/player_ias.vflset/"
             "en_US/base.js', challenges=['heGrxR-sH_Se4kvxp'])")
N_FAILED = (f"[youtube] {VIDEO}: n challenge solving failed: Some formats may be missing. Ensure you have a "
            "supported JavaScript runtime and challenge solver script distribution installed. Review any warnings "
            "presented before this message. For more details, refer to  https://github.com/yt-dlp/yt-dlp/wiki/EJS")
SABR = (f"[youtube] {VIDEO}: Some web_embedded client https formats have been skipped as they are missing a URL. "
        "YouTube may have enabled the SABR-only streaming experiment for your account.")
NO_RUNTIME = ("No supported JavaScript runtime could be found. Only deno is enabled by default; to use another "
              "runtime add  --js-runtimes RUNTIME[:PATH]  to your command/config. YouTube extraction without a JS "
              "runtime has been deprecated, and some formats may be missing.")
RELOAD = f"ERROR: [youtube] {VIDEO}: The page needs to be reloaded."
UNAVAILABLE = (f"ERROR: [youtube] {VIDEO}: Requested format is not available. Use --list-formats for a list of "
               "available formats")
PLAYER_LOAD_ERROR = ('[youtube] [jsc] Error solving n challenge request using "deno" provider: Failed to load player '
                     f"for JS challenge: {VIDEO}: Download of b485e332-tv failed: timed out (caused by "
                     "TransportError('timed out'))")


# --------------------------------------------------------------------------- the floors agree

def test_requirements_txt_names_the_floor_the_server_checks():
    text = (SERVER_DIR / "requirements.txt").read_text(encoding="utf-8")
    match = re.search(r"^yt-dlp\[default\]>=(\S+)$", text, re.MULTILINE)
    assert match and match.group(1) == server.YTDLP_MIN_VERSION
    assert update.requirement_floor(text) == server.version_parts(server.YTDLP_MIN_VERSION)
    # The first yt-dlp that reads YouTube's players of November 2026.
    assert server.version_parts(server.YTDLP_MIN_VERSION) >= (2026, 11, 23)


def test_the_nix_flake_brings_at_least_the_floor():
    # Nix takes yt-dlp from the locked nixpkgs, not from requirements.txt: the flake pins a newer
    # source until the lock has one, and a raised floor has to raise the pin (and its hash) too.
    flake = (ROOT / "flake.nix").read_text(encoding="utf-8")
    pinned = re.search(r'ytDlpVersion = "([^"]+)";', flake).group(1)
    assert server.version_parts(pinned) >= server.version_parts(server.YTDLP_MIN_VERSION)
    assert "overlays = [ ytDlpOverlay ]" in flake
    assert re.search(r'tag = ytDlpVersion;\s*hash = "sha256-[A-Za-z0-9+/]{43}=";', flake)


def test_every_python_floor_is_the_one_yt_dlp_needs():
    need = server.YTDLP_MIN_PYTHON
    assert need >= (3, 11), "yt-dlp has needed Python 3.11 since 2026.10.26"
    assert update.MIN_PYTHON == need
    probe = f"sys.version_info < {need}"
    assert probe.encode() in (SERVER_DIR / "find-python.cmd").read_bytes()
    setup_cmd = (SERVER_DIR / "setup.cmd").read_text(encoding="utf-8")
    assert setup_cmd.count(probe) == 1, "the check of an environment made before"
    assert f"Python {need[0]}.{need[1]} or newer is required" in setup_cmd
    setup_sh = (SERVER_DIR / "setup.sh").read_text(encoding="utf-8")
    assert setup_sh.count(probe) == 2, "the search for a Python and the check of an environment made before"
    workflow = (ROOT / ".github" / "workflows" / "tests.yml").read_text(encoding="utf-8")
    matrix = re.search(r"python-version: \[([^\]]*)\]", workflow).group(1)
    oldest = min(tuple(int(n) for n in v.strip(' "').split(".")) for v in matrix.split(","))
    assert oldest == need, "CI installs requirements.txt on the oldest Python setup takes"


# --------------------------------------------------------------------------- versions

def test_version_parts_reads_yt_dlps_names_and_pips():
    assert server.version_parts("2026.08.19") == server.version_parts("2026.8.19") == (2026, 8, 19)
    assert server.version_parts("2026.11.22.232654") == (2026, 11, 22, 232654)
    assert server.version_parts("2026.11.23.dev0") == (2026, 11, 23)
    assert server.version_parts("") == server.version_parts(None) == server.version_parts("unknown") == ()


def test_ytdlp_behind_compares_numbers():
    assert server.ytdlp_behind("2026.10.26") and server.ytdlp_behind("2026.08.19")
    assert server.ytdlp_behind("2026.11.22.232654"), "the nightly before the fix still crashed"
    assert not server.ytdlp_behind(server.YTDLP_MIN_VERSION) and not server.ytdlp_behind("2027.01.05")
    assert not server.ytdlp_behind(None) and not server.ytdlp_behind("unknown"), "unknown is not behind"


def test_installed_version_asks_an_imported_yt_dlp_first_then_its_metadata(monkeypatch):
    monkeypatch.setitem(sys.modules, "yt_dlp.version", SimpleNamespace(__version__="2026.10.26"))
    assert server.installed_ytdlp_version() == "2026.10.26"
    monkeypatch.delitem(sys.modules, "yt_dlp.version")
    from importlib import metadata

    monkeypatch.setattr(metadata, "version", lambda name: {"yt-dlp": "2026.8.19"}[name])
    assert server.installed_ytdlp_version() == "2026.08.19", "written the way yt-dlp names its releases"
    monkeypatch.setattr(metadata, "version", lambda name: "2026.11.22.232654")
    assert server.installed_ytdlp_version() == "2026.11.22.232654"

    def missing(name):
        raise metadata.PackageNotFoundError(name)

    monkeypatch.setattr(metadata, "version", missing)
    assert server.installed_ytdlp_version() is None


def test_the_update_hint_fits_the_install(monkeypatch):
    monkeypatch.undo()  # the real hint, not plain_hint's
    hint = server.ytdlp_update_hint
    venv = hint(prefix="/home/u/.shisu-ko/venv", version_info=(3, 12), executable="/home/u/.shisu-ko/venv/bin/python",
                environ={}, windows=False)
    assert venv == '"/home/u/.shisu-ko/venv/bin/python" -m pip install -U "yt-dlp[default]", then start the server again'
    # A bare path runs in cmd.exe and in PowerShell alike; a quoted one only in cmd.exe.
    plain = hint(prefix="C:\\Users\\u\\.shisu-ko\\venv", version_info=(3, 12),
                 executable="C:\\Users\\u\\.shisu-ko\\venv\\Scripts\\python.exe", environ={}, windows=True)
    assert plain == ('C:\\Users\\u\\.shisu-ko\\venv\\Scripts\\python.exe -m pip install -U "yt-dlp[default]", '
                     "then start the server again")
    spaced = hint(prefix="x", version_info=(3, 12), executable="C:\\Users\\Tom (Work)\\venv\\Scripts\\python.exe",
                  environ={}, windows=True)
    assert spaced.startswith('in the Command Prompt "C:\\Users\\Tom (Work)\\venv\\Scripts\\python.exe" -m pip')
    assert "in PowerShell with & before it" in spaced
    # An unchanged folder rebuilds from the cache, pip layer and old yt-dlp included.
    docker = hint(prefix="/usr/local", version_info=(3, 12), executable="python", environ={"SHISUKO_CONTAINER": "1"})
    assert "update the Shisu-ko folder" in docker and "docker compose build --no-cache" in docker
    assert "-f compose.cpu.yaml" in docker and "pip install" not in docker
    assert "nix run --refresh" in hint(prefix="/nix/store/0000-python3-3.13-env", version_info=(3, 13),
                                       executable="python", environ={})
    old = hint(prefix="/venv", version_info=(3, 10, 12), executable="python", environ={})
    assert "this Python is 3.10" in old and "3.11 or newer" in old and "setup.cmd / setup.sh again" in old
    assert "python3.11-venv" in old, "Debian and Ubuntu ship the part venv needs apart"
    assert "pip install" not in old, "no pip on 3.10 brings a yt-dlp that downloads from YouTube"


def test_the_start_names_the_yt_dlp_or_what_stops_it(monkeypatch):
    monkeypatch.setattr(server, "ytdlp_update_hint", lambda: "HINT")
    floor = server.YTDLP_MIN_VERSION
    level, line = server.ytdlp_status(floor, ["deno", "node"])
    # It names the runtimes it hands yt-dlp, never that yt-dlp takes them: that is their versions' say.
    assert level == logging.INFO and line == (f"yt-dlp {floor} fetches the audio; JavaScript runtimes for it: "
                                              "deno, node (it takes Deno 2.3+ or Node.js 22+; --check says which)")
    level, line = server.ytdlp_status("2026.10.26", ["deno"])
    assert level == logging.WARNING and f"yt-dlp 2026.10.26 is older than {floor}" in line and line.endswith(": HINT")
    level, line = server.ytdlp_status(floor, [])
    assert level == logging.WARNING and "no JavaScript runtime" in line and "Deno 2.3+ or Node.js 22+" in line
    assert "the browser's PATH" in line, "a runtime installed while the browser runs is not on it yet"
    level, line = server.ytdlp_status(None, ["deno"])
    assert level == logging.WARNING and "yt-dlp is not installed" in line


def test_the_runtimes_named_at_the_start_are_the_ones_yt_dlp_gets(monkeypatch):
    found = {"node": "/usr/bin/node"}
    monkeypatch.setattr(server.shutil, "which", lambda name: found.get(name))
    auto = server.Fetcher(SimpleNamespace(js_runtime="auto"))
    monkeypatch.setattr(server.sysconfig, "get_path", lambda name: None)  # no deno in this Python's scripts
    # deno always, as yt-dlp's own default: an old node on the PATH must not leave it out.
    assert auto.runtime_names() == ["node"] and auto.js_runtimes() == {"deno": {}, "node": {}}
    found.clear()
    assert auto.runtime_names() == [] and auto.js_runtimes() == {"deno": {}}, "yt-dlp still tries its default"
    chosen = server.Fetcher(SimpleNamespace(js_runtime="bun:/opt/bun"))
    assert chosen.runtime_names() == ["bun"] and chosen.js_runtimes() == {"bun": {"path": "/opt/bun"}}
    assert server.Fetcher(SimpleNamespace()).runtime_names() == [], "args without the option count as auto"


# --------------------------------------------------------------------------- --check

class Probe:
    """A stand-in for one of yt-dlp's _jsruntime classes."""

    MIN_SUPPORTED_VERSION = (22, 0, 0)
    answers: dict = {}

    def __init__(self, path):
        self.path = path

    @property
    def info(self):
        version = Probe.answers.get(self.path)
        if isinstance(version, Exception):
            raise version
        if version is None:
            return None
        parts = server.version_parts(version)
        return SimpleNamespace(version=version, supported=parts >= self.MIN_SUPPORTED_VERSION)


def test_check_names_each_runtimes_version_and_whether_yt_dlp_takes_it():
    paths = {"deno": "/bin/deno", "node": "/bin/node"}
    Probe.answers = {"/bin/deno": "23.0.0", "/bin/node": "20.11.0"}
    lines = server.js_runtime_lines(which=paths.get, probes={"deno": Probe, "node": Probe})
    assert lines == ["JS runtime deno: /bin/deno (23.0.0)",
                     "JS runtime node: /bin/node (20.11.0, too old: yt-dlp takes 22.0.0 or newer)",
                     "JS runtime bun: not found"]
    Probe.answers = {"/bin/deno": "1.46.0", "/bin/node": "20.11.0"}
    lines = server.js_runtime_lines(which=paths.get, probes={"deno": Probe, "node": Probe})
    assert lines[-1] == "WARNING: yt-dlp takes none of these, and needs Deno 2.3+ or Node.js 22+ to download from YouTube."
    # A runtime yt-dlp's probe gets no version from (a broken install, a shim with none chosen) is
    # one yt-dlp skips, as if it were missing.
    Probe.answers = {}
    lines = server.js_runtime_lines(which={"deno": "/bin/deno"}.get, probes={"deno": Probe})
    assert lines == ["JS runtime deno: /bin/deno (does not answer --version, so yt-dlp skips it)",
                     "JS runtime node: not found", "JS runtime bun: not found",
                     "WARNING: yt-dlp takes none of these, and needs Deno 2.3+ or Node.js 22+ to download from YouTube."]
    # A probe that breaks, or none at all (a yt-dlp without them), tells nothing: the path alone.
    Probe.answers = {"/bin/deno": RuntimeError("the probe broke")}
    lines = server.js_runtime_lines(which={"deno": "/bin/deno"}.get, probes={"deno": Probe})
    assert lines == ["JS runtime deno: /bin/deno", "JS runtime node: not found", "JS runtime bun: not found"]
    assert server.js_runtime_lines(which={"deno": "/bin/deno"}.get, probes={})[0] == "JS runtime deno: /bin/deno"
    # --js-runtime names one runtime, and maybe its path: that one alone is looked at.
    Probe.answers = {"D:/tools/node.exe": "24.1.0"}
    assert server.js_runtime_lines(which=lambda name: None, probes={"node": Probe}, spec="node:D:/tools/node.exe") == [
        "JS runtime node: D:/tools/node.exe (24.1.0)"]
    Probe.answers = {"/bin/node": "20.11.0"}
    assert server.js_runtime_lines(which={"node": "/bin/node"}.get, probes={"node": Probe}, spec="node") == [
        "JS runtime node: /bin/node (20.11.0, too old: yt-dlp takes 22.0.0 or newer)",
        "WARNING: yt-dlp takes none of these, and needs Deno 2.3+ or Node.js 22+ to download from YouTube."]


def test_a_runtime_is_found_where_yt_dlp_finds_it(monkeypatch, tmp_path):
    # yt-dlp looks in this Python's scripts folder first (a deno that pip installed there, the
    # yt-dlp[default,deno] extra), which run.cmd / run.sh never put on the PATH.
    exe = server.sysconfig.get_config_var("EXE") or ""
    deno = tmp_path / f"deno{exe}"
    deno.write_bytes(b"")
    deno.chmod(0o755)
    monkeypatch.setattr(server.sysconfig, "get_path", lambda name: str(tmp_path) if name == "scripts" else None)
    monkeypatch.setattr(server.shutil, "which", lambda name: "/usr/bin/node" if name == "node" else None)
    assert server.find_js_runtime("deno") == str(deno)
    assert server.find_js_runtime("node") == "/usr/bin/node" and server.find_js_runtime("bun") is None
    assert server.js_runtimes_on_path() == ["deno", "node"]
    (tmp_path / f"bun{exe}").mkdir()  # a folder is no runtime
    assert server.find_js_runtime("bun") is None
    lines = server.js_runtime_lines(which=lambda name: None, probes={})
    assert lines[-1] == "WARNING: yt-dlp needs Deno 2.3+ or Node.js 22+ to download from YouTube."


# --------------------------------------------------------------------------- what yt-dlp says

def logger_after(*messages):
    logger = server.YtdlpLogger()
    for message in messages:
        logger.warning(message)
    return logger


def test_the_logger_tells_an_unsolved_challenge_from_one_runtimes_failure():
    logger = logger_after(JSC_ERROR, SABR, N_FAILED)
    # The verdict is yt-dlp's word after every runtime was tried; the runtime's crash is the detail.
    assert logger.unsolved.startswith(f"[youtube] {VIDEO}: n challenge solving failed")
    assert logger.solver_error.startswith('[youtube] [jsc] Error solving n challenge request using "deno" provider')
    assert logger.solver_error.endswith("a.addOnDisposeCallback is not a function")
    assert not logger.no_runtime and not logger.player_load_failed
    assert logger_after("[youtube] x: Signature solving failed: Some formats may be missing.").unsolved
    # deno crashed and node, next in line, solved it: no verdict.
    cured = logger_after(JSC_ERROR)
    assert cured.solver_error and not cured.unsolved
    signed_out = logger_after(NO_RUNTIME)
    assert signed_out.no_runtime and not signed_out.unsolved, "signed out, yt-dlp needs no runtime for its fallback"
    assert logger_after(SABR, "[youtube] x: Downloading webpage").unsolved == ""
    logger = server.YtdlpLogger()
    logger.error('Unexpected error solving 2 challenge request(s) using "node" provider: OSError()')
    assert logger.solver_error and not logger.unsolved
    offline = logger_after(PLAYER_LOAD_ERROR, N_FAILED)
    assert offline.unsolved and offline.player_load_failed


# --------------------------------------------------------------------------- the verdict

def unsolved(cause=RELOAD, *messages, ydl=None):
    """unreadable_player() of `cause` after yt-dlp said `messages` (the reporter's, by default)."""
    return server.unreadable_player(RuntimeError(cause), logger_after(*(messages or (JSC_ERROR, N_FAILED))), ydl)


class Runtime:
    """One of a YoutubeDL's _js_runtimes: yt-dlp's probe of a runtime, its `info` None for no answer."""

    def __init__(self, version=None, supported=True):
        self.info = None if version is None else SimpleNamespace(version=version, supported=supported)


def ydl_with(**runtimes):
    return SimpleNamespace(_js_runtimes=runtimes)


def test_an_unsolved_challenge_says_what_to_do(monkeypatch):
    monkeypatch.setattr(server, "installed_ytdlp_version", lambda: "2026.10.26")
    exc = unsolved()
    assert isinstance(exc, server.PlayerUnreadable)
    assert server.fetch_error_kind(exc) == "permanent", "record_failure() gives it one retry first"
    text = server.friendly_error(exc)
    assert text == ("yt-dlp 2026.10.26 cannot read YouTube's current player: update yt-dlp (the server log says "
                    "how), then restart the server")
    assert "reload" not in text.lower(), "no reload cures it"
    said = str(exc)
    assert said.startswith(f"{RELOAD} - yt-dlp 2026.10.26 cannot read YouTube's current player ([youtube] [jsc] Error")
    assert "a.addOnDisposeCallback is not a function" in said and 'pip install -U "yt-dlp[default]"' in said
    monkeypatch.setattr(server, "installed_ytdlp_version", lambda: "2026.11.22.232654")
    for exc in (unsolved(), unsolved(RELOAD, NO_RUNTIME)):
        assert len(server.friendly_error(exc)) <= 160, "the overlay cuts the rest (STATUS_ERROR_MAX_CHARS)"
    exc = unsolved(RELOAD, NO_RUNTIME)
    assert server.friendly_error(exc) == "yt-dlp finds no JavaScript runtime it supports on the server's PATH: install Deno 2.3+ or Node.js 22+, then restart the browser and the server"
    assert "install Deno 2.3+ or Node.js 22+ where the server's PATH finds it" in str(exc) and "pip" not in str(exc)
    assert "restart the browser after installing" in str(exc), "the Start button's server has the browser's PATH"


def test_signed_in_without_a_runtime_yt_dlp_takes_the_remedy_is_a_runtime(monkeypatch):
    # Signed in, yt-dlp never says "No supported JavaScript runtime": its clients all need one, and
    # with Node 20 (refused since 2026.06.09) or none at all it only says the challenge stayed unsolved.
    monkeypatch.setattr(server, "installed_ytdlp_version", lambda: server.YTDLP_MIN_VERSION)
    for ydl in (ydl_with(node=Runtime("20.11.0", supported=False)), ydl_with(deno=Runtime(None)), ydl_with(bun=None)):
        exc = unsolved(UNAVAILABLE, N_FAILED, ydl=ydl)
        assert exc.no_runtime and server.friendly_error(exc).startswith("yt-dlp finds no JavaScript runtime it supports")
        assert "pip install" not in str(exc), "pip already has the newest yt-dlp"
    # A runtime it takes: the solver is what failed.
    exc = unsolved(UNAVAILABLE, N_FAILED, ydl=ydl_with(deno=Runtime("2.9.6"), node=Runtime("20.11.0", supported=False)))
    assert not exc.no_runtime and "cannot read YouTube's current player" in server.friendly_error(exc)
    # Nothing to ask (no YoutubeDL, a yt-dlp without _js_runtimes): the solver too.
    assert not unsolved(UNAVAILABLE, N_FAILED).no_runtime
    assert not unsolved(UNAVAILABLE, N_FAILED, ydl=SimpleNamespace()).no_runtime


def test_the_runtimes_are_asked_only_once_a_challenge_stayed_unsolved(monkeypatch):
    asked = []
    monkeypatch.setattr(server, "usable_runtime", lambda ydl: asked.append(ydl) or True)
    server.unreadable_player(server.ForeignLanguage("en"), logger_after(JSC_ERROR, N_FAILED), "ydl")
    server.unreadable_player(RuntimeError("HTTP Error 403: Forbidden"), logger_after(SABR), "ydl")
    assert asked == []
    server.unreadable_player(RuntimeError(UNAVAILABLE), logger_after(N_FAILED), "ydl")
    assert asked == ["ydl"]


@pytest.mark.parametrize("cause", [
    RELOAD,
    UNAVAILABLE,
    f"ERROR: [youtube] {VIDEO}: No video formats found!",
    f"ERROR: [youtube] {VIDEO}: Only images are available for download. use --list-formats to see them",
])
def test_what_a_missing_format_fails_on_becomes_the_unreadable_player(cause):
    assert isinstance(unsolved(cause), server.PlayerUnreadable)


def test_the_page_needs_to_be_reloaded_is_an_unreadable_player_with_no_warning_too(monkeypatch):
    # yt-dlp 2026.08.19 asked YouTube's tv client with the main player's signature timestamp and got
    # this on its own, before any challenge (reproduced with --extractor-args youtube:player_client=web,tv).
    monkeypatch.setattr(server, "installed_ytdlp_version", lambda: "2026.08.19")
    exc = server.unreadable_player(RuntimeError(RELOAD), server.YtdlpLogger())
    assert isinstance(exc, server.PlayerUnreadable) and server.fetch_error_kind(exc) == "permanent"
    assert str(exc).startswith(f"{RELOAD} - yt-dlp 2026.08.19 cannot read YouTube's current player: update it, ")
    assert server.friendly_error(exc).startswith("yt-dlp 2026.08.19 cannot read YouTube's current player")
    assert isinstance(server.unreadable_player(RuntimeError(RELOAD.upper()), None), server.PlayerUnreadable)


@pytest.mark.parametrize("cause", [
    f"ERROR: [youtube] {VIDEO}: Sign in to confirm you're not a bot",
    "ERROR: unable to download video data: HTTP Error 429: Too Many Requests",
    f"ERROR: [youtube] {VIDEO}: Private video. Sign in if you've been granted access",
    f"ERROR: [youtube] {VIDEO}: Video unavailable",
])
def test_what_youtube_said_itself_stays_the_verdict(cause):
    # And with it the retry rule: a sign-in wall with cookies sent is still worth another try.
    assert server.unreadable_player(RuntimeError(cause), logger_after(JSC_ERROR, N_FAILED)) is None


def test_only_yt_dlps_last_word_on_a_challenge_is_a_verdict():
    # deno crashed and node solved it: whatever fails afterwards is not about the player.
    assert unsolved(UNAVAILABLE, JSC_ERROR) is None
    assert unsolved("ERROR: unable to download video data: HTTP Error 403: Forbidden", JSC_ERROR) is None
    # Signed out without a runtime yt-dlp falls back to a client that needs none.
    assert unsolved(UNAVAILABLE, NO_RUNTIME) is None
    # The player's script did not download: the network's, and the next attempt may well read it.
    assert unsolved(UNAVAILABLE, PLAYER_LOAD_ERROR, N_FAILED) is None
    # A 403 or a timeout on the formats an unsolved challenge left needed no solving: still transient.
    assert unsolved("ERROR: unable to download video data: HTTP Error 403: Forbidden") is None
    assert unsolved("ERROR: Unable to download webpage: The read operation timed out") is None


def test_no_warning_no_verdict_and_the_language_refusal_and_416_stay_theirs():
    for quiet in (server.YtdlpLogger(), logger_after(SABR), None):
        assert server.unreadable_player(RuntimeError("HTTP Error 403: Forbidden"), quiet) is None
        assert server.unreadable_player(RuntimeError(UNAVAILABLE), quiet) is None
        assert server.unreadable_player(RuntimeError("something nobody has seen before"), quiet) is None
    logger = logger_after(JSC_ERROR, N_FAILED)
    assert server.unreadable_player(server.ForeignLanguage("en"), logger) is None
    assert server.unreadable_player(RuntimeError("HTTP Error 416: Requested range not satisfiable"), logger) is None


def test_a_player_this_yt_dlp_cannot_read_is_permanent_the_second_time_in_a_row():
    fetcher = server.Fetcher(SimpleNamespace(cookies_from_browser="", cookies="", retry_after=30.0),
                             clock=lambda: 1000.0, rng=lambda: 0.0)
    s = server.Session(video_id=VIDEO, url="u")
    unreadable = server.PlayerUnreadable(RuntimeError(RELOAD), "", False, "2026.10.26")
    fetcher.record_failure(s, unreadable)
    assert not s.permanent and s.retry_at == 1002.0, "the first one gets the ordinary retry"
    assert s.error.startswith("yt-dlp 2026.10.26 cannot read YouTube's current player")
    fetcher.record_failure(s, unreadable)
    assert s.permanent and s.retry_at == 0.0
    # Something else in between starts the count over; so does a success.
    s = server.Session(video_id=VIDEO, url="u")
    for exc in (unreadable, RuntimeError("HTTP Error 403: Forbidden"), unreadable):
        fetcher.record_failure(s, exc)
    assert not s.permanent
    with s.lock:
        fetcher.succeeded(s)
    fetcher.record_failure(s, unreadable)
    assert not s.permanent


def test_the_phrases_the_verdict_reads_are_still_yt_dlps():
    # yt-dlp has reworded these before (2025.11.12 turned "nsig extraction failed" into "n challenge
    # solving failed"): after the next rewording every unsolved challenge would fall back to the
    # endless retry this change ended. CI installs the newest yt-dlp before the tests.
    try:
        spec = importlib.util.find_spec("yt_dlp")
    except ValueError:  # a test's stand-in in sys.modules
        spec = None
    if spec is None or not spec.submodule_search_locations:
        pytest.skip("yt-dlp is not installed here")
    package = Path(list(spec.submodule_search_locations)[0])
    source = "\n".join(path.read_text(encoding="utf-8", errors="replace").lower()
                       for path in package.rglob("*.py")
                       if "youtube" in path.parts or path.name in ("YoutubeDL.py", "common.py"))
    for phrase in (*server.UNSOLVED_PHRASES, server.SOLVER_ERROR_PHRASE, server.PLAYER_LOAD_PHRASE,
                   server.NO_RUNTIME_PHRASE, *server.MISSING_FORMAT_PHRASES):
        assert phrase in source, f"yt-dlp no longer says {phrase!r}"


# --------------------------------------------------------------------------- the download

class FakeYoutubeDL:
    """yt-dlp as the reporter's server ran it: warnings on the way, then whatever `fail` says."""

    warnings: tuple = (JSC_ERROR, SABR, N_FAILED)
    fail = RELOAD          # what extract_info() raises; None to return the info
    download_fail = None   # what the media download raises; None to write the file
    info: dict = {}
    log: list = []
    runtimes: dict = {}    # its _js_runtimes

    def __init__(self, opts):
        self.opts = opts
        self._js_runtimes = FakeYoutubeDL.runtimes

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def extract_info(self, url, download=False):
        FakeYoutubeDL.log.append("extract")
        for message in FakeYoutubeDL.warnings:
            self.opts["logger"].warning(message)
        if FakeYoutubeDL.fail:
            raise RuntimeError(FakeYoutubeDL.fail)
        return dict({"title": "t", "duration": 30.0, "abr": 128.0}, **FakeYoutubeDL.info)

    def process_ie_result(self, info, download=True):
        self.download([])

    def download(self, urls):
        if urls:  # yt-dlp's download() extracts the info anew, warnings and all
            self.extract_info(urls[0])
        FakeYoutubeDL.log.append("download")
        if FakeYoutubeDL.download_fail:
            raise RuntimeError(FakeYoutubeDL.download_fail)
        (server.CACHE_DIR / f"{VIDEO}.webm").write_bytes(b"x")


class Clock:
    """time.time and time.sleep for one fetch: sleeping moves the clock, and the tab keeps syncing."""

    def __init__(self):
        self.now, self.slept, self.session = 1000.0, [], None

    def __call__(self):
        return self.now

    def sleep(self, seconds):
        self.slept.append(round(seconds, 3))
        self.now += seconds
        if self.session is not None:
            self.session.last_sync = self.now


def fake_ytdlp(monkeypatch, tmp_path, warnings=(JSC_ERROR, SABR, N_FAILED), fail=RELOAD, download_fail=None,
               info=None, runtimes=None, clock=None, **args):
    monkeypatch.setattr(server, "CACHE_DIR", tmp_path)
    FakeYoutubeDL.warnings, FakeYoutubeDL.fail, FakeYoutubeDL.download_fail = warnings, fail, download_fail
    FakeYoutubeDL.info, FakeYoutubeDL.log = dict(info or {}), []
    FakeYoutubeDL.runtimes = dict(runtimes or {"deno": Runtime("2.9.6")})
    module = types.ModuleType("yt_dlp")
    module.YoutubeDL = FakeYoutubeDL
    monkeypatch.setitem(sys.modules, "yt_dlp", module)
    monkeypatch.setitem(sys.modules, "yt_dlp.version", SimpleNamespace(__version__="2026.10.26"))
    base = dict(cookies_from_browser="firefox", cookies="", allow_remote_ejs=False, js_runtime="deno", language="ja",
                language_patience=60.0, retry_after=30.0, client_timeout=30.0, human_subtitles="off")
    base.update(args)
    clock = clock or Clock()
    return server.Fetcher(SimpleNamespace(**base), clock=clock, sleep=clock.sleep, rng=lambda: 0.0)


def watched_session(clock):
    s = server.Session(video_id=VIDEO, url="u", fetching=True)
    s.last_sync = clock.now
    clock.session = s
    return s


def test_the_reported_failure_is_tried_once_more_then_said_and_left(monkeypatch, tmp_path, caplog):
    clock = Clock()
    fetcher = fake_ytdlp(monkeypatch, tmp_path, clock=clock)
    caplog.set_level("INFO", logger="shisu-ko")
    s = watched_session(clock)
    fetcher.fetch(s)
    assert FakeYoutubeDL.log == ["extract", "extract"] and clock.slept == [2.0]
    assert s.status == "error" and s.permanent and s.retry_at == 0.0 and s.fetching is False
    assert s.error == ("yt-dlp 2026.10.26 cannot read YouTube's current player: update yt-dlp (the server log says "
                       "how), then restart the server")
    failure = [r.getMessage() for r in caplog.records if "fetching audio failed" in r.getMessage()]
    assert len(failure) == 2 and "retrying in 2.0 s" in failure[0] and "not retried" in failure[1]
    assert "a.addOnDisposeCallback is not a function" in failure[1] and "pip install -U" in failure[1]


def test_the_reload_answer_on_its_own_is_said_and_left_too(monkeypatch, tmp_path):
    clock = Clock()
    fetcher = fake_ytdlp(monkeypatch, tmp_path, warnings=(SABR,), clock=clock)
    s = watched_session(clock)
    fetcher.fetch(s)
    assert FakeYoutubeDL.log == ["extract", "extract"]
    assert s.permanent and s.error.startswith("yt-dlp 2026.10.26 cannot read YouTube's current player")


def test_signed_in_with_node_20_the_download_says_to_install_a_runtime(monkeypatch, tmp_path):
    fetcher = fake_ytdlp(monkeypatch, tmp_path, warnings=(N_FAILED,), fail=UNAVAILABLE,
                         runtimes={"node": Runtime("20.11.0", supported=False)})
    with pytest.raises(server.PlayerUnreadable) as info:
        fetcher.download(server.Session(video_id=VIDEO, url="u"))
    assert info.value.no_runtime
    assert server.friendly_error(info.value).startswith("yt-dlp finds no JavaScript runtime it supports")


def test_formats_an_unsolved_challenge_took_get_no_second_try_but_a_403_does(monkeypatch, tmp_path):
    # Format selection finds nothing: fresh URLs would find nothing either.
    fetcher = fake_ytdlp(monkeypatch, tmp_path, fail=None, download_fail=UNAVAILABLE)
    with pytest.raises(server.PlayerUnreadable):
        fetcher.download(server.Session(video_id=VIDEO, url="u"))
    assert FakeYoutubeDL.log == ["extract", "download"]
    # A 403 on a format that was left (it needed no solving) gets its second try, and stays a 403.
    fetcher = fake_ytdlp(monkeypatch, tmp_path, fail=None, download_fail="HTTP Error 403: Forbidden")
    with pytest.raises(RuntimeError) as info:
        fetcher.download(server.Session(video_id=VIDEO, url="u"))
    assert not isinstance(info.value, server.PlayerUnreadable)
    assert FakeYoutubeDL.log == ["extract", "download", "extract", "download"]


def test_warnings_alone_fail_nothing(monkeypatch, tmp_path):
    fetcher = fake_ytdlp(monkeypatch, tmp_path, fail=None)
    assert fetcher.download(server.Session(video_id=VIDEO, url="u")) == tmp_path / f"{VIDEO}.webm"


def test_the_language_refusal_comes_through_an_unsolved_challenge(monkeypatch, tmp_path):
    fetcher = fake_ytdlp(monkeypatch, tmp_path, fail=None, info={"language": "en"})
    with pytest.raises(server.ForeignLanguage):
        fetcher.download(server.Session(video_id=VIDEO, url="u"))
    assert FakeYoutubeDL.log == ["extract"]


def test_a_sign_in_wall_stays_one(monkeypatch, tmp_path):
    fetcher = fake_ytdlp(monkeypatch, tmp_path, fail=f"ERROR: [youtube] {VIDEO}: Sign in to confirm you're not a bot")
    s = server.Session(video_id=VIDEO, url="u")
    assert fetcher.fetch_once(s) is False  # one attempt: with cookies sent, the wall is retried
    assert s.error.startswith("YouTube asks for a sign-in although the server sends firefox's YouTube cookies")
    assert not s.permanent
