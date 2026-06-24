# Serial Terminal / CSV Logger (Web)

This tool was originally written as one of the instrument GUIs for the
[OSIP Project (Open Source Instrumentation Platform Project)](https://lab.ardabildik.com/osip-project/). In OSIP, the controller system automatically launches the appropriate instrument software
based on the hardware-to-software assignment made by the user configuration — for a
serial-connected device, one option is this serial monitor/logger/plotter. The OSIP
Project as a whole is still under active development, so its project files
and resources are not published yet. That said, this tool works completely
standalone and does not require any other part of OSIP to run.

A self-hosted, browser-based serial monitor, logger, and live plotter. It runs
as a small Python web server on the machine physically connected to your
serial device (USB-to-serial, FTDI, Arduino, lab instrument, etc.) and exposes
a full serial terminal UI to any browser on the same LAN — no client install
required.

It is intentionally protocol-agnostic: it doesn't assume anything about what
your device sends. You define reusable "profiles" that tell it how to carve
columns out of incoming lines (via regex capture groups or delimiter/field
index), and it uses that profile to populate a live data table, an
auto-updating chart, and a CSV log file, all at once.

## Features

- **Live serial terminal** — view raw incoming lines, send raw commands back,
  pick baud rate and line ending from the UI.
- **Profile-based line parsing** — define named profiles using either:
  - **Pattern builder / regex** — capture numeric or text fields out of each
    line, with optional unit detection and automatic unit conversion
    (e.g. mV → V).
  - **Delimiter mode** — split each line on a delimiter and map column names
    to field indexes.
- **CSV logging** — start/stop logging to a timestamped CSV file using the
  active profile's columns; customizable filename template.
- **Live plotting** — chart any parsed numeric column over a configurable
  time window.
- **Log file browser** — list, download, and manage previously recorded logs
  from the same web UI.
- **Screenshot capture** — save a PNG snapshot of the current page to the
  server's log directory.
- **LAN accessible** — the server binds to all interfaces so any device on
  the same network can open the dashboard in a browser; no app to install on
  the client side.

## Requirements

- Python 3.9+
- A serial-capable device connected to the host machine
- See [requirements.txt](requirements.txt) for Python package dependencies
  (FastAPI, Uvicorn, PySerial, python-multipart)

## Installation & Usage

### Windows

```
start.bat [-port PORT] [-location COMx]
```

### Linux / macOS

```
./start.sh [-port PORT] [-location /dev/ttyUSBx]
```

Both launcher scripts create/reuse a virtual environment, install
dependencies from `requirements.txt`, and start the server.

### Manual / any platform

```
pip install -r requirements.txt
python run.py [-port PORT] [-location /dev/ttyUSBx | COMx]
```

Both `-port` and `-location` are entirely optional:

- `-port` defaults to **8000** if not specified.
- `-location` is only a convenience that pre-selects and auto-connects to a
  serial port at startup (e.g. `COM3` on Windows, `/dev/ttyUSB0` on Linux).
  For standalone use you can simply omit it — the web UI lists every serial
  port the host machine can see, with a manual refresh and connect/disconnect
  control, so you can pick the port (and reconnect to a different one) at any
  time after the server has started.

Then open `http://<host-ip>:<port>` from any browser on the same network —
`<host-ip>` is the LAN IP of the machine running the server, and on the same
machine you can also use `http://localhost:<port>`.

## Defining a profile (serial → CSV parsing)

A "profile" tells the server how to turn each raw incoming serial line into a
row of named columns. Profiles are created and edited entirely from the web
UI (Profiles tab) and persisted to [profiles.json](profiles.json); no manual
JSON editing is required, though the file is plain JSON if you want to
inspect, back up, or hand-edit it.

There are two ways to define one:

- **Pattern builder (regex mode)** — build the pattern visually out of
  alternating "text" and "number" segments that mirror the literal text and
  numeric values in a line from your device (e.g. `CH A `, then a decimal
  number, then ` - CH B `, then another decimal number). Each number segment
  becomes a named column. Optionally, a number segment can declare a set of
  units (e.g. `mV`, `V`); if the device sometimes reports one unit and
  sometimes another, the parser detects which unit matched and converts the
  value to your chosen target unit automatically, with the option to also log
  the raw matched unit in its own column. Under the hood this generates a
  regular expression with one capture group per number segment, which you can
  see and tweak directly in the generated-pattern preview. A "Test" action
  lets you paste a sample line and see exactly which columns would be
  extracted before saving.
- **Delimiter mode** — for line-oriented formats like plain CSV/TSV. Pick a
  delimiter (comma, tab, or a custom character) and map field index → column
  name (e.g. index `0` → `Voltage`, index `2` → `Temperature`). Lines with
  fewer fields than the highest mapped index are skipped.

Every profile also has:

- A **name** (used to select it from the dropdown, and as the default part of
  the log filename).
- A **log filename template**, default `{name}_{timestamp}.csv`, where
  `{name}` and `{timestamp}` are substituted at the moment logging starts.

Once a profile is selected as "active" in the UI, every incoming line is
parsed against it: lines that match populate the live parsed-value preview
and the chart; lines that don't match are simply skipped (and counted, so you
can see a match/fail count if your pattern needs adjusting).

See the bundled example profiles in `profiles.json` for both modes, including
an example with automatic unit scaling (mV/V).

## Logging and the log file browser

With an active profile selected, the **Log** control in the UI starts/stops
writing every successfully parsed line to a CSV file under `logs/`, with a
`Timestamp` column followed by the profile's columns. You can override the
generated filename per recording session before starting it.

The **Logs** tab is a small file browser served directly by the backend
(no separate file server needed):

- Lists CSV logs (and subfolders, if you create any) with download links.
- Upload, rename, or delete log files from the browser.
- Create folders to organize older logs.
- Screenshot captures (PNG snapshots of the current dashboard) are saved into
  the same directory and show up in the same browser.

All of this lives under `logs/`, which is created automatically and is
excluded from version control by `.gitignore` (only an empty `.gitkeep`
placeholder is tracked).

## Project structure

```
main.py              FastAPI route/WebSocket wiring specific to this tool
serial_manager.py     Serial line parsing (regex/delimiter) and CSV logging logic
run.py                Entry point: resolves the shared osip_common library and launches main.py
static/               Browser frontend (HTML/CSS/JS), incl. Chart.js
libs/osip_common/     Shared base library (serial connection management, WebSocket
                       broadcast loop, FastAPI app factory, log file endpoints)
profiles.json         User-defined line-parsing profiles
logs/                 CSV logs and screenshots are written here at runtime
```

## Security notes

This server has **no authentication** and binds to all network interfaces by
default so that other devices on the LAN can reach it. Treat it the same way
you'd treat any other unauthenticated LAN service:

- Only run it on networks you trust (e.g. a home/lab LAN, not a shared or
  public network).
- Do not expose the port to the public internet (no port forwarding,
  no reverse proxy without adding your own authentication).
- Anyone who can reach the port can read serial traffic, send arbitrary
  commands to the connected device, and read/write log files.

## Disclaimer

This software was written almost entirely with the assistance of
[Claude Code](https://claude.com/claude-code) (Anthropic). It has not
undergone a formal, independent security audit. It is provided **as-is**,
without warranty of any kind (see [LICENSE](LICENSE)). The author(s) are not
responsible for any damage, data loss, security issues, or other problems
arising from the use of this software. Use at your own risk, and review the
code yourself before relying on it in any sensitive or production
environment.

## License

MIT — see [LICENSE](LICENSE) for the full text.

## Changelog

See [CHANGELOG.md](CHANGELOG.md).
