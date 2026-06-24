import argparse
import asyncio
import base64
import contextlib
import os
from datetime import datetime
from pathlib import Path
from typing import Awaitable, Callable

from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.responses import Response

from .serial_base import BaseSerialManager
from .udp_server import BaseUDPHandler
from .ws_manager import WSConnectionManager

_COMMON_STATIC = Path(__file__).parent / "static"
_ALLOWED_SUFFIXES = frozenset({".csv", ".png"})


def _resolve_safe(base: Path, relative: str) -> Path | None:
    """Resolve `relative` under `base`; return None if the result escapes `base`."""
    if not relative:
        return base
    try:
        resolved = (base / relative).resolve()
        resolved.relative_to(base.resolve())
        return resolved
    except (ValueError, OSError):
        return None


# ---------------------------------------------------------------------------
# CLI helper
# ---------------------------------------------------------------------------

def parse_cli(
    description: str = "OSIP Instrument Web GUI",
    default_port: int = 8000,
    default_location: str = "",
    include_udp: bool = False,
) -> argparse.Namespace:
    """
    Parse common CLI arguments.

    Recognised flags
    ----------------
    -port NUM         HTTP / WebSocket listen port (default: default_port)
    -location STRING  Serial port for auto-connect on startup, e.g. COM3
    -udp NUM          UDP listen port (only added when include_udp=True)

    Returns an argparse.Namespace with attributes:
        .port     (int)
        .location (str)
        .udp      (int | None)  — only present when include_udp=True
    """
    parser = argparse.ArgumentParser(description=description)
    parser.add_argument("-port", type=int, default=default_port,
                        help=f"HTTP server port (default {default_port})")
    parser.add_argument("-location", type=str, default=default_location,
                        help="Serial port for auto-connect (e.g. COM3)")
    if include_udp:
        parser.add_argument("-udp", type=int, default=None,
                            help="UDP control port (default: same as -port)")
    args = parser.parse_args()
    if include_udp and args.udp is None:
        args.udp = args.port
    return args


# ---------------------------------------------------------------------------
# App factory
# ---------------------------------------------------------------------------

def create_instrument_app(
    manager: BaseSerialManager,
    static_dir: str | os.PathLike,
    title: str = "OSIP Instrument",
    *,
    udp_handler: Callable[[], BaseUDPHandler] | None = None,
    udp_port: int | None = None,
    broadcast_interval: float = 0.05,
    auto_location: str = "",
    auto_connect_kwargs: dict | None = None,
    ws_handlers: dict[str, Callable] | None = None,
    logs_dir: str | os.PathLike | None = None,
    screenshot_prefix: str = "Screenshot",
    extra_startup: Callable[[], Awaitable] | None = None,
    extra_shutdown: Callable[[], Awaitable] | None = None,
) -> FastAPI:
    """
    Build and return a configured FastAPI application.

    Parameters
    ----------
    manager:
        Your BaseSerialManager subclass instance.
    static_dir:
        Path to the instrument's static/ directory (must contain index.html).
    title:
        FastAPI app title (shown in /docs).
    udp_handler:
        Zero-argument factory that returns a BaseUDPHandler instance,
        e.g. ``lambda: MyUDPHandler(meter)``.
        If None, no UDP server is started.
    udp_port:
        UDP listen port. Required when udp_handler is provided.
    broadcast_interval:
        Seconds between state broadcast ticks (0.05 = 50 ms, 0.1 = 100 ms).
    auto_location:
        Serial port string to connect automatically on startup, or "".
        Supports the "COM3: Description" format from list_ports().
    auto_connect_kwargs:
        Extra keyword arguments forwarded to manager.connect() during auto-connect.
    ws_handlers:
        Dict mapping WebSocket message type strings to async handler coroutines.
        Signature: ``async def handler(ws: WebSocket, msg: dict,
                                       loop: asyncio.AbstractEventLoop) -> None``
        Built-in types (get_ports, select_port, connect, disconnect) are handled
        before consulting this dict.
    logs_dir:
        Directory containing CSV log files.  When provided, the /logs endpoints
        are registered and the file browser is functional. Also enables
        POST /logs/screenshot (server-assigned filename, see screenshot_prefix).
    screenshot_prefix:
        Filename prefix used by POST /logs/screenshot, e.g. "Screenshot" produces
        "Screenshot_20260624_061536.png". Only relevant when logs_dir is set.
    extra_startup:
        Async coroutine called at the end of the lifespan startup phase.
    extra_shutdown:
        Async coroutine called at the start of the lifespan shutdown phase.

    Routes registered
    -----------------
    GET  /                    → static_dir/index.html
    GET  /static/*            → static_dir/
    GET  /common_static/*     → osip_common/static/
    WS   /ws                  → WebSocket endpoint
    GET  /logs                → JSON list of CSV files
    GET  /logs/{filename}     → Binary CSV download  (only if logs_dir set)
    DELETE /logs/{filename}   → Delete CSV file       (only if logs_dir set)
    POST /logs/screenshot     → Save a PNG screenshot (only if logs_dir set)
    """
    static_dir = Path(static_dir)
    _logs_dir = Path(logs_dir) if logs_dir else None
    _ws_handlers: dict[str, Callable] = ws_handlers or {}
    _auto_kwargs = auto_connect_kwargs or {}

    ws_manager = WSConnectionManager()
    _last_port_list: list[str] = []

    # -----------------------------------------------------------------------
    # Background tasks
    # -----------------------------------------------------------------------

    async def _state_broadcast_loop() -> None:
        while True:
            await asyncio.sleep(broadcast_interval)
            try:
                state = manager.get_state()
                state.setdefault("type", "state")
                if udp_port:
                    state["udp_port"] = udp_port
                await ws_manager.broadcast(state)
            except Exception:
                pass

    async def _port_poll_loop() -> None:
        nonlocal _last_port_list
        while True:
            await asyncio.sleep(2.0)
            try:
                ports = manager.list_ports()
                if ports != _last_port_list:
                    _last_port_list = ports
                    await ws_manager.broadcast({"type": "ports", "port_list": ports})
            except Exception:
                pass

    # -----------------------------------------------------------------------
    # Lifespan
    # -----------------------------------------------------------------------

    @contextlib.asynccontextmanager
    async def _lifespan(app: FastAPI):
        loop = asyncio.get_running_loop()

        # Let the manager hold a reference to the event loop if it needs one
        if hasattr(manager, "set_event_loop"):
            manager.set_event_loop(loop)

        t_broadcast = asyncio.create_task(_state_broadcast_loop())
        t_poll = asyncio.create_task(_port_poll_loop())

        udp_transport = None
        if udp_handler is not None and udp_port is not None:
            try:
                udp_transport, _ = await loop.create_datagram_endpoint(
                    udp_handler,
                    local_addr=("0.0.0.0", udp_port),
                )
                print(f"[UDP] Listening on port {udp_port}")
            except Exception as exc:
                print(f"[UDP] Failed to bind port {udp_port}: {exc}")

        if auto_location:
            port_str = auto_location.split(":")[0].strip()
            try:
                await loop.run_in_executor(None, lambda: manager.connect(port_str, **_auto_kwargs))
                print(f"[auto-connect] Connected to {port_str}")
            except Exception as exc:
                print(f"[auto-connect] Failed on {port_str}: {exc}")

        if extra_startup is not None:
            await extra_startup()

        yield

        if extra_shutdown is not None:
            await extra_shutdown()

        t_broadcast.cancel()
        t_poll.cancel()

        if udp_transport is not None:
            udp_transport.close()

        try:
            manager.disconnect()
        except Exception:
            pass

    # -----------------------------------------------------------------------
    # App
    # -----------------------------------------------------------------------

    app = FastAPI(title=title, lifespan=_lifespan)

    # Static files
    app.mount("/static", StaticFiles(directory=str(static_dir)), name="instrument_static")
    app.mount("/common_static", StaticFiles(directory=str(_COMMON_STATIC)), name="common_static")

    @app.get("/")
    async def index():
        return FileResponse(str(static_dir / "index.html"))

    # -----------------------------------------------------------------------
    # Log / file-manager endpoints
    # GET  /logs?folder=       — always present; returns [] when logs_dir not set
    # GET  /logs/{path}        — download file
    # DELETE /logs/{path}      — delete file or empty folder
    # PATCH  /logs/{path}      — rename file  { new_name: "..." }
    # POST /logs/upload?folder — upload one file (multipart/form-data, field "file")
    # POST /logs/mkdir         — create folder  { folder: "rel/path" }
    # -----------------------------------------------------------------------

    @app.get("/logs")
    async def list_logs(folder: str = ""):
        if _logs_dir is None or not _logs_dir.is_dir():
            return JSONResponse({"files": [], "folders": [], "folder": ""})
        target = _resolve_safe(_logs_dir, folder)
        if target is None or not target.is_dir():
            return JSONResponse({"files": [], "folders": [], "folder": folder})
        files: list[dict] = []
        folders: list[dict] = []
        try:
            for item in sorted(target.iterdir(), key=lambda x: (x.is_file(), x.name.lower())):
                if item.is_dir():
                    folders.append({
                        "name": item.name,
                        "path": item.relative_to(_logs_dir).as_posix(),
                    })
                elif item.is_file() and item.suffix.lower() in _ALLOWED_SUFFIXES:
                    stat = item.stat()
                    files.append({
                        "name": item.name,
                        "path": item.relative_to(_logs_dir).as_posix(),
                        "size": stat.st_size,
                        "modified": datetime.fromtimestamp(stat.st_mtime).strftime("%Y-%m-%d %H:%M:%S"),
                    })
        except OSError:
            pass
        return JSONResponse({"files": files, "folders": folders, "folder": folder})

    if _logs_dir is not None:
        @app.post("/logs/upload")
        async def upload_log(request: Request, folder: str = ""):
            target_dir = _resolve_safe(_logs_dir, folder) if folder else _logs_dir
            if target_dir is None or not target_dir.is_dir():
                return Response(status_code=404, content="Folder not found.")
            try:
                form = await request.form()
            except Exception as exc:
                return Response(status_code=400, content=str(exc))
            upload = form.get("file")
            if upload is None:
                return Response(status_code=400, content="No file field in request.")
            safe_name = Path(upload.filename).name if upload.filename else ""
            if not safe_name or Path(safe_name).suffix.lower() not in _ALLOWED_SUFFIXES:
                return Response(status_code=400, content="Unsupported file type.")
            dest = target_dir / safe_name
            try:
                dest.write_bytes(await upload.read())
            except OSError as exc:
                return Response(status_code=500, content=str(exc))
            stat = dest.stat()
            return JSONResponse({
                "name": safe_name,
                "path": dest.relative_to(_logs_dir).as_posix(),
                "size": stat.st_size,
                "modified": datetime.fromtimestamp(stat.st_mtime).strftime("%Y-%m-%d %H:%M:%S"),
            })

        @app.post("/logs/screenshot")
        async def upload_screenshot(request: Request):
            """
            Save a PNG screenshot with a server-assigned filename.

            Body: {"dataUrl": "data:image/png;base64,..."}

            The filename's timestamp is generated server-side (same
            "%Y%m%d_%H%M%S" format as CSV log filenames), so it stays
            consistent regardless of which device's browser/clock sent the
            request — unlike naming the file client-side with the browser's
            local time, which can disagree with the instrument's own clock
            and with how CSV logs are named.
            """
            try:
                body = await request.json()
            except Exception:
                return Response(status_code=400, content="Invalid JSON.")
            data_url = body.get("dataUrl") or ""
            if not data_url.startswith("data:image/png;base64,"):
                return Response(status_code=400, content="Expected a PNG data URL.")
            try:
                png_bytes = base64.b64decode(data_url.split(",", 1)[1])
            except Exception as exc:
                return Response(status_code=400, content=f"Invalid image data: {exc}")

            ts = datetime.now().strftime("%Y%m%d_%H%M%S")
            safe_name = f"{screenshot_prefix}_{ts}.png"
            dest = _logs_dir / safe_name
            try:
                _logs_dir.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(png_bytes)
            except OSError as exc:
                return Response(status_code=500, content=str(exc))

            stat = dest.stat()
            return JSONResponse({
                "name": safe_name,
                "path": dest.relative_to(_logs_dir).as_posix(),
                "size": stat.st_size,
                "modified": datetime.fromtimestamp(stat.st_mtime).strftime("%Y-%m-%d %H:%M:%S"),
            })

        @app.post("/logs/mkdir")
        async def make_log_dir(request: Request):
            try:
                body = await request.json()
            except Exception:
                return Response(status_code=400, content="Invalid JSON.")
            folder = (body.get("folder") or "").strip()
            if not folder:
                return Response(status_code=400, content="Missing folder name.")
            new_dir = _resolve_safe(_logs_dir, folder)
            if new_dir is None:
                return Response(status_code=400, content="Invalid path.")
            try:
                new_dir.mkdir(parents=True, exist_ok=False)
            except FileExistsError:
                return Response(status_code=409, content="Folder already exists.")
            except OSError as exc:
                return Response(status_code=500, content=str(exc))
            return JSONResponse({"path": new_dir.relative_to(_logs_dir).as_posix()})

        @app.get("/logs/{filepath:path}")
        async def download_log(filepath: str):
            if not filepath:
                return Response(status_code=404)
            path = _resolve_safe(_logs_dir, filepath)
            if path is None or not path.is_file() or path.suffix.lower() not in _ALLOWED_SUFFIXES:
                return Response(status_code=404)
            media = "image/png" if path.suffix.lower() == ".png" else "text/csv"
            return FileResponse(str(path), media_type=media, filename=path.name)

        @app.delete("/logs/{filepath:path}")
        async def delete_log(filepath: str):
            if not filepath:
                return Response(status_code=400)
            path = _resolve_safe(_logs_dir, filepath)
            if path is None:
                return Response(status_code=400)
            if path.is_dir():
                try:
                    path.rmdir()
                except OSError:
                    return Response(status_code=409, content="Folder is not empty.")
                return Response(status_code=204)
            if not path.is_file() or path.suffix.lower() not in _ALLOWED_SUFFIXES:
                return Response(status_code=404)
            # Guard: refuse to delete the file currently being written
            if manager._log_active and manager._log_filename:
                try:
                    if Path(manager._log_filename).resolve() == path.resolve():
                        return Response(status_code=409, content="Cannot delete an active log file.")
                except Exception:
                    pass
            try:
                path.unlink()
            except OSError as exc:
                return Response(status_code=500, content=str(exc))
            return Response(status_code=204)

        @app.patch("/logs/{filepath:path}")
        async def rename_log(filepath: str, request: Request):
            if not filepath:
                return Response(status_code=400)
            path = _resolve_safe(_logs_dir, filepath)
            if path is None or not path.is_file() or path.suffix.lower() not in _ALLOWED_SUFFIXES:
                return Response(status_code=404)
            try:
                body = await request.json()
            except Exception:
                return Response(status_code=400, content="Invalid JSON.")
            new_name = (body.get("new_name") or "").strip()
            if not new_name or "/" in new_name or "\\" in new_name or ".." in new_name:
                return Response(status_code=400, content="Invalid name.")
            if Path(new_name).suffix.lower() not in _ALLOWED_SUFFIXES:
                return Response(status_code=400, content="Unsupported file extension.")
            new_path = path.parent / new_name
            if new_path.exists():
                return Response(status_code=409, content="A file with that name already exists.")
            try:
                path.rename(new_path)
            except OSError as exc:
                return Response(status_code=500, content=str(exc))
            return JSONResponse({
                "name": new_name,
                "path": new_path.relative_to(_logs_dir).as_posix(),
            })

    # -----------------------------------------------------------------------
    # WebSocket endpoint
    # -----------------------------------------------------------------------

    @app.websocket("/ws")
    async def websocket_endpoint(ws: WebSocket):
        await ws_manager.connect(ws)
        loop = asyncio.get_running_loop()

        # Send initial state + port list immediately on connect
        try:
            state = manager.get_state()
            state.setdefault("type", "state")
            await ws_manager.send_json(ws, state)
            ports = manager.list_ports()
            await ws_manager.send_json(ws, {"type": "ports", "port_list": ports})
        except Exception:
            ws_manager.disconnect(ws)
            return

        try:
            while True:
                try:
                    msg = await ws.receive_json()
                except Exception:
                    break

                msg_type = msg.get("type", "")

                # Built-in handlers
                if msg_type == "get_ports":
                    ports = manager.list_ports()
                    await ws_manager.send_json(ws, {"type": "ports", "port_list": ports})
                    continue

                if msg_type in ("select_port", "connect"):
                    raw_port = msg.get("port", "") or ""
                    if not raw_port and msg_type == "connect":
                        # Use the port already in state
                        raw_port = (manager.get_state().get("port") or "")
                    port_str = raw_port.split(":")[0].strip()
                    if not port_str:
                        await ws_manager.send_json(ws, {
                            "type": "error", "message": "No port specified."
                        })
                        continue
                    try:
                        await loop.run_in_executor(
                            None, lambda p=port_str: manager.connect(p, **_auto_kwargs)
                        )
                        await ws_manager.send_json(ws, {
                            "type": "info", "message": f"Connected to {port_str}"
                        })
                    except Exception as exc:
                        await ws_manager.send_json(ws, {
                            "type": "error", "message": f"Connection failed: {exc}"
                        })
                    continue

                if msg_type == "disconnect":
                    await loop.run_in_executor(None, manager.disconnect)
                    await ws_manager.send_json(ws, {
                        "type": "info", "message": "Disconnected."
                    })
                    continue

                # Instrument-specific handlers
                handler = _ws_handlers.get(msg_type)
                if handler is not None:
                    try:
                        await handler(ws, msg, loop)
                    except Exception as exc:
                        await ws_manager.send_json(ws, {
                            "type": "error",
                            "message": f"Handler error ({msg_type}): {exc}",
                        })

        except WebSocketDisconnect:
            pass
        finally:
            ws_manager.disconnect(ws)

    return app


# ---------------------------------------------------------------------------
# Server launcher
# ---------------------------------------------------------------------------

def run_server(
    app: FastAPI,
    host: str = "0.0.0.0",
    port: int = 8000,
    log_level: str = "warning",
    **uvicorn_kwargs,
) -> None:
    """Launch uvicorn with the given FastAPI app."""
    import uvicorn
    uvicorn.run(app, host=host, port=port, log_level=log_level, **uvicorn_kwargs)
