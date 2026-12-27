// Browsers slow the timers of hidden pages to about one per second, which would
// stall a paced upload. Timers in a worker are not slowed.
self.onmessage = (event: MessageEvent<{ id: number; ms: number }>) => {
  const { id, ms } = event.data;
  setTimeout(() => self.postMessage(id), ms);
};
