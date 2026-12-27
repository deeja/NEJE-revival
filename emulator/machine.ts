/**
 * A virtual engraver. It sees only bytes arriving on a serial line, decodes
 * them, replies like the controller, and burns a virtual workpiece.
 *
 * It deliberately shares no code with src/: a mistake copied into both would
 * cancel out. It has no Node or DOM dependencies, so it also runs in a page.
 *
 * What it knows comes from the published protocol notes and from replies seen
 * by the original software. It is a model, not proof of what firmware does.
 */

export type Board =
  | 'dk8-mode-1' | 'dk8-mode-2' | 'dk8-mode-3' | 'dk8-mode-4'
  | 'dk8-mode-5' | 'dk8-mode-6' | 'dk8-mode-7' | 'dk8-mode-8'
  | 'classic-v1' | 'classic-v2' | 'classic-v3' | 'extended-kz' | 'silent';

export interface Faults {
  /** Never ask for bitmap data, as if busy with something else. */
  refuseUpload?: boolean;
  /** Skip the final confirmation, as some early mode-4 boards do. */
  omitConfirmation?: boolean;
  /** Extra time before each reply. */
  replyDelayMs?: number;
  /** Pause in the middle of every reply. */
  splitReplies?: boolean;
  /** Bytes sent just before each reply. */
  noise?: number[];
}

export interface MachineEvent {
  t: number;
  text: string;
}

export type JobState = 'idle' | 'running' | 'paused' | 'finished';

const BIT_COUNT = 10; // start bit, eight data bits, stop bit
const REPLY_DELAY_MS = 20;
/** Fast compared with a real burn; long enough to pause in the middle. */
export const ROW_MS = 50;

const BOARD_ID: Record<string, [number, number]> = {
  'dk8-mode-1': [0x0a, 0x01],
  'dk8-mode-2': [0x0b, 0x01],
  'dk8-mode-3': [0x0d, 0x01],
  'dk8-mode-4': [0x01, 0x00],
  'dk8-mode-5': [0x0b, 0x02],
  'dk8-mode-6': [0x0d, 0x02],
  'dk8-mode-7': [0x01, 0x0a],
  'dk8-mode-8': [0x0e, 0x01],
};

const hex = (bytes: ArrayLike<number>) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join(' ');
const endsWith = (data: number[], tail: number[]) => data.length >= tail.length
  && tail.every((byte, index) => data[data.length - tail.length + index] === byte);

/** One byte per work-area pixel: 0 is untouched, otherwise the burn time used. */
export interface Workpiece {
  size: number;
  pixels: Uint8Array;
}

interface Upload {
  expected: number;
  data: number[];
  stop: number[];
  done: (data: number[], t: number) => void;
}

export class Machine {
  readonly events: MachineEvent[] = [];
  readonly received: number[] = [];
  readonly workpiece: Workpiece;
  job: JobState = 'idle';
  rowsBurned = 0;

  private image: Uint8Array | null = null; // one byte per work-area pixel
  private burnTime = 0;
  private burningSince = 0;
  private rowsBefore = 0;
  private upload: Upload | null = null;
  private frame: number[] = [];
  private eraseUntil = 0;
  private eraseBytes = 0;
  private awaitingImage = false;
  private replies: { at: number; byte: number }[] = [];
  private lineFree = 0;
  private replyLineFree = 0;
  private baud = 0;
  private readonly boardBaud = 57600;

  constructor(readonly board: Board, private readonly faults: Faults = {}) {
    const size = board === 'dk8-mode-4' || board === 'dk8-mode-7' ? 550
      : board === 'dk8-mode-8' ? 2000
        : board.startsWith('classic') ? 512 : 490;
    this.workpiece = { size, pixels: new Uint8Array(size * size) };
  }

  // ---- The host's side of the cable ----

  open(t: number, settings: { baud: number; dataBits: number; parity: string; stopBits: number }): void {
    this.log(t, `port opened ${settings.baud} ${settings.dataBits}${settings.parity[0].toUpperCase()}${settings.stopBits}`);
    this.baud = settings.baud;
  }

  signals(t: number, dtr: boolean, rts: boolean): void {
    this.log(t, `DTR ${dtr ? 'on' : 'off'}, RTS ${rts ? 'on' : 'off'}`);
  }

  close(t: number): void {
    this.advance(t);
    this.replies = [];
    this.frame = [];
    this.log(t, 'port closed');
  }

  /** Queue bytes on the line. Returns when the last one has been transmitted. */
  write(t: number, bytes: ArrayLike<number>): number {
    let at = Math.max(t, this.lineFree);
    for (let i = 0; i < bytes.length; i++) {
      at += BIT_COUNT * 1000 / this.baud;
      this.advance(at);
      this.received.push(bytes[i]);
      if (this.baud === this.boardBaud) this.receive(bytes[i], at);
      else this.log(at, `hazard: byte at ${this.baud} baud`);
    }
    this.lineFree = at;
    return at;
  }

  /** Take every reply byte that has arrived by now. */
  read(t: number): Uint8Array {
    this.advance(t);
    const count = this.replies.findIndex(reply => reply.at > t);
    const ready = this.replies.splice(0, count < 0 ? this.replies.length : count);
    return new Uint8Array(ready.map(reply => reply.byte));
  }

  /** Let time pass, so a running job makes progress. */
  advance(t: number): void {
    if (this.job !== 'running') return;
    const size = this.workpiece.size;
    const target = Math.min(size, this.rowsBefore + Math.floor((t - this.burningSince) / ROW_MS));
    for (; this.rowsBurned < target; this.rowsBurned++) {
      const start = this.rowsBurned * size;
      for (let i = start; i < start + size; i++) {
        if (this.image![i]) this.workpiece.pixels[i] = this.burnTime;
      }
    }
    if (target === size) {
      this.job = 'finished';
      this.log(this.burningSince + (size - this.rowsBefore) * ROW_MS, 'engraving finished');
    }
  }

  // ---- The controller ----

  private log(t: number, text: string): void {
    this.events.push({ t, text });
  }

  private reply(t: number, ...bytes: number[]): void {
    let at = Math.max(t + REPLY_DELAY_MS + (this.faults.replyDelayMs ?? 0), this.replyLineFree);
    const all = [...(this.faults.noise ?? []), ...bytes];
    all.forEach((byte, index) => {
      if (this.faults.splitReplies && index === all.length >> 1) at += 40;
      at += BIT_COUNT * 1000 / this.baud;
      this.replies.push({ at, byte });
    });
    this.replyLineFree = at;
  }

  private receive(byte: number, t: number): void {
    if (this.upload) {
      this.receiveUpload(this.upload, byte, t);
      return;
    }
    if (this.board === 'silent') {
      this.log(t, `ignored ${hex([byte])}`);
    } else if (this.board === 'classic-v1' || this.board === 'classic-v2') {
      this.receiveClassic(byte, t);
    } else {
      this.receiveFrame(byte, t);
    }
  }

  private receiveUpload(upload: Upload, byte: number, t: number): void {
    upload.data.push(byte);
    // How real firmware spots a stop command among pixel data is unknown. This
    // assumes that it recognises the whole command.
    const { data, stop, expected } = upload;
    if (stop.length > 1 && endsWith(data, stop)) {
      this.upload = null;
      this.log(t, `upload aborted after ${data.length - stop.length} of ${expected} bytes`);
      this.reset(t);
    } else if (data.length === expected) {
      this.upload = null;
      this.log(t, `upload complete, ${expected} bytes`);
      upload.done(data, t);
    }
  }

  private receiveFrame(byte: number, t: number): void {
    const frame = this.frame;
    if (this.awaitingImage && this.board === 'classic-v3' && !frame.length && t > this.eraseUntil && byte !== 0xff) {
      this.beginClassicUpload(byte, t);
      return;
    }
    if (!frame.length && byte !== 0xff) {
      if (this.board === 'classic-v3' && byte === 0xf3) this.move(t, 'home');
      else this.log(t, `hazard: unexpected byte ${hex([byte])}`);
      return;
    }
    frame.push(byte);
    const length = frame[1] === 0xaa ? frame[2] ?? 99 : frame[1] === 0x6e ? 7 : 4;
    if (frame.length < 2 || frame.length < length) return;
    this.frame = [];
    if (this.awaitingImage && this.board === 'classic-v3' && !this.isClassicV3Command(frame)) {
      // Pixel data may itself begin with FF.
      this.beginClassicUpload(frame[0], t);
      for (const next of frame.slice(1)) this.receiveUpload(this.upload!, next, t);
      return;
    }
    const known = this.board === 'extended-kz' ? this.extendedCommand(frame, t)
      : this.board === 'classic-v3' ? this.classicV3Command(frame, t)
        : this.dk8Command(frame, t);
    if (!known) this.log(t, `hazard: unknown command ${hex(frame)}`);
  }

  // ---- Shared behaviour ----

  private get active(): boolean {
    return this.job === 'running' || this.job === 'paused';
  }

  private move(t: number, what: string): void {
    this.log(t, what);
    if (this.active) this.log(t, `hazard: moved during a ${this.job} job`);
  }

  private start(t: number): void {
    if (this.job === 'running') {
      this.log(t, 'hazard: start while already engraving');
      return;
    }
    if (!this.image) {
      this.log(t, 'hazard: start without an image');
      return;
    }
    const resuming = this.job === 'paused';
    this.log(t, resuming ? 'engraving resumed' : `engraving started, burn time ${this.burnTime}`);
    if (!resuming) this.rowsBurned = 0;
    this.rowsBefore = this.rowsBurned;
    this.burningSince = t;
    this.job = 'running';
  }

  private pause(t: number): void {
    this.log(t, this.job === 'running' ? 'engraving paused' : 'pause while not engraving');
    if (this.job === 'running') this.job = 'paused';
  }

  private reset(t: number): void {
    this.log(t, 'reset');
    this.job = 'idle';
  }

  private setBurnTime(t: number, value: number): void {
    this.burnTime = value;
    this.log(t, `burn time ${value}`);
  }

  private setImage(t: number, draw: (put: (x: number, y: number) => void) => void): void {
    if (this.active) this.log(t, `hazard: image replaced during a ${this.job} job`);
    const { size } = this.workpiece;
    const image = new Uint8Array(size * size);
    let outside = 0;
    draw((x, y) => {
      if (x >= 0 && y >= 0 && x < size && y < size) image[y * size + x] = 1;
      else outside++;
    });
    if (outside) this.log(t, `hazard: ${outside} pixels outside the work area`);
    this.image = image;
  }

  // ---- DK-8-KZ official firmware ----

  private dk8Command([, command, a, b, ...rest]: number[], t: number): boolean {
    const mode = Number(this.board.at(-1));
    const is = (...values: number[]) => values.every((value, index) => value === [command, a, b][index]);
    if (is(0x09, 0x00, 0x00)) {
      this.log(t, 'status query');
      this.reply(t, 0xff, 0x01, 0x00, 0x00, 0xff, 0x02, ...BOARD_ID[this.board], 0xff, 0x0a, 0x00, 0x46);
    } else if (is(0x01, 0x01, 0x00)) this.start(t);
    else if (is(0x01, 0x02, 0x00)) this.pause(t);
    else if (is(0x04, 0x01, 0x00)) this.reset(t);
    else if (is(0x02, 0x01, 0x00)) this.move(t, 'outline off');
    else if (is(0x02, 0x02, 0x00)) {
      this.move(t, 'outline on');
      this.reply(t, 0xff, 0x05, 0x00, 0x00);
    } else if (command === 0x03 && mode <= 4 && a >= 1 && a <= 4 && b === 0) {
      this.move(t, `jog ${['up', 'down', 'left', 'right'][a - 1]}`);
    } else if (command === 0x05 && b === 0) this.setBurnTime(t, a);
    else if (command === 0x0a) this.move(t, `laser x ${a * 100 + b}`);
    else if (command === 0x0b) this.move(t, `laser y ${a * 100 + b}`);
    else if (command === 0x6e && mode > 4 && a === 1) {
      this.move(t, `artwork at ${b * 100 + rest[0]}, ${rest[1] * 100 + rest[2]}`);
    } else if (command === 0x6e && mode > 4 && a === 2) {
      this.log(t, `artwork size ${b * 100 + rest[0]} x ${rest[1] * 100 + rest[2]}`);
    } else if (is(0x06, 0x01, 0x00) && mode === 4) {
      this.log(t, 'upload requested');
      if (this.faults.refuseUpload || this.job === 'running') return true;
      this.reply(t, 0xff, 0x05, 0x01, 0x00);
      this.upload = {
        expected: 72 * 552,
        data: [],
        stop: [0xff, 0x04, 0x01, 0x00],
        done: (data, at) => {
          this.setImage(at, put => data.forEach((byte, index) => {
            for (let bit = 0; bit < 8; bit++) {
              if (byte >> (7 - bit) & 1) put(index % 72 * 8 + bit, Math.floor(index / 72));
            }
          }));
          if (!this.faults.omitConfirmation) this.reply(at, 0xff, 0x0b, 0x00, 0x00);
        },
      };
    } else return false; // Includes the "geometry" upload, which stays locked.
    return true;
  }

  // ---- Classic firmware ----

  private receiveClassic(byte: number, t: number): void {
    if (this.frame.length) { // second byte of a v2 jog
      this.frame = [];
      if (byte >= 1 && byte <= 4) this.move(t, `jog ${['up', 'down', 'left', 'right'][byte - 1]}`);
      else this.log(t, `hazard: unknown jog ${byte}`);
      return;
    }
    if (byte === 0xfe) {
      if (++this.eraseBytes === 8) this.erase(t, 5000);
      return;
    }
    if (this.eraseBytes) {
      this.log(t, 'hazard: incomplete erase');
      this.eraseBytes = 0;
    }
    if (byte === 0xf9) {
      this.awaitingImage = false;
      this.reset(t);
    } else if (this.awaitingImage) this.beginClassicUpload(byte, t);
    else if (byte === 0xf1) this.start(t);
    else if (byte === 0xf2) this.pause(t);
    else if (byte === 0xf3) this.move(t, 'home');
    else if (byte === 0xf4) this.move(t, 'outline on');
    else if (byte === 0xfb) this.move(t, 'center');
    else if (byte === 0xf5 && this.board === 'classic-v2') this.frame = [byte];
    else if (byte >= 0xf5 && byte <= 0xf8 && this.board === 'classic-v1') {
      this.move(t, `jog ${['up', 'down', 'left', 'right'][byte - 0xf5]}`);
    } else if (byte >= 1 && byte <= 240) this.setBurnTime(t, byte);
    else this.log(t, `hazard: unknown command ${hex([byte])}`);
  }

  private isClassicV3Command(frame: number[]): boolean {
    return frame[3] === 0 && [0x01, 0x02, 0x03, 0x04, 0x06].includes(frame[1]) && frame[2] <= 4;
  }

  private classicV3Command([, command, value, zero]: number[], t: number): boolean {
    if (zero !== 0) return false;
    if (command === 0x01 && value === 1) this.start(t);
    else if (command === 0x01 && value === 2) this.pause(t);
    else if (command === 0x02 && value === 1) this.move(t, 'center');
    else if (command === 0x02 && value === 2) this.move(t, 'outline on');
    else if (command === 0x03 && value >= 1 && value <= 4) this.move(t, `jog ${['up', 'down', 'left', 'right'][value - 1]}`);
    else if (command === 0x04 && value === 1) {
      this.awaitingImage = false;
      this.reset(t);
    } else if (command === 0x05) this.setBurnTime(t, value);
    else if (command === 0x06 && value === 1) this.erase(t, 40);
    else return false;
    return true;
  }

  private erase(t: number, duration: number): void {
    this.eraseBytes = 0;
    this.eraseUntil = t + duration;
    this.awaitingImage = true;
    this.log(t, 'erase');
    if (this.active) {
      this.log(t, `hazard: image erased during a ${this.job} job`);
      this.job = 'idle';
    }
    this.image = null;
  }

  private beginClassicUpload(first: number, t: number): void {
    if (t < this.eraseUntil) this.log(t, 'hazard: data sent during erase');
    this.awaitingImage = false;
    const v3 = this.board === 'classic-v3';
    const header = v3 ? 0 : 62;
    this.upload = {
      expected: header + 64 * 512,
      data: [first],
      // The one-byte reset of v1/v2 cannot be told from pixel data.
      stop: v3 ? [0xff, 0x04, 0x01, 0x00] : [0xf9],
      done: (data, at) => {
        if (!v3) this.checkBmpHeader(data, at);
        this.setImage(at, put => {
          for (let i = 0; i < 64 * 512; i++) {
            const byte = v3 ? data[i] ^ 0xff : data[header + i];
            for (let bit = 0; bit < 8; bit++) {
              if (byte >> (7 - bit) & 1) put(i % 64 * 8 + bit, Math.floor(i / 64));
            }
          }
        });
      },
    };
  }

  private checkBmpHeader(data: number[], t: number): void {
    const u32 = (at: number) => data[at] + data[at + 1] * 2 ** 8 + data[at + 2] * 2 ** 16 + data[at + 3] * 2 ** 24;
    const good = data[0] === 0x42 && data[1] === 0x4d && u32(2) === data.length && u32(10) === 62
      && u32(14) === 40 && u32(18) === 512 && u32(22) === 512 && data[26] === 1 && data[28] === 1
      && u32(30) === 0 && u32(34) === 64 * 512;
    if (!good) this.log(t, 'hazard: malformed BMP header');
  }

  // ---- KZ framed firmware (2019+) ----

  private extendedCommand(frame: number[], t: number): boolean {
    if (hex(frame) === 'ff 09 5a a5' || hex(frame) === 'ff aa 08 01 01 5a a5 55') {
      this.log(t, 'initialize');
      return true;
    }
    if (frame[1] !== 0xaa || frame.at(-1) !== 0x55) return false;
    const u16 = (at: number) => frame[at] * 256 + frame[at + 1];
    const kind = frame[3];
    if (kind === 0x02 && frame.length === 8 && frame[6] === 0) this.pause(t);
    else if (kind === 0x02 && frame.length === 8 && frame[6] === 1) this.start(t);
    else if (kind === 0x02 && frame.length === 8 && frame[6] === 2) this.reset(t);
    else if (kind === 0x03 && frame.length === 11) {
      this.setBurnTime(t, frame[5]);
      this.log(t, `power ${frame[6]}, idle power ${frame[7]}`);
    } else if (kind === 0x05 && frame.length === 16 && frame[6] === 2) {
      this.move(t, `outline ${u16(9 + 2)} x ${u16(13)} at ${u16(7)}, ${u16(9)}`);
    } else if (kind === 0x05 && frame.length === 16 && frame[6] === 0) this.move(t, 'outline off');
    else if (kind === 0x04 && frame.length === 22) {
      const [left, top, padded, height, width] = [u16(6), u16(8), u16(10), u16(12), u16(18)];
      const rowBytes = padded / 8;
      this.log(t, `image ${width} x ${height} at ${left}, ${top}`);
      if (u16(16) !== rowBytes * height) this.log(t, 'hazard: image size does not match its data');
      this.upload = {
        expected: rowBytes * height,
        data: [],
        stop: [0xff, 0xaa, 0x08, 0x02, 0x01, 0x01, 0x02, 0x55],
        done: (data, at) => {
          this.setImage(at, put => {
            for (let y = 0; y < height; y++) {
              // The head sweeps back on odd rows, so their pixels arrive reversed.
              for (let step = 0; step < padded; step++) {
                const byte = data[y * rowBytes + (step >> 3)];
                const x = y % 2 ? padded - 1 - step : step;
                if (byte >> (7 - step % 8) & 1) put(left + x, top + y);
              }
            }
          });
          this.start(at);
        },
      };
    } else return false;
    return true;
  }
}
