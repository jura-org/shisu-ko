#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Shisu-ko mining portal: a phone-sized page that plays a YouTube video with Shisu-ko's live
subtitles, looks words up through the Yomitan API and mines them into Anki.

It is a separate process that composes services already running on this machine: JuraCore, over
its API v1 (cues, the deck's rows, card templates; it cuts each card's clip and picture and writes
the card into Anki), the Yomitan API (tokenising, dictionary entries, word audio) and yt-dlp (the
video, as an HLS stream it proxies). It never talks to AnkiConnect itself: only the bridge to the
old Shisu-ko server (legacy.py, used while JuraCore does not answer) does, as the portal did before.
Who may use it depends on the access mode: this machine only (local), paired devices on the LAN
(lan), or the owner's own Tailscale devices (tailscale).
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import html
import importlib.util
import http.client
import http.cookies
import ipaddress
import json
import logging
import math
import os
import platform
import random
import re
import secrets
import shutil
import socket
import stat
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

# ---------------------------------------------------------------- the card
#
# A mined word becomes a card through JuraCore (POST /v1/actions/anki.mine, kind create) from a card
# template: a deck, a note type, and which field holds each role (word, reading, sentence, sentence
# audio, picture, meaning, source). JuraCore stores the templates, validates them against Anki and fills
# the roles. The portal's own template (PORTAL_TEMPLATE) is set up in the page as a layout, one
# template string per field of the note type, as the portal always wrote them: a field holding
# exactly a role's marker becomes that role, and every other field is rendered here, through the
# Yomitan API, and sent with the mine as `create.fields`. `mining` in portal-state.json keeps the
# choice; ~/.shisu-ko/portal.json, when present, fixes any of MINING_KEYS (a hand-written choice
# that the page cannot change). There is no built-in layout: until a template is chosen, the page
# asks for one.

MINING_KEYS = ("template", "default_gloss_dictionary", "layout")
PORTAL_TEMPLATE = "shisu-ko-portal"
TEMPLATE_ID_RE = re.compile(r"^[a-z0-9_-]{1,40}$")
# The roles of a v1 card template (api/openapi.yaml, CardTemplate).
TEMPLATE_ROLES = ("word", "reading", "sentence", "sentence_audio", "picture", "meaning", "source")
FIELD_NAME_RE = re.compile(r'^[^\x00-\x1f\x7f"{}:<>]{1,64}$')
TAG_RE = re.compile(r"^[^\s\x00-\x1f]{1,60}$")
EXTRA_TAG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}$")  # the page's per-mine tags (portal.extraTags)
TEMPLATE_TAGS = ["shisu-ko-portal"]
DUPLICATE_SCOPES = ("deck", "collection")
# The clip of exactly the line, as the portal always cut it: no padding.
TEMPLATE_AUDIO = {"format": "mp3", "pad_ms": 0}
CREATE_FIELDS_MAX = 32  # the contract's maxProperties
CREATE_FIELD_CHARS = 32768
LAYOUT_TEMPLATE_CHARS = 500

# The portal's own markers, filled by the portal (or, for a role, by JuraCore) rather than by Yomitan.
PORTAL_MARKERS = {"popup-selection-text", "cloze-prefix", "cloze-body", "cloze-suffix",
                  "portal-sentence", "portal-picture", "portal-sentence-audio"}
SENTENCE_CLOZE = "{cloze-prefix}<b>{cloze-body}</b>{cloze-suffix}"
# What the setup screen offers for a field, besides Yomitan's markers and "empty".
PORTAL_SOURCES = {
    "sentence-cloze": {"label": "Sentence, word in bold", "template": SENTENCE_CLOZE},
    "sentence": {"label": "Sentence", "template": "{portal-sentence}"},
    "picture": {"label": "Picture of the video", "template": "{portal-picture}"},
    "sentence-audio": {"label": "Sentence audio", "template": "{portal-sentence-audio}"},
    "definition": {"label": "Selected definition", "template": "{popup-selection-text}"},
}
# A field holding exactly one of these is that role of JuraCore's template. {expression} and
# {reading} are Yomitan's markers, and JuraCore writes the same word and reading the portal sends.
ROLE_OF = {"{expression}": "word", "{reading}": "reading", SENTENCE_CLOZE: "sentence",
           "{portal-sentence}": "sentence", "{portal-sentence-audio}": "sentence_audio",
           "{portal-picture}": "picture", "{popup-selection-text}": "meaning"}
# Markers the portal cannot fill outside a role: JuraCore's own clip and picture go only into
# their roles' fields.
UNSTORABLE_MARKERS = {"portal-picture", "portal-sentence-audio"}
# create.media (api/openapi.yaml, MineMedia): the files the portal's fields reference, Yomitan's
# word audio and dictionary images, sent as bytes. JuraCore stores them and rewrites the references.
MEDIA_FILES_MAX = 8
MEDIA_FILE_BYTES = 2 * 1024 * 1024
MEDIA_TOTAL_BYTES = 8 * 1024 * 1024
MEDIA_NAME_CHARS = 100
# Yomitan's own markers (the ones its Anki settings offer for terms) shown in the setup screen.
YOMITAN_MARKERS = [
    "expression", "reading", "furigana", "furigana-plain", "glossary", "glossary-brief",
    "glossary-no-dictionary", "glossary-first", "glossary-first-brief", "glossary-first-no-dictionary",
    "audio", "pitch-accents", "pitch-accent-graphs", "pitch-accent-positions", "pitch-accent-categories",
    "frequencies", "frequency-harmonic-rank", "frequency-average-rank", "part-of-speech", "conjugation",
    "phonetic-transcriptions", "tags", "dictionary", "url",
]

# Field-name guesses for a note type the page has not seen: (pattern, template), first match wins.
# Names are compared lower-cased with spaces, dashes and underscores removed. The extension's own
# defaults, "Picture" and "SentenceAudio", come first, so both tools fill the same fields.
FIELD_GUESSES = [
    (r"sentenceaudio|sentaudio|audiosentence|sentencesound|例文音声|文音声", "{portal-sentence-audio}"),
    (r"picture|image|screenshot|photo|snapshot|bild|imagen|画像|写真|スクショ", "{portal-picture}"),
    (r"sentencefurigana|sentencereading", ""),
    (r"sentence|context|example|satz|frase|phrase|例文|文", SENTENCE_CLOZE),
    (r"wordaudio|termaudio|vocabaudio|^audio$|^sound$|pronunciation|発音|音声", "{audio}"),
    (r"furigana|ふりがな|振り仮名", "{furigana}"),
    (r"reading|kana|yomi|pronunciationtext|読み|よみ", "{reading}"),
    (r"pitchaccentgraph|pitchgraph|graph", "{pitch-accent-graphs}"),
    (r"pitchaccentposition|pitchposition|pitchnumber", "{pitch-accent-positions}"),
    (r"pitch|accent|アクセント", "{pitch-accents}"),
    (r"freq|frequency|rank|頻度", "{frequency-harmonic-rank}"),
    (r"selected|chosen|picked|mydefinition", "{popup-selection-text}"),
    (r"^back$|def$|definition|glossary|meaning|bedeutung|significado|signification|意味|定義|translation|english", "{glossary}"),
    (r"^(word|expression|term|vocab|vocabulary|target|front|kanji|headword|lemma|wort|palabra|mot|単語|語)$", "{expression}"),
    (r"word|expression|term|vocab", "{expression}"),
]


def guess_fields(names: list[str]) -> dict[str, str]:
    """A first layout for a note type's fields (JuraCore's GET /v1/anki/note-types); whatever
    matches nothing stays empty. It seeds the setup screen and never decides without the viewer.
    The first field, which Anki's duplicate check compares, gets the word when nothing else did."""
    out = {}
    for name in names:
        key = re.sub(r"[\s_\-]+", "", name).lower()
        out[name] = next((tpl for pattern, tpl in FIELD_GUESSES if re.search(pattern, key)), "")
    if names and not out[names[0]] and "{expression}" not in out.values():
        out[names[0]] = "{expression}"
    return out


def render_template(template: str, values: dict) -> str:
    return re.sub(r"\{([a-z0-9-]+)\}", lambda m: values.get(m.group(1), ""), template)


def template_markers(fields: dict) -> set[str]:
    found = set()
    for template in fields.values():
        found.update(re.findall(r"\{([a-z0-9-]+)\}", template))
    return found


def split_layout(layout: dict) -> tuple[dict, dict, bool]:
    """A layout (field -> template string, in the note type's order) as JuraCore sees it:
    (roles: role -> field, extras: field -> template the portal renders, bold: whether the sentence
    field bolds the word). The first field holding exactly a role's marker takes the role; any
    other non-empty field is an extra."""
    roles, extras, bold = {}, {}, False
    for name, template in layout.items():
        template = template.strip()
        role = ROLE_OF.get(template)
        if role and role not in roles:
            roles[role] = name
            if role == "sentence":
                bold = template == SENTENCE_CLOZE
        elif template:
            extras[name] = template
    return roles, extras, bold


def validate_layout(layout) -> dict:
    if not (isinstance(layout, dict) and layout and len(layout) <= 64):
        raise ValueError("layout: an object of field name to template")
    for name, template in layout.items():
        if not (isinstance(name, str) and FIELD_NAME_RE.match(name)):
            raise ValueError(f"bad field name {name!r}")
        if not (isinstance(template, str) and len(template) <= LAYOUT_TEMPLATE_CHARS):
            raise ValueError(f"bad template for {name!r}")
    if "sentence" not in split_layout(layout)[0]:
        raise ValueError("a card needs a field for the sentence")
    return dict(layout)


def validate_mining(data, partial: bool = False) -> dict:
    """The portal's mining choice, checked: which JuraCore template it mines with, the layout of
    its own template, and the dictionary whose first gloss is a card's meaning when none is picked.
    Unknown keys are refused, so a typo in portal.json is an error at start. `partial` allows
    missing keys."""
    if not isinstance(data, dict):
        raise ValueError("the mining setup must be a JSON object")
    out = {}
    for key, value in data.items():
        if key not in MINING_KEYS:
            raise ValueError(f"unknown key {key!r} (known: {', '.join(MINING_KEYS)})")
        if key == "template":
            if not (isinstance(value, str) and TEMPLATE_ID_RE.match(value)):
                raise ValueError(f"bad value for {key!r}")
        elif key == "layout":
            value = validate_layout(value)
        elif not (isinstance(value, str) and len(value) <= 200):
            raise ValueError(f"bad value for {key!r}")
        out[key] = value
    if not partial and "template" not in out:
        raise ValueError("'template' is missing")
    return out


def template_body(body: dict) -> tuple[dict, dict]:
    """The portal's own card template from the setup page: (JuraCore's CardTemplate, with only
    the contract's keys and every value checked; the layout the portal keeps). JuraCore checks the
    deck, the note type and the field names against Anki when it saves the template."""
    deck, note_type = body.get("deck"), body.get("note_type")
    for key, value in (("deck", deck), ("note_type", note_type)):
        if not (isinstance(value, str) and value.strip() and len(value) <= 200):
            raise ValueError(f"{key}: a name of 1-200 characters")
    layout = validate_layout(body.get("layout"))
    tags = body.get("tags", TEMPLATE_TAGS)
    if not (isinstance(tags, list) and len(tags) <= 20 and all(isinstance(t, str) and TAG_RE.match(t) for t in tags)):
        raise ValueError("tags: up to 20 words without spaces")
    scope = body.get("duplicate_scope", "deck")
    if scope not in DUPLICATE_SCOPES:
        raise ValueError("duplicate_scope: deck or collection")
    card = {"id": PORTAL_TEMPLATE, "name": "Shisu-ko portal", "deck": deck.strip(), "note_type": note_type.strip(),
            "fields": split_layout(layout)[0], "tags": list(tags), "audio": dict(TEMPLATE_AUDIO),
            "duplicate_scope": scope}
    return card, layout


def utf16_span(text: str, span) -> list[int] | None:
    """The page's span of the word in the line, [start, end) in UTF-16 code units (JavaScript's
    own), checked: inside the text, not empty, cutting no character in half. None otherwise."""
    try:
        start, end = int(span[0]), int(span[1])
    except (TypeError, ValueError, IndexError):
        return None
    units = text.encode("utf-16-le", "surrogatepass")
    if not 0 <= start < end <= len(units) // 2:
        return None
    try:
        for a, b in ((0, start), (start, end)):
            units[a * 2:b * 2].decode("utf-16-le")
    except UnicodeDecodeError:
        return None
    return [start, end]


def media_name(name: str) -> str:
    """A name JuraCore takes for a client's file (miner.rs valid_media_name()): letters, digits and
    . _ - of any script, at most 100 characters, no leading dot, no "..", not audio.* or picture.*.
    Anything else is mapped onto one, keeping the extension."""
    clean = "".join(c if c.isalnum() or c in "._-" else "_" for c in name)
    while ".." in clean:
        clean = clean.replace("..", ".")
    stem, dot, ext = clean.rpartition(".")
    if dot and len(ext) <= 8:
        clean = stem[:MEDIA_NAME_CHARS - len(ext) - 1] + "." + ext
    clean = clean[:MEDIA_NAME_CHARS]
    if not clean or clean.startswith(".") or clean.startswith(("audio.", "picture.")):
        clean = ("y_" + clean)[:MEDIA_NAME_CHARS]
    return clean


# What JuraCore takes, judged by the first bytes as it judges them: mp3, ogg/opus, m4a, wav; jpeg,
# png, webp, gif. A dictionary's SVG images are not among them.
MEDIA_MAGIC = (b"ID3", b"\xff\xfb", b"\xff\xf3", b"\xff\xf2", b"\xff\xe3", b"OggS", b"\xff\xd8\xff",
               b"\x89PNG\r\n\x1a\n", b"GIF87a", b"GIF89a")


def media_kind_ok(data: bytes) -> bool:
    return (data.startswith(MEDIA_MAGIC) or (data[:4] == b"RIFF" and data[8:12] in (b"WAVE", b"WEBP"))
            or data[4:8] == b"ftyp")


def referenced(value: str, name: str) -> bool:
    return f"[sound:{name}]" in value or f'src="{name}"' in value or f"src='{name}'" in value


def media_for(fields: dict, files: list[dict]) -> tuple[dict, list[dict]]:
    """create.media for the files the rendered fields reference: Yomitan's `{ankiFilename,
    content (base64)}` items, renamed where JuraCore would refuse the name (the fields follow),
    within the contract's limits. A sound that cannot go is taken out of its field rather than left
    pointing at nothing; an image that cannot go is logged."""
    out, total, seen = [], 0, set()
    for item in files:
        name, data = item.get("ankiFilename"), item.get("content")
        if not (isinstance(name, str) and isinstance(data, str)) or name in seen:
            continue
        if not any(referenced(v, name) for v in fields.values()):
            continue
        seen.add(name)
        try:
            raw = base64.b64decode(data, validate=True)
        except ValueError:
            raw = b""
        if not media_kind_ok(raw):
            # JuraCore would refuse the whole card for it. The reference stays as written: Yomitan
            # names a dictionary's file by its hash, so a collection Yomitan mined into may hold it.
            log.info("media %s left out: JuraCore takes audio and jpeg, png, webp or gif only", name)
            continue
        size = len(raw)
        fits = 0 < size <= MEDIA_FILE_BYTES and total + size <= MEDIA_TOTAL_BYTES and len(out) < MEDIA_FILES_MAX
        if not fits:
            log.warning("media %s left out (%s bytes; at most %d files, 2 MiB each, 8 MiB in all)", name, size, MEDIA_FILES_MAX)
            fields = {k: v.replace(f"[sound:{name}]", "") for k, v in fields.items()}
            continue
        safe = media_name(name)
        if safe != name:
            fields = {k: v.replace(f"[sound:{name}]", f"[sound:{safe}]").replace(f'src="{name}"', f'src="{safe}"')
                      .replace(f"src='{name}'", f"src='{safe}'") for k, v in fields.items()}
        total += size
        out.append({"filename": safe, "data": data})
    return fields, out


def build_cloze(text: str, span: list[int]) -> tuple[str, str, str]:
    """The sentence split around the word, each part HTML-escaped, for a field the portal renders."""
    units = text.encode("utf-16-le", "surrogatepass")
    parts = [units[a * 2:b * 2].decode("utf-16-le") for a, b in ((0, span[0]), span, (span[1], len(units) // 2))]
    return tuple(html.escape(part, quote=False) for part in parts)


# portal.json keys that no longer mean anything: accepted, warned about once at start, ignored.
# auto_sync switched the portal's own Anki sync (0.20.0, 0.21.0); the card keys described a note
# the portal wrote itself through AnkiConnect, before JuraCore's card templates (`layout` holds
# what `fields` did, for the portal's own template).
RETIRED_KEYS = ("auto_sync", "deck", "note_model", "tags", "duplicate_scope", "fields", "first_field",
                "sentence_field")


def read_mining_file(path: Path):
    """~/.shisu-ko/portal.json as a (partial) mining override, or None when there is no file."""
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return None
    data = json.loads(text)
    if isinstance(data, dict) and any(key in data for key in RETIRED_KEYS):
        retired = [key for key in RETIRED_KEYS if key in data]
        log.warning("%s: %s no longer does anything; ignored. Cards come from a JuraCore card template now: "
                    "set one up in the page (Settings > Anki) or in JuraCore, and name it here as \"template\"",
                    path, ", ".join(retired))
        data = {key: value for key, value in data.items() if key not in RETIRED_KEYS}
    return validate_mining(data, partial=True)


# ---------------------------------------------------------------- services

CORE_URL = ("127.0.0.1", 8780)  # JuraCore, API v1; loopback only
YOMITAN_URL = ("127.0.0.1", 19633)
STATIC_DIR = Path(__file__).resolve().parent / "static"
# The word colours mark a line with the extension's own matcher, served from the checkout as it is:
# one words.js for both, never a copy that could drift.
WORDS_JS = Path(__file__).resolve().parent.parent / "addon" / "words.js"
# What the page may say about the deck it holds: JuraCore's token, nothing else (the deck is the
# card template's, chosen here).
DECK_TOKEN_RE = re.compile(r"[A-Za-z0-9._-]{1,64}")
SHISUKO_HOME = Path(os.environ.get("SHISUKO_HOME") or Path.home() / ".shisu-ko")
CONFIG_PATH = SHISUKO_HOME / "portal.json"
YOMITAN_API_DOCS = "https://github.com/yomidevs/yomitan-api"

VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{6,20}$")
STATIC_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_.-]{0,60}$")
# A mine's id, from the page, is JuraCore's operation id as it is (OperationId in the contract).
JOB_ID_RE = re.compile(r"^[A-Za-z0-9_-]{16,64}$")
# The page's name for one watch view; the portal keeps one JuraCore session per viewer and video.
VIEWER_RE = re.compile(r"^[0-9a-f]{16,32}$")
MAX_BODY = 64 * 1024
MAX_CLIP_SECONDS = 60.0  # the longest clip JuraCore cuts
TOKENIZE_BATCH = 12
LOOKUP_ENTRIES = 12
OWNER_REFRESH_SECONDS = 60
OWNER_MISS_REFRESH_SECONDS = 10
PAIRING_TTL = 30 * 60
PAIR_PER_IP = 10
PAIR_GLOBAL = 60
DEVICE_COOKIE = "portal_device"
DEVICE_COOKIE_AGE = 400 * 24 * 3600  # the longest a browser keeps a cookie

log = logging.getLogger("portal")


# Bridge to the Shisu-ko server: delete with server/ (and portal/legacy.py). While JuraCore does
# not answer and the old server does, the page's requests go to portal/legacy.py, loaded by path.
def load_legacy():
    spec = importlib.util.spec_from_file_location("shisuko_portal_legacy", Path(__file__).resolve().parent / "legacy.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module  # `from __future__ import annotations` needs it registered
    spec.loader.exec_module(module)
    return module


LEGACY = load_legacy()
THIS_MODULE = sys.modules[__name__]  # the portal module the bridge calls back into, this very copy


class UpstreamError(Exception):
    """A local service failed or refused; `status` is the HTTP status to answer with."""

    def __init__(self, message: str, status: int = 502):
        super().__init__(message)
        self.status = status


# ---------------------------------------------------------------- pure helpers


def valid_video_id(value) -> bool:
    return isinstance(value, str) and bool(VIDEO_ID_RE.match(value))


def normalise_ip(addr: str) -> str:
    """'::ffff:1.2.3.4' -> '1.2.3.4'; anything unparsable comes back unchanged."""
    try:
        ip = ipaddress.ip_address(addr.split("%", 1)[0])
    except ValueError:
        return addr
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        return str(ip.ipv4_mapped)
    return str(ip)


def owner_ips(status: dict) -> set[str]:
    """The tailnet addresses of every node owned by the same user as this node.

    `status` is `tailscale status --json`. A node of another user (or a status without a Self)
    contributes nothing.
    """
    me = (status or {}).get("Self") or {}
    owner = me.get("UserID")
    if owner is None:
        return set()
    ips = set()
    for node in [me, *((status.get("Peer") or {}).values())]:
        if node.get("UserID") == owner:
            ips.update(normalise_ip(ip) for ip in node.get("TailscaleIPs") or [])
    return ips


def ip_allowed(addr: str, owners: set[str]) -> bool:
    ip = normalise_ip(addr)
    if ip in ("127.0.0.1", "::1"):
        return True
    return ip in owners


def host_allowed(host_header, allowed: set[str]) -> bool:
    """Host header check against DNS rebinding: the name before the port must be one we serve."""
    if not host_header:
        return False
    host = host_header.strip().lower()
    if host.startswith("["):
        host = host[1:].split("]", 1)[0]
    elif host.count(":") == 1:
        host = host.split(":", 1)[0]
    return host in allowed


def utf16_length(text: str) -> int:
    """The length JavaScript gives a string: UTF-16 code units, two for a character beyond the BMP
    (𠮟). The page counts every offset this way."""
    return len(text.encode("utf-16-le", "surrogatepass")) // 2


# Structured-content tags kept as they are; any other tag becomes a <span>. No attribute survives
# except colspan/rowspan as small integers and one class, `sc-<name>`, from the dictionary's
# data-content marker (lowercase letters and hyphens only), so no href, src, style or on* gets through.
SC_TAGS = {"ul", "ol", "li", "span", "div", "i", "b", "br", "ruby", "rt", "rp", "table", "thead",
           "tbody", "tfoot", "tr", "td", "th", "details", "summary"}
SC_MAX_DEPTH = 40
SC_MARKER_RE = re.compile(r"^[a-z][a-z-]{0,30}$")


def sc_to_html(node, depth: int = 0) -> str:
    """Yomitan structured content -> safe HTML: allowlisted tags, escaped text, no attributes."""
    if depth > SC_MAX_DEPTH or node is None:
        return ""
    if isinstance(node, str):
        return html.escape(node, quote=False).replace("\n", "<br>")
    if isinstance(node, list):
        return "".join(sc_to_html(child, depth + 1) for child in node)
    if not isinstance(node, dict):
        return ""
    tag = node.get("tag")
    if tag == "br":
        return "<br>"
    if tag == "img":
        # Dictionary images (part-of-speech badges and the like) carry their meaning in a title.
        label = node.get("title") or node.get("alt") or ""
        return f'<span class="sc-label">{html.escape(str(label), quote=False)}</span>' if label else ""
    if tag not in SC_TAGS:
        tag = "span"
    attrs = ""
    marker = (node.get("data") or {}).get("content") if isinstance(node.get("data"), dict) else None
    if isinstance(marker, str) and SC_MARKER_RE.match(marker):
        attrs += f' class="sc-{marker}"'
    if tag in ("td", "th"):
        for key, name in (("colSpan", "colspan"), ("rowSpan", "rowspan")):
            value = node.get(key)
            if isinstance(value, int) and 1 <= value <= 20:
                attrs += f' {name}="{value}"'
    return f"<{tag}{attrs}>{sc_to_html(node.get('content'), depth + 1)}</{tag}>"


def glossary_html(entry) -> str:
    """One Yomitan definition entry (string, text, structured content or image) as safe HTML."""
    if isinstance(entry, str):
        return html.escape(entry, quote=False).replace("\n", "<br>")
    if isinstance(entry, dict):
        kind = entry.get("type")
        if kind == "structured-content":
            return sc_to_html(entry.get("content"))
        if kind == "text":
            return html.escape(str(entry.get("text", "")), quote=False).replace("\n", "<br>")
    return ""


def sc_text(node, depth: int = 0) -> str:
    if depth > SC_MAX_DEPTH or node is None:
        return ""
    if isinstance(node, str):
        return node
    if isinstance(node, list):
        return "".join(sc_text(child, depth + 1) for child in node)
    if isinstance(node, dict) and node.get("tag") not in ("img", "rt", "rp"):
        return sc_text(node.get("content"), depth + 1)
    return ""


def first_gloss(entry) -> str:
    """The first innermost list item of a definition as plain text, else its first line."""
    def walk(node, depth=0):
        if depth > SC_MAX_DEPTH:
            return None
        if isinstance(node, list):
            for child in node:
                found = walk(child, depth + 1)
                if found:
                    return found
        elif isinstance(node, dict):
            inner = walk(node.get("content"), depth + 1)
            if inner:
                return inner
            if node.get("tag") == "li":
                return sc_text(node.get("content")).strip() or None
        return None

    if isinstance(entry, str):
        return next((line.strip() for line in entry.splitlines() if line.strip()), "")
    if isinstance(entry, dict):
        if entry.get("type") == "text":
            return first_gloss(str(entry.get("text", "")))
        if entry.get("type") == "structured-content":
            return walk(entry.get("content")) or first_gloss(sc_text(entry.get("content")))
    return ""


def compact_tokens(content) -> list[dict]:
    """A Yomitan scanning-parser line -> [{text, segs: [[text, reading]], term}].

    `term` is the first headword the scan found (None for punctuation and unknown text); the token
    texts concatenate back to the input line.
    """
    tokens = []
    for token in content or []:
        segs = [[str(s.get("text", "")), str(s.get("reading", "") or "")] for s in token]
        term = None
        for s in token:
            for group in s.get("headwords") or []:
                for head in group:
                    term = head.get("term")
                    break
                if term:
                    break
            if term:
                break
        tokens.append({"text": "".join(s[0] for s in segs), "segs": segs, "term": term})
    return tokens


def match_length(entry: dict) -> int:
    """How much of the looked-up text this entry matched (its longest source), in UTF-16 code
    units, as the page adds it to its own offsets."""
    return max((utf16_length(str(src.get("originalText") or "")) for head in entry.get("headwords") or []
                for src in head.get("sources") or []), default=0)


def compact_entries(data: dict, limit: int = LOOKUP_ENTRIES, default_dictionary: str = "") -> list[dict]:
    """Yomitan termEntries -> what the word sheet shows, one item per headword and reading.

    The entries matching the most of the text come first, so the sheet opens on 天気 for a tap on
    天気; the shorter matches (every reading of 天) follow as choices. Each keeps how much of the
    text it matched (`matched`), which becomes the span when it is picked. Within one length the
    order is Yomitan's.
    """
    out = []
    seen = set()
    entries = (data or {}).get("dictionaryEntries", [])
    # sorted() is stable: Yomitan's own ranking survives inside each length.
    for matched, entry in sorted(((match_length(e), e) for e in entries), key=lambda pair: -pair[0]):
        headwords = entry.get("headwords") or []
        if not headwords:
            continue
        head = headwords[0]
        key = (head.get("term"), head.get("reading"))
        if key in seen:
            continue
        seen.add(key)
        dicts = []
        by_name = {}
        default = ""
        default_from = None
        for definition in entry.get("definitions") or []:
            name = definition.get("dictionaryAlias") or definition.get("dictionary") or "?"
            if name not in by_name:
                by_name[name] = {"name": name, "items": []}
                dicts.append(by_name[name])
            for item in definition.get("entries") or []:
                rendered = glossary_html(item)
                if rendered:
                    by_name[name]["items"].append(rendered)
                if default_dictionary and name == default_dictionary and not default:
                    default = first_gloss(item)
                    default_from = name if default else None
        if not default:
            for definition in entry.get("definitions") or []:
                for item in definition.get("entries") or []:
                    default = first_gloss(item)
                    if default:
                        default_from = definition.get("dictionaryAlias") or definition.get("dictionary")
                        break
                if default:
                    break
        pitches = []
        for group in entry.get("pronunciations") or []:
            if group.get("headwordIndex", 0) != 0:
                continue
            for p in group.get("pronunciations") or []:
                pos = p.get("positions")
                if p.get("type") == "pitch-accent" and isinstance(pos, int) and pos not in pitches:
                    pitches.append(pos)
        freqs = []
        named = set()
        for f in entry.get("frequencies") or []:
            name = f.get("dictionaryAlias") or f.get("dictionary")
            if f.get("headwordIndex", 0) != 0 or name in named:
                continue
            named.add(name)
            freqs.append({"name": name, "value": str(f.get("displayValue") or f.get("frequency"))})
        out.append({
            "term": head.get("term"),
            "reading": head.get("reading"),
            "pitches": pitches,
            "freqs": freqs,
            "dicts": [d for d in dicts if d["items"]],
            "gloss": default[:300],
            "glossFrom": default_from,
            "matched": matched,
        })
        if len(out) >= limit:
            break
    return out


# ---------------------------------------------------------------- upstream calls


def request(addr, method: str, path: str, body: bytes | None = None, headers=None, timeout: float = 15.0):
    """One HTTP request to a local service; returns (status, bytes). Raises UpstreamError when down."""
    conn = http.client.HTTPConnection(addr[0], addr[1], timeout=timeout)
    try:
        conn.request(method, path, body=body, headers=headers or {})
        resp = conn.getresponse()
        return resp.status, resp.read()
    except (OSError, http.client.HTTPException) as exc:
        name = {CORE_URL: "JuraCore", YOMITAN_URL: "the Yomitan API"}.get(tuple(addr), "a service")
        raise UpstreamError(f"{name} is not answering at {addr[0]}:{addr[1]} ({exc.__class__.__name__})", 503) from exc
    finally:
        conn.close()


def yomitan(action: str, payload: dict, timeout: float = 20.0):
    status, data = request(YOMITAN_URL, "POST", "/" + action, json.dumps(payload).encode(),
                           {"Content-Type": "application/json"}, timeout)
    if status != 200:
        raise UpstreamError(f"Yomitan {action} answered {status} (is Firefox with Yomitan open?)")
    return json.loads(data)


# ---------------------------------------------------------------- retries


def is_transient(exc: Exception) -> bool:
    """Worth trying again: a service unreachable, timed out or failing (5xx), not a refusal (4xx)."""
    return isinstance(exc, UpstreamError) and exc.status >= 500


def backoff_delay(attempt: int, base: float, factor: float, max_delay: float, rand=random.random) -> float:
    """Seconds before retry number `attempt` (0 = the first retry), with ±20% jitter."""
    return min(max_delay, base * factor ** attempt) * (0.8 + 0.4 * rand())


def retry(fn, tries: int = 2, base: float = 1.0, factor: float = 2.0, max_delay: float = 8.0,
          sleep=time.sleep, rand=random.random):
    """Call fn(); on a transient failure wait (1, 2, 4 … s by default) and call it again, `tries`
    more times at most. A permanent failure, or the last transient one, is raised."""
    for attempt in range(tries + 1):
        try:
            return fn()
        except Exception as exc:
            if attempt >= tries or not is_transient(exc):
                raise
            delay = backoff_delay(attempt, base, factor, max_delay, rand)
            log.info("retrying in %.1f s after: %s", delay, exc)
            sleep(delay)
    raise AssertionError("unreachable")


# ---------------------------------------------------------------- JuraCore, API v1
#
# JuraCore (http://127.0.0.1:8780) transcribes, cuts the clips and pictures, reads the deck and
# writes every card; the portal is one of its clients. It is a native program on this computer:
# it asks for access once, as "Shisu-ko portal", keeps the token JuraCore hands out in a file only
# this user can read (CORE_STATE_PATH, 0600), and sends no Origin, so the token is bound to "a
# program on this computer" and refused when a browser presents it. The phone never sees the
# token, a JuraCore session id or JuraCore's address: it talks to the portal alone, and the core
# stays on loopback.

CORE_NAME = "Shisu-ko portal"
CORE_DESCRIPTION = "The phone portal: Japanese subtitles and mining on a phone or tablet, through this computer."
# What the portal does: sessions and cues (transcribe), the deck's rows and the card templates
# (anki.read), cards (anki.write). Not `media`: JuraCore cuts a card's clip and picture itself.
CORE_SCOPES = ("transcribe", "anki.read", "anki.write")
CORE_STATE_PATH = SHISUKO_HOME / "portal-juracore.json"
CORE_POLL_SECONDS = 2.0  # the access loop: a pending request's poll, an offline core's retry
CORE_INFO_SECONDS = 60.0  # how long a /v1/info answer (its capabilities) is believed
CORE_LOOPBACK = {"127.0.0.1", "localhost", "::1"}
TOKEN_RE = re.compile(r"^jct_[0-9a-f]{64}$")
REQUEST_ID_RE = re.compile(r"^r_[0-9a-f]{32}$")
SECRET_RE = re.compile(r"^jcr_[0-9a-f]{64}$")
CONTRACT_RE = re.compile(r"^1\.[0-9]+$")
SESSION_ID_RE = re.compile(r"^s_[0-9a-f]{32}$")
GRANT_RE = re.compile(r"^g_[0-9a-f]{32}$")
SOURCE_ID_RE = re.compile(r"^src_[0-9a-f]{32}$")
# /v1/info's open sets: a word in one is a kind (or need, or action) this JuraCore serves.
CORE_KIND_LISTS = ("source_kinds", "view_kinds", "needs", "actions")
PROOF_CONTEXT = "juracore-proof-v1"
SOCKET_NAME = "juracore.sock"
# What the page is told about an access the portal does not have yet.
CORE_WAITING = {
    "offline": "JuraCore is not running on this computer",
    "contract": "this JuraCore speaks another API version",
    "waiting": "Waiting for JuraCore access: allow “Shisu-ko portal” in JuraCore",
    "denied": "JuraCore refused the portal access",
    "error": "JuraCore refused the access request",
    "unverified": "JuraCore could not be verified: another program may hold its port",
}


class CoreError(UpstreamError):
    """JuraCore answered with an error envelope (or not at all: code `offline`). `status` is
    JuraCore's own HTTP status; the handlers decide what the page gets."""

    def __init__(self, code: str, message: str, status: int, retry_after=None, details=None):
        super().__init__(message, status)
        self.code = code
        self.retry_after = retry_after
        self.details = details if isinstance(details, dict) else {}


def write_private_json(path: Path, data) -> None:
    """atomic_write_json() for a secret: the temporary file is made 0600 before its first byte,
    then renamed into place (trust.md's rule for JuraCore's own credential file)."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump(data, fh)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp, path)


def core_address(value: str) -> tuple[str, int]:
    """--core host:port, on this computer only: JuraCore binds loopback, and a token sent anywhere
    else would leave the machine."""
    host, _, port = value.rpartition(":")
    host = host.strip("[]") or "127.0.0.1"
    if host not in CORE_LOOPBACK:
        raise argparse.ArgumentTypeError(f"{value!r}: JuraCore runs on this computer (127.0.0.1, localhost or [::1])")
    try:
        return host, int(port)
    except ValueError:
        raise argparse.ArgumentTypeError(f"{value!r}: host:port please") from None


def juracore_data_dir() -> Path:
    """JuraCore's data folder, chosen as the daemon chooses it (util.rs default_data_dir()):
    JURACORE_HOME, else the platform's per-user application data."""
    if os.environ.get("JURACORE_HOME"):
        return Path(os.environ["JURACORE_HOME"])
    if sys.platform == "win32":
        return Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local") / "JuraCore"
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "JuraCore"
    return Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local" / "share") / "juracore"


def default_core_socket() -> Path | None:
    """<data>/juracore.sock, where JuraCore serves native programs on Unix; none on Windows."""
    return None if sys.platform == "win32" else juracore_data_dir() / SOCKET_NAME


def proof_mac(credential: str, name: str, nonce: str, port: int) -> str:
    """trust.md, "Proving the server": HMAC-SHA256 keyed with the credential's SHA-256 (the hash
    the daemon keeps), over "juracore-proof-v1\n<name>\n<nonce>\n<port>", hex. The credential is
    a token and its grant, or an access request's poll secret and the request's id."""
    key = hashlib.sha256(credential.encode()).digest()
    return hmac.new(key, f"{PROOF_CONTEXT}\n{name}\n{nonce}\n{port}".encode(), hashlib.sha256).hexdigest()


class UnixHTTPConnection(http.client.HTTPConnection):
    """HTTP over JuraCore's Unix socket: only this user can open it, so reaching it is the proof."""

    def __init__(self, path, timeout: float):
        super().__init__("localhost", timeout=timeout)
        self.unix_path = str(path)

    def connect(self) -> None:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(self.timeout)
        try:
            sock.connect(self.unix_path)
        except OSError:
            sock.close()
            raise
        self.sock = sock


def unix_request(path, method: str, url: str, body: bytes | None = None, headers=None, timeout: float = 15.0):
    """request() over a Unix socket: (status, bytes), or UpstreamError when nothing answers."""
    conn = UnixHTTPConnection(path, timeout)
    try:
        conn.request(method, url, body=body, headers=headers or {})
        resp = conn.getresponse()
        return resp.status, resp.read()
    except (OSError, http.client.HTTPException) as exc:
        raise UpstreamError(f"JuraCore is not answering on {path} ({exc.__class__.__name__})", 503) from exc
    finally:
        conn.close()


class Core:
    """The portal's side of JuraCore's access flow, and every request to it.

    `state` is offline (nothing answers), contract (not API 1.x), waiting (a request is pending,
    or about to be made), denied (the viewer said no: asked again only from the page, ask_again()),
    error (the request itself was refused), unverified (something answered on the port and could
    not prove it is JuraCore: no token goes there) or online (a token). A 401 drops the token and
    asks again at once: an Allow once that ran out, a revocation, a restarted JuraCore.

    The way in (trust.md, "Proving the server"): JuraCore's Unix socket when it exists and belongs
    to this user, which needs no proof; else TCP, where the token goes only after the daemon proved,
    for a fresh nonce, that it holds the token's hash (prove()). The proof is asked before the first
    token-bearing request and again after any failed connect: a daemon that went away may come back
    as something else."""

    def __init__(self, addr=CORE_URL, path: Path = CORE_STATE_PATH, transport=None, clock=time.monotonic,
                 socket_path=None, unix_transport=None):
        self.addr = tuple(addr)
        self.path = path
        self.transport = transport or request
        self.socket_path = Path(socket_path) if socket_path else None
        self.unix_transport = unix_transport or unix_request
        self.proven = False  # the TCP peer proved itself for the token held
        self.clock = clock
        self.lock = threading.Lock()
        self.wake = threading.Event()
        self.state = "offline"
        self.token = self.grant = None
        self.scopes: list[str] = []
        self.pending = None  # {id, secret}: the access request being polled
        self.error = None
        self.info = None
        self.info_at = -math.inf
        self.ask_after = -math.inf  # a 429's retry_after
        self.logged = None  # the last state logged, so each change is logged once
        self.load()

    # ---- the token file

    def where(self) -> str:
        host, port = self.addr
        return f"{host if ':' not in host else f'[{host}]'}:{port}"

    def load(self) -> None:
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return
        if not isinstance(data, dict) or data.get("core") != self.where():
            return  # another JuraCore's token, or none: ask this one
        if isinstance(data.get("token"), str) and TOKEN_RE.match(data["token"]):
            self.token, self.grant = data["token"], data.get("grant")
            self.scopes = [s for s in data.get("scopes") or [] if s in CORE_SCOPES]
        pending = data.get("request")
        if (isinstance(pending, dict) and REQUEST_ID_RE.match(str(pending.get("id")))
                and SECRET_RE.match(str(pending.get("secret")))):
            self.pending = {"id": pending["id"], "secret": pending["secret"]}

    def save(self) -> None:
        data = {"core": self.where(), "token": self.token, "grant": self.grant, "scopes": self.scopes,
                "request": self.pending}
        try:
            write_private_json(self.path, data)
        except OSError as exc:
            log.warning("JuraCore: could not keep the access in %s: %s", self.path, exc)

    # ---- one request

    def call(self, method: str, path: str, body=None, *, auth: bool = True, bearer=None, timeout: float = 15.0):
        """(status, JSON answer) for a 2xx; any other answer raises CoreError with JuraCore's code.
        No Origin is ever sent: the portal is a program on this computer."""
        headers = {}
        data = None
        if body is not None:
            data = json.dumps(body, ensure_ascii=False).encode()
            headers["Content-Type"] = "application/json"
        token = bearer or (self.token if auth else None)
        if auth and not token:
            raise CoreError("unauthorized", CORE_WAITING.get(self.state, CORE_WAITING["waiting"]), 401)
        via_socket = self.socket_ready()
        if token and bearer is None and not via_socket and not self.proven:
            self.prove(token)  # raises: no token goes to a peer that did not prove itself
        # A poll secret (`bearer`) is proved for by poll() itself, before every poll over TCP.
        if token:
            headers["Authorization"] = f"Bearer {token}"
        try:
            if via_socket:
                status, raw = self.unix_transport(self.socket_path, method, path, data, headers, timeout)
            else:
                status, raw = self.transport(self.addr, method, path, data, headers, timeout)
        except UpstreamError as exc:
            if isinstance(exc.__cause__, TimeoutError):
                # JuraCore is there but slow (a mine waiting on Anki): not a reason to call it gone.
                raise CoreError("timeout", f"JuraCore did not answer {method} {path} in {timeout:.0f} s", 504) from exc
            self.went_offline()
            raise CoreError("offline", str(exc), 503) from exc
        try:
            payload = json.loads(raw) if raw else None
        except ValueError:
            payload = None
        if 200 <= status < 300:
            return status, payload
        err = payload.get("error") if isinstance(payload, dict) and isinstance(payload.get("error"), dict) else {}
        code = err.get("code") if isinstance(err.get("code"), str) else str(status)
        message = err.get("message") if isinstance(err.get("message"), str) else f"JuraCore answered {status}"
        if status == 401 and auth and bearer is None:
            self.drop(token)
        raise CoreError(code, message, status, err.get("retry_after"), err.get("details"))

    def socket_ready(self) -> bool:
        """JuraCore's socket exists, is a socket, and belongs to this user."""
        if not self.socket_path:
            return False
        try:
            st = self.socket_path.stat()
        except OSError:
            return False
        return stat.S_ISSOCK(st.st_mode) and (not hasattr(os, "getuid") or st.st_uid == os.getuid())

    def prove(self, token: str) -> None:
        """GET /v1/proof without a token, for a fresh nonce; only a MAC keyed with the token's hash,
        for this grant and this port, lets the token go. Anything else is `unverified`."""
        grant = self.grant
        if not (isinstance(grant, str) and GRANT_RE.match(grant)):
            # A token without its grant cannot be proved for: ask for access anew.
            log.warning("JuraCore: the token's grant is unknown, so it cannot be proved for; asking for access again")
            self.drop(token)
            raise CoreError("unauthorized", CORE_WAITING["waiting"], 401)
        if self.proof("grant", grant, token) == "unknown":
            # JuraCore knows no such grant (revoked, or an Allow once ended while it was down).
            self.drop(token)
            raise CoreError("unauthorized", CORE_WAITING["waiting"], 401)
        with self.lock:
            self.proven = True
            if self.state == "unverified":
                self.state = "online"
        self.note()

    def proof(self, kind: str, name: str, credential: str) -> str:
        """One GET /v1/proof?<kind>=<name>&nonce= over TCP, with a fresh nonce: "ok" when the MAC
        is the one only a holder of the credential's hash can make, "unknown" when JuraCore says
        it holds no such grant or request (404 not_found). Anything else marks the peer
        `unverified` and raises: the credential never goes to it."""
        nonce = secrets.token_hex(32)
        query = urllib.parse.urlencode({kind: name, "nonce": nonce})
        try:
            status, raw = self.transport(self.addr, "GET", f"/v1/proof?{query}", None, {}, 5.0)
        except UpstreamError as exc:
            self.went_offline()
            raise CoreError("offline", str(exc), 503) from exc
        try:
            answer = json.loads(raw) if raw else {}
        except ValueError:
            answer = {}
        if not isinstance(answer, dict):
            answer = {}
        if status == 404 and (answer.get("error") or {}).get("code") == "not_found":
            return "unknown"
        mac = answer.get("mac")
        port = self.addr[1]
        if (status == 200 and answer.get(kind) == name and answer.get("port") == port and isinstance(mac, str)
                and hmac.compare_digest(mac, proof_mac(credential, name, nonce, port))):
            return "ok"
        with self.lock:
            self.proven = False
            self.state = "unverified"
        self.note()
        raise CoreError("unverified", CORE_WAITING["unverified"], 503)

    def went_offline(self) -> None:
        with self.lock:
            self.info = None
            self.proven = False
            self.state = "offline"
        self.note()
        self.wake.set()  # the access loop looks again now, not after its online rest

    def drop(self, token) -> None:
        """The token stopped working (401): forget it and ask again at once."""
        with self.lock:
            if token != self.token:
                return  # another thread already dropped it
            self.token = self.grant = None
            self.scopes = []
            self.proven = False
            self.state = "waiting"
        log.warning("JuraCore no longer accepts the portal's token (revoked, an Allow once that ended, "
                    "or a restart); asking for access again")
        self.save()
        self.wake.set()

    # ---- what JuraCore can do

    def refresh_info(self, force: bool = False):
        with self.lock:
            fresh = self.info is not None and self.clock() - self.info_at < CORE_INFO_SECONDS
        if fresh and not force:
            return self.info
        _, info = self.call("GET", "/v1/info", auth=False, timeout=5)
        ok = (isinstance(info, dict) and info.get("service") == "juracore"
              and CONTRACT_RE.match(str(info.get("contract"))) and isinstance(info.get("capabilities"), list)
              and all(isinstance(info.get(name), list) for name in CORE_KIND_LISTS))
        with self.lock:
            self.info = info if ok else None
            self.info_at = self.clock()
            if not ok:
                self.state = "contract"
            elif self.state in ("offline", "contract") or (self.state == "unverified" and self.socket_ready()):
                # Over TCP, `unverified` stays until a proof holds (prove(), poll()): an /v1/info
                # answer proves nothing, since anything on the port can give one.
                self.state = "online" if self.token else "waiting"
        self.note()
        return self.info

    def has(self, capability: str) -> bool:
        """A capability, or "<list>:<word>" for a word of one of /v1/info's open sets
        (`source_kinds:youtube`, `view_kinds:cues`, `needs:around`, `actions:anki.mine`)."""
        info = self.info
        if not info:
            return False
        name, _, word = capability.partition(":")
        if word and name in CORE_KIND_LISTS:
            return word in (info.get(name) or [])
        return capability in info.get("capabilities", [])

    def require(self, scope: str, *capabilities: str) -> None:
        """Raise CoreError unless the portal holds a token with `scope` and JuraCore advertises
        every capability (has()'s names): the page then says what is missing instead of waiting."""
        if self.state != "online" or not self.token:
            raise CoreError("unauthorized", CORE_WAITING.get(self.state, CORE_WAITING["waiting"]), 401)
        if scope not in self.scopes:
            raise CoreError("scope_denied", f"JuraCore did not allow the portal {scope}", 403, details={"scope": scope})
        for capability in capabilities:
            if not self.has(capability):
                raise CoreError("not_implemented", f"JuraCore cannot do {capability} yet", 501,
                                details={"capability": capability})

    def public(self) -> dict:
        """What the page and /api/health may know: never the token or the request's secret."""
        with self.lock:
            info = self.info or {}
            return {"state": self.state, "message": CORE_WAITING.get(self.state) if self.state != "online" else None,
                    "request": self.pending["id"] if self.pending and self.state == "waiting" else None,
                    "error": self.error, "version": info.get("version"), "contract": info.get("contract"),
                    "capabilities": list(info.get("capabilities") or []), "scopes": list(self.scopes),
                    **{name: list(info.get(name) or []) for name in CORE_KIND_LISTS}}

    def note(self) -> None:
        """Log each change of state once, with what to do."""
        with self.lock:
            key = (self.state, self.pending["id"] if self.pending else None)
            if key == self.logged:
                return
            self.logged = key
            state, pending = self.state, self.pending
        where = f"http://{self.where()}"
        if state == "online":
            log.info("JuraCore at %s: access granted (%s)", where, ", ".join(self.scopes))
        elif state == "offline":
            log.warning("JuraCore is not answering at %s; start it, and the portal connects by itself", where)
        elif state == "contract":
            log.error("JuraCore at %s does not speak API 1.x; update the portal or JuraCore", where)
        elif state == "waiting" and pending:
            log.warning("waiting for JuraCore access: allow \"%s\" in JuraCore, or run "
                        "`juracore clients approve %s --always`", CORE_NAME, pending["id"])
        elif state == "denied":
            log.warning("JuraCore refused the portal access; ask again from the page's home screen, or restart the portal")
        elif state == "error":
            log.error("JuraCore refused the access request: %s", self.error)
        elif state == "unverified":
            log.error("JuraCore could not be verified at %s: no token was sent (another program may hold "
                      "the port; start JuraCore, or stop that program)", where)

    # ---- the access flow

    def step(self) -> None:
        """One turn of the access loop: learn what JuraCore is, then ask, poll or rest."""
        try:
            self.refresh_info()
        except CoreError:
            return  # offline: tried again on the next turn
        with self.lock:
            state, pending, token = self.state, self.pending, self.token
        if state in ("online", "unverified") and token and not self.proven and not self.socket_ready():
            try:
                self.prove(token)  # before any request needs the token, and to leave `unverified`
            except CoreError:
                pass
            return
        if state in ("online", "contract", "denied", "error"):
            return
        try:
            if pending:
                self.poll(pending)
            elif self.clock() >= self.ask_after:
                self.ask()
        except CoreError as exc:
            if exc.code != "offline":
                log.warning("JuraCore access: %s (%s)", exc, exc.code)
        self.note()

    def ask(self) -> None:
        body = {"name": CORE_NAME, "description": CORE_DESCRIPTION, "scopes": list(CORE_SCOPES)}
        try:
            _, answer = self.call("POST", "/v1/clients/request", body, auth=False, timeout=10)
        except CoreError as exc:
            if exc.code == "rate_limited":
                wait = exc.retry_after if isinstance(exc.retry_after, (int, float)) else 60
                with self.lock:
                    self.ask_after = self.clock() + wait
                log.warning("JuraCore asks the portal to wait %.0f s before asking for access again", wait)
                return
            if exc.status == 400:
                with self.lock:
                    self.state, self.error = "error", str(exc)
            raise
        if not (isinstance(answer, dict) and REQUEST_ID_RE.match(str(answer.get("id")))
                and SECRET_RE.match(str(answer.get("secret")))):
            raise CoreError("internal", "JuraCore's access answer is off the contract", 502)
        with self.lock:
            self.pending = {"id": answer["id"], "secret": answer["secret"]}
            self.state = "waiting"
        self.save()

    def poll(self, pending: dict) -> None:
        # Over TCP the secret goes only to a daemon that proved, for a fresh nonce, that it holds
        # the secret's hash: a squatter on the port must not collect it and wait for the approval.
        if not self.socket_ready():
            if self.proof("request", pending["id"], pending["secret"]) == "unknown":
                self.forget_request()  # a restarted JuraCore forgot it: ask anew
                return
            with self.lock:
                if self.state == "unverified":
                    self.state = "waiting"
        try:
            _, answer = self.call("GET", f"/v1/clients/request/{pending['id']}", auth=False,
                                  bearer=pending["secret"], timeout=10)
        except CoreError as exc:
            if exc.code == "not_found":  # a restarted JuraCore forgot it: ask anew
                self.forget_request()
                return
            raise
        status = answer.get("status") if isinstance(answer, dict) else None
        if status == "approved":
            token = answer.get("token")
            if not (isinstance(token, str) and TOKEN_RE.match(token)):
                # The token is in exactly one answer, and this was not it (lost to a crash): ask anew.
                self.forget_request()
                return
            grant = answer.get("grant") if isinstance(answer.get("grant"), dict) else {}
            scopes = [s for s in grant.get("scopes") or CORE_SCOPES if s in CORE_SCOPES]
            with self.lock:
                self.token, self.grant, self.scopes = token, grant.get("id"), scopes
                self.pending, self.state, self.error, self.proven = None, "online", None, False
            self.save()
        elif status == "denied":
            with self.lock:
                self.pending, self.state = None, "denied"
            self.save()
        elif status == "expired":
            self.forget_request()  # "not now", never "allow": the next turn asks again
        # pending: the next turn polls again

    def forget_request(self) -> None:
        with self.lock:
            self.pending = None
            if self.state != "online":
                self.state = "waiting"
        self.save()

    def ask_again(self) -> None:
        """The viewer's "Ask again" after a deny or a refused request."""
        with self.lock:
            if self.state in ("denied", "error"):
                self.state, self.error, self.ask_after = "waiting", None, -math.inf
        self.wake.set()

    def run(self) -> None:
        while True:
            try:
                self.step()
            except Exception:  # noqa: BLE001 - the loop must outlive any one bad answer
                log.exception("JuraCore access loop")
            # A wake set by this turn itself (offline) must not skip the rest; one set by a request
            # while resting (a 401, JuraCore gone) ends it.
            self.wake.clear()
            with self.lock:
                online = self.state == "online"
            self.wake.wait(CORE_INFO_SECONDS if online else CORE_POLL_SECONDS)


# ---------------------------------------------------------------- JuraCore sessions, as the page sees them
#
# The page holds a list of cues under small numeric ids and applies what changed; JuraCore's session
# reads one view, `subs` (cues with their word timings), whose items carry string ids
# ("<result tag>:<cue id>"). A ViewerSession is one JuraCore session (one page, one video) and the
# translation between the two: each item id gets a page id that is never reused within the
# session. The page echoes the view's cursor of the last answer it applied, and the portal passes
# it on as it is, so a lost answer costs one full resend, never a wrong set. The page names the
# session it holds (`key`); a new key (JuraCore closed the session, the portal restarted) makes the
# page drop every cue and start over.

VIEW = "subs"  # the session's one view: cues, with word timings for the lyrics view's words
VIEW_SPEC = {"kind": "cues", "words": True}
VIEW_CURSOR_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,64}$")  # a cursor the page echoes, opaque to both
SESSION_IDLE_SECONDS = 180  # no sync for this long: the portal closes the session
SESSIONS_MAX = 16  # JuraCore allows 32 per grant; the oldest goes first
DECK_ASK_SECONDS = 5  # a page's deck is asked for at most this often
DECK_CHECK_SECONDS = 30  # the in-deck check's own copy of the rows
# How long one mine asks again while JuraCore answers 202 (JuraCore itself waits up to 20 s before
# each), within the page's 90 s deadline; then the page asks again with the same job.
MINE_WAIT_SECONDS = 45


class ViewerSession:
    def __init__(self, viewer: str, video_id: str, sid: str, source: str, language, clock=time.monotonic):
        self.key = secrets.token_hex(8)
        self.viewer, self.video_id, self.sid, self.source, self.language = viewer, video_id, sid, source, language
        self.clock = clock
        self.used = clock()
        self.deck_at = -math.inf
        self.lock = threading.Lock()
        self.page_ids: dict[str, int] = {}  # item id -> page id, never reused here
        self.refs: dict[int, str] = {}  # page id -> item id
        self.held: set[str] = set()  # the item ids of the page's set

    def page_id(self, item: str) -> int:
        if item not in self.page_ids:
            self.page_ids[item] = len(self.page_ids) + 1
            self.refs[self.page_ids[item]] = item
        return self.page_ids[item]

    def apply(self, diff: dict) -> dict:
        """The `subs` view's diff ({cursor, full, remove: [item ids], add: [items]}) -> the page's
        {cursor, full, remove: [page ids], add: [cues]}. An item whose content changed comes as a
        remove and an add of the same id, which the page applies as a replacement."""
        full = bool(diff.get("full"))
        remove = []
        if full:
            self.held = set()
        else:
            for item in diff.get("remove") or []:
                if item in self.held:
                    self.held.discard(item)
                    remove.append(self.page_ids[item])
        add = []
        for cue in diff.get("add") or []:
            item = cue.get("id") if isinstance(cue, dict) else None
            if not isinstance(item, str) or not item:
                continue
            page = self.page_id(item)
            self.held.add(item)
            out = {"id": page, "start": cue.get("start"), "end": cue.get("end"), "text": cue.get("text")}
            if isinstance(cue.get("words"), list):
                out["words"] = cue["words"]
            add.append(out)
        cursor = diff.get("cursor")
        return {"cursor": cursor if isinstance(cursor, str) and VIEW_CURSOR_RE.match(cursor) else None,
                "full": full, "remove": remove, "add": add}

    def selection_item(self, page_id) -> str | None:
        """The view item a mine names; None when the page's id is not one this session holds now
        (a stale line: the page must refetch). JuraCore checks the item again before any write."""
        item = self.refs.get(page_id) if isinstance(page_id, int) and not isinstance(page_id, bool) else None
        return item if item in self.held else None


def merged_spans(spans) -> list[list[float]]:
    """Coverage spans of every result as one sorted list; spans that touch become one range."""
    out = []
    for a, b in sorted((float(s[0]), float(s[1])) for s in spans if isinstance(s, (list, tuple)) and len(s) == 2):
        if out and a <= out[-1][1] + 0.05:
            out[-1][1] = max(out[-1][1], b)
        else:
            out.append([a, b])
    return out


def page_sync(sess: ViewerSession, answer: dict, transcription: bool) -> dict:
    """A JuraCore sync answer as the page reads it: the session's state (lib.js statusText()
    words its known values; `done` and `working` decide the rest), and the cue diff in page ids."""
    source = answer.get("source") or {}
    language = answer.get("language") or {}
    status = answer.get("status") if isinstance(answer.get("status"), dict) else {}
    error = status.get("error")
    # A notice whose model served nobody is a problem worth saying; one another model covered is not.
    stuck = next((n for n in answer.get("notices") or [] if isinstance(n, dict) and n.get("actual") is None), None)
    diff = (answer.get("views") or {}).get(VIEW)
    reply = {
        "ok": True,
        "session": sess.key,
        "status": status.get("state") if isinstance(status.get("state"), str) else None,
        "done": status.get("done") is True,
        "working": status.get("working") is True,
        "error": error.get("message") if isinstance(error, dict) else None,
        "title": source.get("title"),
        "duration": source.get("duration"),
        "live": bool(source.get("live")),
        "busy": bool(answer.get("busy")),
        "language": sess.language,
        "language_paused": bool(language.get("paused")),
        "heard": language.get("heard"),
        "covered": merged_spans(c.get("span") for c in answer.get("coverage") or [] if isinstance(c, dict)),
        "model_error": stuck.get("message") if stuck else None,
        "transcription": transcription,
        "cues": sess.apply(diff if isinstance(diff, dict) else {}),
    }
    if reply["status"] == "error":
        for key in ("retrying", "retry_in"):
            if key in status:
                reply[key] = status[key]
    return reply


def apply_deck(held: dict, answer: dict) -> dict:
    """The rows held after a GET /v1/deck answer: {token, status, rows (id -> row)}, as lib.js
    applyDeck() keeps them for the page."""
    if not isinstance(answer, dict) or not isinstance(answer.get("token"), str):
        return held
    if answer.get("unchanged"):
        return {**held, "token": answer["token"]}
    status = answer.get("status") if isinstance(answer.get("status"), str) else "error"
    rows = {} if status != "ok" or answer.get("full") else dict(held.get("rows") or {})
    if status == "ok":
        for row in answer.get("notes") or []:
            if isinstance(row, list) and len(row) == 5 and isinstance(row[0], int) and isinstance(row[1], str) and row[1]:
                rows[row[0]] = row
        for note in answer.get("removed") or []:
            rows.pop(note, None)
    return {"token": answer["token"], "status": status, "rows": rows}


def supports_juracore() -> bool:
    """Whether an installer exists for this system, for offline guidance."""
    return (sys.platform.startswith("linux") or sys.platform == "win32") and (
        platform.machine().lower() in ("x86_64", "amd64")
    )


def core_hint(core: dict) -> str | None:
    """What to do about JuraCore, for the home screen; None when nothing is missing."""
    state = core.get("state")
    if state == "offline":
        if not supports_juracore():  # bridge: keep the old server instructions
            return LEGACY.OFFLINE_HINT
        return "Start JuraCore on this computer: the portal connects to it by itself."
    if state == "contract":
        return "This JuraCore speaks another API version: update the portal or JuraCore."
    if state == "waiting":
        how = f" or run: juracore clients approve {core['request']} --always" if core.get("request") else ""
        return f"Allow “{CORE_NAME}” in JuraCore (its window or tray){how}"
    if state == "denied":
        return "JuraCore refused the portal. Ask again, then allow it in JuraCore."
    if state == "error":
        return f"JuraCore refused the access request: {core.get('error')}"
    if state == "unverified":
        return "JuraCore could not be verified: something else answers on its port, so the portal sends it nothing. Start JuraCore, or stop that program."
    capabilities = set(core.get("capabilities") or [])
    if "transcription" not in capabilities:
        return "JuraCore has no transcription engine yet: no subtitles will come."
    if "mining.create" not in capabilities or "anki.mine" not in (core.get("actions") or []):
        return "JuraCore cannot create cards yet: mining is off."
    return None


def operation_answer(op: dict, term: str) -> tuple[int, dict]:
    """A finished JuraCore mining operation as the page's mine answer: (HTTP status, body)."""
    outcome, error = op.get("outcome"), op.get("error") if isinstance(op.get("error"), dict) else {}
    if op.get("state") == "done" and outcome == "duplicate":
        return 409, {"ok": False, "duplicate": True, "note": op.get("note_id"), "error": f"{term} is already in the deck"}
    if op.get("state") == "done":
        return 200, {"ok": True, "note": op.get("note_id"), "word": term, "fields": op.get("fields") or [],
                     "media": op.get("media") or [], "warnings": op.get("warnings") or []}
    code = error.get("code") or "internal"
    message = error.get("message") or "JuraCore could not add the card"
    # A failed operation is final: asked again with its id, JuraCore answers the same failure. A
    # retry is a new operation (no card was written), except after an uncertain write, whose id
    # makes JuraCore look for the note again before any new write.
    return 422, {"ok": False, "final": True, "retry_same": code == "uncertain", "code": code, "error": message,
                 "anki_down": code == "anki_unavailable"}


class Services:
    """The state the portal keeps between requests: caches and the owner allowlist."""

    def __init__(self, args):
        self.args = args
        self.lock = threading.Lock()
        self.owners: set[str] = set()
        self.owners_at = 0.0
        self.audio_cache: dict[tuple, dict] = {}
        self.watch = WatchReporter(watch_history_state(getattr(args, "watch_history", "off"))[0])
        self.hls = HlsProxy(capture_tracking=self.watch.mode == "on", on_tracking=self.watch.set_tracking)
        self.state = PortalState()
        self.positions = self.state
        self.core = Core(getattr(args, "core", None) or CORE_URL, socket_path=getattr(args, "core_socket", None))
        self.sessions: dict[tuple, ViewerSession] = {}  # (viewer, video id) -> its JuraCore session
        self.operations: dict[str, tuple[float, dict]] = {}  # job id -> (when, the POST /v1/actions/anki.mine body)
        self.operation_locks: dict[str, threading.Lock] = {}
        self.template_cache = None  # (when, JuraCore's templates)
        self.deck_rows: dict = {}  # the in-deck check's rows: {template, token, status, rows, at}
        self.mining_file = None  # portal.json's keys, read at start
        self.pairing = None
        self.public_url = None
        self.language_code = None  # the subtitle language of the last session JuraCore opened
        self.pair_hits: dict[str, list[float]] = {}
        self.pair_total: list[float] = []
        # Bridge to the Shisu-ko server: delete with server/. Only a portal started by main() names
        # the server (--server), so a Services built without it never falls back.
        server = getattr(args, "server", None)
        self.legacy = None
        if server:
            self.legacy = LEGACY.Legacy(self, THIS_MODULE, service_address(server, LEGACY.SERVER_URL),
                                        service_address(getattr(args, "anki", None) or "", LEGACY.ANKI_URL))

    def bridged(self) -> bool:
        """Bridge to the Shisu-ko server: delete with server/. True while JuraCore does not answer
        and the old server does; JuraCore wins whenever it answers."""
        return self.legacy is not None and self.legacy.active()

    # ---- who may use the portal
    #
    # Loopback always. In lan mode, a device holding a token from pairing. In tailscale mode, the
    # tailnet devices of this machine's own Tailscale user (a paired device too, should it have one).

    def authorize(self, addr: str, token) -> str:
        """"ok", "unpaired" (lan mode, no valid token: may pair) or "forbidden"."""
        if ip_allowed(addr, set()):
            return "ok"
        if self.args.mode in ("lan", "tailscale") and self.state.device_for(token):
            return "ok"
        if self.args.mode == "tailscale" and self.allowed(addr):
            return "ok"
        return "unpaired" if self.args.mode == "lan" else "forbidden"

    def new_pairing(self) -> None:
        """A fresh one-time pairing secret: a long one for the URL and QR code, an 8-digit one to
        type in (an iPhone home-screen app has its own cookies, apart from Safari's)."""
        with self.lock:
            self.pairing = {"long": secrets.token_urlsafe(24), "short": f"{secrets.randbelow(10**8):08d}",
                            "until": time.time() + PAIRING_TTL}
        self.print_pairing()

    def print_pairing(self) -> None:
        if not self.public_url:
            return
        url = f"{self.public_url}/pair?code={self.pairing['long']}"
        try:
            from qr import qr_text  # portal/qr.py, next to this file

            code = qr_text(url)
        except Exception as exc:  # noqa: BLE001 - the QR code is a convenience; the URL is enough
            log.info("no QR code: %s", exc)
            code = ""
        print(f"\nPair a phone or tablet: open this link on it (one use, {PAIRING_TTL // 60} minutes)\n\n  {url}\n", flush=True)
        if code:
            print(code, flush=True)
        print(f"or type this code on the portal's page there: {self.pairing['short'][:4]} {self.pairing['short'][4:]}\n", flush=True)

    def pair_limited(self, addr: str) -> bool:
        """At most PAIR_PER_IP tries a minute from one address and PAIR_GLOBAL from all of them."""
        now = time.time()
        with self.lock:
            hits = [t for t in self.pair_hits.get(addr, []) if now - t < 60]
            total = [t for t in self.pair_total if now - t < 60]
            if len(hits) >= PAIR_PER_IP or len(total) >= PAIR_GLOBAL:
                self.pair_hits[addr], self.pair_total = hits, total
                return True
            self.pair_hits[addr] = hits + [now]
            self.pair_total = total + [now]
            return False

    def pair(self, code: str, user_agent: str):
        """A device token for a valid pairing code (either form), or None. A code works once."""
        with self.lock:
            pairing = self.pairing
            if not pairing or time.time() > pairing["until"]:
                expired = True
                ok = False
            else:
                expired = False
                given = re.sub(r"\s+", "", str(code or ""))
                ok = secrets.compare_digest(given, pairing["long"]) or secrets.compare_digest(given, pairing["short"])
                if ok:
                    self.pairing = None
        if expired and self.args.mode == "lan":
            self.new_pairing()  # the old one ran out: the terminal shows a new one
            return None
        if not ok:
            return None
        token = self.state.add_device(device_name(user_agent))
        log.info("paired a new device: %s", device_name(user_agent))
        self.new_pairing()  # the next device gets a code of its own
        return token

    # ---- the Tailscale owner allowlist

    def refresh_owners(self) -> None:
        try:
            out = subprocess.run([self.args.tailscale_bin, "status", "--json"], capture_output=True, timeout=10, check=True).stdout
            owners = owner_ips(json.loads(out))
        except (OSError, subprocess.SubprocessError, ValueError) as exc:
            log.warning("tailscale status failed: %s", exc)
            owners = None
        with self.lock:
            if owners is not None:
                self.owners = owners
            self.owners_at = time.time()

    def allowed(self, addr: str) -> bool:
        now = time.time()
        with self.lock:
            owners, age = self.owners, now - self.owners_at
        if age > OWNER_REFRESH_SECONDS or (not ip_allowed(addr, owners) and age > OWNER_MISS_REFRESH_SECONDS):
            self.refresh_owners()
            with self.lock:
                owners = self.owners
        return ip_allowed(addr, owners)

    # ---- JuraCore: sessions and cues

    def viewer_session(self, viewer: str, video_id: str, need: dict, fresh: bool = False) -> ViewerSession:
        """The JuraCore session of this page on this video, opened at its first sync: from the
        video's descriptor in one call (JuraCore resolves it), with the page's need and the one
        view the page reads."""
        with self.lock:
            sess = self.sessions.get((viewer, video_id))
        if sess and not fresh:
            return sess
        body = {"source": {"kind": "youtube", "id": video_id}, "model": "default", "need": need,
                "views": {VIEW: VIEW_SPEC}}
        _, opened = self.core.call("POST", "/v1/sessions", body, timeout=10)
        if not (isinstance(opened, dict) and SESSION_ID_RE.match(str(opened.get("id")))
                and SOURCE_ID_RE.match(str(opened.get("source")))):
            raise CoreError("internal", "JuraCore's session answer is off the contract", 502)
        sess = ViewerSession(viewer, video_id, opened["id"], opened["source"], opened.get("language"))
        with self.lock:
            self.sessions[(viewer, video_id)] = sess
            if sess.language:
                self.language_code = sess.language
        self.close_idle()
        return sess

    def close_idle(self) -> None:
        """Close the sessions no page has synced for a while, and the oldest past SESSIONS_MAX."""
        now = time.monotonic()
        with self.lock:
            idle = {k for k, s in self.sessions.items() if now - s.used > SESSION_IDLE_SECONDS}
            oldest = sorted(self.sessions, key=lambda k: self.sessions[k].used)
            idle.update(oldest[:max(0, len(self.sessions) - SESSIONS_MAX)])
            gone = [self.sessions.pop(k) for k in idle]
        for sess in gone:
            self.close_session(sess)

    def close_session(self, sess: ViewerSession) -> None:
        try:
            self.core.call("DELETE", f"/v1/sessions/{sess.sid}", timeout=5)
        except CoreError as exc:
            log.info("[%s] closing JuraCore's session: %s", sess.video_id, exc)  # gone already: JuraCore closes idle ones itself

    def leave(self, viewer: str, video_id: str) -> None:
        """The page left the video: its session closes now, not after the idle wait."""
        with self.lock:
            sess = self.sessions.pop((viewer, video_id), None)
        if sess:
            self.close_session(sess)

    def sync(self, body: dict) -> dict:
        if self.bridged():  # bridge to the Shisu-ko server: delete with server/
            return self.legacy.sync(body)
        video_id, viewer = body.get("video_id"), body.get("viewer")
        if not valid_video_id(video_id):
            raise UpstreamError("bad video id", 400)
        if not (isinstance(viewer, str) and VIEWER_RE.match(viewer)):
            raise UpstreamError("bad viewer id", 400)
        t = max(0.0, float(body.get("t") or 0))
        if not math.isfinite(t):
            raise UpstreamError("bad playhead", 400)
        cursor = body.get("cursor")
        cursor = cursor if isinstance(cursor, str) and VIEW_CURSOR_RE.match(cursor) else None
        # The playhead is the need; a paused player only lowers its window's urgency.
        need = {"around": t, **({"paused": True} if body.get("paused") else {})}
        self.core.require("transcribe", "sessions", "source_kinds:youtube", "view_kinds:cues", "needs:around")
        sess = self.viewer_session(viewer, video_id, need)
        reply = None
        for attempt in range(2):
            with sess.lock:
                ask = {"need": need, "views": {VIEW: cursor if body.get("session") == sess.key else None}}
                try:
                    _, answer = self.core.call("POST", f"/v1/sessions/{sess.sid}/sync", ask, timeout=10)
                except CoreError as exc:
                    if exc.code != "not_found" or attempt:
                        raise
                    answer = None
                if answer is not None:
                    sess.used = time.monotonic()
                    reply = page_sync(sess, answer, self.core.has("transcription"))
                    break
            # JuraCore closed the session (idle, revoked, restarted): a new one, and the page starts over.
            log.info("[%s] JuraCore's session is gone; opening another", video_id)
            sess = self.viewer_session(viewer, video_id, need, fresh=True)
        deck = self.deck_for(sess, body.get("deck"))
        if deck:
            reply["deck"] = deck
        return reply

    # ---- JuraCore: the deck's rows (word colours, the in-deck check)

    def deck(self, since=None) -> dict:
        """GET /v1/deck for the mining template's deck and word field (none: the automatic deck,
        where the last mined card went, and the note's usual fields)."""
        template = self.template() or {}
        params = {"name": template.get("deck") or "", "word": (template.get("fields") or {}).get("word") or ""}
        params = {k: v for k, v in params.items() if v}
        if since:
            params["since"] = since
        query = urllib.parse.urlencode(params)
        _, answer = self.core.call("GET", "/v1/deck" + (f"?{query}" if query else ""), timeout=10)
        return answer if isinstance(answer, dict) else {}

    def deck_ready(self) -> bool:
        return self.core.state == "online" and self.core.has("deck") and "anki.read" in self.core.scopes

    def deck_for(self, sess: ViewerSession, ask) -> dict | None:
        """The page's word colours: the rows changed since the token it holds, at most every
        DECK_ASK_SECONDS. The page names a token only; the deck is the card template's."""
        if not isinstance(ask, dict) or not self.deck_ready():
            return None
        since = ask.get("since")
        since = since if isinstance(since, str) and DECK_TOKEN_RE.fullmatch(since) else None
        now = time.monotonic()
        if since and now - sess.deck_at < DECK_ASK_SECONDS:
            return None
        sess.deck_at = now
        try:
            answer = self.deck(since)
        except CoreError as exc:
            log.info("the deck: %s", exc)
            return None
        return None if answer.get("unchanged") or not isinstance(answer.get("token"), str) else answer

    def in_deck(self, term: str):
        """Whether the template's deck holds this word (its word, or the kana reading of a word
        usually written in kana); None when JuraCore cannot read the deck. The authority is
        JuraCore's own duplicate check when the card is created."""
        if self.bridged():  # bridge to the Shisu-ko server: delete with server/
            return self.legacy.in_deck(term)
        if not self.deck_ready():
            return None
        template = (self.template() or {}).get("id")
        with self.lock:
            held = self.deck_rows if self.deck_rows.get("template") == template else {"template": template}
        if time.monotonic() - held.get("at", -math.inf) > DECK_CHECK_SECONDS:
            try:
                answer = self.deck(held.get("token"))
            except CoreError as exc:
                log.info("the in-deck check: %s", exc)
                return None
            held = {**apply_deck(held, answer), "template": template, "at": time.monotonic()}
            with self.lock:
                self.deck_rows = held
        if held.get("status") != "ok":
            return None
        return any(term in (row[1], row[2]) for row in held["rows"].values())

    # ---- JuraCore: card templates and mining

    def mining(self) -> dict:
        """The mining choice in force: the page's saved one with portal.json's keys on top."""
        return {**self.state.mining(), **(self.mining_file or {})}

    def templates(self, fresh: bool = False) -> list[dict]:
        with self.lock:
            cached = self.template_cache
        if cached and not fresh and time.monotonic() - cached[0] < 30:
            return cached[1]
        self.core.require("anki.read", "anki.templates")
        _, answer = self.core.call("GET", "/v1/anki/templates", timeout=10)
        found = [t for t in (answer or {}).get("templates") or [] if isinstance(t, dict) and isinstance(t.get("id"), str)]
        with self.lock:
            self.template_cache = (time.monotonic(), found)
        return found

    def template(self) -> dict | None:
        """The template the portal mines with, as JuraCore holds it; None when none is chosen, or
        JuraCore cannot say."""
        chosen = self.mining().get("template")
        if not chosen:
            return None
        try:
            return next((t for t in self.templates() if t["id"] == chosen), None)
        except CoreError:
            return None

    def mine(self, body: dict) -> tuple[int, dict]:
        """One card per job id, which is JuraCore's operation id. The request is built once and
        kept, so every retry (the page's, after a lost answer; ours, while JuraCore answers 202)
        sends the same body, and JuraCore never writes twice."""
        if self.bridged():  # bridge to the Shisu-ko server: delete with server/
            return self.legacy.mine(body)
        job = body.get("job_id")
        if not (isinstance(job, str) and JOB_ID_RE.match(job)):
            raise UpstreamError("job_id please", 400)
        with self.lock:
            for old in [k for k, (at, _) in self.operations.items() if time.time() - at > 3600]:
                self.operations.pop(old, None)
                self.operation_locks.pop(old, None)
            lock = self.operation_locks.setdefault(job, threading.Lock())
        with lock:
            with self.lock:
                held = self.operations.get(job)
            req = held[1] if held else self.mine_request(job, body)
            with self.lock:
                self.operations[job] = (time.time(), req)
            self.core.require("anki.write", "mining.create", "actions:anki.mine")
            deadline = time.monotonic() + MINE_WAIT_SECONDS
            while True:
                status, op = self.core.call("POST", "/v1/actions/anki.mine", req, timeout=30)
                op = op if isinstance(op, dict) else {}
                if status == 200 and op.get("state") in ("done", "failed"):
                    break
                if time.monotonic() >= deadline:
                    return 503, {"ok": False, "pending": True, "error": "JuraCore is still adding the card"}
                time.sleep(1)  # pending or uncertain: the same body again; JuraCore never starts a second write
        term = req["create"].get("word", "")
        answer = operation_answer(op, term)
        error = op.get("error") if isinstance(op.get("error"), dict) else {}
        log.info("mine %s: item %s of %s %s: %s %s%s (note %s)", job[:8], req["selection"]["item"], req["selection"]["source"],
                 req["selection"]["range"], op.get("state"), op.get("outcome"),
                 f", {error.get('code')}" if error.get("code") else "", op.get("note_id"))
        return answer

    def mine_request(self, job: str, body: dict) -> dict:
        """POST /v1/actions/anki.mine's body, from the page's mine: only the contract's keys."""
        video_id, viewer = body.get("video_id"), body.get("viewer")
        if not valid_video_id(video_id):
            raise UpstreamError("bad video id", 400)
        cue = body.get("cue") or {}
        text = cue.get("text")
        try:
            start, end = float(cue.get("start")), float(cue.get("end"))
        except (TypeError, ValueError):
            raise UpstreamError("cue needs start and end", 400) from None
        if not (isinstance(text, str) and text.strip()) or not (0 <= start < end) or end - start > MAX_CLIP_SECONDS:
            raise UpstreamError("cue text or timing out of range", 400)
        term, reading = body.get("term"), body.get("reading") or ""
        if not isinstance(term, str) or not term or len(term) > 40 or not isinstance(reading, str):
            raise UpstreamError("no word", 400)
        template = self.mining().get("template")
        if not template:
            raise UpstreamError("Set up your Anki card first: Settings > Anki", 428)
        with self.lock:
            sess = self.sessions.get((viewer, video_id)) if isinstance(viewer, str) else None
        item = sess.selection_item(body.get("cue_id")) if sess and body.get("session") == sess.key else None
        if item is None:
            # The page's line is not one this session holds now (a model switch, the creator's
            # subtitles, a restart): nothing is written, and the page fetches the lines again.
            raise CoreError("stale_cue", "the line changed under the word; mine it again", 409)
        create = {"template": template, "word": term}
        if reading:
            create["reading"] = reading[:200]
        definition = str(body.get("definition") or "")[:2000]
        if definition:
            create["meaning"] = definition
        if body.get("force") is True:
            create["force"] = True
        # The portal's own template: the fields no role fills are rendered here, and the sentence
        # bolds the word only when its field asks for it. Any other template bolds it.
        layout = self.mining().get("layout") if template == PORTAL_TEMPLATE else None
        _, extras, bold = split_layout(layout) if layout else ({}, {}, True)
        span = utf16_span(text, body.get("span") or [])
        if bold and span:
            create["highlight"] = span
        tags = [t for t in body.get("extra_tags") or [] if isinstance(t, str) and EXTRA_TAG_RE.match(t)][:3]
        if tags:
            create["tags"] = tags
        if extras:
            fields, media = self.render_extras(extras, term, reading, text, span, definition)
            if fields:
                create["fields"] = fields
            if media:
                create["media"] = media
        # The selection is anchored on the source and the view's definition, so a mine outlives the
        # session it was read in; the session, while alive, is read as it is. No cursor: the item
        # id alone decides staleness.
        selection = {"source": sess.source, "session": sess.sid, "view": dict(VIEW_SPEC), "item": item,
                     "range": [start, end], "text": text[:2000]}
        return {"operation_id": job, "kind": "create", "selection": selection, "create": create}

    def render_extras(self, extras: dict, term: str, reading: str, text: str, span, definition: str) -> tuple[dict, list]:
        """The fields of the portal's own template that no role fills, as HTML, and the files they
        reference: Yomitan's markers through the Yomitan API (with Yomitan's current profile, as
        the portal always rendered them), its word audio and dictionary images as bytes from the
        same answer (never a URL anyone names), the portal's own markers from the line. A picture
        or clip outside its role renders empty: JuraCore's own media go into their roles' fields."""
        values = {"popup-selection-text": html.escape(definition, quote=False),
                  "portal-sentence": html.escape(text, quote=False)}
        prefix, body_, suffix = build_cloze(text, span) if span else (html.escape(text, quote=False), "", "")
        values.update({"cloze-prefix": prefix, "cloze-body": body_, "cloze-suffix": suffix})
        wanted = template_markers(extras) - PORTAL_MARKERS - UNSTORABLE_MARKERS
        files = []
        if wanted:
            found = self.anki_fields(term, reading, wanted)
            values.update({k: v for k, v in found["fields"].items() if isinstance(v, str)})
            files = found["audio"] + found["dictionaryMedia"]
        for marker in UNSTORABLE_MARKERS:
            values[marker] = ""
        out = {}
        for name, template in list(extras.items())[:CREATE_FIELDS_MAX]:
            value = render_template(template, values)[:CREATE_FIELD_CHARS]
            if value:
                out[name] = value
        return media_for(out, files)

    def anki_fields(self, term: str, reading: str, markers) -> dict:
        """Yomitan's rendered card fields for the entry with this headword and reading."""
        markers = sorted(set(markers) | {"expression", "reading"})
        entries = yomitan("termEntries", {"term": term}).get("dictionaryEntries", [])
        index = 0
        for i, entry in enumerate(entries[:20]):
            head = (entry.get("headwords") or [{}])[0]
            if head.get("term") == term and (not reading or head.get("reading") == reading):
                index = i
                break
        result = yomitan("ankiFields", {"text": term, "type": "term", "markers": markers,
                                        "maxEntries": index + 1, "includeMedia": True}, timeout=45)
        fields = result.get("fields") or []
        if not fields:
            raise UpstreamError(f"Yomitan found no entry for {term}", 404)
        chosen = fields[-1]
        for f in fields:
            if f.get("expression") == term and (not reading or f.get("reading") == reading):
                chosen = f
                break
        # The word audio of the entry chosen, as Yomitan's own Anki export takes it.
        audio = [m for m in result.get("audioMedia") or []
                 if m.get("term") == chosen.get("expression") and m.get("reading") == chosen.get("reading")]
        return {"fields": chosen, "audio": audio[:1], "dictionaryMedia": result.get("dictionaryMedia") or []}

    def card_info(self) -> dict:
        """Settings > Anki: the choice in force, JuraCore's templates, its decks, and what is fixed."""
        if self.bridged():  # bridge to the Shisu-ko server: delete with server/
            return self.legacy.card_info()
        out = {"ok": True, "mining": self.mining(), "saved": self.state.mining(),
               "overrides": sorted(self.mining_file or {}), "override_file": str(self.args.config),
               "own": PORTAL_TEMPLATE, "tags": TEMPLATE_TAGS, "scopes": list(DUPLICATE_SCOPES),
               "sources": PORTAL_SOURCES, "markers": YOMITAN_MARKERS,
               "templates": [], "decks": None, "note_types": None, "error": None}
        try:
            out["templates"] = self.templates(fresh=True)
        except CoreError as exc:
            out["error"] = str(exc)
            return out
        # The pickers: Anki's decks, and its note types with their fields, each with a first guess.
        if self.core.has("anki.decks"):
            try:
                _, answer = self.core.call("GET", "/v1/anki/decks", timeout=10)
                out["decks"] = [d for d in (answer or {}).get("decks") or [] if isinstance(d, str)]
            except CoreError as exc:
                out["error"] = anki_down_text(exc) if exc.code == "anki_unavailable" else str(exc)
        if self.core.has("anki.note_types"):
            try:
                _, answer = self.core.call("GET", "/v1/anki/note-types", timeout=10)
                out["note_types"] = [
                    {"name": n["name"], "fields": n["fields"], "guess": guess_fields(n["fields"])}
                    for n in (answer or {}).get("note_types") or []
                    if isinstance(n, dict) and isinstance(n.get("name"), str) and isinstance(n.get("fields"), list)]
            except CoreError as exc:
                out["error"] = anki_down_text(exc) if exc.code == "anki_unavailable" else str(exc)
        return out

    def save_card(self, body: dict) -> dict:
        """The page's choice: one of JuraCore's templates, or the portal's own, saved to JuraCore
        here (JuraCore checks the deck, the note type and every field against Anki)."""
        if self.bridged():  # bridge to the Shisu-ko server: delete with server/
            return self.legacy.save_card(body)
        locked = set(self.mining_file or {})
        try:
            wanted = validate_mining({k: body[k] for k in MINING_KEYS if k in body and k not in locked}, partial=True)
        except ValueError as exc:
            raise UpstreamError(str(exc), 400) from None
        template = wanted.get("template")
        if template == PORTAL_TEMPLATE and "deck" in body:
            self.core.require("anki.write", "anki.templates")
            try:
                card, layout = template_body(body)
            except ValueError as exc:
                raise UpstreamError(str(exc), 400) from None
            self.core.call("PUT", f"/v1/anki/templates/{PORTAL_TEMPLATE}", card, timeout=20)
            if "layout" not in locked:
                wanted["layout"] = layout
            log.info("card template %s saved: deck %s, note type %s", PORTAL_TEMPLATE, card["deck"], card["note_type"])
        elif template and not any(t["id"] == template for t in self.templates(fresh=True)):
            raise UpstreamError(f"JuraCore has no card template {template!r}", 400)
        self.state.set_mining({**self.state.mining(), **wanted})
        with self.lock:
            self.template_cache = None
            self.deck_rows = {}
        return self.card_info()

    # ---- what the page shows about the computer

    def health(self) -> dict:
        """Every service the portal needs, each with what to do when it is missing."""
        if self.bridged():  # bridge to the Shisu-ko server: delete with server/
            return self.legacy.health()
        core = self.core.public()
        services = {"juracore": {"ok": core["state"] == "online", **core, "hint": core_hint(core)}}
        try:
            services["yomitan"] = {"ok": True, "version": yomitan("yomitanVersion", {}, timeout=3).get("version")}
        except Exception as exc:  # noqa: BLE001 - health reports, it does not fail
            services["yomitan"] = {"ok": False, "error": str(exc),
                                   "hint": f"Open the browser that has Yomitan, and install the Yomitan API: {YOMITAN_API_DOCS}"}
        try:
            self.core.require("anki.read", "anki.status")
            _, status = self.core.call("GET", "/v1/anki/status", timeout=5)
            status = status if isinstance(status, dict) else {}
            services["anki"] = {"ok": bool(status.get("reachable")), "sync": status.get("sync"),
                                "error": status.get("error"),
                                "hint": "Start Anki, with the AnkiConnect add-on: JuraCore adds the cards through it."}
        except CoreError:
            pass  # JuraCore's own line says what is missing
        services["ytdlp"] = {"ok": importlib.util.find_spec("yt_dlp") is not None}
        if not services["ytdlp"]["ok"]:
            services["ytdlp"]["hint"] = ("yt-dlp is missing: videos play in YouTube's own player. Run the portal "
                                         "with a Python that has yt-dlp (~/.shisu-ko/venv).")
        return {"ok": True, "services": services, "card": bool(self.mining().get("template")),
                "media_bytes_in": self.hls.bytes_in, "media_bytes_out": self.hls.bytes_out}

    def info(self) -> dict:
        if self.bridged():  # bridge to the Shisu-ko server: delete with server/
            return self.legacy.info()
        chosen = self.mining().get("template")
        template = self.template() if chosen else None
        card = None
        if chosen:
            card = {"template": chosen, "deck": (template or {}).get("deck"), "note_type": (template or {}).get("note_type")}
        return {"ok": True, "mode": self.args.mode, "language": self.language_code, "card": card,
                "watch_history": self.watch.mode, "core": self.core.public()}

    # ---- Yomitan

    def tokenize(self, texts: list[str]) -> list[list[dict]]:
        result = yomitan("tokenize", {"text": texts, "scanLength": 20})
        by_index = {}
        for item in result:
            if item.get("id") == "scan":
                by_index.setdefault(item.get("index", 0), compact_tokens(item.get("content")))
        return [by_index.get(i, [{"text": t, "segs": [[t, ""]], "term": None}]) for i, t in enumerate(texts)]

    def lookup(self, text: str) -> list[dict]:
        return compact_entries(yomitan("termEntries", {"term": text}),
                               default_dictionary=self.mining().get("default_gloss_dictionary", ""))

    def word_audio(self, term: str, reading: str):
        key = (term, reading)
        with self.lock:
            if key in self.audio_cache:
                return self.audio_cache[key]
        result = yomitan("ankiFields", {"text": term, "type": "term", "markers": ["audio", "expression", "reading"],
                                        "maxEntries": 4, "includeMedia": True}, timeout=30)
        media = None
        for m in result.get("audioMedia") or []:
            if m.get("term") == term and (not reading or m.get("reading") == reading) and m.get("content"):
                media = m
                break
        with self.lock:
            if len(self.audio_cache) > 200:
                self.audio_cache.clear()
            self.audio_cache[key] = media
        return media

    # ---- the video

    def media(self, video_id: str, t: float = 0.0) -> dict:
        """How the page plays this video: our HLS stream, or YouTube's player when we cannot."""
        try:
            video = self.hls.get(video_id)
            threading.Thread(target=self.hls.warm, args=(video, t), daemon=True, name=f"warm-{video_id}").start()
        except UpstreamError as exc:
            log.info("[%s] YouTube's player instead: %s", video_id, exc)
            return {"ok": True, "kind": "youtube", "reason": str(exc)}
        except Exception as exc:  # noqa: BLE001 - yt-dlp raises its own types; any failure means fallback
            log.warning("[%s] HLS resolve failed: %s", video_id, exc)
            return {"ok": True, "kind": "youtube", "reason": "the stream could not be resolved"}
        start = f"?start={t:.1f}" if t > 0 else ""  # a resume: the playlists name where to start
        return {"ok": True, "kind": "hls", "url": f"{self.hls.prefix(video)}master.m3u8{start}",
                "duration": video.duration, "title": video.title, "height": max(video.heights.values())}

    # ---- the YouTube watch history

    def watched(self, report: dict) -> bool:
        """A checked /api/watched report: held for YouTube when the video streamed through the
        portal with its tracking URLs (or while they are looked up, or a failed look-up waits for
        its retry), else dropped.

        hls.lock is held to the end: fetch_tracking() hands its URLs over under it, so a report
        sees either the look-up still running (its session then waits for set_tracking()) or the
        URLs, never the gap between the two."""
        with self.hls.lock:
            video = self.hls.videos.get(report["video_id"])
            if video is None:
                return False
            for kind, param in (("v", "fmt"), ("a", "afmt")):
                key = video.played.get(kind)
                itag = itag_of(video.upstream.get(key, "")) if key else None
                if itag:
                    report[param] = itag
            return self.watch.report(report, video.tracking, waiting=self.hls.tracking_pending(video))

def cookies_browser():
    """The browser whose YouTube cookies the Shisu-ko server sends, from its config.json."""
    try:
        chosen = json.loads((SHISUKO_HOME / "config.json").read_text(encoding="utf-8")).get("cookies_from_browser")
    except (OSError, ValueError, AttributeError):
        return None
    if isinstance(chosen, str) and chosen.strip() and chosen.strip().lower() != "none":
        return chosen.strip().lower()
    return None


# ---------------------------------------------------------------- video: an HLS proxy
#
# The phone plays YouTube's own HLS stream in a plain <video>, through this PC: googlevideo URLs
# only work from the address that resolved them. The master playlist is reduced to H.264 variants
# up to HLS_MAX_HEIGHT with an AAC-LC audio rendition, and every URI in it, and in the media
# playlists, becomes /api/hls/<token>/... The token names a video the portal resolved itself; a
# client can never make it fetch a URL of its own choosing.

HLS_MAX_HEIGHT = 720
HLS_TOKEN_TTL = 8 * 3600  # googlevideo URLs live about 6 h; a 403 before that re-resolves
HLS_IDLE_DROP = 2 * 3600
HLS_TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{20,40}$")
HLS_KEY_RE = re.compile(r"^[av][0-9]{1,4}$")
TRACKING_RETRY = (30.0, 120.0, 600.0)  # seconds before the next signed-in look-up after a failed one; the last repeats
SEGMENT_CACHE_BYTES = 64 * 1024 * 1024
ATTR_RE = re.compile(r'([A-Z0-9-]+)=("[^"]*"|[^,]*)')


def hls_attrs(line: str) -> dict:
    """The attribute list of an #EXT-X-... tag: {'BANDWIDTH': '804860', 'CODECS': 'avc1...,mp4a...'}."""
    body = line.split(":", 1)[1] if ":" in line else ""
    return {k: v[1:-1] if v.startswith('"') else v for k, v in ATTR_RE.findall(body)}


def itag_of(url: str) -> str | None:
    m = re.search(r"/itag/(\d+)/", url)
    return m.group(1) if m else None


def rewrite_master(text: str, prefix: str, max_height: int = HLS_MAX_HEIGHT):
    """YouTube's master playlist reduced to what every phone plays, URIs pointing at `prefix`.

    Keeps H.264 (avc1) variants up to `max_height`; when any of them pairs with AAC-LC
    (mp4a.40.2) audio, only those, and only the audio renditions they use. Returns the playlist,
    {key: upstream url} for each playlist named in it, and {key: height} for the video ones.
    """
    lines = [ln.strip() for ln in text.splitlines()]
    variants = []
    for i, line in enumerate(lines):
        if line.startswith("#EXT-X-STREAM-INF") and i + 1 < len(lines):
            attrs = hls_attrs(line)
            height = int((attrs.get("RESOLUTION", "0x0").split("x") + ["0"])[1] or 0)
            codecs = attrs.get("CODECS", "")
            if codecs.startswith("avc1") and 0 < height <= max_height:
                variants.append((line, lines[i + 1], attrs, height))
    if any("mp4a.40.2" in v[2].get("CODECS", "") for v in variants):
        variants = [v for v in variants if "mp4a.40.2" in v[2].get("CODECS", "")]
    groups = {v[2].get("AUDIO") for v in variants if v[2].get("AUDIO")}
    upstream, heights = {}, {}
    out = ["#EXTM3U"]
    for line in lines:
        if line.startswith("#EXT-X-INDEPENDENT-SEGMENTS") or line.startswith("#EXT-X-VERSION"):
            out.append(line)
    for line in lines:
        if line.startswith("#EXT-X-MEDIA:"):
            attrs = hls_attrs(line)
            if attrs.get("GROUP-ID") not in groups or "URI" not in attrs:
                continue
            key = f"a{itag_of(attrs['URI']) or len(upstream)}"
            upstream[key] = attrs["URI"]
            out.append(line.replace(f'URI="{attrs["URI"]}"', f'URI="{prefix}{key}.m3u8"'))
    # A player starts with the first variant listed: the best one, since 720p H.264 is under
    # 1 Mbit/s and a slow link steps down from there by itself.
    variants.sort(key=lambda v: -v[3])
    for line, uri, _attrs, height in variants:
        key = f"v{itag_of(uri) or len(upstream)}"
        if key in upstream:
            continue  # the same video playlist listed once per audio group
        upstream[key] = uri
        heights[key] = height
        out += [line, f"{prefix}{key}.m3u8"]
    return "\n".join(out) + "\n", upstream, heights


def rewrite_media(text: str, prefix: str, ext: str = "ts"):
    """A media playlist with each segment URI replaced by `prefix<n>.<ext>`. Returns the playlist,
    the upstream segment URLs and their durations, in order.

    `ext` names the segment format: "ts" for MPEG-TS video, "aac" for YouTube's audio renditions,
    which are packed audio (ADTS AAC with ID3 timestamps), not TS; a player picks the demuxer by it.
    """
    out, urls, durations = [], [], []
    pending = None
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.startswith("#EXTINF:"):
            try:
                pending = float(line[8:].split(",", 1)[0])
            except ValueError:
                pending = 0.0
            out.append(line)
        elif line.startswith("#"):
            if line.startswith("#EXT-X-MAP") or line.startswith("#EXT-X-KEY"):
                continue  # TS segments carry neither; never forward a URI we do not rewrite
            out.append(line)
        else:
            out.append(f"{prefix}{len(urls)}.{ext}")
            urls.append(line)
            durations.append(pending or 0.0)
            pending = None
    return "\n".join(out) + "\n", urls, durations


def byte_range(header, size: int):
    """A single "bytes=a-b" Range as (a, b) inclusive; None without one, False when unsatisfiable."""
    if not header:
        return None
    m = re.fullmatch(r"bytes=([0-9]*)-([0-9]*)", header.strip())
    if not m or (not m.group(1) and not m.group(2)):
        return None
    if m.group(1):
        a = int(m.group(1))
        b = min(size - 1, int(m.group(2))) if m.group(2) else size - 1
    else:
        a, b = max(0, size - int(m.group(2))), size - 1
    return (a, b) if a <= b and a < size else False


def with_start(playlist: str, t) -> str:
    """A playlist that starts playback at t seconds: EXT-X-START, which iOS honours for a VOD
    stream even where it drops a seek made before the first play. In a master playlist the URIs of
    the media playlists carry the same start, so they say it too."""
    try:
        t = float(t)
    except (TypeError, ValueError):
        return playlist
    if not 0 < t < 1e6:
        return playlist
    out = []
    for line in playlist.split("\n"):
        if line.startswith("#EXT-X-START"):
            continue
        if line.startswith("/api/hls/") and line.endswith(".m3u8"):
            line += f"?start={t:.1f}"
        elif line.startswith("#EXT-X-MEDIA:") and '.m3u8"' in line:
            line = line.replace('.m3u8"', f'.m3u8?start={t:.1f}"')
        out.append(line)
        if line == "#EXTM3U":
            out.append(f"#EXT-X-START:TIME-OFFSET={t:.1f},PRECISE=YES")
    return "\n".join(out)


def segment_at(durations: list[float], t: float) -> tuple[int, float]:
    """Index of the segment holding time t, and t's offset inside it."""
    start = 0.0
    for i, d in enumerate(durations):
        if t < start + d or i == len(durations) - 1:
            return i, max(0.0, t - start)
        start += d
    return 0, 0.0


def import_ytdlp():
    try:
        import yt_dlp
    except ImportError:
        raise UpstreamError("yt-dlp is not installed in this Python: run the portal with the Shisu-ko "
                            "server's Python (~/.shisu-ko/venv)", 503) from None
    return yt_dlp


def ydl_options(fmt: str | None = None, cookies: bool = True) -> dict:
    """yt-dlp's options; `cookies` adds the server's browser (cookies_from_browser), if it has one."""
    opts = {
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "socket_timeout": 30,
        "js_runtimes": {name: {} for name in ("deno", "node") if shutil.which(name)} or {"deno": {}},
    }
    if fmt:
        opts["format"] = fmt
    browser = cookies_browser() if cookies else None
    if browser:
        opts["cookiesfrombrowser"] = (browser,)
    return opts


def http_open(url: str, headers=None, timeout: float = 20.0):
    """GET an upstream URL; a 403/410 (expired or IP-bound URL) and a 404 are permanent, the
    rest (5xx, network) transient."""
    try:
        return urllib.request.urlopen(urllib.request.Request(url, headers=headers or {}), timeout=timeout)
    except urllib.error.HTTPError as exc:
        raise UpstreamError(f"upstream answered {exc.code}", 410 if exc.code in (403, 410) else exc.code) from None
    except (OSError, http.client.HTTPException) as exc:
        raise UpstreamError(f"upstream unreachable ({exc.__class__.__name__})", 503) from None


class HlsVideo:
    def __init__(self, video_id: str):
        self.video_id = video_id
        self.token = secrets.token_urlsafe(18)
        self.lock = threading.Lock()
        self.created = time.time()
        self.used = time.time()
        self.master = None
        self.upstream: dict[str, str] = {}
        self.heights: dict[str, int] = {}
        self.media: dict[str, tuple[str, list[str], list[float]]] = {}
        self.duration = None
        self.title = None
        self.tracking = None  # YouTube's own watch-tracking URLs, kept only with --watch-history on
        self.tracking_busy = False  # the signed-in extraction that finds them is running
        self.played: dict[str, str] = {}  # "v" / "a": the playlist key the player last took a segment from
        self.tracking_failed = False  # logged once per video
        self.tracking_fails = 0  # look-ups failed in a row
        self.tracking_retry_at = None  # the clock time a failed look-up may run again; None: no retry waits


class HlsProxy:
    def __init__(self, capture_tracking: bool = False, on_tracking=None, clock=time.monotonic):
        self.capture_tracking = capture_tracking
        self.on_tracking = on_tracking  # called with (video id, tracking URLs) once they are found
        self.clock = clock  # the retry's backoff
        self.lock = threading.Lock()
        self.videos: dict[str, HlsVideo] = {}
        self.by_token: dict[str, HlsVideo] = {}
        self.bytes_in = 0  # pulled from googlevideo
        self.bytes_out = 0  # sent to players
        self.cache: OrderedDict[tuple, bytes] = OrderedDict()
        self.cache_size = 0

    def prefix(self, video: HlsVideo) -> str:
        return f"/api/hls/{video.token}/"

    def resolve(self, video: HlsVideo) -> None:
        """yt-dlp -> the HLS master URL -> our master. Call with video.lock held.

        Without cookies first: signed in, yt-dlp asks YouTube only through the clients that take
        cookies, and those offer no HLS at all. The cookies are the second try, for a video that
        needs a sign-in (members-only, age, a bot check) or that gave no HLS anonymously."""
        yt_dlp = import_ytdlp()
        url = f"https://www.youtube.com/watch?v={video.video_id}"
        problem = None
        for signed_in in (False, True) if cookies_browser() else (False,):
            tracking = {}
            try:
                with yt_dlp.YoutubeDL(ydl_options(cookies=signed_in)) as ydl:
                    if signed_in and self.capture_tracking:
                        capture_tracking(ydl, tracking)
                    info = ydl.extract_info(url, download=False)
            except Exception as exc:  # noqa: BLE001 - yt-dlp raises its own types; the cookies may still get through
                # "No HLS anonymously" is the answer that sends the page to YouTube's player: a
                # signed-in try that fails some other way must not replace it with a 502.
                if not isinstance(problem, UpstreamError):
                    problem = exc
                continue
            if info.get("is_live") or info.get("live_status") in ("is_live", "is_upcoming", "post_live"):
                raise UpstreamError("live stream: YouTube's player plays these", 422)
            master_url = next((f.get("manifest_url") for f in info.get("formats") or []
                               if str(f.get("protocol", "")).startswith("m3u8") and f.get("manifest_url")), None)
            if master_url:
                break
            problem = UpstreamError("no HLS stream for this video", 422)
        else:
            raise problem
        text = retry(lambda: http_open(master_url).read().decode("utf-8", "replace"), tries=2, base=0.5)
        master, upstream, heights = rewrite_master(text, self.prefix(video))
        if not heights:
            raise UpstreamError("no H.264 stream for this video", 422)
        video.master, video.upstream, video.heights = master, upstream, heights
        video.media = {}
        video.duration = info.get("duration")
        video.title = info.get("title")
        video.tracking = tracking or video.tracking
        video.created = time.time()
        if not self.capture_tracking or video.tracking:
            return
        if not signed_in:
            self.start_tracking(video)
        elif not video.tracking_failed:
            # This resolve was the signed-in extraction start_tracking() would run, and its answer
            # carried no tracking URLs: the same request again would find none either.
            video.tracking_failed = True
            log.warning("[%s] watch history: the signed-in answer carried no tracking URLs", video.video_id)

    def start_tracking(self, video: HlsVideo) -> None:
        """Find the tracking URLs of an anonymously resolved video in a signed-in player response,
        on a thread of its own: playback never waits for it. One at a time per video."""
        if not cookies_browser():
            return
        with self.lock:
            self.claim_tracking(video)

    def claim_tracking(self, video: HlsVideo) -> None:
        """Start the look-up unless the URLs are known or one runs. Call with self.lock held."""
        if video.tracking or video.tracking_busy:
            return
        video.tracking_busy = True
        threading.Thread(target=self.fetch_tracking, args=(video,), daemon=True,
                         name=f"tracking-{video.video_id}").start()

    def tracking_pending(self, video: HlsVideo) -> bool:
        """True while the tracking URLs may still come: a look-up runs, or a failed one waits for
        its retry. A retry whose backoff has passed starts here, so only a video someone reports
        on is looked up again. Call with self.lock held."""
        if not self.capture_tracking or video.tracking:
            return False
        if not video.tracking_busy and video.tracking_retry_at is not None and self.clock() >= video.tracking_retry_at:
            self.claim_tracking(video)
        return video.tracking_busy or video.tracking_retry_at is not None

    def fetch_tracking(self, video: HlsVideo) -> None:
        # The signed-in response's URLs tie the pings to the account, as yt-dlp's own mark_watched
        # does; the anonymous one's would count for nobody. process=False: no format is chosen.
        tracking = {}
        try:
            with import_ytdlp().YoutubeDL(ydl_options()) as ydl:
                capture_tracking(ydl, tracking)
                ydl.extract_info(f"https://www.youtube.com/watch?v={video.video_id}", download=False, process=False)
            if not tracking:
                raise UpstreamError("no tracking URLs in YouTube's answer")
            # One step under the lock Services.watched() reads under: the URLs and the waiting
            # session's flush land together, before `finally` ends the look-up. A report in
            # between sees the URLs; it never sees neither the URLs nor the look-up.
            with self.lock:
                video.tracking = tracking
                video.tracking_retry_at = None
                if self.on_tracking:
                    self.on_tracking(video.video_id, tracking)
        except Exception as exc:  # noqa: BLE001 - the video waits for a retry; playback goes on
            # Set before `finally` ends the look-up: a report never sees no look-up and no retry.
            with self.lock:
                video.tracking_fails += 1
                video.tracking_retry_at = self.clock() + TRACKING_RETRY[min(video.tracking_fails, len(TRACKING_RETRY)) - 1]
            if not video.tracking_failed:
                video.tracking_failed = True
                log.warning("[%s] watch history: the signed-in look-up failed (%s); trying again while it plays",
                            video.video_id, exc)
        finally:
            with self.lock:
                video.tracking_busy = False

    def get(self, video_id: str) -> HlsVideo:
        """The resolved video, resolving it (or again, after HLS_TOKEN_TTL) as needed."""
        with self.lock:
            for vid, v in list(self.videos.items()):
                if time.time() - v.used > HLS_IDLE_DROP:
                    self.videos.pop(vid, None)
                    self.by_token.pop(v.token, None)
            video = self.videos.get(video_id)
            if video is None or time.time() - video.created > HLS_TOKEN_TTL:
                if video is not None:
                    self.by_token.pop(video.token, None)
                video = HlsVideo(video_id)
                self.videos[video_id] = video
                self.by_token[video.token] = video
        with video.lock:
            if video.master is None:
                self.resolve(video)
        video.used = time.time()
        return video

    def token_video(self, token: str) -> HlsVideo:
        with self.lock:
            video = self.by_token.get(token)
        if video is None or video.master is None:
            raise UpstreamError("unknown or expired stream", 404)
        video.used = time.time()
        return video

    def refresh(self, video: HlsVideo) -> None:
        """New upstream URLs (after a 403) under the same token, so the player never notices."""
        with video.lock:
            log.info("[%s] stream URLs refused: resolving again", video.video_id)
            self.resolve(video)

    def media_playlist(self, video: HlsVideo, key: str):
        with video.lock:
            cached = video.media.get(key)
        if cached:
            return cached
        if key not in video.upstream:
            raise UpstreamError("no such playlist", 404)
        for attempt in range(2):
            try:
                text = retry(lambda: http_open(video.upstream[key]).read().decode("utf-8", "replace"), tries=2, base=0.5)
                break
            except UpstreamError as exc:
                if exc.status != 410 or attempt:
                    raise
                self.refresh(video)
        result = rewrite_media(text, f"{self.prefix(video)}{key}/", "aac" if key.startswith("a") else "ts")
        with video.lock:
            video.media[key] = result
        return result

    def open_segment(self, video: HlsVideo, key: str, index: int, range_header: str | None):
        """The upstream response for one segment, ready to stream; a 403 re-resolves once."""
        headers = {"Range": range_header} if range_header else {}
        for attempt in range(2):
            urls = self.media_playlist(video, key)[1]
            if not 0 <= index < len(urls):
                raise UpstreamError("no such segment", 404)
            try:
                return retry(lambda: http_open(urls[index], headers), tries=3, base=0.5)
            except UpstreamError as exc:
                if exc.status != 410 or attempt:
                    raise
                self.refresh(video)
        raise AssertionError("unreachable")

    def segment(self, video: HlsVideo, key: str, index: int) -> bytes:
        """One segment's bytes; the last few are kept, so a re-request or a Range costs nothing."""
        cache_key = (video.token, key, index)
        with self.lock:
            data = self.cache.get(cache_key)
            if data is not None:
                self.cache.move_to_end(cache_key)
                return data
        upstream = self.open_segment(video, key, index, None)
        try:
            data = upstream.read()
        except (OSError, http.client.HTTPException) as exc:
            raise UpstreamError(f"segment download broke off ({exc.__class__.__name__})", 503) from None
        finally:
            upstream.close()
        with self.lock:
            self.bytes_in += len(data)
            self.cache[cache_key] = data
            self.cache_size += len(data)
            while self.cache_size > SEGMENT_CACHE_BYTES and self.cache:
                _, old = self.cache.popitem(last=False)
                self.cache_size -= len(old)
        return data

    def warm(self, video: HlsVideo, t: float) -> None:
        """Fetch what the first play needs (playlists, the segments at t) into the cache, so the
        tap that starts the video finds them on this PC. The best video variant is where iOS
        starts, the lowest where Chromium does; audio is shared."""
        heights = video.heights
        keys = {max(heights, key=heights.get), min(heights, key=heights.get)} | {k for k in video.upstream if k.startswith("a")}
        for key in keys:
            try:
                durations = self.media_playlist(video, key)[2]
                index = segment_at(durations, t)[0]
                for i in (index, index + 1):
                    if i < len(durations):
                        self.segment(video, key, i)
            except Exception as exc:  # noqa: BLE001 - warming is a bonus; playback fetches on its own
                log.info("[%s] warming %s failed: %s", video.video_id, key, exc)

# ---------------------------------------------------------------- the viewer's YouTube watch history
#
# Off unless the portal starts with --watch-history on. Then a watch in the portal's own player
# (the HLS proxy; YouTube's iframe player records its own) is reported to YouTube under the
# viewer's account, the browser whose cookies the server sends, the way YouTube's player reports
# one: a playback ping once, which adds the video to the history, and watch-time pings naming the
# stretches actually played (st/et), on the player response's own schedule (10, 20, 30 s, then
# every 40 s), the last of a viewing with final=1. Both URLs come from the player response yt-dlp
# fetched at resolve (playbackTracking); the page sends only times. yt-dlp's own mark_watched is
# never used: it sends both pings at resolve, claiming the whole video watched.

WATCH_STATES = ("on", "off", "no-cookies")
WATCH_PING_GAP = 10.0  # seconds between two watch-time pings for one video, or the schedule's shortest gap
WATCH_FINAL_GAP = 2.0  # a viewing's last ping goes this soon after the one before, never sooner
# YouTube's web player flushes watch time at these seconds of wall time into a playback, then every
# WATCH_FLUSH_INTERVAL (playbackTracking's videostatsScheduledFlushWalltimeSeconds and
# videostatsDefaultFlushIntervalSeconds; these are the values a WEB response carries).
WATCH_FLUSH_SCHEDULE = (10.0, 20.0, 30.0)
WATCH_FLUSH_INTERVAL = 40.0
WATCH_FLUSH_MAX = 600  # seconds; a schedule beyond it, or more than 10 steps, is not believed
WATCH_IDLE_DROP = HLS_IDLE_DROP
WATCH_RANGES_MAX = 20  # per report from the page
WATCH_PENDING_MAX = 50  # held for one ping; older stretches go first
WATCH_JOIN_GAP = 0.5  # a stretch starting this close after the last one's end continues it
# rtn: seconds into the session when YouTube's player sends its next watch-time ping. Pings seen
# from the web player carry rti + 10 early on; ours come with the page's reports.
WATCH_RTN_AHEAD = 10
WATCH_YDL_TTL = 3600  # how long one YoutubeDL (and the cookies it read) serves the pings
# Every ping says which signed-in Google account it is for, as the web clients that credit a resume
# position send it: the first, the one the cookies sign in.
WATCH_HEADERS = {"X-Goog-AuthUser": "0"}
CPN_ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_"


def watch_history_state(flag: str) -> tuple[str, str | None]:
    """The page's watch_history ("on", "off", "no-cookies") and, unless off, a line for the log."""
    if flag != "on":
        return "off", None
    if os.environ.get("SHISUKO_CONTAINER"):
        return "no-cookies", ("--watch-history on does nothing in the container: it has no browser "
                              "whose YouTube cookies it could send")
    if not cookies_browser():
        return "no-cookies", ("--watch-history on does nothing: the server sends no YouTube cookies. Run the "
                              "server once with --save-cookies-from-browser <browser> (Firefox; on Windows "
                              "Chrome and Edge lock their cookies away), then restart the portal")
    return "on", f"watch history: watches in the portal go to the YouTube account signed in to {cookies_browser()}"


def youtube_url(value) -> bool:
    if not isinstance(value, str):
        return False
    parts = urllib.parse.urlsplit(value)
    host = (parts.hostname or "").lower()
    return parts.scheme == "https" and (host == "youtube.com" or host.endswith(".youtube.com"))


CLIENT_VALUE_RE = re.compile(r"^[A-Za-z0-9._ -]{1,40}$")


def response_client(response: dict) -> dict:
    """The client a player response was made for, in the pings' own names: c and cver (its CSI
    tracking params), cr (GFEEDBACK's ipcc, the country YouTube placed the request in). Only what
    the response holds, each value checked."""
    params = {}
    for service in (response.get("responseContext") or {}).get("serviceTrackingParams") or []:
        if not isinstance(service, dict):
            continue
        for item in service.get("params") or []:
            if isinstance(item, dict) and isinstance(item.get("key"), str):
                params.setdefault((service.get("service"), item["key"]), item.get("value"))
    out = {"c": params.get(("CSI", "c")), "cver": params.get(("CSI", "cver")), "cr": params.get(("GFEEDBACK", "ipcc"))}
    return {k: v for k, v in out.items() if isinstance(v, str) and CLIENT_VALUE_RE.match(v)}


def tracking_urls(player_responses) -> dict | None:
    """{"playback", "watchtime", "client"}: the base URLs of the first player response that has
    both, and the client that response was made for (response_client())."""
    for response in player_responses or []:
        tracking = response.get("playbackTracking") if isinstance(response, dict) else None
        if not isinstance(tracking, dict):
            continue
        urls = {name: (tracking.get(key) or {}).get("baseUrl")
                for name, key in (("playback", "videostatsPlaybackUrl"), ("watchtime", "videostatsWatchtimeUrl"))}
        if all(youtube_url(u) for u in urls.values()):
            urls = {name: stats_host(u) for name, u in urls.items()}
            return {**urls, "client": response_client(response), "cadence": flush_cadence(tracking)}
    return None


def stats_host(url: str) -> str:
    """A tracking URL on www.youtube.com: the response names s.youtube.com, and the clients whose
    pings YouTube credits with a resume position (YouTube.js, ReVanced) send to www instead."""
    parts = urllib.parse.urlsplit(url)
    if parts.hostname != "s.youtube.com":
        return url
    port = f":{parts.port}" if parts.port else ""
    return urllib.parse.urlunsplit(parts._replace(netloc=f"www.youtube.com{port}"))


def flush_cadence(tracking: dict) -> dict:
    """{"schedule", "interval"}: when the web player flushes watch time, read from playbackTracking
    when it holds a believable schedule (1-10 rising steps, at least WATCH_FINAL_GAP apart, within
    WATCH_FLUSH_MAX), else the WEB player's own."""
    def number(x):
        return finite(x) and WATCH_FINAL_GAP <= x <= WATCH_FLUSH_MAX

    schedule = tracking.get("videostatsScheduledFlushWalltimeSeconds")
    interval = tracking.get("videostatsDefaultFlushIntervalSeconds")
    if not (isinstance(schedule, list) and 1 <= len(schedule) <= 10 and all(number(x) for x in schedule)
            and all(b - a >= WATCH_FINAL_GAP for a, b in zip(schedule, schedule[1:]))):
        schedule = WATCH_FLUSH_SCHEDULE
    if not number(interval):
        interval = WATCH_FLUSH_INTERVAL
    return {"schedule": tuple(float(x) for x in schedule), "interval": float(interval)}


def capture_tracking(ydl, into: dict) -> None:
    """Have yt-dlp's YouTube extractor hand its player responses' tracking URLs to `into` when it
    would mark the video watched, and send nothing. The override lives on this YoutubeDL's own
    extractor instance only."""
    try:
        extractor = ydl.get_info_extractor("Youtube")
    except Exception as exc:  # noqa: BLE001 - another yt-dlp: play on, report nothing
        log.warning("watch history: yt-dlp's YouTube extractor not found (%s)", exc)
        return

    def mark_watched(video_id, player_responses, *args, **kwargs):
        found = tracking_urls(player_responses)
        if found and not into:
            into.update(found)

    extractor.mark_watched = mark_watched


def new_cpn(choice=secrets.choice) -> str:
    """A client playback nonce, as YouTube's player makes one: 16 characters of CPN_ALPHABET."""
    return "".join(choice(CPN_ALPHABET) for _ in range(16))


def finite(value) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and value == value and abs(value) != float("inf")


def parse_watch_report(body: dict) -> dict:
    """POST /api/watched's body, checked; ValueError names what is wrong."""
    video_id = body.get("video_id")
    if not valid_video_id(video_id):
        raise ValueError("bad video id")
    duration, cmt, state = body.get("duration"), body.get("cmt"), body.get("state")
    if not finite(duration) or not 0 < duration < 1e6:
        raise ValueError("duration: a number of seconds")
    limit = duration + 5
    if not finite(cmt) or not 0 <= cmt <= limit:
        raise ValueError("cmt: a time inside the video")
    if state not in ("playing", "paused"):
        raise ValueError('state: "playing" or "paused"')
    final = body.get("final", False)
    if not isinstance(final, bool):
        raise ValueError("final: true or false")
    ranges = body.get("ranges")
    if not isinstance(ranges, list) or len(ranges) > WATCH_RANGES_MAX:
        raise ValueError(f"ranges: a list of at most {WATCH_RANGES_MAX}")
    clean = []
    for item in ranges:
        if (not isinstance(item, list) or len(item) != 2 or not all(finite(x) for x in item)
                or not 0 <= item[0] <= item[1] <= limit):
            raise ValueError("ranges: [start, end] pairs inside the video")
        clean.append((float(item[0]), float(item[1])))
    out = {"video_id": video_id, "ranges": clean, "cmt": float(cmt), "duration": float(duration), "state": state,
           "final": final}
    # What the phone itself says about the playback, each optional.
    lact, volume, muted, client = body.get("lact"), body.get("volume"), body.get("muted"), body.get("client")
    if lact is not None:
        if not finite(lact) or not 0 <= lact < 1e10:
            raise ValueError("lact: milliseconds since the viewer last touched the page")
        out["lact"] = int(lact)
    if volume is not None:
        if not finite(volume) or not 0 <= volume <= 100:
            raise ValueError("volume: 0-100")
        out["volume"] = int(round(volume))
    if muted is not None:
        if not isinstance(muted, bool):
            raise ValueError("muted: true or false")
        out["muted"] = muted
    if client is not None:
        if not isinstance(client, dict) or set(client) - set(PAGE_CLIENT_KEYS):
            raise ValueError(f"client: an object of {', '.join(PAGE_CLIENT_KEYS)}")
        for key, value in client.items():
            if not isinstance(value, str) or not PAGE_CLIENT_RE.match(value):
                raise ValueError(f"client.{key}: 1-32 letters, digits, '._ -'")
        out["client"] = {PAGE_CLIENT_KEYS[k]: v for k, v in client.items()}
    return out


# The page's browser and system, as the pings name them (cbr=Safari, cos=iPhone, ...).
PAGE_CLIENT_KEYS = {"browser": "cbr", "browser_version": "cbrver", "os": "cos", "os_version": "cosver"}
PAGE_CLIENT_RE = re.compile(r"^[A-Za-z0-9._ -]{1,32}$")


def merge_ranges(ranges) -> list[tuple[float, float]]:
    """Played stretches in the order played, one stretch where the next continues the last."""
    out: list[tuple[float, float]] = []
    for st, et in ranges:
        if et <= st:
            continue
        if out and abs(st - out[-1][1]) <= WATCH_JOIN_GAP:
            out[-1] = (out[-1][0], max(out[-1][1], et))
        else:
            out.append((st, et))
    return out


def ping_url(base: str, params: dict) -> str:
    """`base` with `params` set over its own query (YouTube's len stays when there is one)."""
    parts = urllib.parse.urlsplit(base)
    query = dict(urllib.parse.parse_qsl(parts.query, keep_blank_values=True))
    if "len" in params and query.get("len"):
        params = {k: v for k, v in params.items() if k != "len"}
    query.update(params)
    return urllib.parse.urlunsplit(parts._replace(query=urllib.parse.urlencode(query, safe=",")))


def ping_summary(url: str) -> str:
    """A sent ping for the log: which one and the times it carried, nothing that names the viewer."""
    parts = urllib.parse.urlsplit(url)
    query = dict(urllib.parse.parse_qsl(parts.query))
    kind = parts.path.rsplit("/", 1)[-1]
    return " ".join([kind] + [f"{k}={query[k]}" for k in ("st", "et", "cmt", "len", "state", "final") if k in query])


def seconds(value: float) -> str:
    return f"{value:.3f}"


class WatchSession:
    def __init__(self, tracking: dict, now: float):
        self.tracking = tracking
        self.cpn = new_cpn()
        self.began = now
        self.used = now
        self.announced = False  # the playback ping went out
        self.last_ping = float("-inf")
        self.pending: list[tuple[float, float]] = []
        self.cmt = 0.0
        self.duration = 0.0
        self.state = "playing"
        self.final = False  # the last report ended a viewing: its ping goes soon, with final=1
        self.flushes = 0  # the scheduled (not final) reports so far
        self.page: dict = {}  # the last report's lact, volume, muted, client, fmt, afmt

    def cadence(self) -> dict:
        return (self.tracking or {}).get("cadence") or {"schedule": WATCH_FLUSH_SCHEDULE, "interval": WATCH_FLUSH_INTERVAL}

    def flush_at(self, n: int) -> float:
        """Seconds into a playback of the web player's n-th scheduled flush (n from 1)."""
        cadence = self.cadence()
        schedule = cadence["schedule"]
        if n <= len(schedule):
            return schedule[n - 1]
        return schedule[-1] + (n - len(schedule)) * cadence["interval"]

    def next_report(self) -> float:
        """Seconds of playing from this report to the page's next scheduled one. The page's first
        report comes at the first flush, so the n-th scheduled report stands for the n-th flush."""
        n = self.flushes
        return self.flush_at(1) if n == 0 else self.flush_at(n + 1) - self.flush_at(n)

    def gap(self) -> float:
        """The least time between two pings of this session: WATCH_FINAL_GAP for a final one, else
        WATCH_PING_GAP or the schedule's shortest step, so the schedule is never held back."""
        if self.final:
            return WATCH_FINAL_GAP
        schedule = self.cadence()["schedule"]
        steps = [b - a for a, b in zip((0.0, *schedule), schedule)] + [self.cadence()["interval"]]
        return max(WATCH_FINAL_GAP, min(WATCH_PING_GAP, *steps))

    def context(self, now: float) -> dict:
        """The client context YouTube's web player sends with every ping: the response's client,
        the page's browser and system, the variants playing, the clocks."""
        page, rt = self.page, now - self.began
        out = {**(self.tracking.get("client") or {}), "cplayer": "UNIPLAYER", **page.get("client", {}),
               "fs": "0", "euri": "", "rt": seconds(rt)}
        for key in ("fmt", "afmt"):
            if page.get(key):
                out[key] = page[key]
        if "lact" in page:
            out["lact"] = str(page["lact"])
        return out


class WatchReporter:
    """The page's reports, held per video and sent as YouTube's pings on a thread of its own."""

    def __init__(self, mode: str = "off", send=None, clock=time.monotonic):
        self.mode = mode
        self.send = send or self.youtube_get
        self.background = send is None  # a test hands in its own send and calls due() itself
        self.clock = clock
        self.cond = threading.Condition()
        self.sessions: dict[str, WatchSession] = {}
        self.failed: set[str] = set()
        self.thread = None
        self.ydl = None
        self.ydl_at = 0.0

    def report(self, report: dict, tracking: dict | None, waiting: bool = False) -> bool:
        """Hold a checked report for the next ping; False when nothing will be sent for it.
        `waiting`: the tracking URLs are still being looked up (set_tracking() brings them), so
        the stretches wait in the session rather than being lost. A final report (the end, the
        page hidden or left, home, the switch to YouTube's player; never a pause) has its ping go
        within WATCH_FINAL_GAP, with final=1; a later report continues the same session, and the
        last report decides."""
        if self.mode != "on":
            return False
        now = self.clock()
        with self.cond:
            known = self.sessions.get(report["video_id"])
            if not (tracking or waiting or (known and known.tracking)):
                return False
            for video_id, old in list(self.sessions.items()):
                if now - old.used > WATCH_IDLE_DROP:
                    del self.sessions[video_id]
            session = self.sessions.get(report["video_id"])
            if session is None:
                session = self.sessions[report["video_id"]] = WatchSession(tracking, now)
            session.used = now
            session.tracking = session.tracking or tracking
            session.pending = merge_ranges(session.pending + report["ranges"])[-WATCH_PENDING_MAX:]
            session.cmt, session.duration, session.state = report["cmt"], report["duration"], report["state"]
            session.final = report.get("final", False)
            if not session.final:
                session.flushes += 1
            session.page = {k: report[k] for k in ("lact", "volume", "muted", "client", "fmt", "afmt") if k in report}
            if self.thread is None and self.background:
                self.thread = threading.Thread(target=self.run, daemon=True, name="watch-history")
                self.thread.start()
            self.cond.notify()
        return True

    def next_report(self, video_id: str) -> float | None:
        """Seconds of playing until the page's next scheduled report for this video; None
        without a session."""
        with self.cond:
            session = self.sessions.get(video_id)
            return session.next_report() if session else None

    def set_tracking(self, video_id: str, tracking: dict) -> None:
        """The tracking URLs a held session waited for: its stretches go with the next ping."""
        with self.cond:
            session = self.sessions.get(video_id)
            if session is not None and not session.tracking:
                session.tracking = tracking
                self.cond.notify()

    def due(self, now: float) -> list[tuple[str, str]]:
        """The pings due at `now` as (video id, URL), taken off their sessions."""
        out = []
        with self.cond:
            for video_id, s in self.sessions.items():
                if not s.pending or not s.tracking or now - s.last_ping < s.gap():
                    continue
                context = s.context(now)
                if not s.announced:
                    s.announced = True
                    out.append((video_id, ping_url(s.tracking["playback"], {
                        "ver": "2", "cpn": s.cpn, "cmt": seconds(s.pending[0][0]), "el": "detailpage", **context})))
                # volume, muted and vis are one value per stretch, as st and et.
                each = lambda value: ",".join([value] * len(s.pending))  # noqa: E731
                rti = int(now - s.began)
                watchtime = {
                    "ver": "2", "cpn": s.cpn, "cmt": seconds(s.cmt), "el": "detailpage", **context,
                    "st": ",".join(seconds(st) for st, _ in s.pending),
                    "et": ",".join(seconds(et) for _, et in s.pending),
                    "len": seconds(s.duration), "state": s.state, "rti": str(rti), "rtn": str(rti + WATCH_RTN_AHEAD),
                    "idpj": "-1", "ldpj": "-1", "vis": each("0")}
                if "volume" in s.page:
                    watchtime["volume"] = each(str(s.page["volume"]))
                if "muted" in s.page:
                    watchtime["muted"] = each("1" if s.page["muted"] else "0")
                if s.final:
                    watchtime["final"] = "1"
                out.append((video_id, ping_url(s.tracking["watchtime"], watchtime)))
                s.pending = []
                s.final = False
                s.last_ping = now
        return out

    def wait_time(self, now: float) -> float | None:
        """Seconds until the next ping is due; None when nothing waits."""
        waits = [max(0.0, s.last_ping + s.gap() - now) for s in self.sessions.values() if s.pending and s.tracking]
        return min(waits) if waits else None

    def run(self) -> None:
        while True:
            with self.cond:
                wait = self.wait_time(self.clock())
                if wait is None or wait > 0:
                    self.cond.wait(wait)
                    continue
            for video_id, url in self.due(self.clock()):
                try:
                    status = self.send(url)
                    self.failed.discard(video_id)
                    log.info("[%s] watch history: %s -> %s", video_id, ping_summary(url), status)
                except Exception as exc:  # noqa: BLE001 - a lost ping costs a line of history, never playback
                    if video_id not in self.failed:
                        self.failed.add(video_id)
                        log.warning("[%s] watch history: YouTube refused the report (%s)", video_id, exc)

    def youtube_get(self, url: str) -> int:
        """GET a tracking URL with the cookies yt-dlp reads from the server's browser; one
        YoutubeDL serves an hour of pings, so the browser's cookie store is not read for each."""
        yt_dlp = import_ytdlp()
        if self.ydl is None or self.clock() - self.ydl_at > WATCH_YDL_TTL:
            if self.ydl is not None:
                self.ydl.close()
            self.ydl = yt_dlp.YoutubeDL(ydl_options())
            self.ydl_at = self.clock()
        response = self.ydl.urlopen(yt_dlp.networking.Request(url, headers=WATCH_HEADERS))
        try:
            response.read()
            return response.status
        finally:
            response.close()


# ---------------------------------------------------------------- watch positions and thumbnails

STATE_PATH = SHISUKO_HOME / "portal-state.json"
THUMB_DIR = SHISUKO_HOME / "portal-thumbs"
THUMB_MAX_FILES = 500
POSITIONS_MAX = 200  # the queue: entries not yet watched, by oldest `updated`
WATCHED_MAX = 2000  # the watch history, by oldest `watched`; queue traffic never evicts it
# finished(): lib.js's rule, the same constants (portal/tests/finished-cases.json holds them equal).
FINISHED_S = 30
FINISHED_SHARE = 0.1
END_SLOP_S = 2


def finished(t, duration) -> bool:
    """Whether a position counts as watched: the last tenth of the video, never less than
    END_SLOP_S and never more than FINISHED_S."""
    if not all(isinstance(x, (int, float)) and math.isfinite(x) for x in (t, duration)) or duration <= 0:
        return False
    return t >= duration - min(FINISHED_S, max(END_SLOP_S, duration * FINISHED_SHARE))


def atomic_write_json(path: Path, data) -> None:
    """Write via a temporary file in the same folder and a rename: a reader (or a crash) sees the
    old file or the new one, never half of one."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp, path)


class PortalState:
    """Everything the portal keeps on this machine, in one JSON file shared by every device:
    where each video was left, the card setup made in the page, and the paired devices."""

    def __init__(self, path: Path = STATE_PATH):
        self.path = path
        self.lock = threading.Lock()
        self.data = None

    def load(self) -> dict:
        if self.data is None:
            try:
                data = json.loads(self.path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                data = {}
            data = data if isinstance(data, dict) else {}
            if not isinstance(data.get("positions"), dict):
                data["positions"] = {}
            # Entries from before `watched` existed: a finished one was watched when it was last saved.
            for entry in data["positions"].values():
                if isinstance(entry, dict) and "watched" not in entry and finished(entry.get("t"), entry.get("duration")):
                    entry["watched"] = entry.get("updated", 0)
            if not isinstance(data.get("devices"), list):
                data["devices"] = []
            self.data = data
        return self.data

    def save(self) -> None:
        atomic_write_json(self.path, self.data)

    # ---- watch positions: {t, duration, title, updated, watched?} per video. `watched` (ms) marks
    # the watch history: set by every save that is finished(), the newest one winning; removed only
    # by a mark to an unfinished position (Mark as unwatched). A rewatch from the start keeps it.

    def get(self, video_id: str):
        with self.lock:
            return self.load()["positions"].get(video_id)

    def all(self) -> list[dict]:
        with self.lock:
            items = [{"id": k, **v} for k, v in self.load()["positions"].items()]
        return sorted(items, key=lambda x: x.get("updated", 0), reverse=True)

    def put(self, video_id: str, t: float, duration=None, title=None, updated=None, keep_order=False) -> dict | None:
        """keep_order: a mark (Mark as watched / unwatched), not a watch. The entry keeps its
        `updated`, so the home list's order and which entries the cap drops stay as they were; an
        entry that is gone (deleted on another device) stays gone: None, nothing written."""
        with self.lock:
            positions = self.load()["positions"]
            if keep_order and video_id not in positions:
                return None
            now = int(updated or time.time() * 1000)
            entry = dict(positions.get(video_id) or {})
            entry["t"] = round(max(0.0, float(t)), 1)
            if isinstance(duration, (int, float)) and duration > 0:
                entry["duration"] = round(float(duration), 1)
            if isinstance(title, str) and title.strip():
                entry["title"] = title.strip()[:200]
            entry["updated"] = entry["updated"] if keep_order and "updated" in entry else now
            if finished(entry["t"], entry.get("duration")):
                entry["watched"] = now
            elif keep_order:
                entry.pop("watched", None)
            positions[video_id] = entry
            # Bounded, each list on its own: the queue by the least recently watched, the history
            # by the oldest finish.
            queue = [k for k, v in positions.items() if "watched" not in v]
            history = [k for k, v in positions.items() if "watched" in v]
            for old in sorted(queue, key=lambda k: positions[k].get("updated", 0))[:-POSITIONS_MAX]:
                positions.pop(old, None)
            for old in sorted(history, key=lambda k: positions[k]["watched"])[:-WATCHED_MAX]:
                positions.pop(old, None)
            self.save()
            return entry

    def delete(self, video_id: str) -> None:
        with self.lock:
            if self.load()["positions"].pop(video_id, None) is not None:
                self.save()

    # ---- the mining choice made in the page: {template, default_gloss_dictionary}. A `card` left
    # from before JuraCore (a note the portal wrote itself) is never read.

    def mining(self) -> dict:
        with self.lock:
            saved = self.load().get("mining")
        try:
            return validate_mining(saved, partial=True) if isinstance(saved, dict) else {}
        except ValueError:
            return {}

    def set_mining(self, mining: dict) -> None:
        with self.lock:
            self.load()["mining"] = mining
            self.save()

    # ---- paired devices (lan mode): only a hash of each device's token is kept

    @staticmethod
    def token_hash(token: str) -> str:
        return hashlib.sha256(token.encode()).hexdigest()

    def add_device(self, name: str) -> str:
        token = secrets.token_urlsafe(32)
        now = int(time.time() * 1000)
        with self.lock:
            self.load()["devices"].append({"id": secrets.token_hex(4), "name": name[:80], "hash": self.token_hash(token),
                                           "created": now, "seen": now})
            self.save()
        return token

    def device_for(self, token) -> dict | None:
        if not isinstance(token, str) or not 20 <= len(token) <= 100:
            return None
        wanted = self.token_hash(token)
        with self.lock:
            for device in self.load()["devices"]:
                if secrets.compare_digest(device.get("hash", ""), wanted):
                    now = int(time.time() * 1000)
                    if now - device.get("seen", 0) > 60_000:  # one write a minute at most
                        device["seen"] = now
                        self.save()
                    return {k: v for k, v in device.items() if k != "hash"}
        return None

    def devices(self) -> list[dict]:
        with self.lock:
            return [{k: v for k, v in d.items() if k != "hash"} for d in self.load()["devices"]]

    def forget(self, device_id: str | None = None) -> int:
        """Revoke one device, or every device when no id is given; returns how many went."""
        with self.lock:
            devices = self.load()["devices"]
            keep = [d for d in devices if device_id is not None and d.get("id") != device_id]
            gone = len(devices) - len(keep)
            if gone:
                self.load()["devices"] = keep
                self.save()
            return gone


PositionStore = PortalState  # the name the tests and older code use


def device_name(user_agent: str) -> str:
    """A recognisable name for a paired device, from its User-Agent: "iPhone · Safari"."""
    ua = user_agent or ""
    system = next((name for key, name in (("iPhone", "iPhone"), ("iPad", "iPad"), ("Android", "Android"),
                                          ("Mac OS X", "Mac"), ("Windows", "Windows"), ("CrOS", "ChromeOS"),
                                          ("Linux", "Linux")) if key in ua), "Device")
    browser = next((name for key, name in (("EdgA", "Edge"), ("Edg/", "Edge"), ("Firefox", "Firefox"), ("FxiOS", "Firefox"),
                                           ("CriOS", "Chrome"), ("Chrome", "Chrome"), ("Safari", "Safari")) if key in ua), "browser")
    return f"{system} · {browser}"


def thumbnail(video_id: str) -> bytes:
    """The video's thumbnail, fetched once from i.ytimg.com and kept on this PC."""
    path = THUMB_DIR / f"{video_id}.jpg"
    try:
        return path.read_bytes()
    except OSError:
        pass
    data = None
    for name in ("mqdefault.jpg", "hqdefault.jpg", "default.jpg"):
        try:
            data = retry(lambda: http_open(f"https://i.ytimg.com/vi/{video_id}/{name}", timeout=10).read(), tries=1, base=0.3)
            if data.startswith(b"\xff\xd8"):
                break
        except UpstreamError:
            data = None
    if not data:
        raise UpstreamError("no thumbnail", 404)
    THUMB_DIR.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_bytes(data)
    os.replace(tmp, path)
    files = sorted(THUMB_DIR.glob("*.jpg"), key=lambda p: p.stat().st_mtime)
    for old in files[:-THUMB_MAX_FILES]:
        old.unlink(missing_ok=True)
    return data


# ---------------------------------------------------------------- HTTP

OPEN_PATHS = {"/app.css", "/pair.js", "/icon.svg", "/icon-180.png", "/manifest.webmanifest"}
APPLE_ICON_RE = re.compile(r"^/apple-touch-icon(-\d{2,3}x\d{2,3})?(-precomposed)?\.png$")
CONTENT_TYPES = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
                 ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png",
                 ".webmanifest": "application/manifest+json", ".json": "application/json"}
CSP = ("default-src 'self'; script-src 'self' https://www.youtube.com https://s.ytimg.com; "
       "frame-src https://www.youtube.com https://www.youtube-nocookie.com; img-src 'self' data: https://i.ytimg.com; "
       "media-src 'self' blob:; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'")


class Handler(BaseHTTPRequestHandler):
    server_version = "ShisukoPortal/1"
    protocol_version = "HTTP/1.1"  # keep-alive: a video is hundreds of segment requests
    services: Services = None  # set in main()
    allowed_hosts: set[str] = set()

    def log_message(self, fmt, *args):  # the access log is written in finish_request()
        pass

    def answer(self, status: int, body: bytes, ctype: str, extra=None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        if "Cache-Control" not in (extra or {}):
            self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD":
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                self.close_connection = True  # the client went away (a seek, a closed page)
        self.status_sent = status

    def json(self, status: int, payload) -> None:
        self.answer(status, json.dumps(payload, ensure_ascii=False).encode(), "application/json; charset=utf-8")

    def device_token(self):
        try:
            jar = http.cookies.SimpleCookie(self.headers.get("Cookie") or "")
        except http.cookies.CookieError:
            return None
        morsel = jar.get(DEVICE_COOKIE)
        return morsel.value if morsel else None

    def gate(self) -> bool:
        addr = self.client_address[0]
        if not host_allowed(self.headers.get("Host"), self.allowed_hosts):
            log.warning("refused Host %r from %s", self.headers.get("Host"), addr)
            self.json(403, {"ok": False, "error": "unknown host"})
            return False
        verdict = self.services.authorize(addr, self.device_token())
        if verdict == "ok":
            return True
        log.warning("refused %s %s from %s (%s)", self.command, self.path, addr, verdict)
        if verdict == "unpaired":
            if urllib.parse.urlsplit(self.path).path in ("/", "/index.html"):
                # The page itself: the one place to type the pairing code.
                self.answer(401, (STATIC_DIR / "pair.html").read_bytes(), "text/html; charset=utf-8",
                            {"Content-Security-Policy": CSP})
            else:
                self.json(401, {"ok": False, "error": "this device is not paired", "pair": True})
        else:
            self.json(403, {"ok": False, "error": "forbidden"})
        return False

    def finish_pairing(self, token) -> None:
        cookie = f"{DEVICE_COOKIE}={token}; Path=/; Max-Age={DEVICE_COOKIE_AGE}; HttpOnly; SameSite=Strict"
        self.answer(303, b"", "text/plain", {"Location": "/", "Set-Cookie": cookie})

    def pair_get(self, query: dict):
        """GET /pair?code=...: the link printed (and shown as a QR code) by the portal."""
        addr = self.client_address[0]
        if not host_allowed(self.headers.get("Host"), self.allowed_hosts):
            return self.json(403, {"ok": False, "error": "unknown host"})
        if self.services.pair_limited(addr):
            return self.json(429, {"ok": False, "error": "too many tries; wait a minute"})
        token = self.services.pair((query.get("code") or [""])[0], self.headers.get("User-Agent", ""))
        if not token:
            return self.answer(403, (STATIC_DIR / "pair.html").read_bytes(), "text/html; charset=utf-8",
                               {"Content-Security-Policy": CSP})
        return self.finish_pairing(token)

    def handle_one_request(self):
        self.started = time.time()
        self.status_sent = None
        super().handle_one_request()
        path = getattr(self, "path", "")
        if self.status_sent and not (path.startswith("/api/sync") and self.status_sent == 200):
            log.info("%s %s %s %s %.0fms", self.client_address[0], getattr(self, "command", "?"),
                     path.split("?", 1)[0], self.status_sent, (time.time() - self.started) * 1000)

    def do_HEAD(self):  # noqa: N802
        self.do_GET()

    def do_GET(self):  # noqa: N802
        parsed = urllib.parse.urlsplit(self.path)
        query = urllib.parse.parse_qs(parsed.query)
        path = parsed.path
        if path == "/pair":
            return self.pair_get(query)
        if path in OPEN_PATHS or APPLE_ICON_RE.match(path):
            # What the pairing page itself needs; nothing in these says anything about the user.
            if not host_allowed(self.headers.get("Host"), self.allowed_hosts):
                return self.json(403, {"ok": False, "error": "unknown host"})
            return self.static(path)
        if not self.gate():
            return
        try:
            if path == "/api/health":
                return self.json(200, self.services.health())
            if path == "/api/info":
                return self.json(200, self.services.info())
            if path == "/api/card":
                return self.json(200, self.services.card_info())
            if path == "/api/devices":
                current = self.services.state.device_for(self.device_token())
                return self.json(200, {"ok": True, "mode": self.services.args.mode, "devices": [
                    {**d, "current": bool(current and current["id"] == d["id"])} for d in self.services.state.devices()]})
            if path.startswith("/api/hls/"):
                return self.hls(path, query)
            if path == "/api/media":
                video_id = (query.get("video_id") or [""])[0]
                if not valid_video_id(video_id):
                    return self.json(400, {"ok": False, "error": "bad video id"})
                try:
                    t = max(0.0, float((query.get("t") or ["0"])[0]))
                except ValueError:
                    t = 0.0
                return self.json(200, self.services.media(video_id, t))
            if path.startswith("/api/thumb/"):
                video_id = path.rsplit("/", 1)[1].removesuffix(".jpg")
                if not valid_video_id(video_id):
                    return self.json(400, {"ok": False, "error": "bad video id"})
                return self.answer(200, thumbnail(video_id), "image/jpeg", {"Cache-Control": "max-age=604800"})
            if path == "/api/position":
                video_id = (query.get("video_id") or [""])[0]
                if not valid_video_id(video_id):
                    return self.json(400, {"ok": False, "error": "bad video id"})
                return self.json(200, {"ok": True, "position": self.services.positions.get(video_id)})
            if path == "/api/positions":
                return self.json(200, {"ok": True, "videos": self.services.positions.all()})
            if path == "/api/audio":
                term = (query.get("term") or [""])[0]
                reading = (query.get("reading") or [""])[0]
                if not term or len(term) > 40 or len(reading) > 60:
                    return self.json(400, {"ok": False, "error": "bad word"})
                media = self.services.word_audio(term, reading)
                if not media:
                    return self.json(404, {"ok": False, "error": "no audio for this word"})
                return self.answer(200, base64.b64decode(media["content"]), media.get("mediaType") or "audio/mpeg")
            return self.static(path)
        except CoreError as exc:
            return self.json(*core_failure(exc, self.services.core))
        except UpstreamError as exc:
            return self.json(exc.status, {"ok": False, "error": str(exc)})
        except (KeyError, ValueError) as exc:
            return self.json(400, {"ok": False, "error": f"bad request: {exc}"})

    def hls(self, path: str, query: dict):
        """/api/hls/<token>/master.m3u8, /<key>.m3u8 and /<key>/<n>.ts: our playlists and the
        segments behind them, streamed from googlevideo as they arrive."""
        parts = path.split("/")[3:]
        if len(parts) < 2 or not HLS_TOKEN_RE.match(parts[0]):
            return self.json(404, {"ok": False, "error": "not found"})
        hls = self.services.hls
        video = hls.token_video(parts[0])
        playlist = {"Content-Type": "application/vnd.apple.mpegurl"}
        start = (query.get("start") or [None])[0]  # not part of any cache key: only this response
        if len(parts) == 2 and parts[1] == "master.m3u8":
            return self.answer(200, with_start(video.master, start).encode(), "application/vnd.apple.mpegurl")
        if len(parts) == 2 and parts[1].endswith(".m3u8") and HLS_KEY_RE.match(parts[1][:-5]):
            text = hls.media_playlist(video, parts[1][:-5])[0]
            return self.answer(200, with_start(text, start).encode(), playlist["Content-Type"])
        segment = re.fullmatch(r"([0-9]{1,5})\.(ts|aac)", parts[2]) if len(parts) == 3 else None
        if segment and HLS_KEY_RE.match(parts[1]) and (segment.group(2) == "aac") == parts[1].startswith("a"):
            ctype = "audio/aac" if segment.group(2) == "aac" else "video/mp2t"
            video.played[parts[1][0]] = parts[1]  # the variant playing: the watch history's fmt / afmt
            data = hls.segment(video, parts[1], int(segment.group(1)))
            span = byte_range(self.headers.get("Range"), len(data))
            if span is None:
                hls.bytes_out += len(data)
                return self.answer(200, data, ctype, {"Cache-Control": "max-age=3600", "Accept-Ranges": "bytes"})
            if span is False:
                return self.answer(416, b"", ctype, {"Content-Range": f"bytes */{len(data)}"})
            a, b = span
            hls.bytes_out += b - a + 1
            return self.answer(206, data[a:b + 1], ctype,
                               {"Cache-Control": "max-age=3600", "Accept-Ranges": "bytes", "Content-Range": f"bytes {a}-{b}/{len(data)}"})
        return self.json(404, {"ok": False, "error": "not found"})

    def static(self, path: str):
        name = "index.html" if path in ("/", "/index.html") else path.lstrip("/")
        # iOS asks for these by name, whatever the page's <link> says.
        if APPLE_ICON_RE.match(path):
            name = "icon-180.png"
        if not STATIC_NAME_RE.match(name) or ".." in name:
            return self.json(404, {"ok": False, "error": "not found"})
        file = WORDS_JS if name == "words.js" else STATIC_DIR / name
        if not file.is_file():
            return self.json(404, {"ok": False, "error": "not found"})
        extra = {"Content-Security-Policy": CSP} if name.endswith(".html") else {}
        return self.answer(200, file.read_bytes(), CONTENT_TYPES.get(file.suffix, "application/octet-stream"), extra)

    def do_POST(self):  # noqa: N802
        # Every answer before the body is read ends the connection: an unread body would otherwise
        # be parsed as the next request on this keep-alive connection.
        self.close_connection = True
        pairing = urllib.parse.urlsplit(self.path).path == "/api/pair"
        if pairing:
            # The typed pairing code: no device token yet, so only the Host check and the rate limit.
            if not host_allowed(self.headers.get("Host"), self.allowed_hosts):
                return self.json(403, {"ok": False, "error": "unknown host"})
            if self.services.pair_limited(self.client_address[0]):
                return self.json(429, {"ok": False, "error": "too many tries; wait a minute"})
        elif not self.gate():
            return
        # JSON only: a foreign page cannot send this type without a CORS preflight we never grant.
        if not (self.headers.get("Content-Type") or "").startswith("application/json"):
            return self.json(415, {"ok": False, "error": "send application/json"})
        origin = self.headers.get("Origin")
        if origin and not host_allowed(urllib.parse.urlsplit(origin).netloc, self.allowed_hosts):
            return self.json(403, {"ok": False, "error": "foreign origin"})
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = -1
        if not 0 <= length <= MAX_BODY:
            return self.json(413, {"ok": False, "error": "body too large"})
        raw = self.rfile.read(length)
        self.close_connection = False
        try:
            body = json.loads(raw or b"{}")
            if not isinstance(body, dict):
                raise ValueError("expected an object")
        except ValueError as exc:
            return self.json(400, {"ok": False, "error": f"bad JSON: {exc}"})
        path = urllib.parse.urlsplit(self.path).path
        try:
            if pairing:
                token = self.services.pair(body.get("code"), self.headers.get("User-Agent", ""))
                if not token:
                    return self.json(403, {"ok": False, "error": "wrong or used code"})
                cookie = f"{DEVICE_COOKIE}={token}; Path=/; Max-Age={DEVICE_COOKIE_AGE}; HttpOnly; SameSite=Strict"
                return self.answer(200, b'{"ok": true}', "application/json", {"Set-Cookie": cookie})
            if path == "/api/card":
                return self.json(200, self.services.save_card(body))
            if path == "/api/devices/forget":
                device_id = body.get("id")
                if not isinstance(device_id, str) or not re.fullmatch(r"[0-9a-f]{8}", device_id):
                    return self.json(400, {"ok": False, "error": "device id please"})
                return self.json(200, {"ok": True, "forgotten": self.services.state.forget(device_id)})
            if path == "/api/sync":
                return self.json(200, self.services.sync(body))
            if path == "/api/session/close":
                viewer, video_id = body.get("viewer"), body.get("video_id")
                if not (isinstance(viewer, str) and VIEWER_RE.match(viewer)) or not valid_video_id(video_id):
                    return self.json(400, {"ok": False, "error": "viewer and video_id please"})
                self.services.leave(viewer, video_id)
                return self.json(200, {"ok": True})
            if path == "/api/juracore/ask":
                self.services.core.ask_again()
                return self.json(200, {"ok": True, "core": self.services.core.public()})
            if path == "/api/tokenize":
                texts = body.get("texts")
                if (not isinstance(texts, list) or not texts or len(texts) > TOKENIZE_BATCH
                        or not all(isinstance(t, str) and 0 < len(t) <= 300 for t in texts)):
                    return self.json(400, {"ok": False, "error": f"texts: 1-{TOKENIZE_BATCH} strings of 1-300 characters"})
                return self.json(200, {"ok": True, "tokens": self.services.tokenize(texts)})
            if path == "/api/lookup":
                text = body.get("text")
                if not isinstance(text, str) or not 0 < len(text) <= 40:
                    return self.json(400, {"ok": False, "error": "text: 1-40 characters"})
                return self.json(200, {"ok": True, "entries": self.services.lookup(text)})
            if path == "/api/position":
                video_id = body.get("video_id")
                t = body.get("t")
                if not valid_video_id(video_id) or not isinstance(t, (int, float)) or not 0 <= t < 1e6:
                    return self.json(400, {"ok": False, "error": "video_id and t please"})
                keep_order = body.get("keep_order", False)
                if not isinstance(keep_order, bool):
                    return self.json(400, {"ok": False, "error": "keep_order: true or false"})
                entry = self.services.positions.put(video_id, t, body.get("duration"), body.get("title"),
                                                    keep_order=keep_order)
                if entry is None:  # a mark on a video deleted meanwhile: the page drops its row
                    return self.json(404, {"ok": False, "error": "no such video"})
                return self.json(200, {"ok": True, "position": entry})
            if path == "/api/position/delete":
                video_id = body.get("video_id")
                if not valid_video_id(video_id):
                    return self.json(400, {"ok": False, "error": "bad video id"})
                self.services.positions.delete(video_id)
                return self.json(200, {"ok": True})
            if path == "/api/positions/import":
                # The one-time move of a device's old local list: entries the server lacks only.
                added = 0
                for item in (body.get("items") or [])[:50]:
                    if not isinstance(item, dict) or not valid_video_id(item.get("id")) or self.services.positions.get(item["id"]):
                        continue
                    t = item.get("t") if isinstance(item.get("t"), (int, float)) and 0 <= item["t"] < 1e6 else 0
                    at = item.get("at") if isinstance(item.get("at"), (int, float)) else None
                    self.services.positions.put(item["id"], t, None, item.get("title"), at)
                    added += 1
                return self.json(200, {"ok": True, "added": added})
            if path == "/api/watched":
                try:
                    report = parse_watch_report(body)
                except ValueError as exc:
                    return self.json(400, {"ok": False, "error": str(exc)})
                reported = self.services.watched(report)
                answer = {"ok": True, "reported": reported}
                if reported:
                    # When the page reports next: the web player's own flush schedule.
                    answer["next"] = self.services.watch.next_report(report["video_id"])
                return self.json(200, answer)
            if path == "/api/canadd":
                term = body.get("term")
                if not isinstance(term, str) or not 0 < len(term) <= 40:
                    return self.json(400, {"ok": False, "error": "term: 1-40 characters"})
                return self.json(200, {"ok": True, "in_deck": self.services.in_deck(term)})
            if path == "/api/mine":
                return self.json(*self.services.mine(body))
            return self.json(404, {"ok": False, "error": "not found"})
        except CoreError as exc:
            return self.json(*core_failure(exc, self.services.core))
        except UpstreamError as exc:
            return self.json(exc.status, {"ok": False, "error": str(exc)})
        except (KeyError, TypeError, ValueError) as exc:
            log.exception("bad request on %s", path)
            return self.json(400, {"ok": False, "error": f"bad request: {exc}"})


def anki_down_text(exc: CoreError) -> str:
    return f"Anki is not answering JuraCore: start Anki with AnkiConnect ({exc})"


def core_failure(exc: CoreError, core: Core) -> tuple[int, dict]:
    """What the page gets when JuraCore refused or could not be asked: the reason, and flags the
    page acts on (`access`: the portal waits for access; `stale`: fetch the lines again; `missing`:
    a capability or scope JuraCore does not give)."""
    body = {"ok": False, "error": str(exc), "code": exc.code}
    if exc.code in ("offline", "unauthorized"):
        access = core.public()["state"]
        if access == "offline" and not supports_juracore():
            access = "offline_legacy"  # bridge: the watch view points at the old server's setup there
        return 503, {**body, "access": access, "error": CORE_WAITING.get(core.state) or str(exc)}
    if exc.code in ("not_implemented", "scope_denied"):
        return 501, {**body, "missing": exc.details.get("capability") or exc.details.get("scope")}
    if exc.code in ("stale_cue", "stale_item"):
        return 409, {**body, "stale": True}
    if exc.code == "anki_unavailable":
        return 503, {**body, "anki_down": True, "error": anki_down_text(exc)}
    if exc.status >= 500 or exc.code == "rate_limited":
        return 502, body
    return 422, body  # JuraCore's verdict on the request (a bad field, a template Anki lacks)


def serve(address: str, port: int) -> None:
    """Bind one address, retrying while it does not exist yet (tailscale up after the portal)."""
    while True:
        try:
            httpd = ThreadingHTTPServer((address, port), Handler)
        except OSError as exc:
            log.warning("cannot bind %s:%d (%s); retrying in 15 s", address, port, exc)
            time.sleep(15)
            continue
        httpd.daemon_threads = True
        log.info("listening on http://%s:%d/", address if ":" not in address else f"[{address}]", port)
        httpd.serve_forever()


def tailscale_status(binary: str) -> dict:
    try:
        out = subprocess.run([binary, "status", "--json"], capture_output=True, timeout=10, check=True).stdout
        return json.loads(out)
    except (OSError, subprocess.SubprocessError, ValueError):
        return {}


def tailscale_ipv4(binary: str) -> str | None:
    try:
        out = subprocess.run([binary, "ip", "-4"], capture_output=True, timeout=10, check=True, text=True).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    return next((line.strip() for line in out.splitlines() if line.strip()), None)


def host_names(binds: list[str], extra: list[str], status: dict) -> set[str]:
    """Every name the page may be asked for by (the Host check): the bind addresses, loopback, this
    machine's host name, and its Tailscale name and addresses."""
    me = (status or {}).get("Self") or {}
    host = socket.gethostname()
    names = {*binds, "localhost", "127.0.0.1", "::1", host, f"{host}.local", *extra}
    if me.get("HostName"):
        names.add(me["HostName"])
    if me.get("DNSName"):
        dns = me["DNSName"].rstrip(".")
        names |= {dns, dns.split(".", 1)[0]}
    names |= {normalise_ip(ip) for ip in me.get("TailscaleIPs") or []}
    return {n.lower() for n in names if n}


def lan_ipv4() -> str | None:
    """This machine's address on its local network: the source of a route to a public address.
    Nothing is sent (a UDP socket only picks its route on connect)."""
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.connect(("192.0.2.1", 9))  # TEST-NET-1: never answered, never needs to be
            return sock.getsockname()[0]
    except OSError:
        return None


TAILSCALE_NETS = (ipaddress.ip_network("100.64.0.0/10"), ipaddress.ip_network("fd7a:115c:a1e0::/48"))


def check_binds(mode: str, binds: list[str]) -> str | None:
    """Why these addresses do not suit the mode, or None. Without device tokens (local and
    tailscale modes) the portal must not be reachable from the LAN, let alone everywhere."""
    for addr in binds:
        try:
            ip = ipaddress.ip_address(addr)
        except ValueError:
            return f"{addr!r} is not an IP address"
        if ip.is_unspecified and mode != "lan":
            return f"{addr} listens on every network: only --mode lan, where every device must be paired, may do that"
        if mode == "local" and not ip.is_loopback:
            return f"{addr} is not this machine only: use --mode lan (pairing) or --mode tailscale"
        if mode == "tailscale" and not (ip.is_loopback or any(ip in net for net in TAILSCALE_NETS)):
            return f"{addr} is not a Tailscale address: use --mode lan to serve the local network"
    return None


def service_address(value: str, default: tuple[str, int]) -> tuple[str, int]:
    host, _, port = value.rpartition(":")
    try:
        return (host or default[0], int(port))
    except ValueError:
        raise argparse.ArgumentTypeError(f"{value!r}: host:port please") from None


def main(argv=None) -> int:
    global CORE_URL, YOMITAN_URL
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--mode", choices=("local", "lan", "tailscale"), default=os.environ.get("PORTAL_MODE") or "local",
                        help="who may use the portal: this machine only (default); devices on the local network "
                             "once paired; or your own Tailscale devices")
    parser.add_argument("--tailscale", action="store_true", help="the same as --mode tailscale")
    parser.add_argument("--host", "--bind", dest="hosts", action="append", default=[],
                        help="address to listen on (repeatable). Default: 127.0.0.1, plus in lan mode this "
                             "machine's LAN address and in tailscale mode its Tailscale address")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORTAL_PORT") or 8791))
    parser.add_argument("--host-name", action="append", default=[],
                        help="extra Host name the page may be reached by (the listening addresses, localhost and "
                             "this machine's host and Tailscale names are always allowed)")
    parser.add_argument("--forget-devices", action="store_true", help="revoke every paired device, then exit")
    parser.add_argument("--config", type=Path, default=CONFIG_PATH,
                        help=f"mining settings that override the page's (default {CONFIG_PATH}, optional)")
    parser.add_argument("--core", type=core_address, default=CORE_URL,
                        help="JuraCore on this computer (host:port, default 127.0.0.1:8780)")
    parser.add_argument("--core-socket", default=default_core_socket(), type=lambda v: None if v in ("", "none") else Path(v),
                        help="JuraCore's Unix socket, preferred when it exists (default <JuraCore's data folder>/"
                             f"{SOCKET_NAME}; none: TCP only, with JuraCore's proof before any token)")
    parser.add_argument("--yomitan", default="127.0.0.1:19633", help="the Yomitan API (host:port)")
    LEGACY.add_arguments(parser)  # bridge to the Shisu-ko server: delete with server/
    parser.add_argument("--watch-history", choices=("on", "off"), default="off",
                        help="report what you watch in the portal's own player to your YouTube history, "
                             "with the server's YouTube cookies (default off)")
    parser.add_argument("--tailscale-bin", default=shutil.which("tailscale") or "tailscale")
    args = parser.parse_args(argv)
    if args.tailscale:
        args.mode = "tailscale"
    # A console that cannot show the pairing QR code's block characters must not stop the portal.
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(errors="replace")
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s", stream=sys.stdout)
    CORE_URL = args.core
    YOMITAN_URL = service_address(args.yomitan, YOMITAN_URL)

    services = Services(args)
    if args.forget_devices:
        print(f"Forgot {services.state.forget()} paired device(s).")
        return 0

    binds = list(args.hosts) or [h.strip() for h in os.environ.get("PORTAL_HOST", "").split(",") if h.strip()]
    if not binds:
        binds = ["127.0.0.1"]
        if args.mode == "lan":
            ip = lan_ipv4()
            if not ip:
                log.error("--mode lan: no local network address found; name one with --host")
                return 2
            binds.append(ip)
        elif args.mode == "tailscale":
            ip = tailscale_ipv4(args.tailscale_bin)
            if not ip:
                log.error("--mode tailscale: `%s ip -4` gave no address (is Tailscale running?)", args.tailscale_bin)
                return 2
            binds.append(ip)
    problem = check_binds(args.mode, binds)
    if problem:
        log.error("%s", problem)
        return 2
    try:
        services.mining_file = read_mining_file(args.config)
    except (OSError, ValueError) as exc:
        log.error("%s: %s", args.config, exc)
        return 2
    template = services.mining().get("template")
    log.info("card: %s", f"JuraCore's card template {template!r}" if template else "no card template yet (the page asks)")
    if services.mining_file:
        log.info("%s overrides: %s", args.config, ", ".join(sorted(services.mining_file)))
    log.info("JuraCore: %s, else http://%s with its proof before any token",
             f"its socket {args.core_socket} when it is there" if args.core_socket else "no socket",
             services.core.where())
    if services.legacy:  # bridge to the Shisu-ko server: delete with server/
        log.info("while JuraCore does not answer: the Shisu-ko server at http://%s:%d", *services.legacy.server)
    threading.Thread(target=services.core.run, daemon=True, name="juracore-access").start()
    watch_note = watch_history_state(args.watch_history)[1]
    if watch_note:
        (log.info if services.watch.mode == "on" else log.warning)("%s", watch_note)

    status = tailscale_status(args.tailscale_bin) if args.mode == "tailscale" else {}
    if args.mode == "tailscale":
        services.refresh_owners()
        log.info("owner devices: %s", ", ".join(sorted(services.owners)) or "none (is Tailscale running?)")
    Handler.services = services
    Handler.allowed_hosts = host_names(binds, args.host_name, status)
    public = next((b for b in binds if not ipaddress.ip_address(b).is_loopback and not ipaddress.ip_address(b).is_unspecified),
                  lan_ipv4() if any(ipaddress.ip_address(b).is_unspecified for b in binds) else None)
    if public:
        services.public_url = f"http://{public if ':' not in public else f'[{public}]'}:{args.port}"
        Handler.allowed_hosts.add(public)
    threads = [threading.Thread(target=serve, args=(b, args.port), daemon=True, name=f"serve-{b}") for b in binds]
    for t in threads:
        t.start()
    log.info("mode %s: open http://127.0.0.1:%d/ here%s", args.mode, args.port,
             f", or {services.public_url}/ on your devices" if public else "")
    if args.mode == "lan":
        services.new_pairing()
    try:
        while True:
            time.sleep(3600)
    except KeyboardInterrupt:
        return 0


if __name__ == "__main__":
    sys.exit(main())
