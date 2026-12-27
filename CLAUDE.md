# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

NEJE Revival is a static web app that controls discontinued NEJE DK-8-KZ laser engravers over the Web Serial API. There is no backend. It drives real laser hardware, so a wrong command or lost state can ruin a workpiece or cause injury.

## Commands

```sh
npm ci
npm run dev                                   # Vite dev server on localhost (Web Serial needs HTTPS or localhost)
npm test                                      # all tests; no hardware needed
npx vitest run tests/controller.test.ts       # one file
npx vitest run -t "Stop during an upload"     # one test by name
npm run compare                               # old Python version vs this one, on an emulated engraver
npm run typecheck
npm run build                                 # typecheck, then write dist/
```

`.github/workflows/pages.yml` tests and builds every pull request, and deploys `main` to GitHub Pages. Vite's `base` is relative so the build works under the `/NEJE-revival/` path.

## Architecture

- `src/main.ts`: the whole UI, built on module-level state. It calls the controller and re-renders from the `Status` snapshots it gets back.
- `src/controller.ts`: `Controller` owns the connection, machine state and upload jobs. Safety gates (laser acknowledgement, blocking commands during uploads, idle checks, locked modes) are enforced here, not just in the UI.
- `src/protocols.ts`: one class per firmware protocol, created by `createProtocol`. Each turns named actions and burn jobs into packets.
- `src/transport.ts`: the `Transport` interface and its Web Serial implementation. Tests use fakes.
- `src/bitmap.ts`: `MonoBitmap`, the common job format (MSB-first, top to bottom, **1 = burn**, padding bits zero), and the per-firmware encoders. Inversion, serpentine rows and framebuffer placement belong in those encoders.
- `src/image_processing.ts`: pure image algorithms, with no DOM access.

### Parity with the Python version

This app replaced a Python one that was verified on a real engraver. `tests/fixtures/python-traces.json` records what that version sent for 274 scenarios, including pauses and baud changes, and `tests/python_traces.test.ts` replays them. A failure there means the bytes or timing sent to hardware changed; edit the fixture only for a deliberate, hardware-tested change.

`emulator/` goes further: it runs the Python version from git history (`OLD_VERSION`) and this app through the same sessions on a virtual engraver, both at command level and by clicking through both pages in Chrome. It needs Python, Chrome and full git history. Any difference fails unless `emulator/scenarios.ts` lists it with a reason; check whether a new one is a bug before listing it. `emulator/machine.ts` must not import from `src/`, or shared mistakes would cancel out.

### Web Serial timing

- `write()` can resolve while bytes are still queued, so the transport waits out the time on the wire after each chunk. Reply windows and Stop depend on this.
- An open port cannot change speed, so `setBaudRate` closes and reopens it, which may toggle DTR/RTS. Only the locked geometry upload uses it.
- Hidden tabs throttle page timers. `src/timer.ts` sleeps in a worker; use it for anything that paces the device.
- `requestPort()` must run directly from a click, before any other `await`.

### Commands, uploads and Stop

`Controller.exclusive` runs commands one at a time. An upload holds that queue, so Stop during an upload sets a cancel flag instead of queueing. If the cancel arrives after the start command was sent, the controller sends a stop command. Multi-step UI flows compare `stopCount` after each `await` so they do not carry on after Stop.

### Protocols and capabilities

`PROTOCOL_INFO` holds capability flags (`jog`, `point`, `placement`, `prepare`, `engrave`, ...) that the UI uses to enable controls. `protocolProfiles` in `main.ts` adjusts them for use before connecting.

`dk8-official` identifies the board from its handshake, and its `info` changes to match:

- **"direct" modes (1-4)** use four-byte commands. Only mode 4 can upload and engrave; the others are deliberately locked because their upload is unverified.
- **"geometry" modes (5-8)** use seven-byte base-100 position/size frames. Their upload is ported but also locked.

Mode 4 keeps its framebuffer on the device. `prepareJob` uploads it, and `startJob` skips the upload if the bitmap and position are unchanged.

### Machine state is inferred

The controller does not report when a job finishes. `deviceRunning` and `paused` only track commands this app has sent. They are saved in `localStorage` and restored on connect, because a reload would otherwise make a running job look idle. A paused job can be resumed, so only Stop makes the machine idle for absolute positioning (`point`).

`editorMode` in `main.ts` (`move`, `crop`, `point`) decides what the canvas shows. It can change during an `await` (for example on disconnect), so recheck it before redrawing.

## Enclosure

`enclosure/` contains parametric ForgeCAD sources (`*.forge.js`) together with committed STL/3MF exports and previews. Export commands are in `enclosure/README.md`.

- The exports do not update themselves; regenerate them after changing geometry.
- `snap_fit_coupon.forge.js` duplicates the clip geometry of `neje_dk8kz_enclosure.forge.js` so users can test the fit before printing. Keep the parameters, defaults and steps in sync.
- The default opening sizes are estimates from photos, not measurements.
