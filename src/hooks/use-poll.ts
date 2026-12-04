import { useCallback, useEffect, useRef, useState } from "react";
import { useAction, type ActionRef } from "@/lib/neon-actions";

/* ====================================================================== */
/* ChopMboa — polling bridge for Neon-backed actions                      */
/* Convex actions are not reactive: this hook re-fetches on an interval   */
/* (and on demand) so the dashboard feels live like before.               */
/* ====================================================================== */

const DEFAULT_INTERVAL_MS = 15_000;

export function usePollAction<T>(
  actionRef: ActionRef,
  args: Record<string, unknown> | null,
  intervalMs = DEFAULT_INTERVAL_MS,
  enabled = true,
): { data: T | undefined; loading: boolean; hasLoaded: boolean; error: Error | undefined; refresh: () => void } {
  const runAction = useAction(actionRef);
  const [data, setData] = useState<T | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [error, setError] = useState<Error>();
  const hasLoadedRef = useRef(false);
  const argsKey = args ? JSON.stringify(args) : "null";
  const argsRef = useRef(argsKey);
  argsRef.current = argsKey;
  const [tick, setTick] = useState(0);
  const mounted = useRef(true);

  const run = useCallback(async () => {
    if (argsRef.current === "null") {
      if (mounted.current) {
        setData(undefined);
        setLoading(false);
        hasLoadedRef.current = true;
        setHasLoaded(true);
        setError(undefined);
      }
      return;
    }
    if (!hasLoadedRef.current) setLoading(true);
    try {
      const parsed = JSON.parse(argsRef.current) as Record<string, unknown>;
      const result = await runAction(parsed);
      if (mounted.current) {
        setData(result);
        setError(undefined);
      }
    } catch (err) {
      console.warn("usePollAction error:", err);
      if (mounted.current) {
        setError(err instanceof Error ? err : new Error(String(err)));
      }
    } finally {
      if (mounted.current) {
        setLoading(false);
        hasLoadedRef.current = true;
        setHasLoaded(true);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runAction]);

  useEffect(() => {
    mounted.current = true;
    if (!enabled) {
      setLoading(false);
      return () => {
        mounted.current = false;
      };
    }
    void run();
    const id = window.setInterval(() => void run(), intervalMs);
    return () => {
      mounted.current = false;
      window.clearInterval(id);
    };
  }, [run, argsKey, tick, intervalMs, enabled]);

  const refresh = useCallback(() => setTick((t) => t + 1), []);
  return { data, loading, hasLoaded, error, refresh };
}
