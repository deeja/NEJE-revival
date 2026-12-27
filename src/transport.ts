/** Serial transport abstraction, isolated to make protocol code testable. */

import type { Bytes } from './bitmap';
import { sleep as defaultSleep } from './timer';

export interface WriteOptions {
  /** Send one byte at a time with this pause after each. */
  paceMs?: number;
  cancelled?: () => boolean;
  progress?: (sent: number, total: number) => void;
}

export interface Transport {
  /** Resolves once the bytes have had time to leave the wire; returns the count sent. */
  write(data: Bytes, options?: WriteOptions): Promise<number>;
  /** Wait `settleMs`, then return everything received so far. */
  readAvailable(settleMs?: number): Promise<Bytes>;
  setBaudRate(baudRate: number): Promise<void>;
  close(): Promise<void>;
}

export class SerialUnavailable extends Error {}

export const CH340_VENDOR_ID = 0x1a86;
const CH340_PRODUCT_IDS = [0x7523, 0x5523];

export function isLikelyNeje(info: Partial<SerialPortInfo>): boolean {
  return info.usbVendorId === CH340_VENDOR_ID
    && info.usbProductId !== undefined
    && CH340_PRODUCT_IDS.includes(info.usbProductId);
}

const DEFAULT_BAUD_RATE = 57_600;
const SUPPORTED_BAUD_RATES = [57_600, 115_200, 230_400, 460_800, 750_000];
const CHUNK_BYTES = 1024;
const WRITE_TIMEOUT_MS = 3000;
const BITS_PER_BYTE = 10; // 8N1: start bit, eight data bits, stop bit

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class WebSerialTransport implements Transport {
  private received: Bytes[] = [];
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private reading: Promise<void> = Promise.resolve();
  private baudRate = DEFAULT_BAUD_RATE;
  private closing = false;
  private lost = false;

  private constructor(
    private readonly port: SerialPort,
    private readonly onLost: () => void,
    private readonly sleep: (ms: number) => Promise<void>,
  ) {}

  static async open(
    port: SerialPort,
    onLost: () => void,
    sleep: (ms: number) => Promise<void> = defaultSleep,
  ): Promise<WebSerialTransport> {
    const transport = new WebSerialTransport(port, onLost, sleep);
    await transport.openPort();
    port.addEventListener('disconnect', transport.handleLost);
    return transport;
  }

  private async openPort(): Promise<void> {
    this.closing = false;
    try {
      await this.port.open({
        baudRate: this.baudRate,
        dataBits: 8,
        parity: 'none',
        stopBits: 1,
        flowControl: 'none',
        bufferSize: 4096,
      });
    } catch (error) {
      throw new SerialUnavailable(
        'could not open the serial port. Close any other tab or program using the engraver, '
        + `then reconnect its USB cable if this continues: ${message(error)}`,
      );
    }
    try {
      await this.port.setSignals({ dataTerminalReady: true, requestToSend: true });
      if (!this.port.writable) throw new Error('the port is not writable');
      this.writer = this.port.writable.getWriter();
      this.reading = this.readLoop();
    } catch (error) {
      await this.closePort();
      throw new SerialUnavailable(`could not set up the serial port: ${message(error)}`);
    }
  }

  private async readLoop(): Promise<void> {
    // A recoverable error such as a framing error replaces port.readable with a
    // new stream; losing the device sets it to null.
    while (!this.closing && this.port.readable) {
      const reader = this.port.readable.getReader();
      this.reader = reader;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          this.received.push(new Uint8Array(value));
        }
      } catch {
        continue;
      } finally {
        this.reader = null;
        reader.releaseLock();
      }
      break;
    }
    if (!this.closing) this.handleLost();
  }

  private readonly handleLost = (): void => {
    if (this.lost) return;
    this.lost = true;
    this.onLost();
  };

  private async send(chunk: Bytes): Promise<void> {
    if (this.lost || !this.writer) throw new SerialUnavailable('the serial connection was lost');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new SerialUnavailable('the engraver stopped accepting data')),
        WRITE_TIMEOUT_MS,
      );
    });
    try {
      await Promise.race([this.writer.write(chunk), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async write(data: Bytes, { paceMs = 0, cancelled, progress }: WriteOptions = {}): Promise<number> {
    const total = data.length;
    const step = paceMs ? 1 : CHUNK_BYTES;
    let sent = 0;
    while (sent < total) {
      if (cancelled?.()) break;
      const chunk = data.slice(sent, sent + step);
      const started = performance.now();
      await this.send(chunk);
      // Web Serial has no flush: write() can resolve while bytes are still
      // queued. Wait out the time on the wire, so that reply windows start when
      // the controller has the data and Stop never queues behind an upload.
      const wireMs = chunk.length * BITS_PER_BYTE * 1000 / this.baudRate;
      // Not rounded up: at 3 ms a byte, that would make uploads a quarter slower.
      await this.sleep(started + wireMs + paceMs - performance.now());
      sent += chunk.length;
      if (!paceMs || sent % 32 === 0 || sent === total) progress?.(sent, total);
    }
    return sent;
  }

  async readAvailable(settleMs = 150): Promise<Bytes> {
    await this.sleep(settleMs);
    if (this.lost) throw new SerialUnavailable('the serial connection was lost');
    const parts = this.received;
    this.received = [];
    const result = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let offset = 0;
    for (const part of parts) {
      result.set(part, offset);
      offset += part.length;
    }
    return result;
  }

  /**
   * Web Serial cannot change the speed of an open port, so this reopens it.
   * That may toggle DTR/RTS, unlike the vendor software. Only the locked
   * DK-8-KZ "geometry" upload needs it; test on hardware before unlocking that.
   */
  async setBaudRate(baudRate: number): Promise<void> {
    if (!SUPPORTED_BAUD_RATES.includes(baudRate)) {
      throw new Error(`unsupported controller baud rate: ${baudRate}`);
    }
    if (baudRate === this.baudRate) return;
    await this.closePort();
    this.baudRate = baudRate;
    await this.openPort();
  }

  private async closePort(): Promise<void> {
    this.closing = true;
    // Any of these can fail if the device is already gone; keep releasing.
    await this.reader?.cancel().catch(() => {});
    await this.reading;
    const writer = this.writer;
    this.writer = null;
    if (writer) {
      await writer.abort().catch(() => {});
      writer.releaseLock();
    }
    await this.port.close().catch(() => {});
  }

  async close(): Promise<void> {
    this.port.removeEventListener('disconnect', this.handleLost);
    await this.closePort();
  }
}
