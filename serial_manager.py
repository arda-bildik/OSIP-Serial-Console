"""
SerialManager for the OSIP Generic Serial Terminal / CSV Logger.

Unlike the instrument-specific GUIs in this repo, this tool makes no
assumptions about the wire protocol. It is a plain serial terminal: every
raw line received is forwarded to the browser for display. On top of
that, the user can define a named "profile" describing how to carve
columns out of each line (regex capture groups, or delimiter + field
index), and the manager will parse every incoming line against the
currently active profile and optionally write the parsed columns to a
CSV log file.
"""
import json
import os
import re
import time

from osip_common import BaseSerialManager

_HERE = os.path.dirname(os.path.abspath(__file__))
_PROFILES_PATH = os.path.join(_HERE, "profiles.json")

_MAX_PENDING_LINES = 2000  # safety cap per broadcast tick if the UI falls behind


def _load_profiles() -> list[dict]:
    if not os.path.exists(_PROFILES_PATH):
        return []
    try:
        with open(_PROFILES_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
            return data if isinstance(data, list) else []
    except (json.JSONDecodeError, OSError):
        return []


def _save_profiles(profiles: list[dict]) -> None:
    tmp = _PROFILES_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(profiles, f, indent=2)
    os.replace(tmp, _PROFILES_PATH)


def _apply_value_fields(groups: tuple, value_fields: list[dict]) -> dict | None:
    """
    Build the {column: value} result for "Pattern" mode using the
    per-field metadata produced by the frontend's pattern builder.

    Each field carries:
      group_index        — index into m.groups() holding the captured number/text
      unit_group_index    — (optional) index holding the matched unit symbol
      unit_scale          — (optional) {"target": "<symbol>", "table": {symbol: factor}}
                             converts the raw number from whichever unit matched to
                             the target unit, using the *ratio* of their factors —
                             so the factors only need to be consistent with each
                             other, not anchored to any particular base unit.
      add_unit_column     — (optional) also emit "<column> Unit" with the raw
                             matched unit text
    """
    result: dict[str, str] = {}
    for field in value_fields:
        gi = field.get("group_index")
        if gi is None or gi >= len(groups) or groups[gi] is None:
            return None
        raw = groups[gi]
        col = field.get("column")
        if not col:
            continue

        unit_text = None
        ui = field.get("unit_group_index")
        if ui is not None and ui < len(groups):
            unit_text = groups[ui]

        value = raw
        scale_cfg = field.get("unit_scale")
        if scale_cfg:
            table = scale_cfg.get("table") or {}
            target = scale_cfg.get("target")
            factor = 1.0
            if unit_text is not None and target is not None:
                from_scale = table.get(unit_text)
                to_scale = table.get(target)
                if from_scale is not None and to_scale:
                    factor = from_scale / to_scale
            try:
                value = f"{float(raw) * factor:g}"
            except (TypeError, ValueError):
                value = raw

        result[col] = value
        if field.get("add_unit_column") and unit_text is not None:
            result[f"{col} Unit"] = unit_text

    return result or None


def parse_line(line: str, profile: dict) -> dict | None:
    """
    Apply a profile to one raw line. Returns an ordered dict of
    {column_name: string_value}, or None if the line doesn't match.
    """
    mode = profile.get("mode")
    columns = profile.get("columns") or []

    if mode == "regex":
        pattern = profile.get("regex") or ""
        if not pattern:
            return None
        try:
            m = re.search(pattern, line)
        except re.error:
            return None
        if not m or not m.groups():
            return None
        groups = m.groups()

        value_fields = profile.get("value_fields")
        if value_fields:
            return _apply_value_fields(groups, value_fields)

        # Legacy fallback: profiles saved before unit scaling existed map
        # capture groups straight onto columns by position.
        n = min(len(groups), len(columns))
        if n == 0:
            return None
        return {columns[i]: groups[i] for i in range(n)}

    if mode == "delimiter":
        delim = profile.get("delimiter", ",")
        if delim == "\\t":
            delim = "\t"
        parts = line.split(delim) if delim else line.split()
        fields = profile.get("fields") or []
        if not fields:
            return None
        result = {}
        for f in fields:
            idx = f.get("index")
            name = f.get("name")
            if idx is None or not name:
                continue
            if idx < 0 or idx >= len(parts):
                return None  # line doesn't have enough fields — treat as no match
            result[name] = parts[idx].strip()
        return result or None

    return None


class SerialManager(BaseSerialManager):

    def __init__(self) -> None:
        super().__init__()
        # All mutable fields below must be read/written under self._lock.
        self._baud: int = 115200
        self._pending_lines: list[list] = []  # [[ts, raw_line], ...] since last broadcast
        self._line_count: int = 0

        self._active_profile: dict | None = None
        self._last_parsed: dict | None = None
        self._last_parsed_ts: float | None = None
        self._parse_ok_count: int = 0
        self._parse_fail_count: int = 0

    # ------------------------------------------------------------------
    # Connection
    # ------------------------------------------------------------------

    def set_baud(self, baud: int) -> int:
        baud = int(baud)
        with self._lock:
            self._baud = baud
        return baud

    def connect(self, port: str, baud: int | None = None) -> None:
        with self._lock:
            use_baud = baud if baud is not None else self._baud
        super().connect(port, use_baud)  # start_reader=True by default

    def disconnect(self) -> None:
        super().disconnect()
        with self._lock:
            self._pending_lines.clear()

    def write_raw(self, data: str) -> None:
        """
        Write exactly `data` with no terminator appended — unlike the base
        class's write(), which always appends self._write_newline. The
        terminal UI lets the user pick their own line ending (\\n, \\r\\n,
        or none) and sends it already baked into `data`.
        """
        with self._lock:
            if self._ser is None or not self._ser.is_open:
                return
            try:
                self._ser.write(data.encode("utf-8"))
            except Exception:
                pass

    # ------------------------------------------------------------------
    # Profile management (file IO; infrequent, kept simple/synchronous)
    # ------------------------------------------------------------------

    @staticmethod
    def list_profiles() -> list[dict]:
        return _load_profiles()

    def save_profile(self, profile: dict) -> dict:
        profiles = _load_profiles()
        profiles = [p for p in profiles if p.get("name") != profile.get("name")]
        profiles.append(profile)
        _save_profiles(profiles)
        # If this profile is currently active, refresh the in-memory copy
        with self._lock:
            if self._active_profile and self._active_profile.get("name") == profile.get("name"):
                self._active_profile = profile
        return profile

    def delete_profile(self, name: str) -> bool:
        profiles = _load_profiles()
        remaining = [p for p in profiles if p.get("name") != name]
        if len(remaining) == len(profiles):
            return False
        _save_profiles(remaining)
        with self._lock:
            if self._active_profile and self._active_profile.get("name") == name:
                self._active_profile = None
                self._last_parsed = None
                self._last_parsed_ts = None
        return True

    def set_active_profile(self, name: str | None) -> dict | None:
        with self._lock:
            if not name:
                self._active_profile = None
                self._last_parsed = None
                self._last_parsed_ts = None
                self._parse_ok_count = 0
                self._parse_fail_count = 0
                return None
            profiles = _load_profiles()
            match = next((p for p in profiles if p.get("name") == name), None)
            self._active_profile = match
            self._last_parsed = None
            self._last_parsed_ts = None
            self._parse_ok_count = 0
            self._parse_fail_count = 0
            return match

    # ------------------------------------------------------------------
    # Line parser (called from reader thread for each received line)
    # ------------------------------------------------------------------

    def _process_line(self, line: str) -> None:
        now = time.time()
        with self._lock:
            self._pending_lines.append([now, line])
            if len(self._pending_lines) > _MAX_PENDING_LINES:
                self._pending_lines = self._pending_lines[-_MAX_PENDING_LINES:]
            self._line_count += 1

            profile = self._active_profile
            if profile is not None:
                parsed = parse_line(line, profile)
                if parsed is not None:
                    self._last_parsed = parsed
                    self._last_parsed_ts = now
                    self._parse_ok_count += 1
                    if self._log_active:
                        row = [time.strftime("%Y-%m-%d %H:%M:%S")] + [
                            parsed.get(c, "") for c in (profile.get("columns") or [])
                        ]
                        self._write_log_row(row)
                else:
                    self._parse_fail_count += 1

    # ------------------------------------------------------------------
    # State snapshot (called from the asyncio broadcast loop)
    # ------------------------------------------------------------------

    def get_state(self) -> dict:
        state = self.get_common_state()  # {"connected": bool, "port": str|None}
        with self._lock:
            lines, self._pending_lines = self._pending_lines, []
            state["lines"] = lines
            state["line_count"] = self._line_count
            state["baud"] = self._baud
            state["active_profile"] = self._active_profile.get("name") if self._active_profile else None
            state["last_parsed"] = self._last_parsed
            state["last_parsed_ts"] = self._last_parsed_ts
            state["parse_ok_count"] = self._parse_ok_count
            state["parse_fail_count"] = self._parse_fail_count
            state["log_active"] = self._log_active
            state["log_filename"] = self._log_filename
        return state
