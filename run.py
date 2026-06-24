"""
Instrument server entry point.

This script sets up sys.path so that osip_common and bundled dependencies
are importable, then hands off to main.py.

Usage (all platforms):
    python run.py
    python run.py -port 8080
    python run.py -port 8080 -location /dev/ttyUSB0
    python run.py -port 8080 -location COM3

Use start.sh (Linux/macOS) or start.bat (Windows) as convenience wrappers
that call this script with the correct Python executable.
"""

import sys
import os

_here = os.path.dirname(os.path.abspath(__file__))


def _add_path(p: str) -> None:
    """Insert p at front of sys.path if it is a real directory not already there."""
    abs_p = os.path.abspath(p)
    if os.path.isdir(abs_p) and abs_p not in sys.path:
        sys.path.insert(0, abs_p)


def _find_osip_common_root() -> str | None:
    """
    Walk up the directory tree from this file looking for a directory that
    contains an osip_common/ sub-folder.  Returns the first match, or None.
    Works regardless of what any parent folder is named or how deeply nested
    this project is.
    """
    p = _here
    for _ in range(6):          # reasonable ceiling — won't walk to filesystem root
        if os.path.isdir(os.path.join(p, "osip_common")):
            return p
        parent = os.path.dirname(p)
        if parent == p:         # reached the filesystem root
            break
        p = parent
    return None


# 1. Bundled runtime dependencies (pyserial, fastapi, uvicorn …).
#    In distribution builds, copy all site-packages into libs/.
_add_path(os.path.join(_here, "libs"))

# 2. osip_common package. Prefer the bundled copy in libs/ (so a standalone
#    copy of this project is self-contained and never picks up a stale or
#    differing copy living elsewhere on the machine). Only fall back to
#    walking up the tree if libs/ doesn't already have one.
_root = None
if not os.path.isdir(os.path.join(_here, "libs", "osip_common")):
    _root = _find_osip_common_root()
    if _root:
        _add_path(_root)

# Sanity check: abort with a clear message rather than a confusing ImportError.
try:
    import osip_common  # noqa: F401
except ImportError as _e:
    _msg = str(_e)
    if "osip_common" in _msg or not _root:
        print(
            "ERROR: osip_common not found.\n"
            "  Place osip_common/ in any ancestor folder of this project, or\n"
            "  copy osip_common/ into this project's libs/ folder.\n",
            file=sys.stderr,
        )
    else:
        print(
            f"ERROR: osip_common was found but failed to import: {_e}\n"
            "  Run:  pip install fastapi uvicorn[standard] pyserial\n",
            file=sys.stderr,
        )
    sys.exit(1)

import runpy
runpy.run_path(os.path.join(_here, "main.py"), run_name="__main__")
