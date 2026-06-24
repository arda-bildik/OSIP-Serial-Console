#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# Linux / macOS launcher for the instrument web server
# Usage:  ./start.sh [-port PORT] [-location /dev/ttyUSBx]
# ---------------------------------------------------------------------------
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

# ---------------------------------------------------------------------------
# Find a system Python 3.9+ (used only to create the venv)
# ---------------------------------------------------------------------------
SYS_PYTHON=""
for CANDIDATE in python3 python; do
    if command -v "$CANDIDATE" &>/dev/null; then
        if "$CANDIDATE" -c "import sys; sys.exit(0 if sys.version_info >= (3,9) else 1)" 2>/dev/null; then
            SYS_PYTHON="$CANDIDATE"
            break
        fi
    fi
done

if [ -z "$SYS_PYTHON" ]; then
    echo "ERROR: Python 3.9+ not found." >&2
    echo "  Ubuntu/Debian:  sudo apt install python3 python3-venv" >&2
    echo "  Fedora/RHEL:    sudo dnf install python3" >&2
    exit 1
fi

# ---------------------------------------------------------------------------
# Create virtual environment if it doesn't exist yet
# ---------------------------------------------------------------------------
VENV="$SCRIPT_DIR/.venv"
if [ ! -d "$VENV" ]; then
    echo "Creating virtual environment..."
    "$SYS_PYTHON" -m venv "$VENV"
fi

PYTHON="$VENV/bin/python"

# ---------------------------------------------------------------------------
# Install / update dependencies inside the venv
# ---------------------------------------------------------------------------
REQ="$SCRIPT_DIR/requirements.txt"
if [ -f "$REQ" ]; then
    echo "Checking dependencies..."
    "$PYTHON" -m pip install --quiet --disable-pip-version-check -r "$REQ"
    echo "Dependencies OK."
else
    echo "WARNING: requirements.txt not found, skipping dependency check." >&2
fi

# ---------------------------------------------------------------------------
# Linux serial port permission check
# ---------------------------------------------------------------------------
if [ "$(uname -s)" = "Linux" ]; then
    if ! id -nG "$USER" 2>/dev/null | grep -qw "dialout"; then
        echo
        echo "WARNING: User '$USER' is not in the 'dialout' group."
        echo "         Serial port access may be denied."
        echo "         Fix: sudo usermod -aG dialout $USER  (then log out and back in)"
        echo
    fi
fi

# ---------------------------------------------------------------------------
# Start the server (using the venv Python)
# ---------------------------------------------------------------------------
echo "Starting instrument server..."
echo "Press Ctrl+C to stop."
echo

exec "$PYTHON" run.py "$@"
