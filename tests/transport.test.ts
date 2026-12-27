import { expect, test, vi } from 'vitest';
import { isLikelyNeje, WebSerialTransport } from '../src/transport';

/** A SerialPort built on real streams. */
class FakePort extends EventTarget {
  opened: SerialOptions[] = [];
  signals: SerialOutputSignals[] = [];
  written: number[][] = [];
  readable: ReadableStream<Uint8Array> | null = null;
  writable: WritableStream<Uint8Array> | null = null;
  source!: ReadableStreamDefaultController<Uint8Array>;
  signalError: Error | null = null;
  openError: Error | null = null;
  stalled = false;

  async open(options: SerialOptions) {
    if (this.openError) throw this.openError;
    if (this.readable) throw new Error('already open');
    this.opened.push(options);
    this.newReadable();
    this.writable = new WritableStream({
      write: chunk => {
        this.written.push([...chunk]);
        return this.stalled ? new Promise(() => {}) : undefined;
      },
    });
  }

  newReadable() {
    this.readable = new ReadableStream({ start: source => { this.source = source; } });
  }

  async setSignals(signals: SerialOutputSignals) {
    if (this.signalError) throw this.signalError;
    this.signals.push(signals);
  }

  async close() {
    if (this.readable?.locked || this.writable?.locked) throw new Error('streams are locked');
    this.readable = null;
    this.writable = null;
  }
}

async function open(port = new FakePort()) {
  const sleeps: number[] = [];
  const onLost = vi.fn();
  const transport = await WebSerialTransport.open(port as unknown as SerialPort, onLost, async ms => {
    sleeps.push(ms);
    await new Promise(resolve => setTimeout(resolve));
  });
  return { port, transport, sleeps, onLost };
}

test('opens at 57600 8N1 with DTR and RTS on, and releases the port', async () => {
  const { port, transport, onLost } = await open();
  expect(port.opened[0]).toMatchObject({
    baudRate: 57600, dataBits: 8, parity: 'none', stopBits: 1, flowControl: 'none',
  });
  expect(port.signals).toEqual([{ dataTerminalReady: true, requestToSend: true }]);
  await transport.close();
  expect(port.readable).toBeNull();
  expect(onLost).not.toHaveBeenCalled();
});

test('a failed setup does not leave the port open', async () => {
  const port = new FakePort();
  port.signalError = new Error('no signals');
  await expect(open(port)).rejects.toThrow('no signals');
  expect(port.readable).toBeNull();
  port.openError = new Error('busy');
  await expect(open(port)).rejects.toThrow('Close any other tab');
});

test('uploads wait out the time on the wire', async () => {
  const { transport, port, sleeps } = await open();
  const progress = vi.fn();
  expect(await transport.write(new Uint8Array(2500), { progress })).toBe(2500);
  expect(port.written.map(chunk => chunk.length)).toEqual([1024, 1024, 452]);
  expect(progress.mock.calls).toEqual([[1024, 2500], [2048, 2500], [2500, 2500]]);
  // 1024 bytes at 57600 baud take 178 ms, less whatever write() itself used.
  expect(sleeps[0]).toBeGreaterThan(150);
  expect(sleeps[0]).toBeLessThanOrEqual(178);
});

test('paced writes send single bytes', async () => {
  const { transport, port, sleeps } = await open();
  await transport.write(new Uint8Array([1, 2, 3]), { paceMs: 3 });
  expect(port.written).toEqual([[1], [2], [3]]);
  expect(sleeps).toHaveLength(3);
});

test('cancelling stops between chunks', async () => {
  const { transport, port } = await open();
  const sent = await transport.write(new Uint8Array(4096), { cancelled: () => port.written.length === 2 });
  expect(sent).toBe(2048);
});

test('reads collect everything since the last read and survive line errors', async () => {
  const { transport, port, onLost } = await open();
  port.source.enqueue(new Uint8Array([1, 2]));
  port.source.enqueue(new Uint8Array([3]));
  expect([...await transport.readAvailable(1)]).toEqual([1, 2, 3]);
  expect([...await transport.readAvailable(1)]).toEqual([]);

  const failed = port.source;
  port.newReadable();
  failed.error(new Error('framing error'));
  await new Promise(resolve => setTimeout(resolve, 5));
  port.source.enqueue(new Uint8Array([4]));
  expect([...await transport.readAvailable(1)]).toEqual([4]);
  expect(onLost).not.toHaveBeenCalled();
});

test('unplugging is reported once and blocks further use', async () => {
  const { transport, port, onLost } = await open();
  const source = port.source;
  port.readable = null;
  source.error(new Error('device lost'));
  port.dispatchEvent(new Event('disconnect'));
  await new Promise(resolve => setTimeout(resolve, 5));
  expect(onLost).toHaveBeenCalledTimes(1);
  await expect(transport.write(new Uint8Array(1))).rejects.toThrow('was lost');
  await expect(transport.readAvailable(1)).rejects.toThrow('was lost');
});

test('changing speed reopens the port', async () => {
  const { transport, port, onLost } = await open();
  await transport.setBaudRate(115_200);
  expect(port.opened.map(options => options.baudRate)).toEqual([57600, 115200]);
  await transport.write(new Uint8Array([9]));
  expect(port.written).toEqual([[9]]);
  expect(onLost).not.toHaveBeenCalled();
  await expect(transport.setBaudRate(9600)).rejects.toThrow('unsupported');
});

test('a stalled device times out', async () => {
  const { transport, port } = await open();
  port.stalled = true;
  vi.useFakeTimers();
  try {
    const write = expect(transport.write(new Uint8Array(1))).rejects.toThrow('stopped accepting data');
    await vi.advanceTimersByTimeAsync(3000);
    await write;
  } finally {
    vi.useRealTimers();
  }
});

test('recognises the CH340 adapter', () => {
  expect(isLikelyNeje({ usbVendorId: 0x1a86, usbProductId: 0x7523 })).toBe(true);
  expect(isLikelyNeje({ usbVendorId: 0x1a86, usbProductId: 1 })).toBe(false);
  expect(isLikelyNeje({})).toBe(false);
});
