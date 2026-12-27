/**
 * Runs inside both the old and the new page, before their own scripts, and
 * makes the same clicks in each. In the new page it also supplies the serial
 * port; the old page reaches the emulator through its Python server.
 */

import { Machine, type Board } from './machine';
import { VirtualClock, VirtualPort } from './web_serial_port';

declare const DRIVER: { version: 'old' | 'new'; board: Board; protocol: string; reportTo: string };

export interface PageReport {
  error: string | null;
  snapshots: Record<string, Record<string, unknown>>;
  /** Only from the new page; the old page's machine lives in the test. */
  events: string[];
  received: number[];
}

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const realSleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const failures: string[] = [];
addEventListener('error', event => failures.push(event.message));
addEventListener('unhandledrejection', event => failures.push(String(event.reason)));

// Both pages poll; do it faster so the test does not wait on them.
const realInterval = window.setInterval;
window.setInterval = ((handler: TimerHandler, ms = 0) => realInterval(handler, ms / 10)) as typeof setInterval;
// Scripted pointers are not real ones, so they cannot be captured.
Element.prototype.setPointerCapture = () => {};
Element.prototype.releasePointerCapture = () => {};
Element.prototype.hasPointerCapture = () => false;

const machine = new Machine(DRIVER.board);
if (DRIVER.version === 'new') {
  const clock = new VirtualClock();
  const port = new VirtualPort(machine, clock);
  const serial = Object.assign(new EventTarget(), { getPorts: async () => [], requestPort: async () => port });
  Object.defineProperty(navigator, 'serial', { value: serial });
  performance.now = () => clock.now;
  // The app sleeps in a worker; let the virtual clock answer instead.
  window.Worker = class {
    onmessage: ((event: { data: number }) => void) | null = null;
    postMessage({ id, ms }: { id: number; ms: number }) {
      void clock.sleep(ms).then(() => this.onmessage?.({ data: id }));
    }
  } as unknown as typeof Worker;
}

/** Everything the user can see that both versions have. */
function snapshot(): Record<string, unknown> {
  const canvas = $<HTMLCanvasElement>('#previewCanvas');
  let picture = 0x811c9dc5;
  for (const byte of canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data) {
    picture = Math.imul(picture ^ byte, 0x01000193) >>> 0;
  }
  const text = (id: string) => $(`#${id}`).textContent;
  const controls = [
    'connect', 'disconnect', 'outline', 'start', 'stop', 'moveTool', 'cropTool', 'pointMode', 'rotateLeft', 'ditherAlgorithm',
  ].map(id => $<HTMLButtonElement>(`#${id}`))
    .concat([...document.querySelectorAll<HTMLButtonElement>('[data-action]')]);
  return {
    picture: `${canvas.width}x${canvas.height} ${picture.toString(16)}`,
    ...Object.fromEntries([
      'connectionBadge', 'phase', 'error', 'statusDetail', 'dimensions', 'imageInfo', 'editorHelp', 'detectedProtocol',
      'controlHeading', 'controlHint', 'presetHelp', 'burnTimeValue', 'powerValue', 'outline',
    ].map(id => [id, text(id)])),
    enabled: controls.filter(control => !control.disabled).map(control => control.id || control.dataset.action),
  };
}

const snapshots: PageReport['snapshots'] = {};

/** Do something, wait for its effect and for the page to settle, and record it. */
async function step(name: string, act: () => unknown, phase?: string): Promise<void> {
  await act();
  const deadline = Date.now() + 15_000;
  let last = '';
  let steady = 0;
  while (steady < 3) {
    await realSleep(60);
    const now = JSON.stringify(snapshot());
    steady = now === last && (!phase || $('#phase').textContent!.includes(phase)) ? steady + 1 : 0;
    last = now;
    if (Date.now() > deadline) throw new Error(`"${name}" did not settle: ${$('#phase').textContent} ${$('#error').textContent}`);
  }
  snapshots[name] = JSON.parse(last);
}

const click = (selector: string) => {
  const button = $<HTMLButtonElement>(selector);
  if (button.disabled) throw new Error(`${selector} is disabled`);
  button.click();
};

function set(selector: string, value: string | boolean): void {
  const control = $<HTMLInputElement>(selector);
  if (typeof value === 'boolean') control.checked = value;
  else control.value = value;
  control.dispatchEvent(new Event('input', { bubbles: true }));
  control.dispatchEvent(new Event('change', { bubbles: true }));
}

/** Drag between two points given in canvas pixels. */
function drag(from: [number, number], to: [number, number]): void {
  const canvas = $<HTMLCanvasElement>('#previewCanvas');
  const send = (type: string, [x, y]: [number, number]) => {
    const box = canvas.getBoundingClientRect();
    canvas.dispatchEvent(new PointerEvent(type, {
      pointerId: 1,
      bubbles: true,
      clientX: box.left + x * box.width / canvas.width,
      clientY: box.top + y * box.height / canvas.height,
    }));
  };
  send('pointerdown', from);
  send('pointermove', to);
  send('pointerup', to);
}

/** A colour picture with gradients, edges and transparency. */
async function choosePicture(): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = 300;
  canvas.height = 200;
  const context = canvas.getContext('2d')!;
  const gradient = context.createLinearGradient(0, 0, 300, 200);
  gradient.addColorStop(0, '#103060');
  gradient.addColorStop(0.5, '#d08040');
  gradient.addColorStop(1, '#f8f8e0');
  context.fillStyle = gradient;
  context.fillRect(0, 0, 300, 160);
  context.fillStyle = 'rgba(0, 0, 0, 0.6)';
  context.fillRect(20, 120, 90, 70);
  context.beginPath();
  context.arc(220, 70, 45, 0, 7);
  context.fill();
  const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve));
  const files = new DataTransfer();
  files.items.add(new File([blob!], 'picture.png', { type: 'image/png' }));
  const input = $<HTMLInputElement>('#imageFile');
  input.files = files.files;
  input.dispatchEvent(new Event('change'));
  while (!$('#imageInfo').textContent!.includes('applied')) await realSleep(20);
}

async function engrave(name: string): Promise<void> {
  await step(`${name}: engrave`, () => click('#start'), 'Engraving started');
  await step(`${name}: stop`, () => click('#stop'), 'Stopped');
}

async function script(): Promise<void> {
  const dk8 = DRIVER.protocol === 'dk8-official';
  await step('choose protocol', () => set('#protocol', DRIVER.protocol));
  await step('connect', () => click('#connect'), dk8 ? 'mode 4' : 'Connected');
  if (dk8) {
    await step('jog', () => click('[data-action=right]'), 'Sent right');
    await step('position mode without artwork', () => click('#pointMode'));
    await step('position without artwork', () => {
      const box = $('#previewCanvas').getBoundingClientRect();
      $('#previewCanvas').dispatchEvent(new MouseEvent('click', {
        bubbles: true, clientX: box.left + box.width * 0.3, clientY: box.top + box.height * 0.7,
      }));
    }, 'Sent point');
    await step('leave position mode', () => click('#moveTool')).catch(() => click('#pointMode'));
  }
  await step('picture', choosePicture);
  await step('engrave without acknowledgement', () => click('#start'));
  await step('outline without acknowledgement', () => click('#outline'));
  await step('acknowledge', () => set('#safetyAck', true));
  await step('outline', () => click('#outline'), 'Sent outline');
  if (dk8 || DRIVER.protocol === 'extended-kz') {
    await step('engrave during outline', () => click('#start'), 'Engraving started');
  } else await step('engrave', () => click('#start'), 'Engraving started');
  await step('pause', () => click('[data-action=pause]'), 'Paused');
  if (!DRIVER.protocol.startsWith('classic')) {
    await step('resume', () => click('[data-action=resume]'), 'Resumed');
  }
  await step('stop', () => click('#stop'), 'Stopped');

  await step('threshold', () => { set('#threshold', '90'); set('#invert', true); });
  await engrave('threshold 90 inverted');
  await step('rotate and flip', () => { set('#invert', false); click('#rotateRight'); click('#flipHorizontal'); });
  await engrave('rotated and flipped');
  await step('dither', () => { set('#renderMode', 'dither'); set('#threshold', '140'); });
  await engrave('Floyd-Steinberg');
  await step('advanced', () => {
    set('#advancedEnabled', true);
    set('#brightness', '15');
    set('#contrast', '30');
    set('#gamma', '1.4');
    set('#sharpen', '60');
    set('#ditherAlgorithm', 'atkinson');
  });
  await engrave('Atkinson with tone controls');
  await step('ordered', () => set('#ditherAlgorithm', 'ordered'));
  await engrave('ordered');

  const size = () => $<HTMLCanvasElement>('#previewCanvas').width;
  await step('undo rotation', () => { click('#flipHorizontal'); click('#rotateLeft'); });
  await step('open crop', () => click('#cropTool'));
  await step('crop', () => {
    // The 300 x 200 picture is centered in the canvas, inside a margin.
    const margin = Math.max(18, Math.round(size() * 0.045));
    const top = Math.floor((size() - Math.round((size() - 2 * margin) * 2 / 3)) / 2);
    drag([margin, top], [size() * 0.35, size() * 0.4]);
  });
  await step('apply crop', () => click('#applyCrop'));
  await step('resize', () => {
    const [width, height] = $('#dimensions').textContent!.match(/\d+/g)!.map(Number);
    const top = Math.floor((size() - height) / 2);
    drag([width, top + height], [size() * 0.43, top + height * 0.45]);
  });
  await step('move', () => drag([40, size() * 0.3], [size() * 0.45, size() * 0.6]));
  await engrave('cropped, resized and moved');

  await step('material preset', () => set('#materialPreset', 'bamboo'));
  await engrave('bamboo');
  await step('open text', () => click('#openTextDialog'));
  await step('text', () => {
    set('#textContent', 'NEJE\nRevival 42');
    set('#textAlign', 'right');
    set('#textBold', true);
  });
  await step('add text', async () => {
    click('#createText');
    while (!$('#imageInfo').textContent!.includes('Text artwork')) await realSleep(20);
  });
  await engrave('text');
  await step('disconnect', () => click('#disconnect'), 'Disconnected');
}

addEventListener('load', async () => {
  let error: string | null = null;
  try {
    await realSleep(300);
    await script();
  } catch (reason) {
    error = (reason as Error).stack ?? String(reason);
  }
  const report: PageReport = {
    error: error ?? (failures.length ? failures.join('\n') : null),
    snapshots,
    events: machine.events.map(event => event.text),
    received: machine.received,
  };
  await fetch(DRIVER.reportTo, { method: 'POST', mode: 'no-cors', body: JSON.stringify(report) });
});
