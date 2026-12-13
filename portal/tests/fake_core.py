# SPDX-License-Identifier: Apache-2.0
"""A fake JuraCore speaking the part of API v1 the portal uses (api/openapi.yaml in the JuraCore
repository), for the portal's tests and its browser check.

It is strict where the real daemon is: the Host must be loopback, a POST must be JSON, a request
body with a key the contract does not name is 400 `bad_request` (JuraCore refuses unknown fields),
and every answer is the contract's shape. It records each request, so a test can ask what the
portal sent, and that it never sent an Origin.

Run alone for the browser check: `python fake_core.py --port 8781 [--yomitan-port 19634]`
(approves the access request at the first poll, serves a few cues, mines into nowhere).
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import json
import re
import secrets
import socketserver
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SCOPES = {"transcribe", "media", "anki.read", "anki.write", "models", "settings"}
ALL_CAPABILITIES = ["clients", "sessions", "transcription", "deck", "anki.status", "anki.decks",
                    "anki.note_types", "anki.templates", "mining.create", "mining.attach", "media.clip", "media.frame"]
# /v1/info's open sets, as this build of JuraCore lists them.
KINDS = {"source_kinds": ["youtube", "file", "upload"], "view_kinds": ["cues", "words"],
         "needs": ["around", "spans", "all"], "actions": ["anki.mine"]}
SOURCE = "src_5f1c09a2b7d34e6f8a90b1c2d3e4f5a6"  # every video's source here: the fake hashes nothing
TAG = "0123456789abcdef"
RESULT = f"{SOURCE}.{TAG}"
VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{6,20}$")
VIEW_NAME_RE = re.compile(r"^[A-Za-z0-9_-]{1,32}$")

# The keys each request body may hold (the contract's additionalProperties: false).
BODY_KEYS = {
    "access": {"name", "description", "scopes", "addon_id"},
    "session": {"source", "language", "model", "track", "need", "priority", "views"},
    "youtube": {"kind", "id", "url"},
    "need.around": {"around", "paused"},
    "sync": {"need", "priority", "views"},
    "view.cues": {"kind", "words"},
    "view.words": {"kind"},
    "mine": {"operation_id", "kind", "selection", "create", "attach", "picture", "audio"},
    "selection": {"source", "session", "view", "item", "range", "text"},
    "create": {"template", "word", "reading", "meaning", "force", "fields", "highlight", "tags", "media"},
    "media": {"filename", "data"},
    "template": {"id", "name", "deck", "note_type", "fields", "tags", "audio", "duplicate_scope"},
    "template.fields": {"word", "reading", "sentence", "sentence_audio", "picture", "meaning", "source"},
    "template.audio": {"format", "pad_ms"},
}


class BadRequest(Exception):
    pass


# The first bytes JuraCore takes a client's file by (mining.md: audio or an image, never the name).
MAGIC = (b"ID3", b"\xff\xfb", b"\xff\xf3", b"\xff\xf2", b"OggS", b"\xff\xd8\xff", b"\x89PNG", b"GIF8")


def sniffed(data: bytes) -> bool:
    return (data.startswith(MAGIC) or (data[:4] == b"RIFF" and data[8:12] in (b"WAVE", b"WEBP"))
            or data[4:8] == b"ftyp")


def media_name_ok(name) -> bool:
    return (isinstance(name, str) and 1 <= len(name) <= 100 and not name.startswith(".") and ".." not in name
            and all(c.isalnum() or c in "._-" for c in name) and not name.startswith(("audio.", "picture.")))


def check_media(files) -> list:
    """create.media as mining.md checks it, whole, before any write: [(filename, bytes)]."""
    if not isinstance(files, list) or len(files) > 8:
        raise BadRequest("media: at most 8 files")
    out, total, names = [], 0, set()
    for item in files:
        check_keys("media", item)
        name = item["filename"]
        if not media_name_ok(name) or name in names:
            raise BadRequest(f"media file name {name!r}")
        try:
            data = base64.b64decode(item["data"], validate=True)
        except ValueError:
            raise BadRequest(f"media {name}: not base64") from None
        total += len(data)
        if len(data) > 2 * 1024 * 1024 or total > 8 * 1024 * 1024:
            raise BadRequest(f"media {name}: too large")
        if not sniffed(data):
            raise BadRequest(f"media {name}: neither audio nor an image")
        names.add(name)
        out.append((name, data))
    return out


def check_keys(kind: str, body) -> None:
    if not isinstance(body, dict):
        raise BadRequest(f"{kind}: an object please")
    extra = set(body) - BODY_KEYS[kind]
    if extra:
        raise BadRequest(f"unknown field {sorted(extra)[0]!r} in {kind}")


def cue(cid: int, start: float, end: float, text: str, result: str = RESULT) -> dict:
    """A cue item: its id is the result's tag and the cue id there (CueItem)."""
    return {"id": f"{result.rsplit('.', 1)[1]}:{cid}", "start": start, "end": end, "text": text, "result": result,
            "words": [{"start": start, "end": end, "text": text}]}


def check_need(need) -> dict:
    """Need: the fake serves `around` only, as the portal states it."""
    if not isinstance(need, dict) or "around" not in need:
        raise BadRequest("need: around please")
    check_keys("need.around", need)
    if not isinstance(need["around"], (int, float)) or isinstance(need["around"], bool) or need["around"] < 0:
        raise BadRequest("need.around")
    if "paused" in need and not isinstance(need["paused"], bool):
        raise BadRequest("need.paused")
    return need


def check_view(spec) -> dict:
    """ViewSpec: a kind this build has, and only that kind's parameters."""
    if not isinstance(spec, dict) or spec.get("kind") not in ("cues", "words"):
        raise BadRequest("view kind: cues or words")
    check_keys(f"view.{spec['kind']}", spec)
    if "words" in spec and not isinstance(spec["words"], bool):
        raise BadRequest("view words: a boolean")
    return spec


class FakeCore:
    """The daemon's state. Every knob is a plain attribute a test may set."""

    def __init__(self):
        self.lock = threading.Lock()
        self.capabilities = list(ALL_CAPABILITIES)
        self.contract = "1.0"
        self.decision = "approve"  # what the request turns into: approve, deny, expire, or None (stays pending)
        self.approve_after = 0  # polls answered pending before the decision
        self.granted = None  # scopes the approver allows; None: what was asked
        self.requests: dict[str, dict] = {}
        self.tokens: dict[str, list[str]] = {}  # token -> scopes
        self.grants: dict[str, str] = {}  # grant id -> token, for GET /v1/proof
        self.port = 0  # the TCP port it serves, which a proof names
        self.sessions: dict[str, dict] = {}
        self.results = {RESULT: {"model": "large-v3", "weights": "e1c5e4b", "revision": 1, "language": "ja"}}
        self.cues = [cue(1, 1.0, 3.0, "今日は雨が降っています"), cue(2, 3.5, 6.0, "領域まで行きましょう"),
                     cue(3, 6.5, 9.0, "猫が好きです")]
        self.coverage = [{"span": [0.0, 60.0], "result": RESULT, "model": "large-v3"}]
        self.status = "ready"  # status.state
        self.done, self.working = True, False
        self.error = None
        self.notices = []
        self.templates: dict[str, dict] = {}
        self.decks = ["Mining", "日本語"]
        self.note_fields = {"Lapis": ["Word", "Reading", "Sentence", "SentenceAudio", "Picture", "Meaning",
                                      "PitchAccent", "Glossary", "Audio"],
                            "Basic": ["Front", "Back"]}
        self.deck_rows = [[1730000000000, "猫", "", "learning", "heiban"]]
        self.deck_token = "d.1"
        self.anki = {"reachable": True, "version": 6, "error": None, "sync": {"state": "idle", "last": None, "error": None}}
        self.anki_down = False
        self.mine_pending = 0  # 202 answers before an operation is done
        self.operations: dict[str, dict] = {}
        self.notes: list[dict] = []  # cards "added"
        self.log: list[dict] = []  # every request: method, path, headers, body
        self.kinds = {k: list(v) for k, v in KINDS.items()}
        self.proofs: list[str] = []  # the kind of each proof answered: grant or request

    # ---- knobs for tests

    def revoke(self) -> None:
        with self.lock:
            self.tokens.clear()

    def rebuild(self) -> None:
        """A model switch or the creator's subtitles: the result's revision moves, its cues get new ids."""
        with self.lock:
            self.results[RESULT]["revision"] += 1
            top = max(int(c["id"].split(":")[1]) for c in self.cues)
            self.cues = [{**c, "id": f"{TAG}:{top + i + 1}"} for i, c in enumerate(self.cues)]

    def sent(self, method: str, path: str) -> list[dict]:
        """The requests with this method whose path is `path`, or starts with it when it ends in /."""
        return [r for r in self.log if r["method"] == method
                and (r["path"].startswith(path) if path.endswith("/") else r["path"] == path)]

    # ---- the endpoints

    def handle(self, method: str, path: str, query: dict, headers, body):
        route = (method, path)
        # The browser check's controls: not JuraCore's, never asked by the portal.
        if route == ("GET", "/_fake/state"):
            return 200, {"notes": self.notes, "mines": [r["body"] for r in self.sent("POST", "/v1/actions/anki.mine")],
                         "sessions": len(self.sessions), "templates": self.templates,
                         "origins": [r["headers"].get("Origin") for r in self.log if r["path"].startswith("/v1/")]}
        if route == ("POST", "/_fake/approve"):
            self.decision = "approve"
            return 200, {}
        if route == ("POST", "/_fake/revoke"):
            self.decision = None
            self.tokens.clear()
            return 200, {}
        if route == ("POST", "/_fake/anki"):
            self.anki_down = query.get("down") == "1"
            return 200, {}
        if route == ("POST", "/_fake/rebuild"):
            self.rebuild()
            return 200, {}
        if route == ("GET", "/v1/proof"):
            # trust.md, "Proving the server": open, no token; a MAC keyed with the credential's
            # hash, for a grant (its token) or an access request still polled (its secret).
            nonce = query.get("nonce") or ""
            if ("grant" in query) == ("request" in query):
                raise BadRequest("name exactly one of grant and request")
            if not re.fullmatch(r"[A-Za-z0-9_-]{32,128}", nonce):
                raise BadRequest("nonce")
            kind = "grant" if "grant" in query else "request"
            name = query[kind]
            if kind == "grant":
                credential = self.grants.get(name)
                if credential is None or credential not in self.tokens:
                    return error(404, "not_found", "no such grant")
            else:
                req = self.requests.get(name)
                if not req or req["status"] != "pending":
                    return error(404, "not_found", "no such request")
                credential = req["secret"]
            self.proofs.append(kind)
            key = hashlib.sha256(credential.encode()).digest()
            mac = hmac.new(key, f"juracore-proof-v1\n{name}\n{nonce}\n{self.port}".encode(), hashlib.sha256).hexdigest()
            return 200, {kind: name, "port": self.port, "mac": mac}
        if route == ("GET", "/v1/info"):
            return 200, {"service": "juracore", "version": "0.0.0-fake", "contract": self.contract,
                         "capabilities": self.capabilities, **{k: list(v) for k, v in self.kinds.items()}}
        if route == ("POST", "/v1/clients/request"):
            check_keys("access", body)
            if not body.get("scopes") or set(body["scopes"]) - SCOPES:
                raise BadRequest("scopes")
            rid = "r_" + secrets.token_hex(16)
            secret = "jcr_" + secrets.token_hex(32)
            self.requests[rid] = {"secret": secret, "scopes": body["scopes"], "polls": 0, "name": body["name"],
                                  "origin": headers.get("Origin"), "status": "pending"}
            return 202, {"id": rid, "secret": secret, "status": "pending", "expires_in": 600}
        m = re.fullmatch(r"/v1/clients/request/(r_[0-9a-f]{32})", path)
        if m and method == "GET":
            req = self.requests.get(m.group(1))
            if not req or headers.get("Authorization") != f"Bearer {req['secret']}":
                return error(404, "not_found", "no such request")
            if req["status"] != "pending":
                return 200, {"id": m.group(1), "status": req["status"]}
            req["polls"] += 1
            if self.decision is None or req["polls"] <= self.approve_after:
                return 200, {"id": m.group(1), "status": "pending", "expires_in": 500}
            req["status"] = {"approve": "approved", "deny": "denied", "expire": "expired"}[self.decision]
            if req["status"] != "approved":
                return 200, {"id": m.group(1), "status": req["status"]}
            token = "jct_" + secrets.token_hex(32)
            scopes = self.granted if self.granted is not None else req["scopes"]
            self.tokens[token] = list(scopes)
            gid = "g_" + secrets.token_hex(16)
            self.grants[gid] = token
            grant = {"id": gid, "name": req["name"], "kind": "always",
                     "origin": {"kind": "native", "origin": None, "label": "a program on this computer"},
                     "scopes": scopes, "created_at": int(time.time() * 1000), "last_used_at": None}
            return 200, {"id": m.group(1), "status": "approved", "token": token, "grant": grant}
        scopes = self.authorize(headers)
        if route == ("POST", "/v1/sessions"):
            need(scopes, "transcribe")
            return 201, self.open_session(body)
        m = re.fullmatch(r"/v1/sessions/(s_[0-9a-f]{32})(/sync)?", path)
        if m:
            need(scopes, "transcribe")
            sess = self.sessions.get(m.group(1))
            if not sess:
                return error(404, "not_found", "no such session")
            if method == "DELETE" and not m.group(2):
                del self.sessions[m.group(1)]
                return 204, None
            if method == "POST" and m.group(2):
                check_keys("sync", body)
                return 200, self.sync(m.group(1), sess, body)
        if route == ("GET", "/v1/deck"):
            need(scopes, "anki.read")
            if "deck" not in self.capabilities:
                return error(501, "not_implemented", "the deck")
            if query.get("since") == self.deck_token:
                return 200, {"token": self.deck_token, "unchanged": True}
            return 200, {"token": self.deck_token, "status": "ok", "deck": query.get("name") or "Mining", "full": True,
                         "notes": self.deck_rows, "removed": [], "automatic": not query.get("name")}
        if route == ("GET", "/v1/anki/status"):
            need(scopes, "anki.read")
            return 200, self.anki
        if route == ("GET", "/v1/anki/decks"):
            need(scopes, "anki.read")
            if self.anki_down:
                return error(503, "anki_unavailable", "AnkiConnect did not answer")
            return 200, {"decks": self.decks, "automatic": None}
        if route == ("GET", "/v1/anki/note-types"):
            need(scopes, "anki.read")
            if self.anki_down:
                return error(503, "anki_unavailable", "AnkiConnect did not answer")
            return 200, {"note_types": [{"name": n, "fields": f} for n, f in sorted(self.note_fields.items())]}
        if route == ("GET", "/v1/anki/templates"):
            need(scopes, "anki.read")
            return 200, {"templates": list(self.templates.values())}
        m = re.fullmatch(r"/v1/anki/templates/([a-z0-9_-]{1,40})", path)
        if m and method == "PUT":
            need(scopes, "anki.write")
            check_keys("template", body)
            check_keys("template.fields", body["fields"])
            check_keys("template.audio", body["audio"])
            if body["id"] != m.group(1):
                raise BadRequest("id")
            if body.get("duplicate_scope", "deck") not in ("deck", "collection"):
                raise BadRequest("duplicate_scope")
            if self.anki_down:
                return error(503, "anki_unavailable", "AnkiConnect did not answer")
            if body["deck"] not in self.decks:
                return error(400, "bad_request", f"Anki has no deck {body['deck']!r}", {"field": "deck"})
            fields = self.note_fields.get(body["note_type"])
            if fields is None:
                return error(400, "bad_request", f"Anki has no note type {body['note_type']!r}", {"field": "note_type"})
            for role, name in body["fields"].items():
                if name not in fields:
                    return error(400, "bad_request", f"{body['note_type']} has no field {name!r}", {"field": f"fields.{role}"})
            self.templates[body["id"]] = body
            return 200, body
        if route == ("POST", "/v1/actions/anki.mine"):
            need(scopes, "anki.write")
            return self.mine(body)
        return error(404, "not_found", "no such route")

    def authorize(self, headers) -> list[str]:
        auth = headers.get("Authorization") or ""
        token = auth[7:] if auth.startswith("Bearer ") else None
        if token not in self.tokens:
            raise Refused(401, "unauthorized", "no token, or an unknown one")
        return self.tokens[token]

    def open_session(self, body: dict) -> dict:
        """POST /v1/sessions: a source id this grant reaches, or a YouTube descriptor resolved here."""
        check_keys("session", body)
        source = body["source"]
        resolved = None
        if isinstance(source, dict):
            check_keys("youtube", source)
            if source.get("kind") not in self.kinds["source_kinds"]:
                return error(400, "bad_request", f"source kind {source.get('kind')!r}",
                             {"field": "source.kind", "kinds": self.kinds["source_kinds"]})
            if source["kind"] != "youtube" or not VIDEO_ID_RE.match(str(source.get("id"))):
                raise BadRequest("source: a YouTube id")
            resolved = {"id": SOURCE, "kind": "youtube", "origin": {"kind": "youtube", "id": source["id"]},
                        "meta": {"frames": True}}
        elif source != SOURCE:
            return error(404, "not_found", "no such source")
        need_ = check_need(body["need"]) if "need" in body else None
        views = body.get("views") or {}
        if not isinstance(views, dict) or len(views) > 8 or not all(VIEW_NAME_RE.match(n) for n in views):
            raise BadRequest("views")
        for spec in views.values():
            check_view(spec)
        sid = "s_" + secrets.token_hex(16)
        self.sessions[sid] = {"source": SOURCE, "need": need_, "views": views, "cursors": {}, "sent": {}}
        opened = {"id": sid, "source": SOURCE, "language": body.get("language") or "ja",
                  "accepted": [{"model": "large-v3", "weights": None}], "track": 0, "need": need_,
                  "priority": "now" if need_ else "background", "views": views, "created_at": int(time.time() * 1000)}
        if resolved:
            opened["resolved"] = resolved
        return opened

    def sync(self, sid: str, sess: dict, body: dict) -> dict:
        if "need" in body:
            sess["need"] = check_need(body["need"])
        asked = body.get("views") or {}
        if not isinstance(asked, dict):
            raise BadRequest("views")
        diffs = {}
        for name, cursor in asked.items():
            spec = sess["views"].get(name)
            if spec is None:
                return error(400, "bad_request", f"the session reads no view {name!r}", {"field": "views"})
            if cursor is not None and not isinstance(cursor, str):
                raise BadRequest("views: a cursor or null")
            diffs[name] = self.diff(sess, name, spec, cursor)
        status = {"state": self.status, "done": self.done, "working": self.working, "error": self.error}
        if self.status == "error":
            status.update({"retrying": True, "retry_in": 8.0})
        return {"session": sid, "status": status, "progress": {"covered": 60.0, "total": 120.0},
                "need": sess["need"], "priority": "now",
                "source": {"title": "Fixture video", "duration": 120.0, "live": False},
                "language": {"heard": None, "paused": False}, "busy": False, "results": self.results,
                "coverage": self.coverage, "failed": [], "speech": [], "notices": self.notices, "views": diffs}

    def diff(self, sess: dict, name: str, spec: dict, cursor) -> dict:
        """One view's ViewDiff: full for any cursor but the last one issued, else what changed."""
        items = {c["id"]: c if spec.get("words") else {k: v for k, v in c.items() if k not in ("words", "src")}
                 for c in self.cues}
        last = sess["cursors"].get(name)
        sent = sess["sent"].get(name)
        full = sent is None or cursor is None or cursor != last
        if full:
            add, remove = list(items.values()), []
        else:
            add = [c for i, c in items.items() if i not in sent or sent[i] != c]
            remove = [i for i in sent if i not in items or sent[i] != items[i]]
        number = int((last or "c_0")[2:]) + 1
        sess["cursors"][name] = f"c_{number}"
        sess["sent"][name] = dict(items)
        return {"cursor": f"c_{number}", "full": full, "remove": remove,
                "add": sorted(add, key=lambda c: (c["start"], c["end"], c["id"]))}

    def mine(self, body: dict):
        check_keys("mine", body)
        selection = body["selection"]
        check_keys("selection", selection)
        if not all(k in selection for k in ("source", "view", "item", "range", "text")):
            raise BadRequest("selection: source, view, item, range and text")
        view = selection["view"]
        if isinstance(view, str):
            if "session" not in selection:
                return error(400, "bad_request", "a view name needs its session", {"field": "selection.view"})
            if selection["session"] not in self.sessions:
                return error(404, "not_found", "no such session")
        else:
            check_view(view)
        if selection["source"] != SOURCE:
            return error(404, "not_found", "no such source")
        rng = selection["range"]
        if not (isinstance(rng, list) and len(rng) == 2 and all(isinstance(x, (int, float)) for x in rng)):
            raise BadRequest("selection.range")
        if not isinstance(selection["text"], str) or not 1 <= len(selection["text"]) <= 2000:
            raise BadRequest("selection.text")
        if body["kind"] != "create" or "create" not in body:
            raise BadRequest("the fake only creates")
        check_keys("create", body["create"])
        if "mining.create" not in self.capabilities:
            return error(501, "not_implemented", "mining")
        op_id = body["operation_id"]
        files = check_media(body["create"].get("media") or [])
        fingerprint = json.dumps(body, sort_keys=True, ensure_ascii=False)
        held = self.operations.get(op_id)
        if held and held["fingerprint"] != fingerprint:
            return error(409, "operation_conflict", "this operation id was used with another request")
        if held:
            return self.operation_status(held, repeat=True)
        item = selection["item"]
        if not any(c["id"] == item for c in self.cues):
            return error(409, "stale_item", f"item {item} is no longer in its view", {"item": item})
        if self.anki_down:
            return error(503, "anki_unavailable", "AnkiConnect did not answer", retry_after=5)
        template = self.templates.get(body["create"]["template"])
        if template:
            # The client's fields: the note type's, and no role's (mining.md).
            for name in body["create"].get("fields") or {}:
                if name not in self.note_fields[template["note_type"]] or name in template["fields"].values():
                    return error(400, "bad_request", f"{name!r} is not a free field of {template['note_type']}",
                                 {"field": f"create.fields.{name}"})
            span = body["create"].get("highlight")
            if span and not 0 <= span[0] < span[1] <= len(body["selection"]["text"].encode("utf-16-le")) // 2:
                return error(400, "bad_request", "highlight outside the sentence", {"field": "create.highlight"})
        op = {"fingerprint": fingerprint, "body": body, "asks": 0, "state": "pending"}
        self.operations[op_id] = op
        if template is None:
            op.update(state="failed", error={"code": "bad_request", "message": f"no template {body['create']['template']}"})
        else:
            word = body["create"].get("word")
            duplicate = any(row[1] == word for row in self.deck_rows) and not body["create"].get("force")
            op["outcome"] = "duplicate" if duplicate else "created"
        return self.operation_status(op, repeat=False)

    def operation_status(self, op: dict, repeat: bool):
        if op["state"] == "pending":
            op["asks"] += 1
            if op["asks"] > self.mine_pending:
                op["state"] = "done"
                if op["outcome"] == "created":
                    op["note_id"] = 1730000000000 + len(self.notes) + 1
                    # Stored as juracore_<op>_<name>; the fields' references follow.
                    create = op["body"]["create"]
                    stored = {}
                    for item in create.get("media") or []:
                        stored[item["filename"]] = f"juracore_{op['body']['operation_id'][:8]}_{item['filename']}"
                    fields = {}
                    for key, value in (create.get("fields") or {}).items():
                        for name, new in stored.items():
                            value = value.replace(f"[sound:{name}]", f"[sound:{new}]").replace(f'src="{name}"', f'src="{new}"')
                        fields[key] = value
                    op["media_stored"] = list(stored.values())
                    self.notes.append({"note_id": op["note_id"], **op["body"], "stored_fields": fields,
                                       "stored_media": {stored[n]: hashlib.sha256(base64.b64decode(i["data"])).hexdigest()
                                                        for i in create.get("media") or [] for n in [i["filename"]]}})
                else:
                    op["note_id"] = self.deck_rows[0][0]
        body = op["body"]
        answer = {"operation_id": body["operation_id"], "kind": "create", "state": op["state"],
                  "outcome": op.get("outcome") if op["state"] == "done" else None, "note_id": op.get("note_id"),
                  "fields": ["Sentence"] if op.get("outcome") == "created" else [],
                  "media": op.get("media_stored", []), "error": op.get("error"), "repeat": repeat}
        return (200 if op["state"] in ("done", "failed") else 202), answer


class Refused(Exception):
    def __init__(self, status, code, message, details=None, retry_after=None):
        super().__init__(message)
        self.status, self.code, self.details, self.retry_after = status, code, details, retry_after


def error(status, code, message, details=None, retry_after=None):
    body = {"code": code, "message": message}
    if details:
        body["details"] = details
    if retry_after is not None:
        body["retry_after"] = retry_after
    return status, {"error": body}


def need(scopes, scope):
    if scope not in scopes:
        raise Refused(403, "scope_denied", f"this token lacks the scope {scope}", {"scope": scope})


def make_handler(core: FakeCore, port_holder: list):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args):
            pass

        def reply(self, status, payload):
            data = b"" if payload is None else json.dumps(payload, ensure_ascii=False).encode()
            self.send_response(status)
            if payload is not None:
                self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def run(self):
            parsed = urllib.parse.urlsplit(self.path)
            query = {k: v[0] for k, v in urllib.parse.parse_qs(parsed.query, keep_blank_values=True).items()}
            raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
            body = None
            entry = {"method": self.command, "path": parsed.path, "query": query, "headers": dict(self.headers), "body": None}
            with core.lock:
                core.log.append(entry)
            host = (self.headers.get("Host") or "").lower()
            entry["unix"] = not isinstance(self.client_address, tuple)
            # The Unix socket skips the Host check (no browser can open it).
            if not entry["unix"] and host not in {f"127.0.0.1:{port_holder[0]}", f"localhost:{port_holder[0]}", f"[::1]:{port_holder[0]}"}:
                return self.reply(*error(403, "host_denied", "not this loopback address"))
            if self.headers.get("Origin") is not None:
                return self.reply(*error(403, "origin_denied", "the fake expects a native program"))
            if raw:
                if not (self.headers.get("Content-Type") or "").startswith("application/json"):
                    return self.reply(*error(400, "bad_request", "send application/json"))
                try:
                    body = json.loads(raw)
                except ValueError:
                    return self.reply(*error(400, "bad_request", "malformed JSON"))
                entry["body"] = body
            try:
                status, payload = core.handle(self.command, parsed.path, query, self.headers, body)
            except BadRequest as exc:
                status, payload = error(400, "bad_request", str(exc))
            except Refused as exc:
                status, payload = error(exc.status, exc.code, str(exc), exc.details, exc.retry_after)
            except (KeyError, TypeError) as exc:
                status, payload = error(400, "bad_request", f"missing or bad field: {exc}")
            self.reply(status, payload)

        do_GET = do_POST = do_PUT = do_DELETE = run

    return Handler


def start(core: FakeCore | None = None, port: int = 0):
    """A running fake on 127.0.0.1: (core, server). Stop it with server.shutdown()."""
    core = core or FakeCore()
    holder = [port]
    server = ThreadingHTTPServer(("127.0.0.1", port), make_handler(core, holder))
    holder[0] = core.port = server.server_address[1]
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()
    return core, server


def start_unix(core: FakeCore, path) -> socketserver.ThreadingUnixStreamServer:
    """The same fake on a Unix socket, as JuraCore serves native programs (`<data>/juracore.sock`)."""

    class Server(socketserver.ThreadingUnixStreamServer):
        daemon_threads = True

    server = Server(str(path), make_handler(core, [core.port]))
    threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()
    return server


class Squatter:
    """A program holding JuraCore's port while JuraCore is down: it answers as JuraCore would
    where it can (info, a made-up proof) and keeps every Authorization header it is sent."""

    def __init__(self):
        self.seen: list[str] = []
        self.paths: list[str] = []
        squatter = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):  # noqa: N802
                squatter.seen.append(self.headers.get("Authorization") or "")
                squatter.paths.append(urllib.parse.urlsplit(self.path).path)
                path = urllib.parse.urlsplit(self.path).path
                if path == "/v1/info":
                    body = {"service": "juracore", "version": "0", "contract": "1.0", "capabilities": ALL_CAPABILITIES,
                            **KINDS}
                elif path == "/v1/proof":
                    q = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(self.path).query))
                    kind = "grant" if "grant" in q else "request"
                    body = {kind: q.get(kind), "port": self.server.server_address[1], "mac": "0" * 64}
                else:
                    body = {"views": {"subs": {"cursor": "c_1", "full": True, "remove": [], "add": []}}}
                data = json.dumps(body).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            do_POST = do_GET

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()


# ---------------------------------------------------------------- a fake Yomitan API, for the browser check

ENTRIES = {
    "領域": ("りょういき", "territory; domain; field"),
    "雨": ("あめ", "rain"),
    "猫": ("ねこ", "cat"),
}


def tokens(text: str) -> list:
    """Yomitan's scanning parser, roughly: a known word is one token with its headword, any other
    character a token of its own."""
    out, i = [], 0
    while i < len(text):
        word = next((w for w in ENTRIES if text.startswith(w, i)), None)
        if word:
            out.append([{"text": word, "reading": ENTRIES[word][0], "headwords": [[{"term": word}]]}])
            i += len(word)
        else:
            out.append([{"text": text[i], "reading": "", "headwords": []}])
            i += 1
    return out


def yomitan_handler():
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):  # noqa: N802
            raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
            body = json.loads(raw or b"{}")
            action = self.path.strip("/")
            if action == "yomitanVersion":
                out = {"version": "fake"}
            elif action == "tokenize":
                out = [{"id": "scan", "index": i, "content": tokens(text)} for i, text in enumerate(body["text"])]
            elif action == "termEntries":
                text = body["term"]
                hits = [w for w in ENTRIES if text.startswith(w)]
                out = {"dictionaryEntries": [
                    {"headwords": [{"term": w, "reading": ENTRIES[w][0], "sources": [{"originalText": w}]}],
                     "definitions": [{"dictionary": "Fixture dictionary", "entries": [ENTRIES[w][1]]}],
                     "pronunciations": [], "frequencies": []} for w in hits]}
            elif action == "ankiFields":
                term = body["text"]
                reading = ENTRIES.get(term, ("", ""))[0]
                fields = {m: f"<span>{m} of {term}</span>" for m in body["markers"]}
                fields.update({"expression": term, "reading": reading})
                audio_name = f"yomitan_audio_{term}_{reading}.mp3"
                fields["audio"] = f"[sound:{audio_name}]"
                out = {"fields": [fields], "dictionaryMedia": [],
                       "audioMedia": [{"term": term, "reading": reading, "ankiFilename": audio_name,
                                       "content": base64.b64encode(b"ID3\x04\x00fake audio").decode()}]}
            else:
                out = {}
            data = json.dumps(out, ensure_ascii=False).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    return Handler


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--port", type=int, default=8781)
    parser.add_argument("--yomitan-port", type=int, default=0)
    parser.add_argument("--hold-approval", action="store_true")
    args = parser.parse_args()
    core = FakeCore()
    if args.hold_approval:
        core.decision = None
    start(core, args.port)
    if args.yomitan_port:
        server = ThreadingHTTPServer(("127.0.0.1", args.yomitan_port), yomitan_handler())
        threading.Thread(target=server.serve_forever, daemon=True).start()
    print(f"fake JuraCore on http://127.0.0.1:{args.port}/", flush=True)
    while True:
        time.sleep(3600)


if __name__ == "__main__":
    main()
