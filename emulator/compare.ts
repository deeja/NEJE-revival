/** Finds every observable difference between two runs of a session. */

import type { Run } from './software';

export type Differences = Record<string, { old: unknown; new: unknown }>;

/** Rows may differ slightly when a job is interrupted a few ms apart. */
const ROW_TOLERANCE = 2;

export function compareRuns(old: Run, now: Run): Differences {
  const found: Differences = {};
  const check = (at: string, a: unknown, b: unknown) => {
    if (JSON.stringify(a) !== JSON.stringify(b)) found[at] = { old: a, new: b };
  };
  old.steps.forEach((step, index) => {
    const other = now.steps[index];
    const at = `step ${index + 1}`;
    check(`${at} error`, step.error, other.error);
    for (const key of Object.keys(step.status)) check(`${at} ${key}`, step.status[key], other.status[key]);
    check(`${at} machine`, step.job, other.job);
    if (Math.abs(step.rowsBurned - other.rowsBurned) > ROW_TOLERANCE) {
      check(`${at} rows burned`, step.rowsBurned, other.rowsBurned);
    }
  });

  const [oldEvents, newEvents] = [old.machine.events, now.machine.events];
  const texts = (run: Run) => run.machine.events.map(event => event.text);
  const [oldTexts, newTexts] = withoutCommonEnds(texts(old), texts(now));
  check('machine events', oldTexts, newTexts);
  if (!('machine events' in found)) {
    const [a, b] = [old.machine.received, now.machine.received];
    const mismatch = a.findIndex((byte, index) => byte !== b[index]);
    if (a.length !== b.length) check('bytes sent', a.length, b.length);
    else if (mismatch >= 0) check(`byte ${mismatch}`, a[mismatch], b[mismatch]);
    // The new software may not rush the controller, and should not be much slower.
    for (let i = 1; i < oldEvents.length; i++) {
      const oldGap = oldEvents[i].t - oldEvents[i - 1].t;
      const newGap = newEvents[i].t - newEvents[i - 1].t;
      if (newGap < oldGap - 3 || newGap > oldGap * 1.02 + 5) {
        found[`time before "${oldEvents[i].text}"`] = { old: Math.round(oldGap), new: Math.round(newGap) };
      }
    }
  }
  const finished = (run: Run) => run.machine.job === 'finished';
  if (finished(old) && finished(now)) {
    check('workpiece', hash(old.machine.workpiece.pixels), hash(now.machine.workpiece.pixels));
  }
  return found;
}

/** Drop what both lists start and end with, leaving the part that differs. */
function withoutCommonEnds(a: string[], b: string[]): [string[], string[]] {
  let start = 0;
  while (start < Math.min(a.length, b.length) && a[start] === b[start]) start++;
  let end = 0;
  while (end < Math.min(a.length, b.length) - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  return [a.slice(start, a.length - end), b.slice(start, b.length - end)];
}

function hash(data: Uint8Array): string {
  let value = 0x811c9dc5;
  for (const byte of data) value = Math.imul(value ^ byte, 0x01000193) >>> 0;
  return value.toString(16);
}
