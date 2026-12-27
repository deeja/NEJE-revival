import { beforeEach, expect, test } from 'vitest';
import type { Bytes } from '../src/bitmap';
import { Controller, type ActiveJob, type JobRequest } from '../src/controller';
import type { Transport, WriteOptions } from '../src/transport';

const HANDSHAKE_MODE_4 = 'ff010000ff020100ff0a0046';
const HANDSHAKE_MODE_7 = 'ff010000ff02010aff0a0046';
const START = 'ff010100';
const STOP = 'ff040100';
const BURN_TIME_70 = 'ff054600';

/** Answers like a mode-4 controller. */
class FakeMachine implements Transport {
  writes: string[] = [];
  closed = false;
  silent = false;
  onWrite: (hex: string) => void | Promise<void> = () => {};
  onUploaded: () => void = () => {};
  private reply = '';

  constructor(readonly handshake: string, readonly onLost: () => void) {}

  async write(data: Bytes, { cancelled, progress }: WriteOptions = {}) {
    if (this.closed) throw new Error('the serial connection was lost');
    const hex = data.length > 64 ? `${data.length} bytes` : Buffer.from(data).toString('hex');
    this.writes.push(hex);
    if (hex === 'ff090000') this.reply = this.handshake;
    if (hex === 'ff060100' && !this.silent) this.reply = 'ff050100';
    await this.onWrite(hex);
    if (cancelled?.()) return 0;
    progress?.(data.length, data.length);
    if (data.length > 64) this.onUploaded();
    return data.length;
  }

  async readAvailable(settleMs = 150) {
    if (!settleMs) return new Uint8Array();
    const reply = new Uint8Array(Buffer.from(this.reply, 'hex'));
    this.reply = '';
    return reply;
  }

  async setBaudRate() {}
  async close() { this.closed = true; }
}

const request: JobRequest = {
  width: 8, height: 1, pixels: new Uint8Array([0x80]), left: 0, top: 0, burnTime: 70, power: 10, idlePower: 1,
};

let machine: FakeMachine;
let stored: ActiveJob;
let controller: Controller<string>;

function createController(handshake = HANDSHAKE_MODE_4) {
  let clock = 0;
  return new Controller<string>(
    async (_port, onLost) => (machine = new FakeMachine(handshake, onLost)),
    { load: () => stored, save: job => { stored = job; } },
    undefined,
    { sleep: async () => {}, now: () => (clock += 100) },
  );
}

/** Commands sent since the last call. */
const sent = () => machine.writes.splice(0);

beforeEach(async () => {
  stored = null;
  controller = createController();
  await controller.connect('port', 'dk8-official');
  sent();
});

test('the handshake identifies the machine', async () => {
  expect(controller.status()).toMatchObject({ connected: true, verified: true, machineMode: 4 });
  controller = createController('ff02777700');
  await controller.connect('port', 'dk8-official');
  expect(controller.status()).toMatchObject({ connected: true, verified: false, machineMode: null });
});

test('the laser needs the safety acknowledgement', async () => {
  await expect(controller.action('outline', {}, false)).rejects.toThrow('safety checklist');
  await expect(controller.startJob(request, false)).rejects.toThrow('safety checklist');
  expect(sent()).toEqual([]);
});

test('unverified upload modes stay locked', async () => {
  controller = createController(HANDSHAKE_MODE_7);
  await controller.connect('port', 'dk8-official');
  sent();
  await expect(controller.startJob(request, true)).rejects.toThrow('not implemented');
  await expect(controller.prepareJob(request)).rejects.toThrow('not supported');
  expect(sent()).toEqual([]);
});

test('commands need a connection', async () => {
  await controller.disconnect();
  expect(machine.closed).toBe(true);
  await expect(controller.action('stop', {}, false)).rejects.toThrow('connect to the engraver');
});

test('a prepared image starts without uploading again, and a changed one does not', async () => {
  await controller.prepareJob(request);
  expect(sent()).toEqual(['ff060100', '39744 bytes']);
  expect(controller.status()).toMatchObject({ prepared: true, uploading: false, deviceRunning: false });

  await controller.startJob(request, true);
  expect(sent()).toEqual([BURN_TIME_70, START]);
  expect(controller.status()).toMatchObject({
    phase: 'Engraving started', deviceRunning: true, lastCommandHex: 'ff 05 46 00 · ff 01 01 00',
  });

  await controller.startJob({ ...request, left: 1 }, true);
  expect(sent()).toEqual(['ff060100', '39744 bytes', BURN_TIME_70, START]);
});

test('positioning needs Stop, not just Pause', async () => {
  const point = () => controller.action('point', { x: 100, y: 100 }, false);
  await controller.startJob(request, true);
  await expect(point()).rejects.toThrow('stop the current engraving');
  await controller.action('pause', {}, false);
  await expect(point()).rejects.toThrow('stop the current engraving');
  await controller.action('outline-stop', {}, false);
  sent();
  await expect(point()).rejects.toThrow('stop the current engraving');
  expect(sent()).toEqual([]);
  await controller.action('stop', {}, false);
  await point();
  expect(sent()).toEqual([STOP, 'ff0a0100', 'ff0b0100']);
});

test('a position queued behind Pause is still refused', async () => {
  const pause = controller.action('pause', {}, false);
  const point = controller.action('point', { x: 1, y: 1 }, false);
  await pause;
  await expect(point).rejects.toThrow('stop the current engraving');
});

test('an active job survives a page reload until Stop', async () => {
  await controller.startJob(request, true);
  await controller.action('pause', {}, false);
  controller = createController(); // the page was reloaded
  await controller.connect('port', 'dk8-official');
  expect(controller.status()).toMatchObject({ paused: true, phase: expect.stringContaining('press Stop') });
  await expect(controller.action('point', { x: 1, y: 1 }, false)).rejects.toThrow('stop the current');
  await controller.action('stop', {}, false);
  expect(stored).toBeNull();
  await controller.action('point', { x: 1, y: 1 }, false);
});

test('Stop during an upload cancels it and never starts the laser', async () => {
  machine.onWrite = async hex => {
    if (!hex.endsWith('bytes')) return;
    await expect(controller.action('pause', {}, false)).rejects.toThrow('only Stop');
    await controller.action('stop', {}, false);
  };
  await controller.startJob(request, true);
  expect(sent()).toEqual(['ff060100', '39744 bytes', STOP]);
  expect(controller.status()).toMatchObject({ phase: 'Stopped', uploading: false, deviceRunning: false, prepared: false });
});

test.each([
  ['after the upload finished', (stop: () => void) => { machine.onUploaded = stop; }, false],
  ['while the start command is sent', (stop: () => void) => {
    machine.onWrite = hex => { if (hex === START) stop(); };
  }, true],
])('Stop %s really stops the machine', async (_, arrange, startSent) => {
  arrange(() => void controller.action('stop', {}, false));
  await controller.startJob(request, true);
  const commands = sent();
  expect(commands.includes(START)).toBe(startSent);
  expect(commands.at(-1)).toBe(STOP);
  expect(controller.status()).toMatchObject({ phase: 'Stopped', deviceRunning: false });
  expect(stored).toBeNull();
});

test('a failed stop after the start command still reports a running job', async () => {
  machine.onWrite = hex => {
    if (hex === START) void controller.action('stop', {}, false);
    if (hex === STOP) throw new Error('write failed');
  };
  await controller.startJob(request, true);
  expect(controller.status()).toMatchObject({ deviceRunning: true, error: 'write failed', uploading: false });
});

test('Stop is still sent when the upload fails', async () => {
  machine.silent = true; // busy with a job this page does not know about
  machine.onWrite = hex => { if (hex === 'ff060100') void controller.action('stop', {}, false); };
  await controller.prepareJob(request);
  expect(sent()).toEqual(['ff060100', STOP]);
  expect(controller.status()).toMatchObject({ phase: 'Stopped', uploading: false, error: null });
});

test('losing the device during an upload resets the connection', async () => {
  machine.onWrite = hex => {
    if (!hex.endsWith('bytes')) return;
    machine.onLost();
    throw new Error('the serial connection was lost');
  };
  await controller.startJob(request, true);
  expect(controller.status()).toMatchObject({
    connected: false, uploading: false, phase: 'Disconnected', error: expect.stringContaining('was lost'),
  });
  expect(sent()).not.toContain(START);
  await controller.connect('port', 'dk8-official');
  expect(controller.status().connected).toBe(true);
});

test('commands never interleave', async () => {
  await Promise.all([
    controller.action('point', { x: 1, y: 2 }, false),
    controller.action('stop', {}, false),
    controller.action('right', {}, false),
  ]);
  expect(sent()).toEqual(['ff0a0001', 'ff0b0002', STOP, 'ff030400']);
});

test('a second upload and bad settings are refused', async () => {
  const first = controller.prepareJob(request);
  await expect(controller.prepareJob(request)).rejects.toThrow('already uploading');
  await expect(controller.disconnect()).rejects.toThrow('stop requested');
  await first;
  await expect(controller.startJob({ ...request, burnTime: 1.5 }, true)).rejects.toThrow('whole numbers');
  await expect(controller.startJob({ ...request, width: 9 }, true)).rejects.toThrow('invalid image');
});
