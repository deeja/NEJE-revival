// Drives the old and new pages in Chrome with the same clicks, and compares
// what the user sees and every byte the engraver receives.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { build } from 'vite';
import { Machine, type Board } from './machine';
import type { PageReport } from './page_driver';
import { OldSoftware } from './software';

const CHROME = process.env.CHROME ?? {
  win32: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
}[process.platform as string] ?? 'google-chrome';
const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };

const work = mkdtempSync(join(tmpdir(), 'neje-ui-'));
let driver = '';

beforeAll(async () => {
  const root = join(import.meta.dirname, '..');
  const common = { root, configFile: false as const, logLevel: 'error' as const };
  const [bundle] = await Promise.all([
    build({
      ...common,
      build: {
        write: false,
        lib: { entry: join(import.meta.dirname, 'page_driver.ts'), formats: ['iife'], name: 'Driver', fileName: 'driver' },
      },
    }),
    build({ ...common, base: './', build: { outDir: join(work, 'dist') } }),
  ]);
  driver = (Array.isArray(bundle) ? bundle[0] : bundle as any).output[0].code;
});
afterAll(async () => {
  // Chrome's helper processes can outlive it briefly and still write here. A
  // leftover temporary directory says nothing about the comparison.
  await rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    .catch(error => console.warn(`could not remove ${work}: ${error.message}`));
});

/** Put the driver ahead of the page's own scripts. */
function addDriver(file: string, settings: object): string {
  return readFileSync(file, 'utf8')
    .replace('<head>', () => `<head><script>const DRIVER = ${JSON.stringify(settings)};\n${driver}</script>`);
}

function openInChrome(url: string): () => Promise<void> {
  const profile = mkdtempSync(join(work, 'chrome-'));
  const chrome = spawn(CHROME, [
    '--headless=new', '--no-first-run', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--window-size=1280,1500', `--user-data-dir=${profile}`, url,
  ], { stdio: 'ignore' });
  chrome.on('error', error => { throw new Error(`could not start Chrome (set CHROME to its path): ${error.message}`); });
  const exited = new Promise<void>(resolve => { chrome.on('exit', () => resolve()); });
  return async () => {
    chrome.kill('SIGKILL');
    await exited;
  };
}

async function runPage(version: 'old' | 'new', board: Board, protocol: string) {
  let receive!: (report: PageReport) => void;
  const reported = new Promise<PageReport>(resolve => { receive = resolve; });
  const server = createServer((request, response) => {
    if (request.method === 'POST') {
      let body = '';
      request.on('data', part => { body += part; });
      request.on('end', () => { response.end(); receive(JSON.parse(body)); });
      return;
    }
    const path = new URL(request.url!, 'http://localhost').pathname;
    if (path === '/') return void response.setHeader('Content-Type', 'text/html').end(page);
    try {
      response.setHeader('Content-Type', TYPES[extname(path)] ?? 'application/octet-stream');
      response.end(readFileSync(join(work, 'dist', path)));
    } catch { response.writeHead(404).end(); }
  });
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const settings = { version, board, protocol, reportTo: address };
  const page = version === 'new' ? addDriver(join(work, 'dist', 'index.html'), settings) : '';

  let closeChrome = async () => {};
  let old: OldSoftware | undefined;
  try {
    if (version === 'new') {
      closeChrome = openInChrome(address);
      return await reported;
    }
    const machine = new Machine(board);
    old = new OldSoftware(true);
    // Only the temporary copy of the page changes, and only by this script.
    const index = join(old.source, 'neje_control', 'web', 'index.html');
    writeFileSync(index, addDriver(index, settings));
    closeChrome = openInChrome(`http://127.0.0.1:${await old.listen(() => machine)}/`);
    const report = await reported;
    return { ...report, events: machine.events.map(event => event.text), received: machine.received };
  } finally {
    await closeChrome();
    old?.close();
    server.close();
  }
}

test.concurrent.each([
  ['dk8-mode-4', 'dk8-official'],
  ['classic-v3', 'classic-v3'],
  ['extended-kz', 'extended-kz'],
] as [Board, string][])('%s: the same clicks give the same result', async (board, protocol) => {
  const [old, now] = await Promise.all([runPage('old', board, protocol), runPage('new', board, protocol)]);
  expect(old.error).toBeNull();
  expect(now.error).toBeNull();
  if (protocol === 'dk8-official') {
    // Intended: a paused job must be stopped before positioning the laser.
    const paused = old.snapshots.pause.enabled as string[];
    expect(paused).toContain('pointMode');
    old.snapshots.pause.enabled = paused.filter(id => id !== 'pointMode');
  }
  expect(now.snapshots).toEqual(old.snapshots);
  expect(now.events).toEqual(old.events);
  expect(Buffer.compare(Buffer.from(now.received), Buffer.from(old.received))).toBe(0);
  // Guard against a script that quietly does nothing.
  expect(now.events.filter(event => event.startsWith('engraving started')).length).toBeGreaterThanOrEqual(9);
  expect(now.events.filter(event => event.startsWith('hazard'))).toEqual([]);
}, 60_000);
