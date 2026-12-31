/** Time for the game. `nowNs` never jumps, so no clock is ever charged from the wall clock or from a client. */
export type Clock = Readonly<{
  nowNs(): bigint;
  /** Unix time in milliseconds, only for showing and storing. */
  wallMs(): number;
  /** Calls `run` after `ms`, or a little later. Returns the cancel function. */
  after(ms: number, run: () => void): () => void;
}>;

export const systemClock: Clock = {
  nowNs: () => process.hrtime.bigint(),
  wallMs: () => Date.now(),
  after(ms, run) {
    const timer = setTimeout(run, Math.max(0, Math.ceil(ms)));
    return () => clearTimeout(timer);
  },
};

/** Whole milliseconds between two readings, rounded down. Never negative. */
export const elapsedMs = (fromNs: bigint, toNs: bigint): number => (toNs > fromNs ? Number((toNs - fromNs) / 1_000_000n) : 0);

export const nsOf = (ms: number): bigint => BigInt(Math.round(ms)) * 1_000_000n;

/** Runs tasks one after another, in the order they were asked for. */
export class Mutex {
  #last: Promise<unknown> = Promise.resolve();

  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#last.then(task);
    this.#last = result.catch(() => {});
    return result;
  }
}

/** Runs at most `limit` tasks at a time. The others wait, and start in the order they were asked for. */
export class Semaphore {
  readonly #limit: number;
  readonly #waiting: (() => void)[] = [];
  #running = 0;

  constructor(limit: number) {
    this.#limit = limit;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.#running >= this.#limit) await new Promise<void>((start) => this.#waiting.push(start));
    else this.#running++;
    try {
      return await task();
    } finally {
      // The next one takes this place over, so nobody who comes later can slip in between.
      const next = this.#waiting.shift();
      if (next) next();
      else this.#running--;
    }
  }
}

/** Repeats `task` without ever overlapping itself. `stop` waits for a run that is under way. */
export function every(clock: Clock, ms: number, task: () => Promise<void>, onError: (error: unknown) => void): { stop(): Promise<void> } {
  let stopped = false;
  let running: Promise<void> = Promise.resolve();
  let cancel = () => {};
  const arm = (): void => {
    cancel = clock.after(ms, () => {
      running = task()
        .catch(onError)
        .finally(() => {
          if (!stopped) arm();
        });
    });
  };
  arm();
  return {
    async stop() {
      stopped = true;
      cancel();
      await running;
    },
  };
}
