import { act } from "./renderer.ts";

export function createClock() {
  let now = Date.now();
  let sequence = 0;
  const pending = new Map<number, { at: number; run: () => void; repeat?: number }>();
  function schedule(run: () => void, ms = 0, repeat?: number) {
    const id = ++sequence;
    pending.set(id, { at: now + Math.max(0, ms), run, repeat });
    return id;
  }
  const clear = (id: number) => { pending.delete(id); };
  const timers = {
    setTimeout: (run: () => void, ms?: number) => schedule(run, ms),
    setInterval: (run: () => void, ms = 0) => schedule(run, ms, Math.max(ms, 1)),
    clearTimeout: clear,
    clearInterval: clear,
    Date: class extends Date {
      constructor(value: number = now) { super(value); }
      static now() { return now; }
    },
  };
  return {
    globals: { ...timers, globalThis: Object.assign(Object.create(globalThis), timers) },
    get size() { return pending.size; },
    get delays() { return [...pending.values()].map(timer => timer.at - now); },
    advance(ms: number) {
      const end = now + ms;
      for (let step = 0; step < 10000; step++) {
        const next = [...pending].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > end) {
          now = end;
          return;
        }
        const [id, timer] = next;
        now = timer.at;
        if (timer.repeat) timer.at += timer.repeat;
        else pending.delete(id);
        act(timer.run);
      }
      throw new Error("Timers did not settle");
    },
  };
}
