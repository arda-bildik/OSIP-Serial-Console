import csv
import threading
from abc import ABC, abstractmethod
from pathlib import Path
from typing import IO

import serial
import serial.tools.list_ports


class BaseSerialManager(ABC):
    """
    Abstract base class for instrument serial managers.

    Subclasses must implement:
      - _process_line(line): parse one decoded line from the reader thread and
        update internal state.
      - get_state() -> dict: return a complete state snapshot for WebSocket
        broadcast; must acquire self._lock.

    Usage modes
    -----------
    Mode 1 — spontaneous lines (PSU-style):
        super().connect(port, baud)            # starts reader thread automatically
        _process_line() called per received line

    Mode 2 — request/response (HP3457A-style):
        super().connect(port, baud, start_reader=False)
        Subclass manages its own sampling thread; _process_line() is a no-op stub.

    Newline suffix
    --------------
    Override _write_newline at the class level to change the suffix appended by
    write():
        class MyManager(BaseSerialManager):
            _write_newline = " \\n"   # PSU protocol needs space before newline
    """

    _write_newline: str = "\n"

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._ser: serial.Serial | None = None
        self._port: str | None = None
        self._stop_event = threading.Event()
        self._reader_thread: threading.Thread | None = None

        self._log_active: bool = False
        self._log_filename: str = ""
        self._log_file: IO | None = None
        self._log_writer: csv.writer | None = None

    # ------------------------------------------------------------------
    # Port listing
    # ------------------------------------------------------------------

    def list_ports(self) -> list[str]:
        """Return sorted list of 'DEVICE: description (serial)' strings."""
        ports = serial.tools.list_ports.comports()
        entries = []
        for p in sorted(ports, key=lambda x: x.device):
            desc = p.description or "Unknown"
            sn = f" [{p.serial_number}]" if p.serial_number else ""
            entries.append(f"{p.device}: {desc}{sn}")
        return entries

    # ------------------------------------------------------------------
    # Connection lifecycle
    # ------------------------------------------------------------------

    def connect(self, port: str, baud: int = 115200, *, start_reader: bool = True) -> None:
        """
        Open the serial port and optionally start the reader thread.

        Calls disconnect() first so reconnection is always clean.
        Raises serial.SerialException if the port cannot be opened.

        Parameters
        ----------
        port:
            Device string, e.g. "COM3" or "/dev/ttyUSB0".
            If the caller passes a "COM3: Description" string (from list_ports),
            only the part before ":" is used.
        baud:
            Baud rate.
        start_reader:
            True (default) — spawn the readline daemon thread after opening.
            False — the subclass manages its own read loop (HP3457A-style).
        """
        port = port.split(":")[0].strip()
        self.disconnect()

        self._stop_event.clear()
        # timeout=0.1: if the OS buffer is empty, read() waits up to 100 ms for
        # the first byte before returning. This keeps CPU usage low when the
        # device is quiet while still reacting within one poll interval.
        ser = serial.Serial(port, baudrate=baud, timeout=0.1)

        # Enlarge the OS-side receive buffer so bursts at high sample rates
        # (e.g. 1 ksps × 100 chars = 100 KB/s) do not overflow between reader
        # iterations. Windows-only API; silently skipped on other platforms.
        try:
            ser.set_buffer_size(rx_size=65536)
        except (AttributeError, serial.SerialException, OSError):
            pass

        with self._lock:
            self._ser = ser
            self._port = port

        if start_reader:
            self._start_reader()

    def disconnect(self) -> None:
        """Signal the reader thread to stop, join it, and close the port."""
        self._stop_event.set()

        if self._reader_thread is not None:
            self._reader_thread.join(timeout=3.0)
            self._reader_thread = None

        with self._lock:
            if self._ser is not None:
                try:
                    self._ser.close()
                except Exception:
                    pass
                self._ser = None
            self._port = None

    def write(self, data: str) -> None:
        """Send a command string over the serial port. Thread-safe. No-op if not connected."""
        with self._lock:
            if self._ser is None or not self._ser.is_open:
                return
            try:
                self._ser.write((data + self._write_newline).encode("utf-8"))
            except serial.SerialException:
                pass

    def is_connected(self) -> bool:
        with self._lock:
            return self._ser is not None and self._ser.is_open

    def get_common_state(self) -> dict:
        """
        Return the common subset of state: connected flag and current port.

        Subclasses should call this and merge with instrument-specific fields:
            def get_state(self):
                state = self.get_common_state()
                with self._lock:
                    state.update({"mode": self._mode, ...})
                return state
        """
        with self._lock:
            return {
                "connected": self._ser is not None and self._ser.is_open,
                "port": self._port,
            }

    # ------------------------------------------------------------------
    # Abstract interface
    # ------------------------------------------------------------------

    @abstractmethod
    def _process_line(self, line: str) -> None:
        """
        Called from the reader thread for each decoded, stripped line.
        Must be thread-safe — acquire self._lock before modifying shared state.
        """

    @abstractmethod
    def get_state(self) -> dict:
        """
        Return a complete state dict for WebSocket broadcast.
        Must be thread-safe (acquire self._lock when reading shared state).
        Include at minimum the fields returned by get_common_state().
        """

    # ------------------------------------------------------------------
    # Internal reader thread
    # ------------------------------------------------------------------

    def _start_reader(self) -> None:
        self._reader_thread = threading.Thread(
            target=self._reader_loop, daemon=True, name="osip-serial-reader"
        )
        self._reader_thread.start()

    def _reader_loop(self) -> None:
        # Capture the serial reference once.  If disconnect() closes the port
        # while we are blocked in read(), a SerialException is raised and caught
        # below — no per-iteration lock acquisition needed.
        with self._lock:
            ser = self._ser
        if ser is None:
            return

        buf = bytearray()

        while not self._stop_event.is_set():
            try:
                # Read everything currently sitting in the OS receive buffer in
                # a single call.  If the buffer is empty, fall back to a single
                # blocking read(1) which waits up to timeout (0.1 s) for the
                # first byte.  This avoids pyserial's read_until() which calls
                # read(1) in a Python loop — one syscall per byte — and would
                # cap throughput well below 1 ksps for 100-char packets.
                waiting = ser.in_waiting
                chunk = ser.read(waiting if waiting > 0 else 1)
            except serial.SerialException:
                with self._lock:
                    try:
                        if self._ser:
                            self._ser.close()
                    except Exception:
                        pass
                    self._ser = None
                    self._port = None
                break

            if not chunk:
                continue

            buf.extend(chunk)

            # Drain all complete \n-terminated lines from the accumulation buffer.
            while b'\n' in buf:
                idx = buf.index(b'\n')
                raw_line = buf[:idx]
                buf = buf[idx + 1:]
                line = raw_line.decode("utf-8", errors="replace").rstrip("\r")
                if line:
                    try:
                        self._process_line(line)
                    except Exception:
                        pass

    # ------------------------------------------------------------------
    # CSV logging
    # ------------------------------------------------------------------

    def start_logging(self, filepath: str, columns: list[str]) -> tuple[bool, str]:
        """
        Open a CSV file for logging and write the header row.

        Returns (True, filepath) on success or (False, error_message) on failure.
        """
        if self._log_active:
            self.stop_logging()

        try:
            Path(filepath).parent.mkdir(parents=True, exist_ok=True)
            f = open(filepath, "w", newline="", encoding="utf-8")
            writer = csv.writer(f)
            writer.writerow(columns)
            f.flush()

            self._log_file = f
            self._log_writer = writer
            self._log_filename = str(Path(filepath).name)
            self._log_active = True
            return True, filepath
        except OSError as exc:
            return False, str(exc)

    def stop_logging(self) -> None:
        self._log_active = False
        if self._log_file is not None:
            try:
                self._log_file.flush()
                self._log_file.close()
            except Exception:
                pass
            self._log_file = None
            self._log_writer = None
        self._log_filename = ""

    def _write_log_row(self, values: list) -> None:
        """Append one row to the active CSV log and flush. No-op if not logging."""
        if not self._log_active or self._log_writer is None:
            return
        try:
            self._log_writer.writerow(values)
            self._log_file.flush()
        except Exception:
            pass
