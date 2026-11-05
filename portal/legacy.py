# SPDX-License-Identifier: Apache-2.0
"""Bridge to the Shisu-ko server: delete with server/.

The portal is a JuraCore client. A computer still running the old Shisu-ko server (server/, the
0.27.2 API: /health, /sync, /clip) keeps a working portal through this module until it moves to
JuraCore: while JuraCore does not answer and that server does, Services hands its page requests
here, and this module answers them in the shapes the JuraCore path gives the page, so the page
has one UI. JuraCore wins whenever it answers.

What it does is origin/main's portal (0.27.2), ported: the cues and word timings from /sync
(`words: true`), the deck's rows (`deck`), the retry state, the card's picture from the stream
with PyAV, its sentence audio from /clip, and the card itself written into Anki through
AnkiConnect, as that portal wrote it (add_note_once(): never twice). The card setup is that
portal's `card` in portal-state.json, set up through the page's own-template form.

portal.py loads this file by path and hands it the portal module (`p`), so nothing here imports
portal.py and the bridge is one file plus the hooks marked "bridge" there.
"""

from __future__ import annotations

import base64
import html
import io
import json
import logging
import re
import sys
import threading
import time
import urllib.parse
from concurrent.futures import ThreadPoolExecutor

log = logging.getLogger("portal")

SERVER_URL = ("127.0.0.1", 8790)  # the Shisu-ko server's own default
ANKI_URL = ("127.0.0.1", 8765)  # AnkiConnect, which the old server's portal wrote cards through
ANKICONNECT_DOCS = "https://ankiweb.net/shared/info/2055492159"
HEALTH_SECONDS = 5  # how long one /health answer decides whether the old server is there
CORE_RECHECK_SECONDS = 5  # while the bridge serves, JuraCore is asked again this often
MAX_CLIP_SECONDS = 30.0
STREAM_URL_TTL = 2 * 3600
# What the page's cue cursor holds on this path: the old server's `since`, which counts cues.
CURSOR_RE = re.compile(r"^L(\d{1,7})$")
SESSION_RE = re.compile(r"^[A-Za-z0-9_-]{1,40}$")
MIGRATION_DOC = "https://github.com/Multysquid/shisu-ko/blob/main/docs/juracore.md"
LINUX_HINT = f"This portal runs on the old Shisu-ko server. Shisu-ko now runs on JuraCore: {MIGRATION_DOC}"
OFFLINE_HINT = "Start the Shisu-ko server (server/run.cmd on Windows, server/run.sh elsewhere)."

# The card setup the old portal kept (portal-state.json's `card`, portal.json's keys).
CARD_KEYS = ("deck", "note_model", "tags", "duplicate_scope", "fields", "first_field", "sentence_field",
             "default_gloss_dictionary")
CARD_DEFAULTS = {"tags": ["shisu-ko-portal"], "duplicate_scope": "deck", "default_gloss_dictionary": ""}


def add_arguments(parser) -> None:
    parser.add_argument("--server", default=f"{SERVER_URL[0]}:{SERVER_URL[1]}",
                        help="the old Shisu-ko server (host:port), used while JuraCore does not answer")
    parser.add_argument("--anki", default=f"{ANKI_URL[0]}:{ANKI_URL[1]}",
                        help="AnkiConnect (host:port), for cards mined through the old Shisu-ko server")


def validate_card(data, partial: bool = False) -> dict:
    """A card setup, checked. Unknown keys are refused. `partial` allows missing keys."""
    if not isinstance(data, dict):
        raise ValueError("the card setup must be a JSON object")
    out = {}
    for key, value in data.items():
        if key not in CARD_KEYS:
            raise ValueError(f"unknown key {key!r} (known: {', '.join(CARD_KEYS)})")
        if key == "tags":
            ok = isinstance(value, list) and all(isinstance(t, str) and t and " " not in t for t in value)
        elif key == "fields":
            ok = isinstance(value, dict) and value and all(isinstance(k, str) and isinstance(v, str) for k, v in value.items())
        elif key in ("default_gloss_dictionary", "sentence_field"):
            ok = isinstance(value, str)
        else:
            ok = isinstance(value, str) and value.strip() != ""
        if not ok:
            raise ValueError(f"bad value for {key!r}")
        out[key] = value
    if partial:
        return out
    for key in ("deck", "note_model", "fields"):
        if key not in out:
            raise ValueError(f"{key!r} is missing")
    card = {**CARD_DEFAULTS, **out}
    fields = card["fields"]
    card.setdefault("first_field", next(iter(fields)))
    card.setdefault("sentence_field", next((k for k, v in fields.items() if "cloze-body" in v or "portal-sentence}" in v), ""))
    if card["first_field"] not in fields:
        raise ValueError(f"first_field {card['first_field']!r} is not one of the fields")
    if card["sentence_field"] and card["sentence_field"] not in fields:
        raise ValueError(f"sentence_field {card['sentence_field']!r} is not one of the fields")
    return card


def frame_time(start: float, end: float) -> float:
    """Where in a cue the picture is taken: a little in, so the frame belongs to the line."""
    return start + min(0.75, max(0.0, end - start) / 2)


def search_quote(text: str) -> str:
    """Text for an Anki search term in double quotes: \\ and " escaped, wildcards * and _ literal."""
    return text.replace("\\", "\\\\").replace('"', '\\"').replace("*", "\\*").replace("_", "\\_")


def is_server_health(data) -> bool:
    """Whether a /health answer is the Shisu-ko server's: it says ok and names its version and its
    launcher flag, which nothing else on the port would."""
    return (isinstance(data, dict) and data.get("ok") is True and isinstance(data.get("version"), str)
            and "launcher" in data)


def page_sync(reply: dict, session: str, since: int, language, deck_wanted: bool) -> dict:
    """The old server's /sync answer in the shape the JuraCore path gives the page (portal.py's
    page_sync()): the cues as a diff in page ids (the server's id + 1, so none is 0), its cursor
    the next `since`. The old server never takes a cue back, so `remove` is always empty."""
    status = reply.get("status") if isinstance(reply.get("status"), str) else None
    add = []
    for cue in reply.get("cues") or []:
        if not (isinstance(cue, dict) and isinstance(cue.get("id"), int) and isinstance(cue.get("text"), str)):
            continue
        out = {"id": cue["id"] + 1, "start": cue.get("start"), "end": cue.get("end"), "text": cue["text"]}
        if isinstance(cue.get("words"), list):
            out["words"] = cue["words"]
        add.append(out)
    nxt = reply.get("next") if isinstance(reply.get("next"), int) and reply["next"] >= 0 else since + len(add)
    out = {
        "ok": True,
        "backend": "shisuko",
        "session": session,
        "status": status,
        "done": status == "ready",
        # Only an error the server says it gave up on stops the work.
        "working": status != "error" or reply.get("retrying") is not False,
        "error": reply.get("error") if isinstance(reply.get("error"), str) else None,
        "title": reply.get("title"),
        "duration": reply.get("duration"),
        "live": bool(reply.get("live")),
        "busy": bool(reply.get("busy")),
        "language": language,
        "language_paused": bool(reply.get("language_paused")),
        "heard": reply.get("heard"),
        "covered": reply.get("covered") if isinstance(reply.get("covered"), list) else [],
        "model_loading": reply.get("model_loading") if isinstance(reply.get("model_loading"), str) else None,
        "model_error": reply.get("model_error") if isinstance(reply.get("model_error"), str) else None,
        "transcription": True,
        "cues": {"cursor": f"L{nxt}", "full": since == 0, "remove": [], "add": add},
    }
    if status == "error":
        for key in ("retrying", "retry_in"):
            if key in reply:
                out[key] = reply[key]
    if deck_wanted and isinstance(reply.get("deck"), dict):
        out["deck"] = reply["deck"]
    return out


class Legacy:
    """The old server and AnkiConnect, for one Services."""

    def __init__(self, services, p, server=SERVER_URL, anki=ANKI_URL):
        self.services, self.p = services, p
        self.server, self.anki_url = tuple(server), tuple(anki)
        self.lock = threading.Lock()
        self.health_at = -1e18
        self.health_data = None
        self.core_at = -1e18
        self.streams: dict[str, tuple[str, float]] = {}
        self.stream_locks: dict[str, threading.Lock] = {}
        self.pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="legacy-mine")
        self.jobs: dict[str, tuple[float, tuple]] = {}
        self.job_locks: dict[str, threading.Lock] = {}

    # ---- which backend

    def server_health(self, fresh: bool = False):
        """The old server's /health, or None when nothing (or something else) answers."""
        with self.lock:
            if not fresh and time.monotonic() - self.health_at < HEALTH_SECONDS:
                return self.health_data
        try:
            status, raw = self.p.request(self.server, "GET", "/health", timeout=3)
            data = json.loads(raw) if status == 200 and raw else None
        except (self.p.UpstreamError, ValueError):
            data = None
        data = data if is_server_health(data) else None
        with self.lock:
            self.health_data, self.health_at = data, time.monotonic()
        return data

    def active(self) -> bool:
        """The bridge serves while JuraCore does not answer and the old server does. JuraCore is
        asked again every few seconds meanwhile, so it takes over soon after it starts."""
        core = self.services.core
        if core.state != "offline":
            return False
        if self.server_health() is None:
            return False
        now = time.monotonic()
        if now - self.core_at >= CORE_RECHECK_SECONDS:
            self.core_at = now
            try:
                core.refresh_info(force=True)
            except self.p.CoreError:
                pass
            if core.state != "offline":
                return False
        return True

    # ---- AnkiConnect, as the old portal called it

    def anki(self, action: str, timeout: float = 15.0, **params):
        # AnkiConnect wants no Content-Type header, so the request is built without one.
        try:
            status, data = self.p.request(self.anki_url, "POST", "/",
                                          json.dumps({"action": action, "version": 6, "params": params}).encode(), {}, timeout)
        except self.p.UpstreamError as exc:
            raise self.p.UpstreamError(f"AnkiConnect is not answering at {self.anki_url[0]}:{self.anki_url[1]} ({exc})", 503) from exc
        if status != 200:
            raise self.p.UpstreamError(f"AnkiConnect answered {status}")
        reply = json.loads(data)
        if reply.get("error"):
            # Anki answered and refused: a verdict on the request, never worth repeating, so a 4xx.
            error = str(reply["error"])
            raise self.p.UpstreamError(f"Anki: {error}", 409 if "duplicate" in error.lower() else 422)
        return reply.get("result")

    def anki_retry(self, action: str, **params):
        """An AnkiConnect call that is safe to repeat (reads, storeMediaFile), retried on timeouts."""
        return self.p.retry(lambda: self.anki(action, **params))

    def find_same_note(self, note: dict, first_field: str, sentence_field: str, call=None):
        """The id of a note already holding this note's first field and sentence in its deck, or None."""
        call = call or self.anki
        fields = note["fields"]
        query = f'"deck:{search_quote(note["deckName"])}" "{search_quote(first_field)}:{search_quote(fields[first_field])}"'
        ids = call("findNotes", query=query) or []
        for info in (call("notesInfo", notes=ids[-50:]) if ids else []):
            have = {k: v.get("value") for k, v in (info.get("fields") or {}).items()}
            if have.get(first_field) == fields[first_field] and (not sentence_field or have.get(sentence_field) == fields.get(sentence_field)):
                return info.get("noteId")
        return None

    def add_note_once(self, note: dict, first_field: str, sentence_field: str, call=None, tries: int = 3,
                      sleep=time.sleep, rand=None):
        """addNote that never adds the same note twice: before every retry, Anki is asked whether
        a note with this exact first field and sentence now exists (a lost answer to an add that
        went through); if so its id is the answer and nothing is added."""
        call = call or self.anki
        rand = rand or self.p.random.random
        for attempt in range(tries + 1):
            try:
                if attempt:
                    existing = self.find_same_note(note, first_field, sentence_field, call)
                    if existing:
                        log.info("addNote had gone through before the failure: note %s", existing)
                        return existing
                return call("addNote", note=note)
            except Exception as exc:
                if attempt >= tries or not self.p.is_transient(exc):
                    raise
                delay = self.p.backoff_delay(attempt, 1.0, 2.0, 8.0, rand)
                log.info("addNote: retrying in %.1f s after: %s", delay, exc)
                sleep(delay)
        raise AssertionError("unreachable")

    # ---- the cues

    def sync(self, body: dict) -> dict:
        p = self.p
        video_id = body.get("video_id")
        if not p.valid_video_id(video_id):
            raise p.UpstreamError("bad video id", 400)
        t = max(0.0, float(body.get("t") or 0))
        cursor = body.get("cursor")
        match = CURSOR_RE.match(cursor) if isinstance(cursor, str) else None
        since = int(match.group(1)) if match else 0
        health = self.server_health() or {}
        payload = {
            "video_id": video_id,
            "url": f"https://www.youtube.com/watch?v={video_id}",
            "t": t,
            "since": since,
            "paused": bool(body.get("paused")),
            # The model the server holds now: this client never asks for a switch.
            "model": health.get("model"),
            "words": True,
        }
        deck = body.get("deck")
        if isinstance(deck, dict):
            # The word colours: the card setup's deck (none: the deck the server saw a card mined
            # into), the note's first field as the word, as the extension reads it by default.
            token = deck.get("since")
            payload["deck"] = {"name": str((self.card() or {}).get("deck") or ""),
                               "since": token if isinstance(token, str) and p.DECK_TOKEN_RE.fullmatch(token) else None}
        reply = self.post_sync(payload)
        session = f"L{reply.get('session')}" if SESSION_RE.match(str(reply.get("session"))) else "L"
        if since and body.get("session") != session:
            # The cursor counted another session's cues (a restart, a model switch): from the start.
            payload["since"] = since = 0
            reply = self.post_sync(payload)
            session = f"L{reply.get('session')}" if SESSION_RE.match(str(reply.get("session"))) else "L"
        return page_sync(reply, session, since, health.get("language"), isinstance(deck, dict))

    def post_sync(self, payload: dict) -> dict:
        try:
            status, data = self.p.request(self.server, "POST", "/sync", json.dumps(payload).encode(),
                                          {"Content-Type": "application/json"}, timeout=10)
        except self.p.UpstreamError as exc:
            raise self.p.UpstreamError(f"the Shisu-ko server is not answering ({exc})", 503) from exc
        reply = json.loads(data) if data else {}
        if status != 200:
            raise self.p.UpstreamError(reply.get("error") or f"Shisu-ko answered {status}", 502)
        return reply

    def clip(self, video_id: str, start: float, end: float, wait: float = 0.0) -> bytes:
        """Sentence audio as MP3; waits up to `wait` seconds while the server still fetches audio."""
        query = urllib.parse.urlencode({"video_id": video_id, "start": f"{start:.3f}", "end": f"{end:.3f}", "format": "mp3"})
        deadline = time.time() + wait
        while True:
            status, data = self.p.request(self.server, "GET", "/clip?" + query, timeout=60)
            if status == 200:
                return data
            if status != 503 or time.time() >= deadline:
                detail = ""
                try:
                    detail = json.loads(data).get("error") or ""
                except ValueError:
                    pass
                raise self.p.UpstreamError(f"sentence audio not available ({status}{': ' + detail if detail else ''})",
                                           503 if status == 503 else 502)
            time.sleep(2)

    # ---- the picture

    def stream_url(self, video_id: str, fresh: bool = False) -> str:
        with self.lock:
            lock = self.stream_locks.setdefault(video_id, threading.Lock())
        with lock:
            with self.lock:
                cached = self.streams.get(video_id)
            if cached and not fresh and time.time() - cached[1] < STREAM_URL_TTL:
                return cached[0]
            yt_dlp = self.p.import_ytdlp()
            opts = self.p.ydl_options("bestvideo[height<=720][vcodec^=avc1]/bestvideo[height<=720]/best[height<=720]/best")
            with yt_dlp.YoutubeDL(opts) as ydl:
                info = ydl.extract_info(f"https://www.youtube.com/watch?v={video_id}", download=False)
            url = info.get("url") or next((f.get("url") for f in info.get("requested_formats") or [] if f.get("vcodec") != "none"), None)
            if not url:
                raise self.p.UpstreamError("no video stream found", 502)
            with self.lock:
                self.streams[video_id] = (url, time.time())
            return url

    def hls_frame(self, video_id: str, t: float) -> bytes:
        """A JPEG of time t from the highest variant, cut from the very segment the player shows."""
        hls = self.services.hls
        with hls.lock:
            video = hls.videos.get(video_id)
        if video is None or video.master is None:
            raise self.p.UpstreamError("stream not resolved", 404)
        key = max(video.heights, key=video.heights.get)
        durations = hls.media_playlist(video, key)[2]
        index, offset = self.p.segment_at(durations, t)
        return frame_jpeg(hls.segment(video, key, index), offset, relative=True, error=self.p.UpstreamError)

    def frame(self, video_id: str, t: float) -> bytes:
        # The segment the phone played, when the video streams through this PC: fast, and the
        # very frame on screen. Else a frame from a DASH stream URL.
        try:
            return self.hls_frame(video_id, t)
        except Exception as exc:  # noqa: BLE001 - any failure falls back to the DASH path
            log.info("[%s] HLS frame unavailable (%s); using a DASH stream", video_id, exc)
        last_error = None
        for attempt in range(2):
            url = self.stream_url(video_id, fresh=attempt > 0)
            try:
                return frame_jpeg(url, t, relative=False, error=self.p.UpstreamError)
            except self.p.UpstreamError as exc:
                last_error = exc
        raise last_error

    # ---- the card

    def card(self):
        """The card setup in force: the page's saved one with portal.json's card keys on top; None
        until there is a deck, a note type and fields (the page then asks for them)."""
        saved = self.services.state.load().get("card") if hasattr(self.services.state, "load") else None
        merged = {**(saved if isinstance(saved, dict) else {}), **self.card_file()}
        if not merged:
            return None
        try:
            return validate_card(merged)
        except ValueError as exc:
            log.warning("the card setup is incomplete (%s): the page will ask for it", exc)
            return None

    def card_file(self) -> dict:
        """portal.json's card keys (the old portal's override), or nothing."""
        path = getattr(self.services.args, "config", None)
        try:
            data = json.loads(path.read_text(encoding="utf-8")) if path else None
        except (OSError, ValueError):
            return {}
        if not isinstance(data, dict):
            return {}
        try:
            return validate_card({k: v for k, v in data.items() if k in CARD_KEYS}, partial=True)
        except ValueError as exc:
            log.warning("%s: %s; ignored", path, exc)
            return {}

    def template_of(self, card) -> dict | None:
        """The card setup as the page's own template (portal.py's card_info() shape)."""
        if not card:
            return None
        return {"id": self.p.PORTAL_TEMPLATE, "name": "Shisu-ko portal", "deck": card["deck"],
                "note_type": card["note_model"], "tags": list(card["tags"]),
                "duplicate_scope": card["duplicate_scope"], "fields": self.p.split_layout(card["fields"])[0]}

    def card_info(self) -> dict:
        """Settings > Anki in the JuraCore path's shape: the card setup as the portal's own
        template, and Anki's decks and note types straight from AnkiConnect."""
        p = self.p
        card = self.card()
        template = self.template_of(card)
        mining = {**self.services.mining(), "template": p.PORTAL_TEMPLATE if card else None}
        if card:
            mining["layout"] = dict(card["fields"])
        out = {"ok": True, "mining": mining, "saved": self.services.state.mining(),
               "overrides": sorted(k for k in self.card_file() if k in ("deck", "note_model", "fields")),
               "override_file": str(self.services.args.config), "own": p.PORTAL_TEMPLATE,
               "tags": p.TEMPLATE_TAGS, "scopes": list(p.DUPLICATE_SCOPES), "sources": p.PORTAL_SOURCES,
               "markers": p.YOMITAN_MARKERS, "templates": [template] if template else [], "decks": None,
               "note_types": None, "error": None, "backend": "shisuko"}
        # The page names the override keys by its own words.
        out["overrides"] = ["layout" if k == "fields" else k for k in out["overrides"]]
        try:
            out["decks"] = sorted(self.anki("deckNames", timeout=8))
            out["note_types"] = [{"name": name, "fields": fields, "guess": p.guess_fields(fields)}
                                 for name in sorted(self.anki("modelNames", timeout=8))
                                 for fields in [self.anki("modelFieldNames", timeout=8, modelName=name) or []]]
        except p.UpstreamError as exc:
            out["error"] = f"Anki is not answering: start Anki with AnkiConnect ({exc})"
        return out

    def save_card(self, body: dict) -> dict:
        """The page's own-template form, kept as the old portal's card setup. The note type's own
        field order decides the first field."""
        p = self.p
        if body.get("template") != p.PORTAL_TEMPLATE:
            raise p.UpstreamError("The Shisu-ko server has no card templates: set the card up here", 400)
        layout = body.get("layout")
        wanted = {"deck": body.get("deck"), "note_model": body.get("note_type"), "fields": layout}
        if "tags" in body:
            wanted["tags"] = body["tags"]
        if body.get("duplicate_scope") in p.DUPLICATE_SCOPES:
            wanted["duplicate_scope"] = body["duplicate_scope"]
        try:
            card = validate_card(wanted)
        except ValueError as exc:
            raise p.UpstreamError(str(exc), 400) from None
        names = self.anki("modelFieldNames", timeout=8, modelName=card["note_model"])
        unknown = [f for f in card["fields"] if f not in names]
        if unknown:
            raise p.UpstreamError(f"{card['note_model']} has no field {unknown[0]!r}", 400)
        card["fields"] = {name: card["fields"].get(name, "") for name in names}
        card["first_field"] = names[0]
        card = validate_card({k: v for k, v in card.items() if k != "sentence_field"})
        state = self.services.state
        with state.lock:
            state.load()["card"] = card
            state.save()
        log.info("card set up: deck %s, note type %s", card["deck"], card["note_model"])
        return self.card_info()

    def in_deck(self, term: str):
        """Whether a note with this headword already exists (Anki's own duplicate rule); None
        without a card setup."""
        card = self.card()
        if card is None:
            return None
        probe = {"deckName": card["deck"], "modelName": card["note_model"], "fields": {card["first_field"]: term},
                 "options": {"allowDuplicate": False, "duplicateScope": card["duplicate_scope"]}}
        verdict = (self.anki("canAddNotesWithErrorDetail", timeout=5, notes=[probe]) or [{}])[0]
        return not verdict.get("canAdd") and "duplicate" in str(verdict.get("error", "")).lower()

    # ---- mining

    def mine(self, body: dict) -> tuple[int, dict]:
        """One mine per job id: a client retrying a job (its answer lost on the way) gets the first
        result back, and a retry arriving while the first attempt runs waits for it."""
        job = body.get("job_id")
        if not (isinstance(job, str) and self.p.JOB_ID_RE.match(job)):
            raise self.p.UpstreamError("job_id please", 400)
        with self.lock:
            lock = self.job_locks.setdefault(job, threading.Lock())
            for old in [k for k, (at, _) in self.jobs.items() if time.time() - at > 3600]:
                self.jobs.pop(old, None)
                self.job_locks.pop(old, None)
        with lock:
            with self.lock:
                done = self.jobs.get(job)
            if done:
                log.info("job %s already done: note %s", job, done[1][1].get("note"))
                return done[1]
            try:
                result = self.mine_once(body)
            except self.p.UpstreamError as exc:
                # The page's words: Anki away is said as such, a refusal with Anki's reason.
                if exc.status == 503 and "AnkiConnect" in str(exc):
                    return 503, {"ok": False, "anki_down": True, "error": str(exc)}
                if exc.status in (409, 422):
                    return 422, {"ok": False, "final": True, "error": str(exc)}
                raise
            if result[0] == 200:
                with self.lock:
                    self.jobs[job] = (time.time(), result)
            return result

    def mine_once(self, body: dict) -> tuple[int, dict]:
        p = self.p
        video_id = body.get("video_id")
        if not p.valid_video_id(video_id):
            raise p.UpstreamError("bad video id", 400)
        cue = body.get("cue") or {}
        text = cue.get("text")
        try:
            start, end = float(cue.get("start")), float(cue.get("end"))
        except (TypeError, ValueError):
            raise p.UpstreamError("cue needs start and end", 400) from None
        if not (isinstance(text, str) and text) or not (0 <= start < end) or end - start > MAX_CLIP_SECONDS:
            raise p.UpstreamError("cue timing out of range", 400)
        span = p.utf16_span(text, body.get("span") or [])
        if span is None:
            raise p.UpstreamError("bad span", 400)
        prefix, cloze, suffix = p.build_cloze(text, span)
        term = body.get("term")
        reading = body.get("reading") or ""
        if not isinstance(term, str) or not term or len(term) > 40:
            raise p.UpstreamError("no word", 400)
        definition = str(body.get("definition") or "")[:500]
        card = self.card()
        if card is None:
            raise p.UpstreamError("Set up your Anki card first: Settings > Anki", 428)
        tags = list(card["tags"])
        for tag in body.get("extra_tags") or []:
            if isinstance(tag, str) and p.EXTRA_TAG_RE.match(tag) and tag not in tags and len(tags) < len(card["tags"]) + 3:
                tags.append(tag)

        if not body.get("force") and p.retry(lambda: self.in_deck(term)):
            return 409, {"ok": False, "duplicate": True, "error": f"{term} is already in {card['deck']}"}

        # The picture and the sentence audio come from the cue's own timestamps, fetched while
        # Yomitan renders the fields; only when a field uses them.
        wanted = p.template_markers(card["fields"])
        frame_job = self.pool.submit(self.frame, video_id, frame_time(start, end)) if "portal-picture" in wanted else None
        clip_job = self.pool.submit(self.clip, video_id, start, end, 45.0) if "portal-sentence-audio" in wanted else None
        markers = (wanted - p.PORTAL_MARKERS)
        found = p.retry(lambda: self.services.anki_fields(term, reading, markers))
        values = dict(found["fields"])
        warnings = []
        values.update({"popup-selection-text": html.escape(definition, quote=False),
                       "cloze-prefix": prefix, "cloze-body": cloze, "cloze-suffix": suffix,
                       "portal-sentence": html.escape(text, quote=False)})
        base = f"shisuko_{video_id}_{round(start * 1000)}"
        if frame_job:
            try:
                name = self.anki_retry("storeMediaFile", filename=f"{base}.jpg", data=base64.b64encode(frame_job.result()).decode())
                values["portal-picture"] = f'<img src="{html.escape(name or base + ".jpg")}">'
            except Exception as exc:  # noqa: BLE001 - a missing picture must not cost the card
                warnings.append(f"no picture: {exc}")
        if clip_job:
            try:
                name = self.anki_retry("storeMediaFile", filename=f"{base}.mp3", data=base64.b64encode(clip_job.result()).decode())
                values["portal-sentence-audio"] = f"[sound:{name or base + '.mp3'}]"
            except Exception as exc:  # noqa: BLE001
                warnings.append(f"no sentence audio: {exc}")
        for media in found["audio"]:
            if media.get("ankiFilename") and media.get("content"):
                self.anki_retry("storeMediaFile", filename=media["ankiFilename"], data=media["content"])
        if "audio" in wanted and not values.get("audio"):
            warnings.append("no word audio")
        fields = {name: p.render_template(template, values) for name, template in card["fields"].items()}
        if not fields.get(card["first_field"]):
            fields[card["first_field"]] = html.escape(term, quote=False)  # Anki refuses a note whose first field is empty
        for media in found["dictionaryMedia"]:
            filename = media.get("ankiFilename")
            if filename and media.get("content") and any(filename in v for v in fields.values()):
                self.anki_retry("storeMediaFile", filename=filename, data=media["content"])
        note = {"deckName": card["deck"], "modelName": card["note_model"], "fields": fields, "tags": tags,
                "options": {"allowDuplicate": bool(body.get("force")), "duplicateScope": card["duplicate_scope"]}}
        note_id = self.add_note_once(note, card["first_field"], card["sentence_field"])
        log.info("mined %s (note %s)%s", term, note_id, f" warnings: {warnings}" if warnings else "")
        return 200, {"ok": True, "note": note_id, "word": term, "fields": [], "media": [], "warnings": warnings}

    # ---- what the page shows about the computer

    def health(self) -> dict:
        """Every service this path needs, in the JuraCore path's shape (portal.py's health())."""
        import importlib.util

        p = self.p
        services = {}
        data = self.server_health(fresh=True)
        services["shisuko"] = ({"ok": True, "version": data.get("version"), "anki_sync": data.get("anki_sync")}
                               if data else {"ok": False, "hint": OFFLINE_HINT})
        # The move to JuraCore, told on Linux, where JuraCore runs today.
        services["juracore"] = {"ok": False, "state": "legacy", "hint": LINUX_HINT if sys.platform.startswith("linux") else None}
        try:
            services["yomitan"] = {"ok": True, "version": p.yomitan("yomitanVersion", {}, timeout=3).get("version")}
        except Exception as exc:  # noqa: BLE001 - health reports, it does not fail
            services["yomitan"] = {"ok": False, "error": str(exc),
                                   "hint": f"Open the browser that has Yomitan, and install the Yomitan API: {p.YOMITAN_API_DOCS}"}
        try:
            services["anki"] = {"ok": True, "version": self.anki("version", timeout=3),
                                "sync": (data or {}).get("anki_sync")}
        except Exception as exc:  # noqa: BLE001
            services["anki"] = {"ok": False, "error": str(exc), "sync": (data or {}).get("anki_sync"),
                                "hint": f"Start Anki, with the AnkiConnect add-on installed: {ANKICONNECT_DOCS}"}
        for module, name, hint in (
                ("yt_dlp", "ytdlp", "yt-dlp is missing: videos play in YouTube's own player. Run the portal with the "
                                    "Shisu-ko server's Python (~/.shisu-ko/venv)."),
                ("av", "pyav", "PyAV is missing: cards get no picture. Run the portal with the Shisu-ko server's Python.")):
            services[name] = {"ok": importlib.util.find_spec(module) is not None}
            if not services[name]["ok"]:
                services[name]["hint"] = hint
        return {"ok": True, "backend": "shisuko", "services": services, "card": self.card() is not None,
                "media_bytes_in": self.services.hls.bytes_in, "media_bytes_out": self.services.hls.bytes_out}

    def info(self) -> dict:
        card = self.card()
        health = self.server_health() or {}
        return {"ok": True, "backend": "shisuko", "mode": self.services.args.mode, "language": health.get("language"),
                "card": ({"template": self.p.PORTAL_TEMPLATE, "deck": card["deck"], "note_type": card["note_model"]}
                         if card else None),
                "watch_history": self.services.watch.mode, "core": self.services.core.public()}


# ---------------------------------------------------------------- the picture, with PyAV


def encode_jpeg(frame, error) -> bytes:
    """One decoded video frame as a JPEG, with PyAV's own MJPEG encoder (no Pillow, no ffmpeg)."""
    import av

    codec = av.CodecContext.create("mjpeg", "w")
    codec.width, codec.height = frame.width, frame.height
    codec.pix_fmt = "yuvj420p"
    codec.time_base = frame.time_base or 1
    codec.options = {"qscale": "3"}
    image = frame.reformat(format="yuvj420p")
    data = b"".join(bytes(p) for p in codec.encode(image)) + b"".join(bytes(p) for p in codec.encode(None))
    if not data.startswith(b"\xff\xd8"):
        raise error("the frame did not encode as a JPEG", 502)
    return data


def frame_jpeg(source, t: float, relative: bool, error=RuntimeError) -> bytes:
    """A JPEG of the first frame at time t of `source` (the bytes of a segment, or a URL).

    `relative`: t counts from the source's first frame (an HLS segment, whose timestamps continue
    the whole stream's); else t is the stream's own time, reached with a seek (a whole video).
    """
    try:
        import av
    except ImportError:
        raise error("PyAV is not installed in this Python, so no picture", 503) from None
    try:
        container = av.open(io.BytesIO(source) if isinstance(source, bytes) else source, timeout=30)
    except av.error.FFmpegError as exc:
        raise error(f"the video could not be opened ({exc})", 502) from None
    with container:
        stream = container.streams.video[0]
        base = stream.time_base
        if not relative and t > 1:
            container.seek(int(t / base), stream=stream)
        first = last = None
        for frame in container.decode(stream):
            if frame.pts is None:
                continue
            at = float(frame.pts * base)
            first = at if first is None else first
            last = frame
            if at >= (first + t if relative else t) - 0.001:
                return encode_jpeg(frame, error)
        if last is not None:
            return encode_jpeg(last, error)
    raise error("no video frame at that time", 502)
