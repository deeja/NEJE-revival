# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

NEJE Revival is a local controller for discontinued NEJE DK-8-KZ laser engravers: a Python service that talks to the machine over USB serial, plus a browser UI it serves on localhost. It drives real laser hardware, so a wrong command or lost state can ruin a workpiece or cause injury.

## Commands

Python 3.10+; the only runtime dependency is `pyserial`. There is no frontend build step, package.json, or linter.

```sh
python -m pip install -r requirements.txt
python -m neje_control.server                  # serves http://127.0.0.1:8765/ and opens a browser
python -m neje_control.server --no-browser --port 9000

python -m unittest discover -s tests -v        # all Python tests; no hardware needed
python -m unittest tests.test_service.ServiceTests.test_click_to_move_is_blocked_while_running
node tests/test_image_processing.js            # browser image-processing tests
```

## Architecture

Requests flow through four Python layers, each testable without the one below:

- `server.py`: stdlib `http.server` serving `web/` and a small JSON API (`/api/status`, `connect`, `disconnect`, `action`, `prepare`, `jobs`). It maps domain exceptions to HTTP 400 and rejects cross-origin POSTs.
- `service.py`: `ControllerService` owns the connection, the `_state` dict and the upload worker thread. Safety gates (laser acknowledgement, blocking commands during uploads, idle checks) are enforced here, not just in the UI.
- `protocols.py`: one class per firmware protocol, created by `create_protocol`. Each turns named actions and burn jobs into packets.
- `transport.py`: the pyserial wrapper. Tests replace it with a fake that records writes.

`bitmap.py` holds `MonoBitmap`, the common job format (MSB-first, top to bottom, **1 = burn**, padding bits zero), and the per-firmware encoders. Inversion, serpentine rows and framebuffer placement belong in those encoders.

### Protocols and capabilities

`PROTOCOL_INFO` holds capability flags (`jog`, `point`, `placement`, `prepare`, `engrave`, ...) that the UI uses to enable controls. `protocolProfiles` in `web/app.js` duplicates them for use before connecting, so change both.

`dk8-official` identifies the board from its handshake, and its `info` changes to match:

- **"direct" modes (1-4)** use four-byte commands. Only mode 4 can upload and engrave; the others are deliberately locked because their upload is unverified.
- **"geometry" modes (5-8)** use seven-byte base-100 position/size frames.

Mode 4 keeps its framebuffer on the device. `prepare` uploads it, and `start_job` skips the upload if the bitmap and position match `_prepared_signature`.

### Machine state is inferred

The controller does not report when a job finishes. `device_running` and `paused` only track commands this app has sent, and both are reset on reconnect. A paused job can be resumed, so only Stop makes the machine idle for absolute positioning (`point`).

### Frontend

`web/app.js` is a plain script built on module-level state. It polls `/api/status` every 800 ms, and `renderStatus` then `updateButtons` derive control availability from the result. `editorMode` (`move`, `crop`, `point`) decides what the canvas shows. It can change during an `await` (for example on disconnect), so recheck it before redrawing.

`rebuildPreview` renders the artwork to a packed 1-bit bitmap in the browser; the server never sees the original image. The pure image algorithms live in `web/image_processing.js`, which works both as the `NEJEImage` browser global and as a CommonJS module for the Node test.

Script URLs in `web/index.html` carry a `?v=` cache-busting suffix. Bump it when changing the JavaScript.

## Enclosure

`enclosure/` contains parametric ForgeCAD sources (`*.forge.js`) together with committed STL/3MF exports and previews. Export commands are in `enclosure/README.md`.

- The exports do not update themselves; regenerate them after changing geometry.
- `snap_fit_coupon.forge.js` duplicates the clip geometry of `neje_dk8kz_enclosure.forge.js` so users can test the fit before printing. Keep the parameters, defaults and steps in sync.
- The default opening sizes are estimates from photos, not measurements.
