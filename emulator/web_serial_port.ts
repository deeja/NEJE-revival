/** A SerialPort connected to the emulator, on a virtual clock. */

import type { Machine } from './machine';

export class VirtualClock {
  now = 0;
  private listeners = new Set<() => void>();

  onAdvance(listener: () => void): void {
    this.listeners.add(listener);
  }

  /** Move time forward, then let the page handle whatever arrived. */
  readonly sleep = async (ms: number): Promise<void> => {
    this.now += Math.max(0, ms);
    for (const listener of this.listeners) listener();
    await settle();
  };
}

/** Wait for a real task, so stream reads queued by an advance can finish. */
function settle(): Promise<void> {
  return new Promise(resolve => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}

export class VirtualPort extends EventTarget {
  readable: ReadableStream<Uint8Array> | null = null;
  writable: WritableStream<Uint8Array> | null = null;
  onBytes: (data: Uint8Array) => void = () => {};
  private source: ReadableStreamDefaultController<Uint8Array> | null = null;
  private lineFree = 0;

  constructor(private readonly machine: Machine, private readonly clock: VirtualClock) {
    super();
    clock.onAdvance(() => {
      const data = this.source && this.machine.read(this.clock.now);
      if (data?.length) this.source!.enqueue(data);
    });
  }

  getInfo(): SerialPortInfo {
    return { usbVendorId: 0x1a86, usbProductId: 0x7523 };
  }

  async open(options: SerialOptions): Promise<void> {
    if (this.readable) throw new DOMException('The port is already open.', 'InvalidStateError');
    const { baudRate, dataBits = 8, parity = 'none', stopBits = 1, bufferSize = 255 } = options;
    this.machine.open(this.clock.now, { baud: baudRate, dataBits, parity, stopBits });
    this.readable = new ReadableStream({
      start: source => { this.source = source; },
      cancel: () => { this.source = null; },
    });
    this.writable = new WritableStream({
      write: data => {
        // Like a browser, accept bytes while they are still queued, and hold
        // the writer only once more than bufferSize bytes are waiting.
        this.lineFree = this.machine.write(this.clock.now, data);
        const backlogMs = bufferSize * 10000 / baudRate;
        this.clock.now = Math.max(this.clock.now, this.lineFree - backlogMs);
        this.onBytes(data);
      },
    });
  }

  async setSignals({ dataTerminalReady = false, requestToSend = false }: SerialOutputSignals): Promise<void> {
    this.machine.signals(this.clock.now, dataTerminalReady, requestToSend);
  }

  async close(): Promise<void> {
    if (this.readable?.locked || this.writable?.locked) throw new TypeError('The port has locked streams.');
    if (!this.readable && !this.writable) throw new DOMException('The port is not open.', 'InvalidStateError');
    this.source = null;
    this.readable = null;
    this.writable = null;
    this.machine.close(this.clock.now);
  }

  /** Pull the cable. */
  unplug(): void {
    const source = this.source;
    this.source = null;
    this.readable = null;
    this.writable = null;
    source?.error(new DOMException('The device has been lost.', 'NetworkError'));
    this.dispatchEvent(new Event('disconnect'));
  }
}
