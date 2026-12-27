/** A sleep that keeps its timing while the page is in a background tab. */

const pending = new Map<number, { resolve: () => void; ms: number }>();
let worker: Worker | null | undefined;
let nextId = 0;

function timerWorker(): Worker | null {
  if (worker !== undefined) return worker;
  if (typeof Worker === 'undefined') return (worker = null);
  worker = new Worker(new URL('./timer_worker.ts', import.meta.url), { type: 'module' });
  worker.onmessage = (event: MessageEvent<number>) => {
    pending.get(event.data)?.resolve();
    pending.delete(event.data);
  };
  worker.onerror = () => {
    // Fall back to page timers rather than leaving a command hanging.
    worker = null;
    for (const { resolve, ms } of pending.values()) setTimeout(resolve, ms);
    pending.clear();
  };
  return worker;
}

export function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise(resolve => {
    const target = timerWorker();
    if (!target) {
      setTimeout(resolve, ms);
      return;
    }
    const id = nextId++;
    pending.set(id, { resolve, ms });
    target.postMessage({ id, ms });
  });
}
