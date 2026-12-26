# Hermes Audio Visualizer

A macOS system playback meter for the Hermes Desktop conversation rail.

- `desktop/plugin.js` registers the chat overlay and settings switch.
- `dashboard/plugin_api.py` owns the local Desktop socket and the helper process.
- `dashboard/Spectrum.swift` reads a private Core Audio tap and calculates 24 levels.
- `plugin.yaml` and `__init__.py` declare the Hermes package.
- `tests/` contains the backend and browser checks.

See [README.md](README.md) for installation, permissions and test commands. Local builds and test fixtures stay in `work/`. Local release candidates and catalog drafts live in `outputs/`. The tracked source at the reviewed commit is the catalog distribution.
