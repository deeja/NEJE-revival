/** Known serial protocols used by NEJE DK-8-KZ firmware revisions. */

import {
  encodeClassicUpload,
  encodeDk8V40Mode4,
  encodeExtendedPixels,
  type Bytes,
  type MonoBitmap,
} from './bitmap';
import { sleep as defaultSleep } from './timer';
import type { Transport, WriteOptions } from './transport';

export class ProtocolError extends Error {}

export interface BurnSettings {
  burnTime: number;
  power: number;
  idlePower: number;
  left?: number;
  top?: number;
}

export interface ProtocolInfo {
  label: string;
  maxWidth: number;
  maxHeight: number;
  power: boolean;
  pause: boolean;
  outline: boolean;
  home: boolean;
  center: boolean;
  jog: boolean;
  /** Absolute movement of the idle positioning laser. */
  point?: boolean;
  /** Movement commands change the artwork origin. */
  placement?: boolean;
  /** Uploading is verified for this controller. Missing means yes. */
  engrave?: boolean;
  /** The controller retains an uploaded image until it is started. */
  prepare?: boolean;
}

export type ProtocolName = 'dk8-official' | 'classic-v1' | 'classic-v2' | 'classic-v3' | 'extended-kz';

const CLASSIC_INFO = {
  maxWidth: 512,
  maxHeight: 512,
  power: false,
  pause: true,
  outline: true,
  home: true,
  center: true,
  jog: true,
};

export const PROTOCOL_INFO: Record<ProtocolName, ProtocolInfo> = {
  'dk8-official': {
    label: 'DK-8-KZ official (auto-detect)',
    maxWidth: 550,
    maxHeight: 550,
    power: false,
    pause: true,
    outline: true,
    home: true,
    center: true,
    // These controls move the low-power positioning point by changing the
    // artwork origin, exactly as the official v4.2 application does.
    jog: true,
    point: true,
    placement: true,
    engrave: false,
    prepare: false,
  },
  'classic-v1': { label: 'Classic v1', ...CLASSIC_INFO },
  'classic-v2': { label: 'Classic v2', ...CLASSIC_INFO },
  'classic-v3': { label: 'Classic v3', ...CLASSIC_INFO },
  'extended-kz': {
    label: 'KZ framed (2019+)',
    maxWidth: 490,
    maxHeight: 490,
    power: true,
    pause: true,
    outline: true,
    home: false,
    center: false,
    jog: false,
  },
};

export type ActionParameters = Partial<Record<'width' | 'height' | 'left' | 'top' | 'x' | 'y', number>>;

export interface JobOptions {
  cancelled: () => boolean;
  progress: (sent: number, total: number, phase: string) => void;
}

/**
 * `stopped` means the job was cancelled and the stop command was sent.
 * `completed` means every command was sent, even if a cancel arrived late.
 */
export type JobOutcome = 'completed' | 'stopped';

export interface ProtocolOptions {
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const bytes = (...values: number[]): Bytes => new Uint8Array(values);

function required(parameters: ActionParameters, name: keyof ActionParameters): number {
  const value = parameters[name];
  if (value === undefined || !Number.isInteger(value)) {
    throw new ProtocolError(`${name} must be a whole number`);
  }
  return value;
}

export abstract class BaseProtocol {
  abstract readonly name: ProtocolName;
  machineMode: number | null = null;
  lastActionPackets: Bytes[] = [];
  protected readonly sleep: (ms: number) => Promise<void>;
  protected readonly now: () => number;

  constructor(protected readonly transport: Transport, options: ProtocolOptions = {}) {
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? (() => performance.now());
  }

  get info(): ProtocolInfo {
    return PROTOCOL_INFO[this.name];
  }

  async initialize(): Promise<Bytes> {
    return bytes();
  }

  abstract action(name: string, parameters?: ActionParameters): Promise<Bytes>;

  abstract burn(bitmap: MonoBitmap, settings: BurnSettings, options: JobOptions): Promise<JobOutcome>;

  async prepare(_bitmap: MonoBitmap, _settings: BurnSettings, _options: JobOptions): Promise<JobOutcome> {
    throw new ProtocolError(`positioning upload is not supported by ${this.info.label}`);
  }

  async startPrepared(_settings: BurnSettings, _progress: JobOptions['progress']): Promise<void> {
    throw new ProtocolError(`starting a prepared image is not supported by ${this.info.label}`);
  }

  protected async stopJob(): Promise<JobOutcome> {
    await this.action('stop');
    return 'stopped';
  }
}

type Direction = 'up' | 'down' | 'left' | 'right';

const isDirection = (name: string): name is Direction => ['up', 'down', 'left', 'right'].includes(name);

abstract class ClassicProtocol extends BaseProtocol {
  protected readonly actions: Record<string, Bytes> = {
    start: bytes(0xf1),
    pause: bytes(0xf2),
    home: bytes(0xf3),
    outline: bytes(0xf4),
    reset: bytes(0xf9),
    center: bytes(0xfb),
  };
  protected readonly noResume: string = 'classic firmware has no verified resume command';
  protected readonly erasePacket: Bytes = new Uint8Array(8).fill(0xfe);
  protected readonly eraseWaitMs: number = 6000;
  protected readonly invertedUpload: boolean = false;

  protected abstract jogPacket(direction: Direction): Bytes;

  protected burnTimePacket(burnTime: number): Bytes {
    return bytes(burnTime);
  }

  async action(name: string, _parameters: ActionParameters = {}): Promise<Bytes> {
    if (name === 'resume') throw new ProtocolError(this.noResume);
    const command = name === 'stop' ? 'reset' : name;
    const packet = isDirection(command) ? this.jogPacket(command) : this.actions[command];
    if (!packet) throw new ProtocolError(`unknown or unsupported action: ${command}`);
    await this.transport.write(packet);
    return bytes();
  }

  async burn(
    bitmap: MonoBitmap,
    settings: BurnSettings,
    { cancelled, progress }: JobOptions,
  ): Promise<JobOutcome> {
    const upload = encodeClassicUpload(bitmap, this.invertedUpload);
    progress(0, upload.length, 'Erasing device memory');
    await this.transport.write(this.erasePacket);
    await this.sleep(this.eraseWaitMs);
    if (cancelled()) return this.stopJob();

    const sent = await this.transport.write(upload, {
      cancelled,
      progress: (done, total) => progress(done, total, 'Uploading bitmap'),
    });
    if (sent !== upload.length || cancelled()) return this.stopJob();
    progress(upload.length, upload.length, 'Starting engraving');
    if (settings.burnTime < 1 || settings.burnTime > 240) {
      throw new ProtocolError('classic burn time must be from 1 to 240');
    }
    await this.transport.write(this.burnTimePacket(settings.burnTime));
    await this.transport.write(this.actions.start);
    return 'completed';
  }
}

export class ClassicV1 extends ClassicProtocol {
  readonly name = 'classic-v1';

  protected jogPacket(direction: Direction): Bytes {
    return bytes({ up: 0xf5, down: 0xf6, left: 0xf7, right: 0xf8 }[direction]);
  }
}

const JOG_VALUES = { up: 1, down: 2, left: 3, right: 4 };

export class ClassicV2 extends ClassicProtocol {
  readonly name = 'classic-v2';

  protected jogPacket(direction: Direction): Bytes {
    return bytes(0xf5, JOG_VALUES[direction]);
  }
}

export class ClassicV3 extends ClassicProtocol {
  readonly name = 'classic-v3';
  protected override readonly actions: Record<string, Bytes> = {
    start: bytes(0xff, 0x01, 0x01, 0x00),
    pause: bytes(0xff, 0x01, 0x02, 0x00),
    home: bytes(0xf3),
    reset: bytes(0xff, 0x04, 0x01, 0x00),
    center: bytes(0xff, 0x02, 0x01, 0x00),
    outline: bytes(0xff, 0x02, 0x02, 0x00),
  };
  protected override readonly noResume = 'classic v3 has no verified resume command';
  protected override readonly erasePacket = bytes(0xff, 0x06, 0x01, 0x00);
  protected override readonly eraseWaitMs = 50;
  protected override readonly invertedUpload = true;

  protected jogPacket(direction: Direction): Bytes {
    return bytes(0xff, 0x03, JOG_VALUES[direction], 0x00);
  }

  protected override burnTimePacket(burnTime: number): Bytes {
    return bytes(0xff, 0x05, burnTime, 0x00);
  }
}

type ControlStyle = 'direct' | 'geometry';

interface MachineProfile {
  mode: number;
  workSize: number;
  controlStyle: ControlStyle;
}

/**
 * Protocols used by NEJE's official DK-8-KZ v4.0/v4.2 apps.
 *
 * The controller exchanges four-byte status frames and uses seven-byte
 * base-100 coordinate frames. This is distinct from both EzGraver's older
 * protocols and the later `FF AA ... 55` KZ3000 framed protocol.
 */
export class DK8Official extends BaseProtocol {
  readonly name = 'dk8-official';

  private static readonly SIMPLE_ACTIONS: Record<string, Bytes> = {
    pause: bytes(0xff, 0x01, 0x02, 0x00),
    resume: bytes(0xff, 0x01, 0x01, 0x00),
    stop: bytes(0xff, 0x04, 0x01, 0x00),
    'outline-stop': bytes(0xff, 0x02, 0x01, 0x00),
  };
  private static readonly START = bytes(0xff, 0x01, 0x01, 0x00);
  private static readonly OUTLINE = bytes(0xff, 0x02, 0x02, 0x00);

  // v4.0 profile numbers and behavior. v4.2 renumbered profiles 5-8 as
  // modes 1-4, but retained their geometry command path.
  private static readonly SIGNATURES: Record<string, MachineProfile> = {
    '0a01': { mode: 1, workSize: 490, controlStyle: 'direct' },
    '0b01': { mode: 2, workSize: 490, controlStyle: 'direct' },
    '0d01': { mode: 3, workSize: 490, controlStyle: 'direct' },
    '0100': { mode: 4, workSize: 550, controlStyle: 'direct' },
    '0b02': { mode: 5, workSize: 490, controlStyle: 'geometry' },
    '0d02': { mode: 6, workSize: 490, controlStyle: 'geometry' },
    '010a': { mode: 7, workSize: 550, controlStyle: 'geometry' },
    '0e01': { mode: 8, workSize: 2000, controlStyle: 'geometry' },
  };

  private workSize: number | null = null;
  private controlStyle: ControlStyle | null = null;

  override get info(): ProtocolInfo {
    const result = { ...PROTOCOL_INFO[this.name] };
    if (this.workSize !== null) {
      result.maxWidth = this.workSize;
      result.maxHeight = this.workSize;
    }
    if (this.controlStyle === 'direct') {
      result.placement = false;
      result.home = false;
      result.center = false;
      result.jog = true;
      // This fixed-frame upload is verified from the official v4.0 mode-4
      // branch. Other old profiles remain locked.
      result.engrave = this.machineMode === 4;
      result.prepare = this.machineMode === 4;
    }
    return result;
  }

  /** Complete four-byte controller frames in a byte stream. */
  private static* frames(data: Uint8Array): Generator<Uint8Array> {
    let offset = 0;
    while (offset <= data.length - 4) {
      const marker = data.indexOf(0xff, offset);
      if (marker < 0 || marker > data.length - 4) return;
      yield data.subarray(marker, marker + 4);
      offset = marker + 4;
    }
  }

  private static hasResponse(data: Uint8Array, command: number, data1?: number, data2?: number): boolean {
    for (const frame of DK8Official.frames(data)) {
      if (frame[1] === command
        && (data1 === undefined || frame[2] === data1)
        && (data2 === undefined || frame[3] === data2)) return true;
    }
    return false;
  }

  override async initialize(): Promise<Bytes> {
    // This is the exact connection probe sent by Form_LinkAssistant.Connect
    // in the official DK-8-KZ v4.2 program.
    await this.transport.write(bytes(0xff, 0x09, 0x00, 0x00));
    const handshake = await this.transport.readAvailable(600);
    // Response command 0x02 identifies the board.
    for (const frame of DK8Official.frames(handshake)) {
      if (frame[1] !== 0x02) continue;
      const key = [frame[2], frame[3]].map(value => value.toString(16).padStart(2, '0')).join('');
      const profile = DK8Official.SIGNATURES[key];
      if (profile) {
        this.machineMode = profile.mode;
        this.workSize = profile.workSize;
        this.controlStyle = profile.controlStyle;
        break;
      }
    }
    return handshake;
  }

  private static base100(value: number): [number, number] {
    if (value < 0 || value > 9999) throw new ProtocolError('coordinate must be from 0 to 9999');
    return [Math.floor(value / 100), value % 100];
  }

  private async sendPoint(x: number, y: number): Promise<Bytes[]> {
    const maximum = this.info.maxWidth;
    if (x < 0 || x >= maximum || y < 0 || y >= maximum) {
      throw new ProtocolError(`laser point must be inside the ${maximum}x${maximum} work area`);
    }
    const packets = [
      bytes(0xff, 0x0a, ...DK8Official.base100(x)),
      bytes(0xff, 0x0b, ...DK8Official.base100(y)),
    ];
    for (const packet of packets) await this.transport.write(packet);
    return packets;
  }

  private async sendGeometry(width: number, height: number, left: number, top: number): Promise<Bytes[]> {
    const maximum = this.info.maxWidth;
    if (width < 1 || width > maximum || height < 1 || height > maximum) {
      throw new ProtocolError(`image must be between 1x1 and ${maximum}x${maximum} pixels`);
    }
    if (left < 0 || top < 0 || left + width > maximum || top + height > maximum) {
      throw new ProtocolError(`image position falls outside the ${maximum}x${maximum} work area`);
    }
    // The official application rounds width up to a complete bitmap byte.
    const paddedWidth = Math.ceil(width / 8) * 8;
    const packets = [
      bytes(0xff, 0x6e, 0x01, ...DK8Official.base100(left), ...DK8Official.base100(top)),
      bytes(0xff, 0x6e, 0x02, ...DK8Official.base100(paddedWidth), ...DK8Official.base100(height)),
    ];
    for (const packet of packets) await this.transport.write(packet);
    return packets;
  }

  async action(name: string, parameters: ActionParameters = {}): Promise<Bytes> {
    // Remove delayed status bytes so the displayed reply belongs to this
    // action rather than to the connection probe.
    await this.transport.readAvailable(0);
    this.lastActionPackets = [];
    const send = async (packet: Bytes) => {
      await this.transport.write(packet);
      this.lastActionPackets.push(packet);
    };
    const sendGeometry = async () => {
      this.lastActionPackets.push(...await this.sendGeometry(
        required(parameters, 'width'),
        required(parameters, 'height'),
        required(parameters, 'left'),
        required(parameters, 'top'),
      ));
    };

    if (this.controlStyle === 'direct' && isDirection(name)) {
      await send(bytes(0xff, 0x03, JOG_VALUES[name], 0x00));
    } else if (name === 'point' && this.controlStyle) {
      // NEJE v4's "any point" tool sends absolute X and Y separately, using
      // base-100 coordinates from a click on its preview.
      this.lastActionPackets.push(
        ...await this.sendPoint(required(parameters, 'x'), required(parameters, 'y')),
      );
    } else if (this.controlStyle === 'direct' && name === 'outline') {
      // Exact old-profile *start preview* command from NEJE v4.0.
      await send(DK8Official.OUTLINE);
    } else if (this.controlStyle === 'direct' && name === 'outline-stop') {
      // v4.0 returns its absolute point to the origin before leaving preview,
      // then sends the preview-stop command.
      await send(bytes(0xff, 0x0a, 0x00, 0x00));
      await send(bytes(0xff, 0x0b, 0x00, 0x00));
      await send(DK8Official.SIMPLE_ACTIONS['outline-stop']);
    } else if (isDirection(name) || ['home', 'center', 'place'].includes(name)) {
      await sendGeometry();
    } else if (name === 'outline') {
      await sendGeometry();
      // Starts only the low-power rectangular positioning trace.
      await send(DK8Official.OUTLINE);
    } else {
      const packet = DK8Official.SIMPLE_ACTIONS[name];
      if (!packet) throw new ProtocolError(`unknown or unsupported action: ${name}`);
      await send(packet);
    }
    return this.transport.readAvailable(350);
  }

  private async requestBitmap(): Promise<boolean> {
    const deadline = this.now() + 3000;
    let received = bytes();
    for (;;) {
      const remaining = deadline - this.now();
      if (remaining <= 0) return false;
      const part = await this.transport.readAvailable(Math.min(150, remaining));
      const joined = new Uint8Array(received.length + part.length);
      joined.set(received);
      joined.set(part, received.length);
      received = joined;
      if (DK8Official.hasResponse(received, 0x05, 0x01, 0x00)) return true;
    }
  }

  private static checkBurnTime(burnTime: number): void {
    if (burnTime < 1 || burnTime > 240) {
      throw new ProtocolError('DK-8-KZ burn time must be from 1 to 240');
    }
  }

  async burn(bitmap: MonoBitmap, settings: BurnSettings, options: JobOptions): Promise<JobOutcome> {
    const { cancelled, progress } = options;
    DK8Official.checkBurnTime(settings.burnTime);
    if (this.controlStyle === 'direct') {
      if (await this.prepare(bitmap, settings, options) === 'stopped') return 'stopped';
      if (cancelled()) return this.stopJob();
      await this.startPrepared(settings, progress);
      return 'completed';
    }

    const maximum = this.info.maxWidth;
    await this.sendGeometry(
      bitmap.width,
      bitmap.height,
      settings.left ?? Math.floor((maximum - bitmap.width) / 2),
      settings.top ?? Math.floor((maximum - bitmap.height) / 2),
    );
    const pixels = encodeExtendedPixels(bitmap);
    await this.transport.write(bytes(0xff, 0x05, settings.burnTime, 0x00));
    await this.transport.write(bytes(0xff, 0x0e, 0x00, 0x01));
    await this.sleep(20);
    await this.transport.setBaudRate(115_200);
    await this.sleep(20);
    await this.transport.write(bytes(0xff, 0x06, 0x01, 0x01));
    const request = await this.transport.readAvailable(1000);
    if (!DK8Official.hasResponse(request, 0x05)) {
      throw new ProtocolError('controller did not request bitmap data; engraving was not started');
    }
    progress(0, pixels.length, 'Uploading bitmap');
    const sent = await this.transport.write(pixels, {
      cancelled,
      progress: (done, total) => progress(done, total, 'Uploading bitmap'),
    });
    if (sent !== pixels.length || cancelled()) return this.stopJob();
    const completed = await this.transport.readAvailable(1000);
    if (!DK8Official.hasResponse(completed, 0x06)) {
      throw new ProtocolError(
        'bitmap was sent, but the controller did not confirm it; engraving was not started',
      );
    }
    await this.transport.write(DK8Official.START);
    progress(pixels.length, pixels.length, 'Engraving started on the device');
    return 'completed';
  }

  /** Start the mode-4 bitmap already retained by the controller. */
  override async startPrepared(settings: BurnSettings, progress: JobOptions['progress']): Promise<void> {
    if (this.controlStyle !== 'direct' || this.machineMode !== 4) {
      throw new ProtocolError('prepared-image start is implemented only for DK-8-KZ mode 4');
    }
    DK8Official.checkBurnTime(settings.burnTime);
    const burnTimePacket = bytes(0xff, 0x05, settings.burnTime, 0x00);
    this.lastActionPackets = [burnTimePacket, DK8Official.START];
    await this.transport.write(burnTimePacket);
    await this.sleep(20);
    await this.transport.write(DK8Official.START);
    progress(0, 0, 'Engraving started on the device');
  }

  override async prepare(
    bitmap: MonoBitmap,
    settings: BurnSettings,
    { cancelled, progress }: JobOptions,
  ): Promise<JobOutcome> {
    if (this.controlStyle !== 'direct' || this.machineMode !== 4) {
      throw new ProtocolError('positioning upload is implemented only for DK-8-KZ mode 4');
    }
    DK8Official.checkBurnTime(settings.burnTime);
    const pixels = encodeDk8V40Mode4(bitmap, settings.left, settings.top);
    // The official mode-4 Send Image path issues this request by itself. Burn
    // time is a separate setting and sending it immediately first can prevent
    // older controllers from entering their bitmap receive state.
    await this.transport.write(bytes(0xff, 0x06, 0x01, 0x00));
    if (!await this.requestBitmap()) {
      throw new ProtocolError('controller did not request mode-4 bitmap data');
    }
    const uploading = 'Uploading image for positioning';
    progress(0, pixels.length, uploading);
    const sent = await this.transport.write(pixels, {
      cancelled,
      progress: (done, total) => progress(done, total, uploading),
    });
    if (sent !== pixels.length || cancelled()) return this.stopJob();
    // Some early mode-4 controllers retain the complete framebuffer but do not
    // emit the final FF 0B confirmation used by later revisions. The transfer
    // is still safe to use because it began only after the device's explicit
    // FF 05 01 00 request and write() sent every byte. A short or cancelled
    // write above remains a hard failure and can never start.
    const completed = await this.transport.readAvailable(1000);
    progress(pixels.length, pixels.length, DK8Official.hasResponse(completed, 0x0b)
      ? 'Image ready for positioning'
      : 'Image transferred; controller omitted final confirmation');
    return 'completed';
  }
}

const u16 = (value: number): [number, number] => [value >> 8, value & 0xff];

export class ExtendedKZ extends BaseProtocol {
  readonly name = 'extended-kz';

  private static readonly WORK_SIZE = 490;
  private static readonly SIMPLE_ACTIONS: Record<string, Bytes> = {
    pause: bytes(0xff, 0xaa, 0x08, 0x02, 0x01, 0x01, 0x00, 0x55),
    resume: bytes(0xff, 0xaa, 0x08, 0x02, 0x01, 0x01, 0x01, 0x55),
    stop: bytes(0xff, 0xaa, 0x08, 0x02, 0x01, 0x01, 0x02, 0x55),
  };

  private write(data: Bytes, options: WriteOptions = {}): Promise<number> {
    return this.transport.write(data, { paceMs: 3, ...options });
  }

  override async initialize(): Promise<Bytes> {
    await this.write(bytes(0xff, 0x09, 0x5a, 0xa5));
    const first = await this.transport.readAvailable(1000);
    await this.write(bytes(0xff, 0xaa, 0x08, 0x01, 0x01, 0x5a, 0xa5, 0x55));
    const second = await this.transport.readAvailable(1000);
    return bytes(...first, ...second);
  }

  private static settingsPacket({ burnTime, power, idlePower }: BurnSettings): Bytes {
    if (burnTime < 1 || burnTime > 100) throw new ProtocolError('KZ burn time must be from 1 to 100 ms');
    if (power < 1 || power > 100) throw new ProtocolError('KZ laser power must be from 1 to 100 percent');
    if (idlePower < 1 || idlePower > 10) throw new ProtocolError('KZ idle laser power must be from 1 to 10');
    return bytes(0xff, 0xaa, 0x0b, 0x03, 0x01, burnTime, power, idlePower, 0, 0, 0x55);
  }

  private static bitmapHeader(bitmap: MonoBitmap, settings: BurnSettings): Bytes {
    const size = ExtendedKZ.WORK_SIZE;
    if (bitmap.width > size || bitmap.height > size) {
      throw new ProtocolError('KZ framed firmware accepts at most 490x490 pixels');
    }
    const left = settings.left ?? Math.floor((size - bitmap.width) / 2);
    const top = settings.top ?? Math.floor((size - bitmap.height) / 2);
    if (left < 0 || left > size - bitmap.width) {
      throw new ProtocolError(`X position must be from 0 to ${size - bitmap.width}`);
    }
    if (top < 0 || top > size - bitmap.height) {
      throw new ProtocolError(`Y position must be from 0 to ${size - bitmap.height}`);
    }
    return bytes(
      0xff, 0xaa, 0x16, 0x04, 0x02, 0x01,
      ...u16(left),
      ...u16(top),
      ...u16(bitmap.bytesPerRow * 8),
      ...u16(bitmap.height),
      0x00, 0x00,
      ...u16(bitmap.bytesPerRow * bitmap.height),
      ...u16(bitmap.width),
      0x10, 0x55,
    );
  }

  private static outlinePacket(parameters: ActionParameters): Bytes {
    const size = ExtendedKZ.WORK_SIZE;
    const width = required(parameters, 'width');
    const height = required(parameters, 'height');
    if (width < 1 || width > size || height < 1 || height > size) {
      throw new ProtocolError('outline must be between 1x1 and 490x490 pixels');
    }
    const left = parameters.left ?? Math.floor((size - width) / 2);
    const top = parameters.top ?? Math.floor((size - height) / 2);
    if (left < 0 || left > size - width || top < 0 || top > size - height) {
      throw new ProtocolError('outline position falls outside the 490x490 work area');
    }
    return bytes(
      0xff, 0xaa, 0x10, 0x05, 0x01, 0x50, 0x02,
      ...u16(left), ...u16(top), ...u16(width), ...u16(height),
      0x55,
    );
  }

  async action(name: string, parameters: ActionParameters = {}): Promise<Bytes> {
    let packet: Bytes | undefined;
    if (name === 'outline') packet = ExtendedKZ.outlinePacket(parameters);
    else if (name === 'outline-stop') {
      packet = bytes(0xff, 0xaa, 0x10, 0x05, 0x01, 0x50, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x55);
    } else packet = ExtendedKZ.SIMPLE_ACTIONS[name];
    if (!packet) throw new ProtocolError(`unknown or unsupported action: ${name}`);
    await this.write(packet);
    return this.transport.readAvailable(500);
  }

  async burn(
    bitmap: MonoBitmap,
    settings: BurnSettings,
    { cancelled, progress }: JobOptions,
  ): Promise<JobOutcome> {
    const pixels = encodeExtendedPixels(bitmap);
    progress(0, pixels.length, 'Initializing controller');
    await this.initialize();
    if (cancelled()) return this.stopJob();
    await this.write(ExtendedKZ.settingsPacket(settings));
    await this.write(ExtendedKZ.bitmapHeader(bitmap, settings));
    const sent = await this.write(pixels, {
      cancelled,
      progress: (done, total) => progress(done, total, 'Uploading bitmap (engraving starts after upload)'),
    });
    if (sent !== pixels.length || cancelled()) return this.stopJob();
    progress(pixels.length, pixels.length, 'Engraving started on the device');
    return 'completed';
  }
}

const PROTOCOLS = {
  'dk8-official': DK8Official,
  'classic-v1': ClassicV1,
  'classic-v2': ClassicV2,
  'classic-v3': ClassicV3,
  'extended-kz': ExtendedKZ,
};

export function createProtocol(
  name: ProtocolName,
  transport: Transport,
  options?: ProtocolOptions,
): BaseProtocol {
  return new PROTOCOLS[name](transport, options);
}
