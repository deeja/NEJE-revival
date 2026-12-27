/** Sessions to run on both versions, and the differences that are intended. */

import type { ProtocolName } from '../src/protocols';
import type { Differences } from './compare';
import type { Board, Faults } from './machine';
import type { Artwork, Session, Step } from './software';

export interface Scenario extends Session {
  name: string;
  /** Exactly the differences expected, and why the new behaviour is wanted. */
  intended?: { reason: string; differences: Differences };
}

export function random(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** Random dots with an asymmetric solid corner, so flips and shifts show. */
export function artwork(width: number, height: number, options: Partial<Artwork> & { seed?: number } = {}): Artwork {
  const { seed = 1, ...rest } = options;
  const next = random(seed);
  const rowBytes = Math.ceil(width / 8);
  const pixels = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if ((x < width / 4 && y < height / 3) || next() < 0.3) pixels[y * rowBytes + (x >> 3)] |= 0x80 >> (x % 8);
    }
  }
  return { width, height, pixels, burnTime: 70, ...rest };
}

export const connect = (protocol: ProtocolName = 'dk8-official'): Step => ({ do: 'connect', protocol });
export const wait = (ms: number): Step => ({ do: 'wait', ms });
export const action = (name: string, parameters = {}): Step => ({ do: 'action', name, parameters, acknowledged: true });
const FINISH = wait(120_000);
const small = artwork(64, 40, { left: 100, top: 60 });

const mode4 = (name: string, steps: Step[], faults?: Faults, intended?: Scenario['intended']): Scenario => ({
  name: `mode 4: ${name}`, board: 'dk8-mode-4', faults, steps: [connect(), ...steps], intended,
});

const POSITION_REFUSED = 'stop the current engraving before moving the positioning laser';
const EARLIER_JOB = 'Detected DK-8-KZ mode 4. An earlier job may still be active; press Stop when it is finished';

const engraving = (board: Board, protocol: ProtocolName, art: Artwork, note = ''): Scenario => ({
  name: `${board}: engrave ${art.width} x ${art.height}${note}`,
  board,
  steps: [connect(protocol), { do: 'start', artwork: art }, FINISH],
});

const geometry = { width: 151, height: 187, left: 10, top: 20 };
const ACTIONS: Step[] = [
  ...['up', 'down', 'left', 'right', 'home', 'center', 'outline', 'outline-stop'].map(name => action(name, geometry)),
  action('point', { x: 275, y: 149 }),
  ...['pause', 'resume', 'stop', 'bogus'].map(name => action(name)),
];

export const scenarios: Scenario[] = [
  ...[1, 2, 3, 4, 5, 6, 7, 8].map((mode): Scenario => ({
    name: `dk8 mode ${mode}: detect and use every control`,
    board: `dk8-mode-${mode}` as Board,
    steps: [connect(), ...ACTIONS, action('point', { x: 5000, y: 0 }), { do: 'disconnect' }],
  })),
  ...[1, 5, 7, 8].map((mode): Scenario => ({
    name: `dk8 mode ${mode}: uploads stay locked`,
    board: `dk8-mode-${mode}` as Board,
    steps: [connect(), { do: 'prepare', artwork: small }, { do: 'start', artwork: small }],
  })),
  ...(['classic-v1', 'classic-v2', 'classic-v3', 'extended-kz'] as const).map((board): Scenario => ({
    name: `${board}: use every control`,
    board,
    steps: [connect(board), ...ACTIONS],
  })),
  { name: 'no reply: DK-8-KZ', board: 'silent', steps: [connect(), action('stop')] },
  { name: 'not connected', board: 'dk8-mode-4', steps: [action('stop'), { do: 'start', artwork: small }] },
  {
    name: 'wrong protocol for the board',
    board: 'dk8-mode-4',
    steps: [connect('extended-kz'), { do: 'disconnect' }, connect('classic-v3'), { do: 'disconnect' }, connect()],
  },

  engraving('dk8-mode-4', 'dk8-official', artwork(550, 550)),
  engraving('dk8-mode-4', 'dk8-official', artwork(1, 1, { left: 549, top: 549 }), ' in the far corner'),
  engraving('dk8-mode-4', 'dk8-official', artwork(151, 187), ' centered'),
  engraving('dk8-mode-4', 'dk8-official', artwork(151, 187, { left: 0, top: 0 }), ' at the origin'),
  engraving('dk8-mode-4', 'dk8-official', artwork(9, 300, { left: 3, top: 250 }), ' off the byte grid'),
  engraving('classic-v1', 'classic-v1', artwork(512, 512)),
  engraving('classic-v2', 'classic-v2', artwork(512, 512)),
  engraving('classic-v3', 'classic-v3', artwork(512, 512)),
  engraving('extended-kz', 'extended-kz', artwork(490, 490, { power: 33 })),
  engraving('extended-kz', 'extended-kz', artwork(151, 187), ' centered'),
  engraving('extended-kz', 'extended-kz', artwork(13, 21, { left: 0, top: 0 }), ' at the origin'),
  engraving('extended-kz', 'extended-kz', artwork(13, 21, { left: 477, top: 469 }), ' in the far corner'),

  ...[
    ['too large', artwork(551, 10)],
    ['off the edge', artwork(100, 100, { left: 500, top: 0 })],
    ['burn time 0', { ...small, burnTime: 0 }],
    ['burn time 241', { ...small, burnTime: 241 }],
    ['wrong length', { ...small, pixels: small.pixels.slice(1) }],
    ['dirty padding', { ...artwork(9, 1), pixels: new Uint8Array([0, 1]) }],
  ].map(([what, art]) => mode4(`refuse artwork: ${what}`, [{ do: 'start', artwork: art as Artwork }])),
  ...[
    ['burn time 101', { ...small, burnTime: 101 }],
    ['power 0', { ...small, power: 0 }],
    ['off the edge', { ...small, left: 480 }],
  ].map(([what, art]): Scenario => ({
    name: `extended-kz: refuse artwork: ${what}`,
    board: 'extended-kz',
    steps: [connect('extended-kz'), { do: 'start', artwork: art as Artwork }],
  })),

  mode4('laser needs the safety acknowledgement', [
    { do: 'action', name: 'outline', parameters: geometry },
    { do: 'start', artwork: small, acknowledged: false },
  ]),
  mode4('prepare, outline, engrave without a second upload', [
    { do: 'prepare', artwork: small }, action('outline', geometry), wait(3000), action('outline-stop'),
    { do: 'start', artwork: small }, FINISH, { do: 'start', artwork: { ...small, burnTime: 90 } }, FINISH,
  ]),
  mode4('a changed image is uploaded again', [
    { do: 'prepare', artwork: small }, { do: 'start', artwork: { ...small, left: 101 } }, FINISH,
  ]),
  mode4('pause and resume finish the same engraving', [
    { do: 'start', artwork: small }, wait(4000), action('pause'), wait(5000), action('resume'), FINISH,
  ]),
  mode4('stop in the middle, then start again', [
    { do: 'start', artwork: small }, wait(4000), action('stop'), { do: 'start', artwork: small }, FINISH,
  ]),
  mode4('new work is refused while running', [
    { do: 'start', artwork: small }, wait(1000), { do: 'prepare', artwork: artwork(8, 8) },
  ]),
  mode4('confirmation omitted', [{ do: 'start', artwork: small }, FINISH], { omitConfirmation: true }),
  mode4('slow replies', [{ do: 'start', artwork: small }, FINISH], { replyDelayMs: 300 }),
  mode4('split replies', [{ do: 'start', artwork: small }, FINISH], { splitReplies: true }),
  mode4('noise before replies', [{ do: 'start', artwork: small }, FINISH], { noise: [0x00, 0x13] }),
  mode4('upload never requested', [{ do: 'start', artwork: small }], { refuseUpload: true }),
  mode4('replies too late to identify the board', [action('stop')], { replyDelayMs: 900 }),

  mode4('position while paused', [
    { do: 'start', artwork: small }, wait(4000), action('pause'), action('point', { x: 10, y: 20 }),
  ], undefined, {
    reason: 'Moving the head during a paused job would offset the rest of the burn.',
    differences: {
      'step 5 error': { old: null, new: POSITION_REFUSED },
      'step 5 phase': { old: 'Sent point command', new: 'Paused' },
      'step 5 lastCommandHex': { old: 'ff 0a 00 0a · ff 0b 00 14', new: 'ff 01 02 00' },
      'machine events': {
        old: ['laser x 10', 'hazard: moved during a paused job', 'laser y 20', 'hazard: moved during a paused job'],
        new: [],
      },
    },
  }),
  mode4('position while running', [{ do: 'start', artwork: small }, action('point', { x: 10, y: 20 })], undefined, {
    reason: 'Both refuse; the message now says what to do.',
    differences: {
      'step 3 error': { old: 'click-to-move is available only while the engraver is idle', new: POSITION_REFUSED },
    },
  }),
  mode4('stop halfway through an upload', [
    { do: 'start', artwork: small, interrupt: { do: 'stop', afterBytes: 20_000 } }, wait(5000),
  ]),
  mode4('stop just as engraving starts', [
    { do: 'start', artwork: small, interrupt: { do: 'stop', onCommand: 'ff010100' } }, FINISH,
  ], undefined, {
    reason: 'The old version said "Stopped" while the laser kept engraving.',
    differences: {
      'step 2 machine': { old: 'running', new: 'idle' },
      'step 3 machine': { old: 'finished', new: 'idle' },
      'step 3 rows burned': { old: 550, new: 0 },
      'machine events': { old: ['engraving finished'], new: ['reset'] },
    },
  }),
  mode4('stop while the upload is not being accepted', [
    { do: 'prepare', artwork: small, interrupt: { do: 'stop', onCommand: 'ff060100' } },
  ], { refuseUpload: true }, {
    reason: 'The old version dropped Stop when the upload failed.',
    differences: {
      'step 2 error': { old: 'controller did not request mode-4 bitmap data', new: null },
      'step 2 phase': { old: 'Positioning upload failed', new: 'Stopped' },
      'machine events': { old: [], new: ['reset'] },
    },
  }),
  mode4('reconnect during a job', [
    { do: 'start', artwork: small }, wait(1000), { do: 'disconnect' }, connect(), action('point', { x: 10, y: 20 }),
  ], undefined, {
    reason: 'The old version forgot a running job on reconnecting, and let the head be moved.',
    differences: {
      'step 5 deviceRunning': { old: false, new: true },
      'step 5 phase': { old: 'Detected DK-8-KZ mode 4', new: EARLIER_JOB },
      'step 6 error': { old: null, new: POSITION_REFUSED },
      'step 6 deviceRunning': { old: false, new: true },
      'step 6 phase': { old: 'Sent point command', new: EARLIER_JOB },
      'step 6 lastCommandHex': { old: 'ff 0a 00 0a · ff 0b 00 14', new: '' },
      'step 6 rows burned': { old: 39, new: 32 },
      'machine events': {
        old: ['laser x 10', 'hazard: moved during a running job', 'laser y 20', 'hazard: moved during a running job'],
        new: [],
      },
    },
  }),
  mode4('unplugged during an upload', [
    { do: 'start', artwork: small, interrupt: { do: 'unplug', afterBytes: 20_000 } },
  ], undefined, {
    reason: 'The old version still showed a connection after the cable was pulled.',
    differences: {
      'step 2 connected': { old: true, new: false },
      'step 2 verified': { old: true, new: false },
      'step 2 machineMode': { old: 4, new: null },
      'step 2 workArea': { old: [550, 550], new: null },
      'step 2 phase': { old: 'Job failed', new: 'Disconnected' },
      'step 2 error': {
        old: 'device disconnected',
        new: 'The USB connection to the engraver was lost. A job that had already started may still be running; use the power switch if needed.',
      },
      'step 2 sent': { old: 16384, new: 0 },
      'step 2 total': { old: 39744, new: 0 },
    },
  }),
  ...(['classic-v1', 'classic-v3', 'extended-kz'] as const).map((board): Scenario => ({
    name: `${board}: stop halfway through an upload`,
    board,
    steps: [
      connect(board),
      { do: 'start', artwork: artwork(board === 'extended-kz' ? 200 : 512, board === 'extended-kz' ? 200 : 512), interrupt: { do: 'stop', afterBytes: 3000 } },
      wait(5000),
    ],
    // Extended uploads go one byte at a time in both versions.
    intended: board === 'extended-kz' ? undefined : {
      reason: 'Uploads go in smaller chunks, so Stop takes effect sooner.',
      differences: {
        'step 2 sent': { old: 4096, new: 3072 },
        'step 3 sent': { old: 4096, new: 3072 },
        ...(board === 'classic-v1'
          ? { 'bytes sent': { old: 4105, new: 3081 } }
          : { 'machine events': {
            old: ['upload aborted after 4096 of 32768 bytes'], new: ['upload aborted after 3072 of 32768 bytes'],
          } }),
      },
    },
  })),
];

/** A random but repeatable session, avoiding only the intended differences. */
export function randomSession(seed: number): Session {
  const next = random(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)];
  const integer = (low: number, high: number) => low + Math.floor(next() * (high - low + 1));
  const [board, protocol] = pick<[Board, ProtocolName]>([
    ['dk8-mode-4', 'dk8-official'], ['dk8-mode-4', 'dk8-official'], ['dk8-mode-4', 'dk8-official'],
    ['dk8-mode-7', 'dk8-official'], ['classic-v1', 'classic-v1'], ['classic-v2', 'classic-v2'],
    ['classic-v3', 'classic-v3'], ['extended-kz', 'extended-kz'],
  ]);
  const size = board.startsWith('classic') ? 512 : board === 'extended-kz' ? 490 : 550;
  const newArtwork = (): Artwork => {
    const art = { burnTime: integer(1, 100), power: integer(1, 100), seed: integer(1, 1e6) };
    if (size === 512) return artwork(512, 512, art);
    const [width, height] = [integer(1, 120), integer(1, 120)];
    return artwork(width, height, { ...art, left: integer(0, size - width), top: integer(0, size - height) });
  };
  let art = newArtwork();
  let mayPoint = true;
  const steps: Step[] = [connect(protocol)];
  for (let i = integer(4, 14); i > 0; i--) {
    const choice = next();
    if (choice < 0.15) art = newArtwork();
    if (choice < 0.3) steps.push(wait(integer(0, 20_000)));
    else if (choice < 0.42) {
      steps.push({ do: 'start', artwork: art });
      mayPoint = false;
    } else if (choice < 0.5) steps.push({ do: 'prepare', artwork: art });
    else {
      const name = pick([
        'up', 'down', 'left', 'right', 'home', 'center', 'outline', 'outline-stop', 'point', 'pause', 'resume', 'stop', 'stop',
      ]);
      // Positioning during a job is an intended difference, tested above.
      if (name === 'point' && !mayPoint) continue;
      if (name === 'stop') mayPoint = true;
      if (name === 'pause' || name === 'resume') mayPoint = false;
      steps.push(action(name, name === 'point'
        ? { x: integer(0, size), y: integer(0, size) }
        : { width: art.width, height: art.height, left: art.left ?? 0, top: art.top ?? 0 }));
    }
  }
  return { board, steps: [...steps, wait(60_000)] };
}
