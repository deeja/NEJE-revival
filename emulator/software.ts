/** Runs the old and new software through the same steps on the emulator. */

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Controller, type ActiveJob, type JobRequest, type Status } from '../src/controller';
import type { ActionParameters, ProtocolName } from '../src/protocols';
import { WebSerialTransport } from '../src/transport';
import { Machine, type Board, type Faults, type JobState } from './machine';
import { VirtualClock, VirtualPort } from './web_serial_port';

/**
 * The last version of the Python app on main before the fixes and the port, and
 * the one verified on a real DK-8-KZ.
 */
export const OLD_VERSION = 'ca80517661481b04b25d1a43d78d423260e438de';

export interface Artwork {
  width: number;
  height: number;
  pixels: Uint8Array;
  left?: number;
  top?: number;
  burnTime: number;
  power?: number;
}

export interface Interrupt {
  do: 'stop' | 'unplug';
  /** Once this many bytes have been written during the step. */
  afterBytes?: number;
  /** Right after this exact command, in hex. */
  onCommand?: string;
}

export type Step = (
  | { do: 'connect'; protocol: ProtocolName }
  | { do: 'disconnect' }
  | { do: 'wait'; ms: number }
  | { do: 'action'; name: string; parameters?: ActionParameters; acknowledged?: boolean }
  | { do: 'prepare'; artwork: Artwork }
  | { do: 'start'; artwork: Artwork; acknowledged?: boolean }
) & { interrupt?: Interrupt };

export interface StepResult {
  error: string | null;
  status: Record<string, unknown>;
  job: JobState;
  rowsBurned: number;
}

export interface Run {
  machine: Machine;
  steps: StepResult[];
}

export interface Session {
  board: Board;
  faults?: Faults;
  steps: Step[];
}

const git = (...args: string[]) => execFileSync('git', args, { maxBuffer: 1 << 26 });

/** Copy a directory of the old version out of git. Fails if history is missing. */
export function extractOldVersion(): string {
  const target = mkdtempSync(join(tmpdir(), 'neje-old-'));
  const files = git('ls-tree', '-r', '--name-only', '--full-tree', OLD_VERSION, 'neje_control/')
    .toString().trim().split('\n');
  for (const file of files) {
    const path = join(target, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, git('show', `${OLD_VERSION}:${file}`));
  }
  return target;
}

interface Message {
  kind: string;
  t: number;
  writes: [number, string][];
  [field: string]: any;
}

/** Applies messages from old_software.py to a machine. */
export function serveMachine(machine: Machine, message: Message): object {
  for (const [t, data] of message.writes) machine.write(t, Buffer.from(data, 'hex'));
  const { kind, t } = message;
  if (kind === 'open') machine.open(t, message as never);
  else if (kind === 'signals') machine.signals(t, message.dtr, message.rts);
  else if (kind === 'close') machine.close(t);
  else if (kind === 'read') return { data: Buffer.from(machine.read(t)).toString('hex') };
  return {};
}

export class OldSoftware {
  readonly source = extractOldVersion();
  private readonly process: ChildProcess;
  private onMessage: (message: Message) => object = () => ({});
  private fail: (error: Error) => void = () => {};

  constructor(serve = false) {
    const script = fileURLToPath(new URL('./old_software.py', import.meta.url));
    const python = process.env.PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3');
    this.process = spawn(python, [script, this.source, ...(serve ? ['--serve'] : [])], {
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const failed = (reason: string) => this.fail(new Error(`the old software ${reason}`));
    this.process.on('error', error => failed(`could not start: ${error.message}`));
    this.process.on('exit', code => failed(`exited with code ${code}`));
    createInterface({ input: this.process.stdout! }).on('line', line => {
      try {
        this.send(this.onMessage(JSON.parse(line)));
      } catch (error) {
        this.fail(error as Error);
      }
    });
  }

  private send(value: unknown): void {
    this.process.stdin!.write(`${JSON.stringify(value)}\n`);
  }

  /** Serve its web API on the emulator; resolves with the port. */
  listen(machine: () => Machine): Promise<number> {
    return new Promise((resolve, reject) => {
      this.fail = reject;
      this.onMessage = message => {
        if (message.kind === 'listening') resolve(message.port);
        return serveMachine(machine(), message);
      };
    });
  }

  run(session: Session): Promise<Run> {
    const machine = new Machine(session.board, session.faults);
    const steps: StepResult[] = [];
    return new Promise((resolve, reject) => {
      this.fail = reject;
      this.onMessage = message => {
        const answer = serveMachine(machine, message);
        if (message.kind === 'step') {
          machine.advance(message.t);
          steps.push({
            error: message.error,
            status: fromPython(message.status),
            job: machine.job,
            rowsBurned: machine.rowsBurned,
          });
        } else if (message.kind === 'done') resolve({ machine, steps });
        return answer;
      };
      this.send(session.steps.map(step => ('artwork' in step
        ? { ...step, artwork: undefined, job: toPython(step.artwork) }
        : step)));
    });
  }

  close(): void {
    this.fail = () => {};
    this.process.kill();
    rmSync(this.source, { recursive: true, force: true });
  }
}

function toPython({ width, height, pixels, left, top, burnTime, power = 10 }: Artwork): object {
  return {
    width, height, pixels: Buffer.from(pixels).toString('base64'), left, top, burn_time: burnTime, power, idle_power: 1,
  };
}

/** What both versions report. The old one has no `paused`, the new no port name. */
function fromPython(status: Record<string, any>): Record<string, unknown> {
  return {
    connected: status.connected,
    verified: status.verified,
    machineMode: status.machine_mode,
    uploading: status.uploading,
    deviceRunning: status.device_running,
    prepared: status.prepared,
    phase: status.phase,
    error: status.error,
    sent: status.sent,
    total: status.total,
    lastCommandHex: status.last_command_hex,
    lastCommandReplyHex: status.last_command_reply_hex,
    workArea: status.protocol_info && [status.protocol_info.max_width, status.protocol_info.max_height],
  };
}

function fromNew({ protocol: _, protocolInfo, paused: __, ...status }: Status): Record<string, unknown> {
  return { ...status, workArea: protocolInfo && [protocolInfo.maxWidth, protocolInfo.maxHeight] };
}

export async function runNewSoftware(session: Session): Promise<Run> {
  const machine = new Machine(session.board, session.faults);
  const clock = new VirtualClock();
  const port = new VirtualPort(machine, clock);
  let activeJob: ActiveJob = null;
  const controller = new Controller<VirtualPort>(
    (target, onLost) => WebSerialTransport.open(target as unknown as SerialPort, onLost, clock.sleep),
    { load: () => activeJob, save: job => { activeJob = job; } },
    undefined,
    { sleep: clock.sleep, now: () => clock.now },
  );
  const job = ({ power = 10, ...artwork }: Artwork): JobRequest => ({ ...artwork, power, idlePower: 1 });
  const perform = async (step: Step): Promise<void> => {
    if (step.do === 'connect') await controller.connect(port, step.protocol);
    else if (step.do === 'disconnect') await controller.disconnect();
    else if (step.do === 'action') await controller.action(step.name, step.parameters ?? {}, step.acknowledged ?? false);
    else if (step.do === 'prepare') await controller.prepareJob(job(step.artwork));
    else if (step.do === 'start') await controller.startJob(job(step.artwork), step.acknowledged ?? true);
    else await clock.sleep(step.ms);
  };

  const steps: StepResult[] = [];
  const realNow = performance.now;
  performance.now = () => clock.now;
  try {
    for (const step of session.steps) {
      let rule = step.interrupt;
      let sent = 0;
      port.onBytes = data => {
        sent += data.length;
        if (!rule) return;
        if (sent < (rule.afterBytes ?? Infinity) && Buffer.from(data).toString('hex') !== rule.onCommand) return;
        const action = rule.do;
        rule = undefined;
        if (action === 'unplug') port.unplug();
        else void controller.action('stop', {}, false);
      };
      const error = await perform(step).then(() => null, reason => (reason as Error).message);
      machine.advance(clock.now);
      steps.push({ error, status: fromNew(controller.status()), job: machine.job, rowsBurned: machine.rowsBurned });
    }
  } finally {
    performance.now = realNow;
  }
  return { machine, steps };
}
