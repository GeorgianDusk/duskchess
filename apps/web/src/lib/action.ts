import { useRef, useState } from "react";
import { messageOf } from "./hooks";

/** One click, one request: `busy` blocks a second one, and a refusal becomes text to show. */
export function useAction(): { busy: boolean; error: string | null; run(work: () => Promise<unknown>): void; clear(): void } {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = useRef(false);
  return {
    busy,
    error,
    clear: () => setError(null),
    run(work) {
      if (running.current) return;
      running.current = true;
      setBusy(true);
      setError(null);
      work()
        .catch((reason: unknown) => setError(messageOf(reason)))
        .finally(() => {
          running.current = false;
          setBusy(false);
        });
    },
  };
}
