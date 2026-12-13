# SPDX-License-Identifier: Apache-2.0
"""Bridge to the Shisu-ko server (portal/legacy.py): delete with server/.

Which backend the portal uses (JuraCore only, the old server only, both, neither), and how the old
server's /sync, card setup and AnkiConnect mining reach the page in the JuraCore path's shapes."""

import json
import socket
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fake_core  # noqa: E402
from test_portal import portal  # noqa: E402

legacy = portal.LEGACY
VIDEO = "dQw4w9WgXcQ"
VIEWER = "0123456789abcdef"


class FakeServer:
    """The old Shisu-ko server's /health, /sync and /clip, enough for the portal's bridge."""

    def __init__(self):
        self.syncs = []
        self.token = "abc123def456"
        self.cues = [{"id": 0, "start": 1.0, "end": 2.0, "text": "今日は", "seg": 0, "words": [{"start": 1.0, "end": 2.0, "word": "今日は"}]},
                     {"id": 1, "start": 2.5, "end": 3.0, "text": "天気", "seg": 1, "words": []}]
        self.status, self.extra = "ready", {}
        self.clips = []

    def handle(self, method, path, body):
        if path == "/health":
            return 200, {"ok": True, "version": "0.27.2", "model": "large-v3", "language": "ja", "launcher": True,
                         "anki_sync": {"state": "off", "last": None, "error": None}}
        if path == "/sync":
            self.syncs.append(body)
            since = body["since"]
            reply = {"ok": True, "session": self.token, "status": self.status, "error": None, "duration": 60.0,
                     "title": "A title", "live": False, "covered": [[0.0, 30.0]], "speech": [],
                     "cues": self.cues[since:], "next": len(self.cues), "busy": False, "heard": None,
                     "language_paused": False, "model_loading": None, "model_error": None, **self.extra}
            if "deck" in body:
                reply["deck"] = {"token": "e1.1", "status": "ok", "full": True, "notes": [[1, "猫", "", "new", None]], "removed": []}
            return 200, reply
        if path.startswith("/clip"):
            self.clips.append(path)
            return 200, b"ID3fake"
        return 404, {"ok": False, "error": "not found"}


def start_server(fake):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def reply(self, method):
            length = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(length) or b"{}") if length else None
            status, out = fake.handle(method, self.path, body)
            data = out if isinstance(out, bytes) else json.dumps(out).encode()
            self.send_response(status)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):  # noqa: N802
            self.reply("GET")

        def do_POST(self):  # noqa: N802
            self.reply("POST")

    httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    httpd.daemon_threads = True
    threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()
    return httpd


def dead_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]  # closed again: nothing listens there


@pytest.fixture
def old():
    fake = FakeServer()
    httpd = start_server(fake)
    yield fake, httpd.server_address[1]
    httpd.shutdown()
    httpd.server_close()


@pytest.fixture
def core():
    fake, server = fake_core.start()
    yield fake, server.server_address[1]
    server.shutdown()
    server.server_close()


def services_for(tmp_path, core_port, server_port, anki_port=None):
    args = SimpleNamespace(mode="local", tailscale_bin="/nonexistent/tailscale", config=tmp_path / "portal.json",
                           core=("127.0.0.1", core_port), server=f"127.0.0.1:{server_port}",
                           anki=f"127.0.0.1:{anki_port or dead_port()}")
    services = portal.Services(args)
    services.state = services.positions = portal.PortalState(tmp_path / "state.json")
    services.core = portal.Core(("127.0.0.1", core_port), tmp_path / "juracore.json")
    return services


def sync(services, **body):
    return services.sync({"video_id": VIDEO, "viewer": VIEWER, "t": 2.0, **body})


# ---------------------------------------------------------------- which backend


def test_a_services_without_a_server_address_never_falls_back(tmp_path):
    # The JuraCore tests build Services without --server: nothing there may reach a real server.
    args = SimpleNamespace(mode="local", tailscale_bin="/x", config=tmp_path / "p.json", core=("127.0.0.1", dead_port()))
    assert portal.Services(args).legacy is None


def test_juracore_only(tmp_path, core):
    fake, port = core
    services = services_for(tmp_path, port, dead_port())
    services.core.step()
    services.core.step()
    assert services.core.state == "online"
    answer = sync(services)
    assert answer.get("backend") != "shisuko" and fake.sent("POST", "/v1/sessions")


def test_old_server_only(tmp_path, old):
    fake, port = old
    services = services_for(tmp_path, dead_port(), port)
    answer = sync(services)
    assert answer["backend"] == "shisuko" and len(fake.syncs) == 1
    assert fake.syncs[0]["words"] is True and fake.syncs[0]["model"] == "large-v3" and fake.syncs[0]["since"] == 0


def test_both_answer_and_juracore_wins(tmp_path, core, old):
    jc, jc_port = core
    fake, port = old
    services = services_for(tmp_path, jc_port, port)
    services.core.step()
    services.core.step()
    answer = sync(services)
    assert answer.get("backend") != "shisuko" and jc.sent("POST", "/v1/sessions") and fake.syncs == []
    assert services.health().get("backend") != "shisuko"


def test_juracore_starting_takes_over_from_the_old_server(tmp_path, old, monkeypatch):
    fake, port = old
    jc, server = fake_core.start()
    try:
        services = services_for(tmp_path, jc.port, port)
        services.core.went_offline()  # as before the access loop's first turn
        services.legacy.core_at = -1e18
        # The bridge asks JuraCore again before it serves: JuraCore answers, so it is not used.
        assert services.bridged() is False and fake.syncs == []
    finally:
        server.shutdown()
        server.server_close()


def test_neither_answers(tmp_path, monkeypatch):
    services = services_for(tmp_path, dead_port(), dead_port())
    with pytest.raises(portal.CoreError) as caught:
        sync(services)
    assert caught.value.code in ("offline", "unauthorized") and services.core.state == "offline"
    for system, machine, access in (
        ("linux", "x86_64", "offline"), ("win32", "AMD64", "offline"),
        ("win32", "ARM64", "offline_legacy"), ("darwin", "x86_64", "offline_legacy"),
    ):
        monkeypatch.setattr(portal.sys, "platform", system)
        monkeypatch.setattr(portal.platform, "machine", lambda m=machine: m)
        status, body = portal.core_failure(caught.value, services.core)
        assert status == 503 and body["access"] == access, (system, machine)


def test_something_else_on_the_old_port_is_not_the_server(tmp_path, monkeypatch):
    services = services_for(tmp_path, dead_port(), dead_port())
    for health in ({"ok": True}, {"version": "1.0"}, {"ok": True, "version": "0.27.2"}, ["no"]):
        monkeypatch.setattr(portal, "request", lambda *a, h=health, **kw: (200, json.dumps(h).encode()))
        assert not services.legacy.server_health(fresh=True)
    monkeypatch.setattr(portal, "request", lambda *a, **kw: (200, b'{"ok": true, "version": "0.27.2", "launcher": false}'))
    assert services.legacy.server_health(fresh=True)


def test_the_offline_hint_points_at_the_installer_on_windows_x64(monkeypatch):
    monkeypatch.setattr(portal.sys, "platform", "win32")
    monkeypatch.setattr(portal.platform, "machine", lambda: "AMD64")
    assert "JuraCore" in portal.core_hint({"state": "offline"})
    monkeypatch.setattr(portal.platform, "machine", lambda: "ARM64")
    assert portal.core_hint({"state": "offline"}) == legacy.OFFLINE_HINT


# ---------------------------------------------------------------- the translation


def test_cues_reach_the_page_as_a_diff_with_word_timings(tmp_path, old):
    fake, port = old
    services = services_for(tmp_path, dead_port(), port)
    first = sync(services)
    assert first["session"] == "L" + fake.token and first["status"] == "ready" and first["done"] is True
    assert first["cues"] == {"cursor": "L2", "full": True, "remove": [], "add": [
        {"id": 1, "start": 1.0, "end": 2.0, "text": "今日は", "words": [{"start": 1.0, "end": 2.0, "word": "今日は"}]},
        {"id": 2, "start": 2.5, "end": 3.0, "text": "天気", "words": []}]}
    assert first["covered"] == [[0.0, 30.0]] and first["language"] == "ja" and first["title"] == "A title"
    fake.cues.append({"id": 2, "start": 4.0, "end": 5.0, "text": "です", "seg": 2})
    second = sync(services, session=first["session"], cursor=first["cues"]["cursor"])
    assert fake.syncs[-1]["since"] == 2
    assert second["cues"] == {"cursor": "L3", "full": False, "remove": [], "add": [{"id": 3, "start": 4.0, "end": 5.0, "text": "です"}]}


def test_a_new_server_session_starts_the_page_over(tmp_path, old):
    fake, port = old
    services = services_for(tmp_path, dead_port(), port)
    first = sync(services)
    fake.token = "fedcba987654"  # a restart or a model switch: its cues count from 0 again
    answer = sync(services, session=first["session"], cursor="L2")
    assert [s["since"] for s in fake.syncs] == [0, 2, 0]
    assert answer["session"] == "Lfedcba987654" and answer["cues"]["full"] is True and len(answer["cues"]["add"]) == 2


def test_an_error_keeps_its_retry_state_and_working_says_whether_it_gave_up():
    retrying = legacy.page_sync({"status": "error", "error": "429", "retrying": True, "retry_in": 4.5}, "L1", 0, "ja", False)
    assert retrying["working"] is True and retrying["retry_in"] == 4.5 and retrying["error"] == "429"
    gave_up = legacy.page_sync({"status": "error", "error": "private", "retrying": False}, "L1", 0, "ja", False)
    assert gave_up["working"] is False and gave_up["retrying"] is False
    loading = legacy.page_sync({"status": "pending", "model_loading": "large-v3"}, "L1", 0, "ja", False)
    assert loading["model_loading"] == "large-v3" and loading["done"] is False and "retry_in" not in loading


def test_the_deck_goes_with_the_card_setups_deck_only_when_the_page_asks(tmp_path, old):
    fake, port = old
    services = services_for(tmp_path, dead_port(), port)
    plain = sync(services)
    assert "deck" not in fake.syncs[-1] and "deck" not in plain
    with services.state.lock:
        services.state.load()["card"] = {"deck": "Fixture deck", "note_model": "Basic", "fields": {"Front": "{expression}"}}
    answer = sync(services, deck={"since": "e1.0"})
    assert fake.syncs[-1]["deck"] == {"name": "Fixture deck", "since": "e1.0"}
    assert answer["deck"]["notes"] == [[1, "猫", "", "new", None]]
    sync(services, deck={"since": "bad token!", "name": "Other"})
    assert fake.syncs[-1]["deck"] == {"name": "Fixture deck", "since": None}


# ---------------------------------------------------------------- the card and mining, through AnkiConnect


class FakeAnki:
    """AnkiConnect enough for the card setup and a mine; can lose the answer to an add."""

    def __init__(self, lose_answers=0, fail_before_add=0):
        self.notes = {}
        self.media = {}
        self.lose_answers = lose_answers
        self.fail_before_add = fail_before_add
        self.queries = []
        self.duplicates = set()

    def __call__(self, action, timeout=15.0, **params):
        if action == "deckNames":
            return ["Default", "Mining"]
        if action == "modelNames":
            return ["Basic"]
        if action == "modelFieldNames":
            return ["Front", "Back", "Audio", "Picture"]
        if action == "version":
            return 6
        if action == "canAddNotesWithErrorDetail":
            term = next(iter(params["notes"][0]["fields"].values()))
            return [{"canAdd": False, "error": "cannot create note because it is a duplicate"}] if term in self.duplicates else [{"canAdd": True}]
        if action == "storeMediaFile":
            self.media[params["filename"]] = params["data"]
            return params["filename"]
        if action == "addNote":
            if self.fail_before_add:
                self.fail_before_add -= 1
                raise portal.UpstreamError("unreachable", 503)
            note_id = 1000 + len(self.notes)
            self.notes[note_id] = params["note"]
            if self.lose_answers:
                self.lose_answers -= 1
                raise portal.UpstreamError("timed out after the add", 503)
            return note_id
        if action == "findNotes":
            self.queries.append(params["query"])
            return list(self.notes)
        if action == "notesInfo":
            return [{"noteId": i, "fields": {k: {"value": v} for k, v in self.notes[i]["fields"].items()}} for i in params["notes"]]
        raise AssertionError(action)


NOTE = {"deckName": "Mining", "fields": {"Front": "天気", "Back": "今日は<b>天気</b>がいいですね"}}
LAYOUT = {"Front": "{expression}", "Back": portal.SENTENCE_CLOZE, "Audio": "{portal-sentence-audio}", "Picture": ""}


def test_add_note_once_never_adds_twice_when_the_answer_was_lost(tmp_path):
    services = services_for(tmp_path, dead_port(), dead_port())
    fake = FakeAnki(lose_answers=1)
    assert services.legacy.add_note_once(NOTE, "Front", "Back", call=fake, sleep=lambda s: None) == 1000
    assert len(fake.notes) == 1
    assert fake.queries == ['"deck:Mining" "Front:天気"']


def test_add_note_once_adds_when_the_first_try_never_arrived(tmp_path):
    services = services_for(tmp_path, dead_port(), dead_port())
    fake = FakeAnki(fail_before_add=2)
    assert services.legacy.add_note_once(NOTE, "Front", "Back", call=fake, sleep=lambda s: None) == 1000
    assert len(fake.notes) == 1


def test_validate_card():
    card = legacy.validate_card({"deck": "Mining", "note_model": "Basic",
                                 "fields": {"Front": "{expression}", "Back": portal.SENTENCE_CLOZE}})
    assert card["first_field"] == "Front" and card["sentence_field"] == "Back"
    assert card["tags"] == ["shisu-ko-portal"] and card["duplicate_scope"] == "deck"
    for bad in ({"dek": "x"}, {"deck": "x", "note_model": "y"}, {"deck": "x", "note_model": "y", "fields": {}}):
        with pytest.raises(ValueError):
            legacy.validate_card(bad)


def bridged(tmp_path, old, monkeypatch, fake_anki):
    _, port = old
    services = services_for(tmp_path, dead_port(), port)
    monkeypatch.setattr(services.legacy, "anki", fake_anki)
    return services


def test_the_own_template_form_sets_up_the_old_card(tmp_path, old, monkeypatch):
    services = bridged(tmp_path, old, monkeypatch, FakeAnki())
    info = services.card_info()
    assert info["templates"] == [] and info["mining"]["template"] is None and info["backend"] == "shisuko"
    assert info["decks"] == ["Default", "Mining"] and info["note_types"][0]["name"] == "Basic"
    assert info["note_types"][0]["fields"] == ["Front", "Back", "Audio", "Picture"]
    info = services.save_card({"template": portal.PORTAL_TEMPLATE, "deck": "Mining", "note_type": "Basic",
                               "layout": LAYOUT, "tags": ["mined"], "duplicate_scope": "collection"})
    saved = json.loads((tmp_path / "state.json").read_text(encoding="utf-8"))["card"]
    assert saved["deck"] == "Mining" and saved["note_model"] == "Basic" and saved["first_field"] == "Front"
    assert saved["fields"] == LAYOUT and saved["tags"] == ["mined"] and saved["duplicate_scope"] == "collection"
    assert info["mining"]["template"] == portal.PORTAL_TEMPLATE and info["mining"]["layout"] == LAYOUT
    assert info["templates"][0]["deck"] == "Mining" and info["templates"][0]["note_type"] == "Basic"
    assert services.info()["card"] == {"template": portal.PORTAL_TEMPLATE, "deck": "Mining", "note_type": "Basic"}
    with pytest.raises(portal.UpstreamError):
        services.save_card({"template": "default"})  # JuraCore's templates do not exist here


def mine_body(**change):
    return {"job_id": "a" * 24, "video_id": VIDEO, "viewer": VIEWER, "session": "Labc", "cue_id": 2,
            "cue": {"start": 2.5, "end": 3.0, "text": "今日は天気"}, "span": [3, 5], "term": "天気",
            "reading": "てんき", "definition": "weather", **change}


def test_mining_needs_a_card_then_adds_it_once(tmp_path, old, monkeypatch):
    fake_server, _ = old
    anki = FakeAnki()
    services = bridged(tmp_path, old, monkeypatch, anki)
    with pytest.raises(portal.UpstreamError) as caught:
        services.mine(mine_body())
    assert caught.value.status == 428
    services.save_card({"template": portal.PORTAL_TEMPLATE, "deck": "Mining", "note_type": "Basic", "layout": LAYOUT})
    monkeypatch.setattr(services, "anki_fields", lambda term, reading, markers: {"fields": {"expression": term}, "audio": [], "dictionaryMedia": []})
    status, body = services.mine(mine_body())
    assert status == 200 and body["ok"] and body["note"] == 1000 and body["word"] == "天気"
    note = anki.notes[1000]
    assert note["fields"]["Front"] == "天気" and note["fields"]["Back"] == "今日は<b>天気</b>"
    assert note["fields"]["Audio"].startswith("[sound:shisuko_") and len(fake_server.clips) == 1
    assert note["deckName"] == "Mining" and note["tags"] == ["shisu-ko-portal"]
    # The same job again (a lost answer): the first result, no second note.
    assert services.mine(mine_body()) == (status, body) and len(anki.notes) == 1
    anki.duplicates.add("天気")
    status, body = services.mine(mine_body(job_id="b" * 24))
    assert status == 409 and body["duplicate"] is True and len(anki.notes) == 1


def test_anki_away_is_said_as_such(tmp_path, old, monkeypatch):
    _, port = old
    services = services_for(tmp_path, dead_port(), port)  # AnkiConnect on a dead port
    with services.state.lock:
        services.state.load()["card"] = {"deck": "Mining", "note_model": "Basic", "fields": dict(LAYOUT)}
    status, body = services.mine(mine_body())
    assert status == 503 and body["anki_down"] is True and "AnkiConnect" in body["error"]


def test_health_names_the_old_server_and_asks_linux_to_move(tmp_path, old, monkeypatch):
    services = bridged(tmp_path, old, monkeypatch, FakeAnki())
    monkeypatch.setattr(portal, "yomitan", lambda *a, **kw: {"version": "1"})
    monkeypatch.setattr(legacy.sys, "platform", "linux")
    health = services.health()
    assert health["backend"] == "shisuko" and health["services"]["shisuko"]["version"] == "0.27.2"
    assert health["services"]["anki"]["ok"] and health["services"]["anki"]["sync"]["state"] == "off"
    assert "JuraCore" in health["services"]["juracore"]["hint"]
    monkeypatch.setattr(legacy.sys, "platform", "darwin")
    assert services.health()["services"]["juracore"]["hint"] is None


def test_the_bridge_is_the_only_place_that_names_ankiconnect():
    # portal.py itself talks to no AnkiConnect (test_juracore.py); the bridge does, and is one file.
    source = Path(legacy.__file__).read_text(encoding="utf-8")
    assert "delete with server/" in source.splitlines()[1]
    assert '"addNote"' in source or "addNote" in source


def synthetic_ts(seconds=2, fps=10):
    """A tiny MPEG-TS clip whose frame brightness encodes its time: frame n is grey level 10*n."""
    av = pytest.importorskip("av")
    import io
    buf = io.BytesIO()
    with av.open(buf, "w", format="mpegts") as out:
        stream = out.add_stream("mpeg2video", rate=fps)
        stream.width, stream.height, stream.pix_fmt = 64, 48, "yuv420p"
        for n in range(seconds * fps):
            frame = av.VideoFrame(64, 48, "gray")
            frame.planes[0].update(bytes([min(255, 10 * n)]) * frame.planes[0].buffer_size)
            frame = frame.reformat(format="yuv420p")
            frame.pts = n
            for packet in stream.encode(frame):
                out.mux(packet)
        for packet in stream.encode(None):
            out.mux(packet)
    return buf.getvalue()


def test_frame_jpeg_from_a_segment():
    av = pytest.importorskip("av")
    import io
    data = synthetic_ts()
    jpeg = legacy.frame_jpeg(data, 1.0, relative=True)
    assert jpeg.startswith(b"\xff\xd8")
    with av.open(io.BytesIO(jpeg)) as img:
        frame = next(img.decode(video=0))
        level = float(frame.to_ndarray(format="gray").mean())
    assert 90 <= level <= 115  # the frame at 1.0 s, not the first one
    assert legacy.frame_jpeg(data, 99, relative=True).startswith(b"\xff\xd8")
