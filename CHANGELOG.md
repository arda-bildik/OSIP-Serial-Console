# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/).

## [1.0.0] - 2026-06-24

### Added

- Initial public release.
- Web-based serial terminal: live raw line display, raw command sending,
  configurable baud rate and line ending.
- Profile-based line parsing with two modes: regex pattern builder (with
  optional unit detection/scaling) and delimiter + field index.
- Profile management REST API (`GET/POST /profiles`, `DELETE
  /profiles/{name}`) and persistence to `profiles.json`.
- CSV logging with configurable filename template, start/stop control from
  the UI.
- Live plotting of parsed numeric columns via Chart.js.
- Log file browser (list/download) and PNG screenshot capture.
- Windows (`start.bat`) and Linux/macOS (`start.sh`) launcher scripts with
  automatic virtual environment and dependency setup.
