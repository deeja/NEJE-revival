// Runs the old and new software through the same sessions on the emulator.
import { afterAll, beforeAll, expect, test } from 'vitest';
import { compareRuns } from './compare';
import { randomSession, scenarios, type Scenario } from './scenarios';
import { OldSoftware, runNewSoftware, type Artwork, type Run, type Session } from './software';

let old: OldSoftware;
beforeAll(() => { old = new OldSoftware(); });
afterAll(() => old.close());

async function runBoth(session: Session) {
  const [oldRun, newRun] = await Promise.all([old.run(session), runNewSoftware(session)]);
  return { oldRun, newRun, differences: compareRuns(oldRun, newRun) };
}

/** The workpiece an artwork should leave, worked out from the input alone. */
function expectedPixels(art: Artwork, size: number): Uint8Array {
  const left = art.left ?? Math.floor((size - art.width) / 2);
  const top = art.top ?? Math.floor((size - art.height) / 2);
  const result = new Uint8Array(size * size);
  const rowBytes = Math.ceil(art.width / 8);
  for (let y = 0; y < art.height; y++) {
    for (let x = 0; x < art.width; x++) {
      if (art.pixels[y * rowBytes + (x >> 3)] >> (7 - x % 8) & 1) result[(top + y) * size + left + x] = art.burnTime;
    }
  }
  return result;
}

function expectBurned(run: Run, art: Artwork) {
  const { size, pixels } = run.machine.workpiece;
  expect(run.machine.job).toBe('finished');
  expect(Buffer.compare(pixels, expectedPixels(art, size))).toBe(0);
}

const title = ({ name, intended }: Scenario) => (intended ? `${name} (intended difference: ${intended.reason})` : name);

test.each(scenarios.map(scenario => [title(scenario), scenario] as const))('%s', async (_, scenario) => {
  const { oldRun, newRun, differences } = await runBoth(scenario);
  expect(differences).toEqual(scenario.intended?.differences ?? {});
  if (scenario.name.includes(': engrave ')) {
    const start = scenario.steps.find(step => step.do === 'start');
    if (start?.do !== 'start') throw new Error('no artwork');
    expectBurned(oldRun, start.artwork);
    expectBurned(newRun, start.artwork);
  }
});

const SESSIONS = 300;
const firstSeed = Number(process.env.SEED ?? 1);
test(`${SESSIONS} random sessions`, async () => {
  let finished = 0;
  for (let seed = firstSeed; seed < firstSeed + SESSIONS; seed++) {
    const { newRun, differences } = await runBoth(randomSession(seed));
    expect(differences, `rerun with SEED=${seed}`).toEqual({});
    if (newRun.machine.job === 'finished') finished++;
  }
  // Guard against sessions that never get as far as engraving.
  expect(finished).toBeGreaterThan(SESSIONS / 10);
});
