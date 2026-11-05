# SPDX-License-Identifier: Apache-2.0
"""The portal's tests never touch the real ~/.shisu-ko.

portal.py reads SHISUKO_HOME once, at import, for portal-state.json, portal-juracore.json (the
JuraCore token), portal.json and the thumbnails. This file runs before any test module imports
portal.py, points SHISUKO_HOME at a temporary folder, and fails the run when a portal file in the
real folder changed anyway: a test once wrote fixture rows into the live portal-state.json.
"""

import hashlib
import os
import shutil
import tempfile
from pathlib import Path

REAL_HOME = Path(os.environ.get("SHISUKO_HOME") or Path.home() / ".shisu-ko")
GUARDED = ("portal-state.json", "portal-juracore.json", "portal.json")


def fingerprint(home: Path) -> dict:
    out = {}
    for name in GUARDED:
        try:
            out[name] = hashlib.sha256((home / name).read_bytes()).hexdigest()
        except OSError:
            out[name] = None
    return out


BEFORE = fingerprint(REAL_HOME)
TEST_HOME = Path(tempfile.mkdtemp(prefix="portal-tests-"))
os.environ["SHISUKO_HOME"] = str(TEST_HOME)


def pytest_sessionfinish(session, exitstatus):
    changed = [name for name, digest in fingerprint(REAL_HOME).items() if digest != BEFORE[name]]
    shutil.rmtree(TEST_HOME, ignore_errors=True)
    if changed:
        session.exitstatus = 1
        raise RuntimeError(f"the portal tests changed {', '.join(changed)} in {REAL_HOME}; "
                           "they must only use the temporary SHISUKO_HOME")
