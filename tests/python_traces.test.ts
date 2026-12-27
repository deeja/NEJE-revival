// Replays every scenario recorded from the original Python implementation (the
// last version verified on a real DK-8-KZ) and requires the same bytes, order,
// pauses, replies, progress and errors.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { BitmapError, MonoBitmap, type Bytes } from '../src/bitmap';
import {
  createProtocol,
  ProtocolError,
  type ActionParameters,
  type BurnSettings,
  type ProtocolInfo,
  type ProtocolName,
} from '../src/protocols';
import type { Transport, WriteOptions } from '../src/transport';

type Step = [string, (string | [number, number] | null)?, Partial<BurnSettings & ActionParameters>?];
interface Scenario {
  name: string;
  protocol: ProtocolName;
  steps: Step[];
  replies: string[];
  cancelAt: number | null;
  info: Record<string, unknown>;
  trace: unknown[];
  results: unknown[];
}

const scenarios: Scenario[] = JSON.parse(
  readFileSync(new URL('./fixtures/python-traces.json', import.meta.url), 'utf8'),
);

const toHex = (data: Uint8Array) => Buffer.from(data).toString('hex');
const encode = (data: Uint8Array) => (data.length <= 64
  ? toHex(data)
  : `sha256:${createHash('sha256').update(data).digest('hex')}:${data.length}`);

class RecordingTransport implements Transport {
  readonly trace: unknown[] = [];
  readonly replies: Bytes[];
  cancelled: boolean;
  clock = 0;

  constructor(replies: string[], private readonly cancelAt: number | null) {
    this.replies = replies.map(reply => new Uint8Array(Buffer.from(reply, 'hex')));
    this.cancelled = cancelAt === 0;
  }

  async write(data: Bytes, { paceMs = 0, cancelled, progress }: WriteOptions = {}) {
    if (cancelled && this.cancelAt !== null) {
      data = data.slice(0, this.cancelAt);
      this.cancelled = true;
    }
    this.trace.push(['write', encode(data), paceMs]);
    progress?.(data.length, data.length);
    return data.length;
  }

  async readAvailable(settleMs = 150) {
    this.clock += settleMs;
    this.trace.push(['read', settleMs]);
    return (settleMs ? this.replies.shift() : undefined) ?? new Uint8Array();
  }

  async setBaudRate(baudRate: number) {
    this.trace.push(['baud', baudRate]);
  }

  async close() {}
}

function pattern([width, height]: [number, number]): MonoBitmap {
  const rowBytes = Math.ceil(width / 8);
  const data = new Uint8Array(rowBytes * height).map((_, index) => index * 37 + 11);
  if (width % 8) {
    for (let row = 1; row <= height; row++) data[row * rowBytes - 1] &= 0xff << (8 - width % 8);
  }
  return new MonoBitmap(width, height, data);
}

function pythonInfo(info: ProtocolInfo) {
  const { maxWidth, maxHeight, ...rest } = info;
  return { ...rest, max_width: maxWidth, max_height: maxHeight };
}

test('the fixture is complete', () => {
  expect(scenarios).toHaveLength(274);
});

test.each(scenarios.map(scenario => [scenario.name, scenario] as const))('%s', async (_, scenario) => {
  const transport = new RecordingTransport(scenario.replies, scenario.cancelAt);
  const protocol = createProtocol(scenario.protocol, transport, {
    sleep: async ms => { transport.trace.push(['sleep', ms]); },
    now: () => transport.clock,
  });
  const results = [];
  for (const [kind, subject, options = {}] of scenario.steps) {
    const result: Record<string, unknown> = {};
    const phases: unknown[] = [];
    const progress = (sent: number, total: number, phase: string) => { phases.push([sent, total, phase]); };
    const settings: BurnSettings = { burnTime: 60, power: 10, idlePower: 1, ...options };
    const job = { cancelled: () => transport.cancelled, progress };
    try {
      if (kind === 'initialize') result.reply = toHex(await protocol.initialize());
      else if (kind === 'action') result.reply = toHex(await protocol.action(subject as string, options));
      else {
        if (kind === 'startPrepared') await protocol.startPrepared(settings, progress);
        else {
          const run = kind === 'burn' ? protocol.burn : protocol.prepare;
          const outcome = await run.call(protocol, pattern(subject as [number, number]), settings, job);
          expect(outcome).toBe(scenario.cancelAt === null ? 'completed' : 'stopped');
        }
        result.progress = phases;
      }
    } catch (error) {
      if (!(error instanceof ProtocolError || error instanceof BitmapError)) throw error;
      result.error = error.message;
    }
    if (scenario.protocol === 'dk8-official') result.lastActionPackets = protocol.lastActionPackets.map(toHex);
    results.push(result);
  }
  expect(transport.trace).toEqual(scenario.trace);
  expect(results).toEqual(scenario.results);
  expect(pythonInfo(protocol.info)).toEqual(scenario.info);
});
