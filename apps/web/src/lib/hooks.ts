import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : "Something went wrong.");

export type Loaded<T> = Readonly<{ data: T | null; error: string | null; loading: boolean }>;

/** Runs `load` whenever `key` changes, keeping the last answer for the same `subject` while it reloads. */
export function useLoad<T>(load: (() => Promise<T>) | null, subject: string, key: string): Loaded<T> {
  const [state, setState] = useState<Loaded<T> & { subject: string }>({ subject, data: null, error: null, loading: true });
  const latest = useRef(load);
  latest.current = load;
  const enabled = load !== null;
  useEffect(() => {
    const run = latest.current;
    if (!enabled || !run) return;
    let stopped = false;
    setState((old) =>
      old.subject === subject ? { ...old, loading: true } : { subject, data: null, error: null, loading: true }
    );
    run().then(
      (data) => !stopped && setState({ subject, data, error: null, loading: false }),
      (error: unknown) =>
        !stopped &&
        setState((old) => ({
          subject,
          data: old.subject === subject ? old.data : null,
          error: messageOf(error),
          loading: false,
        }))
    );
    return () => {
      stopped = true;
    };
  }, [enabled, subject, key]);
  if (!enabled) return { data: null, error: null, loading: false };
  return state.subject === subject ? state : { data: null, error: null, loading: true };
}

/**
 * `useLoad`, and again whenever `turn` changes, which is mostly the chain's height. A load that takes longer than a turn
 * finishes before the next one starts, so new blocks can't keep its answer from ever arriving. However many turns go by
 * meanwhile, one more load follows.
 */
export function useLive<T>(load: (() => Promise<T>) | null, subject: string, key: string, turn: bigint | string | null): Loaded<T> {
  const [at, setAt] = useState({ subject, turn });
  // Another subject has nothing to wait for, so its first load is already the one for this turn.
  const own = at.subject === subject;
  const loaded = useLoad(load, subject, `${key}:${own ? at.turn : turn}`);
  useEffect(() => {
    if (!own || !loaded.loading) setAt((old) => (old.subject === subject && old.turn === turn ? old : { subject, turn }));
  }, [own, loaded.loading, subject, turn]);
  return loaded;
}

/**
 * What `read` makes of the time, looked at again every `intervalMs`. The component that calls this is drawn again only
 * when the answer has changed, so it should be a small one, and `read` should give the text it shows and not the time.
 * Null stops it, so a page at rest does no work.
 */
export function useTicking<T extends string | number>(read: () => T, intervalMs: number | null): T {
  const tick = useCallback(
    (notify: () => void) => {
      if (intervalMs === null) return () => {};
      const timer = setInterval(notify, intervalMs);
      return () => clearInterval(timer);
    },
    [intervalMs]
  );
  return useSyncExternalStore(tick, read);
}
