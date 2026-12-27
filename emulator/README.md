# Engraver emulator

Compares the original software with the current Web Serial app by giving both the
same inputs and a virtual engraver to talk to.

"Original software" means the Python version at commit `ca80517`, which was
verified on a real DK-8-KZ. It is read from git history and run unmodified.
NEJE's own Windows program is not included.

```sh
npm run compare                                   # everything
npm run compare -- emulator/compare.test.ts       # commands only; no Chrome
npm run compare -- emulator/ui.test.ts            # pages only
SEED=1000 npm run compare                         # different random sessions
```

It needs Python 3.10+, Chrome, and a full (not shallow) clone. Set `PYTHON` or
`CHROME` if they are not found. `pyserial` is not needed.

## What is compared

- **Commands** (`compare.test.ts`): named sessions and 300 random ones, on every
  supported board. After each step it compares errors, status, and machine state;
  at the end, the bytes, their timing, and the burned image. Engraved images are
  also checked against the input artwork.
- **Pages** (`ui.test.ts`): the same clicks in both pages, including thresholds,
  dithering, tone controls, rotation, crop, resize, text, and presets. It compares
  the visible text, enabled controls, preview picture, and every byte sent.

Any difference fails unless it is listed in `scenarios.ts` with a reason.

Time is virtual, so a seven-second upload takes milliseconds.

## Limits

The emulator (`machine.ts`) is a model built from published protocol notes and
the replies the original software expects. Matching results show that the two
versions behave alike, **not that real firmware accepts either one**. In
particular, these are assumptions:

- how firmware recognises Stop in the middle of an upload. The one-byte Stop of
  Classic v1 and v2 is treated as pixel data, because nothing sets it apart
- how firmware reacts to movement or a new image during a job
- which commands get a reply, and how quickly
- engraving speed, which is much faster than real

The "geometry" upload of DK-8-KZ modes 5-8 is locked in both versions and is not
modelled.
