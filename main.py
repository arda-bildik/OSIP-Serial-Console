"""
Generic Serial Terminal / CSV Logger — web server entry point.

A device-agnostic serial monitor: shows every raw line received, lets the
user send raw commands back, and lets the user define a named "profile"
(regex capture groups, or delimiter + field index) that carves columns out
of each line for CSV logging.

Run via:
    python run.py                                   (development, any platform)
    start.sh  [-port P] [-location /dev/ttyUSBx]     (Linux)
    start.bat [-port P] [-location COMx]             (Windows)
"""
import os
import re
from datetime import datetime

from fastapi import Request
from fastapi.responses import JSONResponse, Response

from osip_common import create_instrument_app, parse_cli, run_server
from serial_manager import SerialManager

# ---------------------------------------------------------------------------
# Paths
# ---------------------------------------------------------------------------

_HERE     = os.path.dirname(os.path.abspath(__file__))
_STATIC   = os.path.join(_HERE, "static")
_LOGS_DIR = os.path.join(_HERE, "logs")

_SAFE_NAME_RE = re.compile(r"^[^\\/:*?\"<>|]{1,128}$")  # no path separators / reserved chars

# ---------------------------------------------------------------------------
# Manager singleton
# ---------------------------------------------------------------------------

manager = SerialManager()


# ---------------------------------------------------------------------------
# Profile validation
# ---------------------------------------------------------------------------

def _validate_profile(p: dict) -> str | None:
    """Return an error message, or None if the profile is valid."""
    name = (p.get("name") or "").strip()
    if not name or not _SAFE_NAME_RE.match(name):
        return "Profile name is required and must not contain \\ / : * ? \" < > |"

    mode = p.get("mode")
    columns = p.get("columns") or []
    if not isinstance(columns, list) or not columns or any(not c or not isinstance(c, str) for c in columns):
        return "At least one non-empty column name is required."
    if len(set(columns)) != len(columns):
        return "Column names must be unique."

    if mode == "regex":
        pattern = p.get("regex") or ""
        if not pattern:
            return "Regex pattern is required."
        try:
            re.compile(pattern)
        except re.error as exc:
            return f"Invalid regex: {exc}"
    elif mode == "delimiter":
        fields = p.get("fields") or []
        if not isinstance(fields, list) or not fields:
            return "At least one field mapping is required."
        for f in fields:
            if not isinstance(f, dict) or "index" not in f or not f.get("name"):
                return "Each field needs an index and a column name."
            try:
                int(f["index"])
            except (TypeError, ValueError):
                return "Field index must be an integer."
    else:
        return "Mode must be 'regex' or 'delimiter'."

    return None


# ---------------------------------------------------------------------------
# WebSocket handlers
# Signature: async def handler(ws: WebSocket, msg: dict,
#                              loop: asyncio.AbstractEventLoop) -> None
# ---------------------------------------------------------------------------

async def _handle_send_command(ws, msg, loop):
    """Send a raw text command/line to the connected serial device."""
    cmd = msg.get("cmd", "")
    if not isinstance(cmd, str):
        await ws.send_json({"type": "error", "message": "Invalid command"})
        return
    await loop.run_in_executor(None, manager.write_raw, cmd)


async def _handle_set_baud(ws, msg, loop):
    try:
        baud = int(msg.get("baud", 115200))
    except (TypeError, ValueError):
        await ws.send_json({"type": "error", "message": "Invalid baud rate"})
        return
    applied = await loop.run_in_executor(None, manager.set_baud, baud)
    await ws.send_json({"type": "baud_set", "baud": applied})


async def _handle_select_profile(ws, msg, loop):
    name = msg.get("name")
    profile = await loop.run_in_executor(None, manager.set_active_profile, name)
    if name and profile is None:
        await ws.send_json({"type": "error", "message": f"Profile '{name}' not found"})
        return
    await ws.send_json({"type": "profile_selected", "name": profile.get("name") if profile else None})


async def _handle_logging_control(ws, msg, loop):
    action = msg.get("action", "")

    if action == "start" and not manager._log_active:
        profile = manager._active_profile
        if profile is None:
            await ws.send_json({"type": "error", "message": "Select a profile before starting logging"})
            return

        ts = datetime.now().strftime("%Y%m%d_%H%M%S")
        template = profile.get("log_name_template") or "{name}_{timestamp}.csv"
        raw_name = template.replace("{name}", profile.get("name", "SerialLog")).replace("{timestamp}", ts)
        # Sanitize to a bare filename — strip any path components a template might smuggle in
        safe_name = os.path.basename(raw_name).strip() or f"SerialLog_{ts}.csv"
        if not safe_name.lower().endswith(".csv"):
            safe_name += ".csv"

        override = (msg.get("filename") or "").strip()
        if override:
            override = os.path.basename(override)
            if override:
                safe_name = override if override.lower().endswith(".csv") else override + ".csv"

        path = os.path.join(_LOGS_DIR, safe_name)
        ok, result = manager.start_logging(path, columns=["Timestamp"] + (profile.get("columns") or []))
        if ok:
            await ws.send_json({
                "type":     "log_status",
                "active":   True,
                "filename": manager._log_filename,
            })
        else:
            await ws.send_json({"type": "error", "message": f"Logging failed: {result}"})

    elif action == "stop" and manager._log_active:
        manager.stop_logging()
        await ws.send_json({
            "type":     "log_status",
            "active":   False,
            "filename": "",
        })


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------

if __name__ == "__main__":
    args = parse_cli(
        description  = "Generic Serial Terminal / CSV Logger",
        default_port = 8000,
    )

    app = create_instrument_app(
        manager            = manager,
        static_dir         = _STATIC,
        title              = "Serial Terminal / CSV Logger",
        broadcast_interval = 0.1,
        auto_location      = args.location,
        ws_handlers        = {
            "send_command":    _handle_send_command,
            "set_baud":        _handle_set_baud,
            "select_profile":  _handle_select_profile,
            "logging_control": _handle_logging_control,
        },
        logs_dir          = _LOGS_DIR,
        screenshot_prefix = "SerialLogger",
    )

    # ------------------------------------------------------------------
    # Plain REST endpoints for profile management (separate from the
    # WebSocket protocol since these are infrequent, single-shot CRUD
    # operations every connected browser tab should be able to refresh).
    # ------------------------------------------------------------------

    @app.get("/profiles")
    async def list_profiles():
        return JSONResponse({"profiles": manager.list_profiles()})

    @app.post("/profiles")
    async def save_profile(request: Request):
        try:
            body = await request.json()
        except Exception:
            return Response(status_code=400, content="Invalid JSON.")
        err = _validate_profile(body)
        if err:
            return Response(status_code=400, content=err)
        saved = manager.save_profile(body)
        return JSONResponse(saved)

    @app.delete("/profiles/{name}")
    async def delete_profile(name: str):
        ok = manager.delete_profile(name)
        if not ok:
            return Response(status_code=404)
        return Response(status_code=204)

    run_server(app, port=args.port)
