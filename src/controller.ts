/** Owns the connection, machine state and safety rules, independent of the UI. */

import { BitmapError, MonoBitmap, type Bytes } from './bitmap';
import {
  createProtocol,
  type ActionParameters,
  type BaseProtocol,
  type BurnSettings,
  type JobOutcome,
  type ProtocolInfo,
  type ProtocolName,
  type ProtocolOptions,
} from './protocols';
import type { Transport } from './transport';

export class ControllerError extends Error {}

export interface JobRequest {
  width: number;
  height: number;
  pixels: Uint8Array;
  left?: number;
  top?: number;
  burnTime: number;
  power: number;
  idlePower: number;
}

export interface Status {
  connected: boolean;
  uploading: boolean;
  deviceRunning: boolean;
  paused: boolean;
  phase: string;
  sent: number;
  total: number;
  error: string | null;
  verified: boolean;
  machineMode: number | null;
  lastCommandHex: string;
  lastCommandReplyHex: string;
  prepared: boolean;
  protocol: ProtocolName | null;
  protocolInfo: ProtocolInfo | null;
}

export type ActiveJob = 'running' | 'paused' | null;

/**
 * Remembers across page reloads that a job may be active. The controller
 * cannot report this, and a reload loses everything the page knew.
 */
export interface JobMemory {
  load(): ActiveJob;
  save(job: ActiveJob): void;
}

const DISCONNECTED = {
  connected: false,
  uploading: false,
  deviceRunning: false,
  paused: false,
  phase: 'Disconnected',
  sent: 0,
  total: 0,
  error: null,
  verified: false,
  machineMode: null,
  lastCommandHex: '',
  lastCommandReplyHex: '',
  prepared: false,
};

const hex = (data: Uint8Array) => [...data].map(value => value.toString(16).padStart(2, '0')).join(' ');
const hexPackets = (packets: Bytes[]) => packets.map(hex).join(' · ');
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

interface Job {
  protocol: BaseProtocol;
  bitmap: MonoBitmap;
  settings: BurnSettings;
}

/** `Port` is whatever the transport factory opens; a SerialPort in the app. */
export class Controller<Port> {
  private state: Omit<Status, 'protocol' | 'protocolInfo'> = { ...DISCONNECTED };
  private transport: Transport | null = null;
  private protocol: BaseProtocol | null = null;
  private prepared: Job | null = null;
  private cancelRequested = false;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly openTransport: (port: Port, onLost: () => void) => Promise<Transport>,
    private readonly memory: JobMemory,
    private readonly onChange: (status: Status) => void = () => {},
    private readonly protocolOptions: ProtocolOptions = {},
  ) {}

  status(): Status {
    return {
      ...this.state,
      protocol: this.protocol?.name ?? null,
      protocolInfo: this.protocol?.info ?? null,
    };
  }

  private update(changes: Partial<typeof this.state>): void {
    Object.assign(this.state, changes);
    this.onChange(this.status());
  }

  /** Run tasks one at a time so packets and replies never interleave. */
  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task);
    this.queue = result.catch(() => {});
    return result;
  }

  private connectedProtocol(): BaseProtocol {
    if (!this.protocol) throw new ControllerError('connect to the engraver first');
    return this.protocol;
  }

  async connect(port: Port, name: ProtocolName): Promise<void> {
    if (this.state.uploading) throw new ControllerError('cannot reconnect while an image is uploading');
    return this.exclusive(async () => {
      await this.closeTransport();
      let lost = false;
      let transport: Transport | null = null;
      transport = await this.openTransport(port, () => {
        lost = true;
        if (transport && this.transport === transport) this.connectionLost();
      });
      let protocol: BaseProtocol;
      try {
        protocol = createProtocol(name, transport, this.protocolOptions);
        await protocol.initialize();
        if (lost) throw new ControllerError('the serial connection was lost');
      } catch (error) {
        await transport.close().catch(() => {});
        throw error;
      }
      this.transport = transport;
      this.protocol = protocol;
      const verified = protocol.machineMode !== null;
      // The controller cannot say whether it is idle. If an earlier session
      // left a job active, require Stop before anything that could disturb it.
      const activeJob = this.memory.load();
      const connected = verified
        ? `Detected DK-8-KZ mode ${protocol.machineMode}`
        : `Connected using ${protocol.info.label}`;
      this.update({
        ...DISCONNECTED,
        connected: true,
        deviceRunning: activeJob === 'running',
        paused: activeJob === 'paused',
        phase: activeJob
          ? `${connected}. An earlier job may still be active; press Stop when it is finished`
          : connected,
        verified,
        machineMode: protocol.machineMode,
      });
    });
  }

  async disconnect(): Promise<void> {
    if (this.state.uploading) {
      this.cancelRequested = true;
      throw new ControllerError('stop requested; wait for upload cancellation before disconnecting');
    }
    return this.exclusive(() => this.closeTransport());
  }

  private async closeTransport(): Promise<void> {
    const transport = this.transport;
    this.forgetConnection(null);
    await transport?.close().catch(() => {});
  }

  private connectionLost(): void {
    const transport = this.transport;
    this.forgetConnection('The USB connection to the engraver was lost. A job that had already started may still be running; use the power switch if needed.');
    void transport?.close().catch(() => {});
  }

  private forgetConnection(error: string | null): void {
    this.transport = null;
    this.protocol = null;
    this.prepared = null;
    this.update({ ...DISCONNECTED, error });
  }

  async action(name: string, parameters: ActionParameters, safetyAcknowledged: boolean): Promise<void> {
    const protocol = this.connectedProtocol();
    if (name === 'outline' && !safetyAcknowledged) {
      throw new ControllerError('confirm the laser safety checklist before using outline');
    }
    if (this.state.uploading) {
      if (name !== 'stop') {
        throw new ControllerError('only Stop is available while an image is uploading');
      }
      // The upload holds the queue, so signal it directly.
      this.cancelRequested = true;
      this.update({ phase: 'Stopping upload safely' });
      return;
    }
    return this.exclusive(async () => {
      if (this.protocol !== protocol) throw new ControllerError('connect to the engraver first');
      // A paused job can still be resumed, so moving the head would offset the
      // rest of the burn. Only Stop makes the controller idle.
      if (name === 'point' && (this.state.deviceRunning || this.state.paused)) {
        throw new ControllerError('stop the current engraving before moving the positioning laser');
      }
      const reply = await protocol.action(name, parameters);
      if (this.protocol !== protocol) return;
      const changes: Partial<typeof this.state> = {
        error: null,
        phase: `Sent ${name} command`,
        lastCommandReplyHex: hex(reply),
        lastCommandHex: hexPackets(protocol.lastActionPackets),
      };
      if (name === 'stop') {
        this.memory.save(null);
        Object.assign(changes, { deviceRunning: false, paused: false, phase: 'Stopped' });
      } else if (name === 'pause') {
        this.memory.save('paused');
        Object.assign(changes, { deviceRunning: false, paused: true, phase: 'Paused' });
      } else if (name === 'resume') {
        this.memory.save('running');
        Object.assign(changes, { deviceRunning: true, paused: false, phase: 'Resumed' });
      }
      this.update(changes);
    });
  }

  /** Upload if needed and start engraving. Failures are reported in the status. */
  async startJob(request: JobRequest, safetyAcknowledged: boolean): Promise<void> {
    const protocol = this.connectedProtocol();
    if (protocol.info.engrave === false) {
      throw new ControllerError(
        'engraving upload is not implemented for this detected controller profile',
      );
    }
    if (!safetyAcknowledged) {
      throw new ControllerError('confirm the laser safety checklist before engraving');
    }
    if (this.state.uploading) throw new ControllerError('an image is already uploading');
    const job = this.parseJob(protocol, request);
    const reuse = this.state.prepared && this.isPrepared(job);
    return this.runJob(job, {
      phase: reuse ? 'Starting prepared image' : 'Preparing upload',
      failurePhase: 'Job failed',
      starts: true,
      keepPrepared: reuse,
      send: async options => {
        if (!reuse) return protocol.burn(job.bitmap, job.settings, options);
        await protocol.startPrepared(job.settings, options.progress);
        return 'completed';
      },
    });
  }

  /** Upload an image for positioning, without starting it. */
  async prepareJob(request: JobRequest): Promise<void> {
    const protocol = this.connectedProtocol();
    if (!protocol.info.prepare) {
      throw new ControllerError('positioning upload is not supported by this controller profile');
    }
    if (this.state.uploading) throw new ControllerError('an image is already uploading');
    if (this.state.deviceRunning) {
      throw new ControllerError('stop or pause engraving before preparing a positioning image');
    }
    const job = this.parseJob(protocol, request);
    return this.runJob(job, {
      phase: 'Preparing positioning image',
      failurePhase: 'Positioning upload failed',
      starts: false,
      keepPrepared: false,
      send: options => protocol.prepare(job.bitmap, job.settings, options),
    });
  }

  private runJob(job: Job, plan: {
    phase: string;
    failurePhase: string;
    starts: boolean;
    keepPrepared: boolean;
    send: (options: {
      cancelled: () => boolean;
      progress: (sent: number, total: number, phase: string) => void;
    }) => Promise<JobOutcome>;
  }): Promise<void> {
    const { protocol } = job;
    // Set before the first await, so nothing can slip in ahead of the upload.
    this.cancelRequested = false;
    if (!plan.keepPrepared) this.prepared = null;
    this.update({
      uploading: true,
      deviceRunning: false,
      phase: plan.phase,
      sent: 0,
      total: plan.keepPrepared ? 0 : job.bitmap.data.length,
      error: null,
      prepared: plan.keepPrepared,
    });
    // A lost connection resets the state; a job from before must not touch it.
    const current = () => this.protocol === protocol;
    return this.exclusive(async () => {
      let started = false;
      try {
        if (!current()) return;
        if (this.cancelRequested) {
          await protocol.action('stop');
          if (current()) this.jobStopped();
          return;
        }
        if (plan.starts) this.memory.save('running');
        const outcome = await plan.send({
          cancelled: () => this.cancelRequested || !current(),
          progress: (sent, total, phase) => {
            if (current()) this.update({ sent, total, phase });
          },
        });
        started = plan.starts && outcome === 'completed';
        if (this.cancelRequested && current()) {
          // Stop arrived after the last cancellation check, possibly after the
          // start command. Actually stop instead of only saying so.
          if (outcome === 'completed') await protocol.action('stop');
          if (current()) this.jobStopped();
          return;
        }
        if (!current()) return;
        if (protocol.info.prepare) this.prepared = job;
        this.update(started
          ? {
            deviceRunning: true,
            paused: false,
            phase: 'Engraving started',
            prepared: true,
            lastCommandReplyHex: '',
            lastCommandHex: hexPackets(protocol.lastActionPackets),
          }
          : { phase: 'Image ready for positioning', prepared: true });
      } catch (error) {
        if (!current()) return;
        // Stop was only a request during the upload. The failure must not lose
        // it: an unresponsive controller may be busy with an unknown job.
        if (this.cancelRequested && await this.trySendStop(protocol)) {
          if (current()) this.jobStopped();
          return;
        }
        if (!current()) return;
        this.prepared = null;
        this.update({
          deviceRunning: started,
          phase: plan.failurePhase,
          error: errorText(error),
          prepared: false,
        });
      } finally {
        if (current()) this.update({ uploading: false });
      }
    });
  }

  private async trySendStop(protocol: BaseProtocol): Promise<boolean> {
    try {
      await protocol.action('stop');
      return true;
    } catch {
      return false;
    }
  }

  private jobStopped(): void {
    this.memory.save(null);
    this.prepared = null;
    this.update({ deviceRunning: false, paused: false, phase: 'Stopped', prepared: false });
  }

  /** Whether the controller's framebuffer already holds exactly this image. */
  private isPrepared(job: Job): boolean {
    const held = this.prepared;
    return held !== null
      && held.bitmap.width === job.bitmap.width
      && held.bitmap.height === job.bitmap.height
      && held.settings.left === job.settings.left
      && held.settings.top === job.settings.top
      && held.bitmap.data.every((value, index) => value === job.bitmap.data[index]);
  }

  private parseJob(protocol: BaseProtocol, request: JobRequest): Job {
    const { burnTime, power, idlePower, left, top } = request;
    const numbers = [burnTime, power, idlePower, left ?? 0, top ?? 0];
    if (!numbers.every(Number.isInteger)) {
      throw new ControllerError('invalid image: settings must be whole numbers');
    }
    try {
      return {
        protocol,
        bitmap: MonoBitmap.create(request.width, request.height, request.pixels, protocol.info),
        settings: { burnTime, power, idlePower, left, top },
      };
    } catch (error) {
      if (error instanceof BitmapError) throw new ControllerError(`invalid image: ${error.message}`);
      throw error;
    }
  }
}
