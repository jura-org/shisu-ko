# SPDX-License-Identifier: Apache-2.0
"""The portal as a JuraCore API v1 client, against fake_core.FakeCore: the access flow, sessions
and cue diffs, the deck, card templates and mining."""

import base64
import http.client
import json
import os
import stat
import sys
import threading
from http.server import ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fake_core  # noqa: E402
from test_portal import portal  # noqa: E402  (the module, loaded once)

VIDEO = "dQw4w9WgXcQ"
VIEWER = "0123456789abcdef"
SCOPES = ["transcribe", "anki.read", "anki.write"]


@pytest.fixture
def core():
    fake, server = fake_core.start()
    yield fake, server.server_address[1]
    server.shutdown()
    server.server_close()


def services_for(tmp_path, port, mode="local"):
    args = SimpleNamespace(mode=mode, tailscale_bin="/nonexistent/tailscale", config=tmp_path / "portal.json",
                           core=("127.0.0.1", port))
    services = portal.Services(args)
    services.state = services.positions = portal.PortalState(tmp_path / "state.json")
    services.core = portal.Core(("127.0.0.1", port), tmp_path / "juracore.json")
    return services


def online(tmp_path, port):
    services = services_for(tmp_path, port)
    services.core.step()  # info, then the request
    services.core.step()  # the poll: approved
    assert services.core.state == "online"
    return services


LAYOUT = {"Word": "{expression}", "Reading": "{reading}", "Sentence": portal.SENTENCE_CLOZE,
          "SentenceAudio": "{portal-sentence-audio}", "Picture": "{portal-picture}", "Meaning": "{popup-selection-text}"}


def own_template(services, **change):
    body = {"template": "shisu-ko-portal", "deck": "Mining", "note_type": "Lapis", "layout": dict(LAYOUT), **change}
    return services.save_card(body)


def page_sync(services, **body):
    return services.sync({"video_id": VIDEO, "viewer": VIEWER, "t": 2.0, **body})


# ---------------------------------------------------------------- access


def test_access_waits_then_keeps_the_token_in_a_private_file(tmp_path, core, caplog):
    fake, port = core
    fake.approve_after = 2
    services = services_for(tmp_path, port)
    with caplog.at_level("WARNING", logger="portal"):
        services.core.step()
    assert services.core.state == "waiting"
    request = fake.sent("POST", "/v1/clients/request")[0]
    assert request["body"] == {"name": "Shisu-ko portal", "description": portal.CORE_DESCRIPTION, "scopes": SCOPES}
    rid = services.core.pending["id"]
    assert any("waiting for JuraCore access" in r.getMessage() and rid in r.getMessage() for r in caplog.records)
    public = services.core.public()
    assert public["state"] == "waiting" and public["request"] == rid
    assert "secret" not in json.dumps(public) and "jcr_" not in json.dumps(public)
    services.core.step()  # pending
    services.core.step()  # still pending
    assert services.core.state == "waiting"
    services.core.step()  # approved
    assert services.core.state == "online" and services.core.scopes == SCOPES
    saved = json.loads((tmp_path / "juracore.json").read_text())
    assert portal.TOKEN_RE.match(saved["token"]) and saved["request"] is None
    if os.name == "posix":
        assert stat.S_IMODE((tmp_path / "juracore.json").stat().st_mode) == 0o600
    # The portal is a native program: no request it made carried an Origin.
    assert all("Origin" not in r["headers"] for r in fake.log)
    assert "jct_" not in json.dumps(services.core.public())
    # Only one request was ever made.
    assert len(fake.sent("POST", "/v1/clients/request")) == 1


def test_a_restart_polls_the_same_request_and_reuses_the_token(tmp_path, core):
    fake, port = core
    fake.approve_after = 1
    services_for(tmp_path, port).core.step()
    again = services_for(tmp_path, port)
    assert again.core.pending  # read back from the file
    again.core.step()
    again.core.step()
    assert again.core.state == "online" and len(fake.sent("POST", "/v1/clients/request")) == 1
    third = services_for(tmp_path, port)
    third.core.step()
    assert third.core.state == "online" and len(fake.sent("POST", "/v1/clients/request")) == 1


def test_another_cores_token_is_not_used(tmp_path, core):
    fake, port = core
    online(tmp_path, port)
    other = portal.Core(("127.0.0.1", port + 1), tmp_path / "juracore.json")
    assert other.token is None


def test_a_deny_stops_asking_until_the_viewer_asks_again(tmp_path, core):
    fake, port = core
    fake.decision = "deny"
    services = services_for(tmp_path, port)
    for _ in range(4):
        services.core.step()
    assert services.core.state == "denied" and len(fake.sent("POST", "/v1/clients/request")) == 1
    assert "refused" in portal.core_hint(services.core.public())
    fake.decision = "approve"
    services.core.ask_again()
    services.core.step()
    services.core.step()
    assert services.core.state == "online" and len(fake.sent("POST", "/v1/clients/request")) == 2


def test_an_expired_request_is_asked_again(tmp_path, core):
    fake, port = core
    fake.decision = "expire"
    services = services_for(tmp_path, port)
    services.core.step()
    services.core.step()  # expired
    assert services.core.state == "waiting" and services.core.pending is None
    fake.decision = "approve"
    services.core.step()  # asks anew
    services.core.step()
    assert services.core.state == "online" and len(fake.sent("POST", "/v1/clients/request")) == 2


def test_a_revoked_token_is_dropped_and_access_asked_again(tmp_path, core):
    fake, port = core
    services = online(tmp_path, port)
    fake.revoke()
    with pytest.raises(portal.CoreError) as caught:
        page_sync(services)
    assert caught.value.status == 401
    assert services.core.state == "waiting" and services.core.token is None
    assert json.loads((tmp_path / "juracore.json").read_text())["token"] is None
    status, body = portal.core_failure(caught.value, services.core)
    assert status == 503 and body["access"] == "waiting" and "Waiting for JuraCore access" in body["error"]
    services.core.step()
    services.core.step()
    assert services.core.state == "online" and len(fake.sent("POST", "/v1/clients/request")) == 2


def test_offline_and_another_contract(tmp_path, core):
    fake, port = core
    services = services_for(tmp_path, port)
    services.core.addr = ("127.0.0.1", 9)  # nothing listens there
    services.core.step()
    assert services.core.state == "offline"
    assert "Start JuraCore" in portal.core_hint(services.core.public())
    services.core.addr = ("127.0.0.1", port)
    fake.contract = "2.0"
    services.core.step()
    assert services.core.state == "contract" and not fake.sent("POST", "/v1/clients/request")


def test_the_core_must_be_on_this_computer():
    assert portal.core_address("127.0.0.1:8781") == ("127.0.0.1", 8781)
    assert portal.core_address("[::1]:8780") == ("::1", 8780)
    for bad in ("192.168.1.2:8780", "example.org:8780", "127.0.0.1:x"):
        with pytest.raises(Exception):
            portal.core_address(bad)


# ---------------------------------------------------------------- sessions and cues


def test_sync_opens_a_session_from_the_videos_descriptor_and_names_cues_by_page_id(tmp_path, core):
    fake, port = core
    services = online(tmp_path, port)
    first = page_sync(services)
    opened = fake.sent("POST", "/v1/sessions")[0]["body"]
    # One call: the descriptor (JuraCore resolves it), the playhead as the need, one cue view.
    assert opened == {"source": {"kind": "youtube", "id": VIDEO}, "model": "default", "need": {"around": 2.0},
                      "views": {"subs": {"kind": "cues", "words": True}}}
    assert services.sessions[(VIEWER, VIDEO)].source == fake_core.SOURCE  # the resolved source id
    assert first["cues"]["full"] and [c["id"] for c in first["cues"]["add"]] == [1, 2, 3]
    assert first["cues"]["add"][0]["words"][0]["text"] == "今日は雨が降っています"
    assert "result" not in first["cues"]["add"][0]  # the page never sees JuraCore's ids
    assert first["covered"] == [[0.0, 60.0]] and first["status"] == "ready" and first["transcription"]
    assert first["done"] is True and first["working"] is False
    assert first["title"] == "Fixture video" and first["language"] == "ja"
    sync_body = fake.sent("POST", "/v1/sessions/")[-1]["body"]
    assert sync_body == {"need": {"around": 2.0}, "views": {"subs": None}}
    assert first["cues"]["cursor"] == "c_1"  # JuraCore's view cursor, passed on as it is
    # The page echoes the cursor and its session: only what changed comes back.
    second = page_sync(services, session=first["session"], cursor=first["cues"]["cursor"], paused=True)
    assert not second["cues"]["full"] and second["cues"]["add"] == [] and second["cues"]["remove"] == []
    assert fake.sent("POST", "/v1/sessions/")[-1]["body"] == {"need": {"around": 2.0, "paused": True},
                                                              "views": {"subs": "c_1"}}
    assert len(fake.sent("POST", "/v1/sessions")) == 1  # one session for the page


def test_an_item_whose_content_changed_is_replaced_under_its_page_id(tmp_path, core):
    fake, port = core
    services = online(tmp_path, port)
    first = page_sync(services)
    fake.cues[1] = {**fake.cues[1], "text": "領域まで行こう"}  # the same item id, new content
    after = page_sync(services, session=first["session"], cursor=first["cues"]["cursor"])
    assert after["cues"]["remove"] == [2] and [(c["id"], c["text"]) for c in after["cues"]["add"]] == [(2, "領域まで行こう")]


def test_a_lost_answer_costs_one_full_resend(tmp_path, core):
    fake, port = core
    services = online(tmp_path, port)
    first = page_sync(services)
    page_sync(services, session=first["session"], cursor=first["cues"]["cursor"])  # its answer never arrived
    again = page_sync(services, session=first["session"], cursor=first["cues"]["cursor"])
    assert again["cues"]["full"] and [c["id"] for c in again["cues"]["add"]] == [1, 2, 3]  # same page ids


def test_a_cursor_from_another_session_is_never_sent(tmp_path, core):
    fake, port = core
    services = online(tmp_path, port)
    page_sync(services)
    page_sync(services, session="0000000000000000", cursor="c_1")
    assert fake.sent("POST", "/v1/sessions/")[-1]["body"]["views"] == {"subs": None}
    # Nor a cursor that is no cursor.
    key = services.sessions[(VIEWER, VIDEO)].key
    page_sync(services, session=key, cursor="c 1; drop")
    assert fake.sent("POST", "/v1/sessions/")[-1]["body"]["views"] == {"subs": None}


def test_a_rebuild_removes_the_old_lines_and_adds_the_new(tmp_path, core):
    fake, port = core
    services = online(tmp_path, port)
    first = page_sync(services)
    fake.rebuild()
    after = page_sync(services, session=first["session"], cursor=first["cues"]["cursor"])
    assert sorted(after["cues"]["remove"]) == [1, 2, 3]
    assert [c["id"] for c in after["cues"]["add"]] == [4, 5, 6]  # never reused


def test_a_session_juracore_closed_is_opened_again_and_the_page_starts_over(tmp_path, core):
    fake, port = core
    services = online(tmp_path, port)
    first = page_sync(services)
    fake.sessions.clear()  # idle close, a revoked grant, a restarted JuraCore
    after = page_sync(services, session=first["session"], cursor=first["cues"]["cursor"])
    assert after["session"] != first["session"] and after["cues"]["full"]
    assert len(fake.sent("POST", "/v1/sessions")) == 2


def test_an_errored_session_passes_on_the_retry(tmp_path, core):
    fake, port = core
    services = online(tmp_path, port)
    fake.status, fake.error = "error", {"code": "internal", "message": "Sign in to confirm you're not a bot"}
    fake.done, fake.working = False, True
    answer = page_sync(services)
    assert answer["status"] == "error" and answer["retrying"] is True and answer["retry_in"] == 8.0
    assert answer["error"] == "Sign in to confirm you're not a bot" and answer["working"] is True
    fake.status, fake.error, fake.done, fake.working = "ready", None, True, False
    assert "retrying" not in page_sync(services)


def test_a_state_the_portal_does_not_know_is_passed_on_with_its_facts(tmp_path, core):
    fake, port = core
    services = online(tmp_path, port)
    fake.status, fake.done, fake.working = "queued", False, True  # a newer core's word
    answer = page_sync(services)
    assert (answer["status"], answer["done"], answer["working"]) == ("queued", False, True)


def test_a_missing_capability_is_said_not_waited_for(tmp_path, core):
    fake, port = core
    fake.capabilities = [c for c in fake.capabilities if c != "transcription"]
    services = online(tmp_path, port)
    assert page_sync(services)["transcription"] is False
    assert "no transcription engine" in portal.core_hint(services.core.public())
    fake.capabilities = [c for c in fake.capabilities if c != "sessions"]
    services.core.refresh_info(force=True)
    with pytest.raises(portal.CoreError) as caught:
        page_sync(services)
    status, body = portal.core_failure(caught.value, services.core)
    assert status == 501 and body["missing"] == "sessions"


@pytest.mark.parametrize("names, word", [("source_kinds", "youtube"), ("view_kinds", "cues"), ("needs", "around")])
def test_a_kind_juracore_does_not_list_is_said_not_asked_for(tmp_path, core, names, word):
    fake, port = core
    fake.kinds[names] = [k for k in fake.kinds[names] if k != word]
    services = online(tmp_path, port)
    with pytest.raises(portal.CoreError) as caught:
        page_sync(services)
    status, body = portal.core_failure(caught.value, services.core)
    assert status == 501 and body["missing"] == f"{names}:{word}" and not fake.sent("POST", "/v1/sessions")


def test_the_page_leaving_closes_its_session(tmp_path, core):
    fake, port = core
    services = online(tmp_path, port)
    page_sync(services)
    services.leave(VIEWER, VIDEO)
    assert fake.sessions == {} and fake.sent("DELETE", "/v1/sessions/")


def test_idle_sessions_close(tmp_path, core, monkeypatch):
    fake, port = core
    services = online(tmp_path, port)
    page_sync(services)
    for sess in services.sessions.values():
        sess.used -= portal.SESSION_IDLE_SECONDS + 1
    page_sync(services, viewer="fedcba9876543210")
    assert len(services.sessions) == 1 and len(fake.sessions) == 1


# ---------------------------------------------------------------- the deck


def test_the_deck_comes_with_a_sync_when_asked_and_only_when_it_moved(tmp_path, core):
    fake, port = core
    services = online(tmp_path, port)
    own_template(services)
    plain = page_sync(services)
    assert "deck" not in plain and not fake.sent("GET", "/v1/deck")
    first = page_sync(services, session=plain["session"], cursor=plain["cues"]["cursor"], deck={"since": None})
    assert first["deck"]["notes"] == fake.deck_rows and first["deck"]["token"] == "d.1"
    asked = fake.sent("GET", "/v1/deck")[-1]["query"]
    assert asked == {"name": "Mining", "word": "Word"}  # the template's deck and word field
    services.sessions[(VIEWER, VIDEO)].deck_at -= portal.DECK_ASK_SECONDS
    unchanged = page_sync(services, deck={"since": "d.1"})
    assert "deck" not in unchanged and fake.sent("GET", "/v1/deck")[-1]["query"]["since"] == "d.1"
    # A token the page makes up is never passed on.
    services.sessions[(VIEWER, VIDEO)].deck_at -= portal.DECK_ASK_SECONDS
    page_sync(services, deck={"since": "bad token!"})
    assert "since" not in fake.sent("GET", "/v1/deck")[-1]["query"]


def test_in_deck_reads_the_deck_rows(tmp_path, core):
    fake, port = core
    services = online(tmp_path, port)
    assert services.in_deck("猫") is True and services.in_deck("犬") is False
    fake.capabilities.remove("deck")
    services.core.refresh_info(force=True)
    assert services.in_deck("猫") is None  # unknown: the button says Mine; JuraCore's create decides


# ---------------------------------------------------------------- card templates


def test_the_portals_own_template_is_saved_to_juracore(tmp_path, core):
    fake, port = core
    services = online(tmp_path, port)
    info = own_template(services, tags=["shisu-ko-portal", "phone"], duplicate_scope="collection")
    assert fake.templates["shisu-ko-portal"] == {
        "id": "shisu-ko-portal", "name": "Shisu-ko portal", "deck": "Mining", "note_type": "Lapis",
        "fields": {"word": "Word", "reading": "Reading", "sentence": "Sentence", "sentence_audio": "SentenceAudio",
                   "picture": "Picture", "meaning": "Meaning"},
        "tags": ["shisu-ko-portal", "phone"], "audio": {"format": "mp3", "pad_ms": 0}, "duplicate_scope": "collection"}
    assert info["mining"] == {"template": "shisu-ko-portal", "layout": LAYOUT} and info["decks"] == ["Mining", "日本語"]
    lapis = next(n for n in info["note_types"] if n["name"] == "Lapis")
    assert lapis["guess"]["Sentence"] == portal.SENTENCE_CLOZE and lapis["guess"]["Glossary"] == "{glossary}"
    assert services.info()["card"] == {"template": "shisu-ko-portal", "deck": "Mining", "note_type": "Lapis"}
    # A JuraCore without the deck list leaves the deck to be typed, and is not asked.
    fake.capabilities.remove("anki.decks")
    services.core.refresh_info(force=True)
    asked = len(fake.sent("GET", "/v1/anki/decks"))
    assert services.card_info()["decks"] is None and len(fake.sent("GET", "/v1/anki/decks")) == asked
    fake.capabilities.remove("anki.note_types")
    services.core.refresh_info(force=True)
    assert services.card_info()["note_types"] is None


def test_a_template_anki_cannot_hold_is_refused_by_name(tmp_path, core):
    fake, port = core
    services = online(tmp_path, port)
    with pytest.raises(portal.CoreError) as caught:
        own_template(services, layout={"Satz": portal.SENTENCE_CLOZE})
    status, body = portal.core_failure(caught.value, services.core)
    assert status == 422 and "Satz" in body["error"]
    assert services.mining() == {}
    with pytest.raises(portal.UpstreamError, match="sentence"):
        own_template(services, layout={"Word": "{expression}"})  # no sentence field: refused before JuraCore
    with pytest.raises(portal.UpstreamError, match="duplicate_scope"):
        own_template(services, duplicate_scope="everywhere")
    fake.anki_down = True
    with pytest.raises(portal.CoreError) as caught:
        own_template(services)
    assert portal.core_failure(caught.value, services.core)[1]["anki_down"]
    info = services.card_info()  # the pickers say why they are empty
    assert info["decks"] is None and info["note_types"] is None and "AnkiConnect" in info["error"]


def test_one_of_juracores_templates_is_chosen_as_it_is(tmp_path, core):
    fake, port = core
    services = online(tmp_path, port)
    fake.templates["default"] = {"id": "default", "name": "Sentence card", "deck": "日本語", "note_type": "Lapis",
                                 "fields": {"sentence": "Sentence"}, "tags": [], "audio": {}}
    services.save_card({"template": "default", "default_gloss_dictionary": "Jitendex"})
    assert services.mining() == {"template": "default", "default_gloss_dictionary": "Jitendex"}
    assert not fake.sent("PUT", "/v1/anki/templates/")
    with pytest.raises(portal.UpstreamError, match="no card template"):
        services.save_card({"template": "missing"})


def test_portal_json_fixes_the_template_and_retires_the_old_card_keys(tmp_path, caplog):
    path = tmp_path / "portal.json"
    path.write_text(json.dumps({"template": "default", "deck": "日本語", "fields": {"Word": "{expression}"},
                                "auto_sync": True}), encoding="utf-8")
    with caplog.at_level("WARNING", logger="portal"):
        assert portal.read_mining_file(path) == {"template": "default"}
    warning = [r.getMessage() for r in caplog.records]
    assert len(warning) == 1 and "deck" in warning[0] and "fields" in warning[0] and "template" in warning[0]
    path.write_text('{"tempalte": "x"}', encoding="utf-8")
    with pytest.raises(ValueError):
        portal.read_mining_file(path)
    path.write_text('{"template": "Not An Id"}', encoding="utf-8")
    with pytest.raises(ValueError):
        portal.read_mining_file(path)
    assert portal.read_mining_file(tmp_path / "missing.json") is None


# ---------------------------------------------------------------- mining


def mine_body(sync, **change):
    cue = sync["cues"]["add"][1]
    return {"video_id": VIDEO, "viewer": VIEWER, "session": sync["session"], "cue_id": cue["id"],
            "cue": {"start": cue["start"], "end": cue["end"], "text": cue["text"]}, "span": [0, 2], "term": "領域",
            "reading": "りょういき", "definition": "territory", "job_id": "a1b2c3d4e5f6a1b2c3d4e5f6", **change}


def test_a_mine_is_one_create_operation_on_the_lines_view_item(tmp_path, core):
    fake, port = core
    services = online(tmp_path, port)
    own_template(services)
    sync = page_sync(services)
    status, answer = services.mine(mine_body(sync))
    assert status == 200 and answer["ok"] and answer["word"] == "領域"
    sent = fake.sent("POST", "/v1/actions/anki.mine")[0]["body"]
    sid = services.sessions[(VIEWER, VIDEO)].sid
    # Anchored on the source and the view's definition, the session beside them; no cursor.
    assert sent == {"operation_id": "a1b2c3d4e5f6a1b2c3d4e5f6", "kind": "create",
                    "selection": {"source": fake_core.SOURCE, "session": sid, "view": {"kind": "cues", "words": True},
                                  "item": f"{fake_core.TAG}:2", "range": [3.5, 6.0], "text": "領域まで行きましょう"},
                    "create": {"template": "shisu-ko-portal", "word": "領域", "reading": "りょういき",
                               "meaning": "territory", "highlight": [0, 2]}}
    # The page asks again with the same job (its answer was lost): the same body, no second card.
    status, again = services.mine(mine_body(sync))
    assert status == 200 and again["note"] == answer["note"] and len(fake.notes) == 1
    assert fake.sent("POST", "/v1/actions/anki.mine")[-1]["body"] == sent


def test_a_pending_mine_asks_again_with_the_same_body(tmp_path, core, monkeypatch):
    fake, port = core
    monkeypatch.setattr(portal.time, "sleep", lambda s: None)
    fake.mine_pending = 2
    services = online(tmp_path, port)
    own_template(services)
    status, answer = services.mine(mine_body(page_sync(services)))
    posts = fake.sent("POST", "/v1/actions/anki.mine")
    assert status == 200 and answer["ok"] and len(posts) == 3 and len(fake.notes) == 1
    assert all(p["body"] == posts[0]["body"] for p in posts)


def test_a_mine_after_a_rebuild_is_a_stale_item_and_writes_nothing(tmp_path, core):
    fake, port = core
    services = online(tmp_path, port)
    own_template(services)
    sync = page_sync(services)
    fake.rebuild()  # the page has not synced since: its cue ids are the old ones
    with pytest.raises(portal.CoreError) as caught:
        services.mine(mine_body(sync))
    status, body = portal.core_failure(caught.value, services.core)
    assert status == 409 and body["stale"] and body["code"] == "stale_item" and fake.notes == []
    # Once synced, a line the session no longer holds is stale before JuraCore is asked.
    page_sync(services, session=sync["session"], cursor=sync["cues"]["cursor"])
    asked = len(fake.sent("POST", "/v1/actions/anki.mine"))
    with pytest.raises(portal.CoreError, match="mine it again"):
        services.mine(mine_body(sync, job_id="b" * 24))
    assert len(fake.sent("POST", "/v1/actions/anki.mine")) == asked


def test_a_mine_outcome_reaches_the_page(tmp_path, core):
    fake, port = core
    services = online(tmp_path, port)
    own_template(services)
    sync = page_sync(services)
    status, answer = services.mine(mine_body(sync, term="猫", job_id="c" * 24))
    assert status == 409 and answer["duplicate"]
    status, answer = services.mine(mine_body(sync, term="猫", force=True, job_id="d" * 24))
    assert status == 200 and answer["ok"] and fake.sent("POST", "/v1/actions/anki.mine")[-1]["body"]["create"]["force"] is True
    fake.anki_down = True
    with pytest.raises(portal.CoreError) as caught:
        services.mine(mine_body(sync, job_id="e" * 24))
    assert portal.core_failure(caught.value, services.core) == (
        503, {"ok": False, "error": "Anki is not answering JuraCore: start Anki with AnkiConnect (AnkiConnect did not answer)",
              "code": "anki_unavailable", "anki_down": True})


def test_no_template_no_mine(tmp_path, core):
    fake, port = core
    services = online(tmp_path, port)
    with pytest.raises(portal.UpstreamError) as caught:
        services.mine(mine_body(page_sync(services)))
    assert caught.value.status == 428 and not fake.sent("POST", "/v1/actions/anki.mine")


def test_a_mine_outlives_the_session_it_was_read_in(tmp_path, core):
    fake, port = core
    services = online(tmp_path, port)
    own_template(services)
    sync = page_sync(services)
    fake.sessions.clear()  # JuraCore closed it (idle, a restart of the session table)
    status, answer = services.mine(mine_body(sync))
    assert status == 200 and answer["ok"] and len(fake.notes) == 1


def test_mining_needs_the_anki_mine_action(tmp_path, core):
    fake, port = core
    fake.kinds["actions"] = []
    services = online(tmp_path, port)
    own_template(services)
    with pytest.raises(portal.CoreError) as caught:
        services.mine(mine_body(page_sync(services)))
    assert caught.value.details["capability"] == "actions:anki.mine"
    assert not fake.sent("POST", "/v1/actions/anki.mine")
    assert "cannot create cards" in portal.core_hint(services.core.public())


def test_mining_needs_its_capability(tmp_path, core):
    fake, port = core
    fake.capabilities.remove("mining.create")
    services = online(tmp_path, port)
    own_template(services)
    with pytest.raises(portal.CoreError) as caught:
        services.mine(mine_body(page_sync(services)))
    assert portal.core_failure(caught.value, services.core)[1]["missing"] == "mining.create"
    assert not fake.sent("POST", "/v1/actions/anki.mine")


def test_a_narrowed_grant_is_respected(tmp_path, core):
    fake, port = core
    fake.granted = ["transcribe"]
    services = online(tmp_path, port)
    page_sync(services)
    with pytest.raises(portal.CoreError) as caught:
        services.templates()
    assert caught.value.code == "scope_denied"
    assert services.in_deck("猫") is None and services.deck_for(services.sessions[(VIEWER, VIDEO)], {}) is None


# ---------------------------------------------------------------- through the portal's HTTP


def portal_server(services, monkeypatch):
    monkeypatch.setattr(portal.Handler, "services", services)
    monkeypatch.setattr(portal.Handler, "allowed_hosts", {"127.0.0.1"})
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), portal.Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()

    def post(path, body):
        conn = http.client.HTTPConnection("127.0.0.1", httpd.server_address[1], timeout=10)
        conn.request("POST", path, json.dumps(body), {"Host": "127.0.0.1", "Content-Type": "application/json"})
        res = conn.getresponse()
        answer = (res.status, json.loads(res.read()))
        conn.close()
        return answer

    return httpd, post


def test_the_page_hears_that_the_portal_waits_for_access(tmp_path, core, monkeypatch):
    fake, port = core
    fake.decision = None
    services = services_for(tmp_path, port)
    services.core.step()
    httpd, post = portal_server(services, monkeypatch)
    try:
        status, body = post("/api/sync", {"video_id": VIDEO, "viewer": VIEWER, "t": 0})
        assert status == 503 and body["access"] == "waiting" and "allow" in body["error"]
        health = services.health()["services"]["juracore"]
        assert not health["ok"] and services.core.pending["id"] in health["hint"]
        fake.decision = "approve"
        services.core.step()
        status, body = post("/api/sync", {"video_id": VIDEO, "viewer": VIEWER, "t": 0})
        assert status == 200 and len(body["cues"]["add"]) == 3
        status, body = post("/api/mine", mine_body(body))
        assert status == 428  # no template yet: the page opens the setup
    finally:
        httpd.shutdown()
        httpd.server_close()


def test_health_reports_anki_through_juracore(tmp_path, core):
    fake, port = core
    services = online(tmp_path, port)
    anki = services.health()["services"]["anki"]
    assert anki["ok"] and anki["sync"] == {"state": "idle", "last": None, "error": None}
    fake.anki = {"reachable": False, "version": None, "error": "connection refused", "sync": fake.anki["sync"]}
    assert not services.health()["services"]["anki"]["ok"]


def test_the_portal_talks_to_no_ankiconnect():
    source = (Path(portal.__file__)).read_text(encoding="utf-8")
    static = Path(portal.__file__).parent / "static"
    for text in [source] + [p.read_text(encoding="utf-8") for p in static.iterdir() if p.suffix in (".js", ".html")]:
        for name in ("8765", '"addNote"', "storeMediaFile", "canAddNotes", "modelFieldNames", '"deckNames"',
                     "updateNoteFields", "/api/anki/sync"):
            assert name not in text, name


def test_the_access_loop_rests_between_turns_even_offline(tmp_path, monkeypatch):
    core = portal.Core(("127.0.0.1", 9), tmp_path / "juracore.json")  # nothing listens there
    turns = []
    waits = []

    def step():
        turns.append(1)
        try:
            core.refresh_info()
        except portal.CoreError:
            pass
        if len(turns) > 2:
            raise SystemExit  # ends the loop for the test

    monkeypatch.setattr(core, "step", step)
    real_wait = core.wake.wait
    monkeypatch.setattr(core.wake, "wait", lambda timeout: waits.append((timeout, core.wake.is_set())) or real_wait(0))
    with pytest.raises(SystemExit):
        core.run()
    # Going offline sets the wake, but the turn that saw it still rests its full interval.
    assert waits == [(portal.CORE_POLL_SECONDS, False), (portal.CORE_POLL_SECONDS, False)]


def test_a_slow_answer_is_not_offline(tmp_path):
    def slow(addr, method, path, body, headers, timeout):
        raise portal.UpstreamError("timed out", 503) from TimeoutError()

    core = portal.Core(("127.0.0.1", 9), tmp_path / "juracore.json", transport=slow)
    core.state, core.token, core.proven = "online", "jct_" + "0" * 64, True
    with pytest.raises(portal.CoreError) as caught:
        core.call("POST", "/v1/actions/anki.mine", {})
    assert caught.value.code == "timeout" and core.state == "online"


def test_fields_no_role_fills_are_rendered_through_yomitan_and_sent_with_their_files(tmp_path, core, monkeypatch):
    fake, port = core
    services = online(tmp_path, port)
    rendered = []
    mp3 = base64.b64encode(b"ID3\x04\x00 an mp3").decode()
    png = base64.b64encode(b"\x89PNG\r\n\x1a\n a png").decode()

    def yomitan(action, payload, timeout=20.0):
        if action == "termEntries":
            return {"dictionaryEntries": [{"headwords": [{"term": "領域", "reading": "りょういき"}]}]}
        rendered.append(payload["markers"])
        return {"fields": [{"expression": "領域", "reading": "りょういき",
                            "glossary": '<ol><li>territory</li></ol><img src="dict/pic 1.png">',
                            "pitch-accents": "<span>1</span>", "audio": "[sound:yomitan_audio_領域.mp3]"}],
                "audioMedia": [{"term": "領域", "reading": "りょういき", "ankiFilename": "yomitan_audio_領域.mp3", "content": mp3},
                               {"term": "他", "reading": "た", "ankiFilename": "other.mp3", "content": mp3}],
                "dictionaryMedia": [{"ankiFilename": "dict/pic 1.png", "content": png},
                                    {"ankiFilename": "unused.png", "content": png}]}

    monkeypatch.setattr(portal, "yomitan", yomitan)
    own_template(services, layout={**LAYOUT, "Glossary": "{glossary}", "PitchAccent": "{pitch-accents}",
                                   "Audio": "{audio}"})
    sync = page_sync(services)
    status, answer = services.mine(mine_body(sync, extra_tags=["phone", "Bad Tag", "x" * 40]))
    sent = fake.sent("POST", "/v1/actions/anki.mine")[-1]["body"]["create"]
    assert status == 200 and answer["ok"]
    # The word audio and the image the glossary shows go as bytes, under names JuraCore takes; the
    # fields name them so. A file no field names stays home.
    assert sent["fields"] == {"Glossary": '<ol><li>territory</li></ol><img src="dict_pic_1.png">',
                              "PitchAccent": "<span>1</span>", "Audio": "[sound:yomitan_audio_領域.mp3]"}
    assert sent["media"] == [{"filename": "yomitan_audio_領域.mp3", "data": mp3}, {"filename": "dict_pic_1.png", "data": png}]
    assert rendered == [["audio", "expression", "glossary", "pitch-accents", "reading"]]
    assert sent["highlight"] == [0, 2] and sent["tags"] == ["phone"]
    stored = fake.notes[-1]["stored_fields"]
    assert stored["Audio"] == f"[sound:juracore_{'a1b2c3d4'}_yomitan_audio_領域.mp3]"


def test_media_names_and_limits():
    for name in ("yomitan_audio_領域.mp3", "a-b_c.png"):
        assert portal.media_name(name) == name
    assert portal.media_name("dict/pic 1.png") == "dict_pic_1.png"
    assert portal.media_name(".hidden.mp3") == "y_.hidden.mp3" and portal.media_name("audio.mp3") == "y_audio.mp3"
    assert portal.media_name("a..b.mp3") == "a.b.mp3"
    long = portal.media_name("x" * 150 + ".mp3")
    assert len(long) == 100 and long.endswith(".mp3")
    big = base64.b64encode(b"ID3" + b"\0" * (2 * 1024 * 1024)).decode()
    small = base64.b64encode(b"ID3 small").decode()
    fields = {"A": "[sound:big.mp3]", "B": "[sound:s.mp3]"}
    out, media = portal.media_for(fields, [{"ankiFilename": "big.mp3", "content": big}, {"ankiFilename": "s.mp3", "content": small}])
    assert out == {"A": "", "B": "[sound:s.mp3]"} and [m["filename"] for m in media] == ["s.mp3"]
    svg = base64.b64encode(b"<svg xmlns='http://www.w3.org/2000/svg'></svg>").decode()
    out, media = portal.media_for({"A": '<img src="d.svg">'}, [{"ankiFilename": "d.svg", "content": svg}])
    assert media == [] and out == {"A": '<img src="d.svg">'}  # JuraCore takes no SVG; the reference stays
    nine = [{"ankiFilename": f"f{i}.mp3", "content": small} for i in range(9)]
    out, media = portal.media_for({"A": "".join(f"[sound:f{i}.mp3]" for i in range(9))}, nine)
    assert len(media) == 8 and out["A"] == "".join(f"[sound:f{i}.mp3]" for i in range(8))


def test_the_fake_core_refuses_what_juracore_refuses_in_media(tmp_path, core):
    for bad in ([{"filename": "audio.mp3", "data": base64.b64encode(b"ID3x").decode()}],
                [{"filename": "a.txt", "data": base64.b64encode(b"hello").decode()}],
                [{"filename": "a/b.mp3", "data": base64.b64encode(b"ID3x").decode()}]):
        with pytest.raises(fake_core.BadRequest):
            fake_core.check_media(bad)
    assert fake_core.check_media([{"filename": "領域.ogg", "data": base64.b64encode(b"OggS..").decode()}])[0][0] == "領域.ogg"


def test_a_plain_sentence_field_is_not_bolded_and_a_bad_span_sends_none(tmp_path, core):
    fake, port = core
    services = online(tmp_path, port)
    own_template(services, layout={**LAYOUT, "Sentence": "{portal-sentence}"})
    sync = page_sync(services)
    services.mine(mine_body(sync))
    assert "highlight" not in fake.sent("POST", "/v1/actions/anki.mine")[-1]["body"]["create"]
    own_template(services)
    services.mine(mine_body(sync, span=[5, 99], job_id="f" * 24))
    assert "highlight" not in fake.sent("POST", "/v1/actions/anki.mine")[-1]["body"]["create"]


def test_split_layout_and_utf16_spans():
    roles, extras, bold = portal.split_layout({"Front": "{expression}", "Back": "{glossary}", "Ex": portal.SENTENCE_CLOZE,
                                               "Word2": "{expression}", "Note": "", "Mix": "{expression}【{reading}】"})
    assert roles == {"word": "Front", "sentence": "Ex"} and bold
    assert extras == {"Back": "{glossary}", "Word2": "{expression}", "Mix": "{expression}【{reading}】"}
    text = "先生に𠮟られた"
    assert portal.utf16_span(text, [3, 6]) == [3, 6]
    assert portal.build_cloze(text, [3, 6]) == ("先生に", "𠮟ら", "れた")
    for bad in ([3, 4], [4, 6], [0, 9], [2, 2], ["a", 1], []):
        assert portal.utf16_span(text, bad) is None


def test_guess_fields_for_a_rich_note_type():
    names = ["Expression", "Reading", "Furigana", "Meaning", "Sentence", "Sentence Audio", "Word Audio", "Image",
             "Pitch Accent", "Frequency", "Notes"]
    assert portal.guess_fields(names) == {
        "Expression": "{expression}", "Reading": "{reading}", "Furigana": "{furigana}", "Meaning": "{glossary}",
        "Sentence": portal.SENTENCE_CLOZE, "Sentence Audio": "{portal-sentence-audio}", "Word Audio": "{audio}",
        "Image": "{portal-picture}", "Pitch Accent": "{pitch-accents}", "Frequency": "{frequency-harmonic-rank}",
        "Notes": ""}
    assert portal.guess_fields(["Feld 1", "Feld 2"]) == {"Feld 1": "{expression}", "Feld 2": ""}


# ---------------------------------------------------------------- proving the server, and the socket


def test_the_proof_matches_juracores_vector():
    # trust.md, "Proving the server": juracore_api::proof's own vector.
    token = "jct_00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"
    import hashlib
    assert hashlib.sha256(token.encode()).hexdigest() == "958b79656cc310f4ba081ffad5a39535a6f947987b33a3e2bba78a34622548c8"
    assert portal.proof_mac(token, "g_00112233445566778899aabbccddeeff", "0123456789abcdef0123456789abcdef", 8780) == \
        "826387e3ea47d97838750881cd47fd5bc8d00e1467a7e74ca02e9d19e4bf1054"


def test_the_token_goes_over_tcp_only_after_a_proof_and_again_after_a_failed_connect(tmp_path, core):
    fake, port = core
    services = online(tmp_path, port)
    fake.log.clear()  # the access request's own proof is the next test's
    page_sync(services)
    proofs = fake.sent("GET", "/v1/proof")
    assert len(proofs) == 1 and "Authorization" not in proofs[0]["headers"]
    first_token_use = next(i for i, r in enumerate(fake.log) if "Authorization" in r["headers"]
                           and r["headers"]["Authorization"].startswith("Bearer jct_"))
    assert fake.log.index(proofs[0]) < first_token_use
    nonce = proofs[0]["query"]["nonce"]
    assert len(nonce) == 64 and proofs[0]["query"]["grant"] == services.core.grant
    page_sync(services)
    assert len(fake.sent("GET", "/v1/proof")) == 1  # once per connection to the same daemon
    services.core.went_offline()  # a failed connect: the next token-bearing request proves anew
    services.core.refresh_info(force=True)
    page_sync(services)
    again = fake.sent("GET", "/v1/proof")
    assert len(again) == 2 and again[1]["query"]["nonce"] != nonce


def test_each_poll_of_an_access_request_goes_after_a_proof_for_its_secret(tmp_path, core):
    fake, port = core
    fake.approve_after = 1
    services = services_for(tmp_path, port)
    services.core.step()  # info, the request
    services.core.step()  # proof, poll: pending
    services.core.step()  # proof, poll: approved
    assert services.core.state == "online"
    polls = [i for i, r in enumerate(fake.log) if r["path"].startswith("/v1/clients/request/")]
    proofs = [i for i, r in enumerate(fake.log) if r["path"] == "/v1/proof"]
    assert len(polls) == 2 and len(proofs) == 2 and all(p + 1 == q for p, q in zip(proofs, polls))
    assert all(fake.log[i]["query"]["request"] == fake.log[polls[0]]["path"].rsplit("/", 1)[1] for i in proofs)
    assert all("Authorization" not in fake.log[i]["headers"] for i in proofs)


def test_a_request_juracore_forgot_is_asked_anew_at_the_proof(tmp_path, core):
    fake, port = core
    fake.decision = None
    services = services_for(tmp_path, port)
    services.core.step()
    first = services.core.pending["id"]
    fake.requests.clear()  # a restarted JuraCore
    services.core.step()  # the proof answers 404: forgotten, and no secret was sent
    assert services.core.pending is None and not fake.sent("GET", f"/v1/clients/request/{first}")
    services.core.step()
    assert services.core.pending and services.core.pending["id"] != first


def test_a_squatter_never_gets_the_access_requests_secret(tmp_path, core):
    fake, port = core
    fake.decision = None
    services = services_for(tmp_path, port)
    services.core.step()  # asked the real JuraCore: a request is pending
    secret = services.core.pending["secret"]
    squatter = fake_core.Squatter()
    try:
        services.core.addr = ("127.0.0.1", squatter.port)
        services.core.step()  # info answers, the proof does not hold: no poll
        assert services.core.state == "unverified" and services.core.pending["secret"] == secret
        assert not any(secret in h for h in squatter.seen) and squatter.paths.count("/v1/proof") == 1
        assert not any(p.startswith("/v1/clients/request") for p in squatter.paths)
    finally:
        squatter.server.shutdown()
        squatter.server.server_close()


def test_a_squatter_on_the_port_never_gets_the_token(tmp_path, core, caplog):
    fake, port = core
    services = online(tmp_path, port)
    token = services.core.token
    squatter = fake_core.Squatter()
    try:
        # JuraCore is down and something else took its port: the same token file, that address.
        services.core.addr = ("127.0.0.1", squatter.port)
        services.core.went_offline()
        with caplog.at_level("ERROR", logger="portal"):
            services.core.step()  # info answers, the proof does not hold
        assert services.core.state == "unverified"
        with pytest.raises(portal.CoreError) as caught:
            page_sync(services)
        assert caught.value.code in ("unverified", "unauthorized")
        services.core.step()  # still unverified: it proves again and asks for no new access
        assert services.core.state == "unverified" and services.core.token == token
        assert "/v1/clients/request" not in squatter.paths
        assert not any(token in h or "jct_" in h for h in squatter.seen), squatter.seen
        assert any("could not be verified" in r.getMessage() for r in caplog.records)
        assert "could not be verified" in portal.core_hint(services.core.public())
        assert portal.core_failure(caught.value, services.core)[0] == 503
    finally:
        squatter.server.shutdown()
        squatter.server.server_close()


def test_a_proof_for_another_port_is_refused(tmp_path, core):
    fake, port = core
    services = online(tmp_path, port)
    fake.port = port + 1  # a squatter relaying to a real daemon elsewhere gets that daemon's port
    with pytest.raises(portal.CoreError) as caught:
        page_sync(services)
    assert caught.value.code == "unverified" and not fake.sent("POST", "/v1/sessions")


def test_a_grant_juracore_no_longer_knows_is_dropped_at_the_proof(tmp_path, core):
    fake, port = core
    services = online(tmp_path, port)
    fake.revoke()
    with pytest.raises(portal.CoreError) as caught:
        page_sync(services)
    assert caught.value.status == 401 and services.core.token is None and services.core.state == "waiting"


@pytest.mark.skipif(not hasattr(__import__("socket"), "AF_UNIX"), reason="no Unix sockets here")
def test_the_unix_socket_is_preferred_and_needs_no_proof(tmp_path, core):
    import tempfile
    fake, port = core
    folder = tempfile.mkdtemp(dir="/tmp", prefix="jcsock-")  # a socket path has a length limit
    sock = portal.Path(folder) / "juracore.sock"
    server = fake_core.start_unix(fake, sock)
    try:
        services = services_for(tmp_path, port)
        services.core = portal.Core(("127.0.0.1", port), tmp_path / "juracore.json", socket_path=sock)
        services.core.step()
        services.core.step()
        assert services.core.state == "online"
        page_sync(services)
        assert all(r["unix"] for r in fake.log), [(r["path"], r["unix"]) for r in fake.log]
        assert not fake.sent("GET", "/v1/proof")
        # Gone (JuraCore stopped): TCP again, with the proof.
        server.shutdown()
        server.server_close()
        sock.unlink()
        page_sync(services)
        assert fake.sent("GET", "/v1/proof") and not fake.log[-1]["unix"]
    finally:
        import shutil
        shutil.rmtree(folder, ignore_errors=True)


def test_a_socket_another_user_owns_or_a_plain_file_is_not_used(tmp_path):
    plain = tmp_path / "juracore.sock"
    plain.write_text("")
    assert not portal.Core(("127.0.0.1", 9), tmp_path / "j.json", socket_path=plain).socket_ready()
    assert not portal.Core(("127.0.0.1", 9), tmp_path / "j.json", socket_path=tmp_path / "missing").socket_ready()


def test_juracores_data_folder_is_found_as_the_daemon_finds_it(monkeypatch, tmp_path):
    monkeypatch.setenv("JURACORE_HOME", str(tmp_path / "jc"))
    assert portal.juracore_data_dir() == tmp_path / "jc"
    monkeypatch.delenv("JURACORE_HOME")
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "xdg"))
    if portal.sys.platform.startswith("linux"):
        assert portal.default_core_socket() == tmp_path / "xdg" / "juracore" / "juracore.sock"
