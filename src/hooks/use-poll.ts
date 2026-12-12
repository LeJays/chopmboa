import { useCallback, useEffect, useRef, useState } from "react";
import { useAction, type ActionRef } from "@/lib/neon-actions";
import { readCachedSnapshot, writeCachedSnapshot } from "@/lib/offline-orders";

/* ====================================================================== */
/* ChopMboa — polling bridge for Neon-backed actions                      */
/* Convex actions are not reactive: this hook re-fetches on an interval   */
/* (and on demand) so the dashboard feels live like before.               */
/* ====================================================================== */

const DEFAULT_INTERVAL_MS = 15_000;
const OFFLINE_READ_SNAPSHOTS = new Set([
  "staff.whoAmI", "plans.current", "restaurants.listMine", "restaurants.kpis",
  "orders.listRecent", "orders.activeWithItems", "menu.listItems", "menu.listCategories",
  "tables.list", "tables.resolveByToken", "inventory.list", "dashboard.ownerBootstrap",
]);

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
  const networkSucceeded = useRef(false);
  const inFlight = useRef(false);
  const consecutiveFailures = useRef(0);
  const retryAfter = useRef(0);

  const run = useCallback(async () => {
    if (inFlight.current || Date.now() < retryAfter.current) return;
    // Onglet caché : on ne consomme pas la connexion pour rien.
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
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
    inFlight.current = true;
    if (!hasLoadedRef.current) setLoading(true);
    try {
      const parsed = JSON.parse(argsRef.current) as Record<string, unknown>;
      const result = await runAction(parsed);
      if (mounted.current) {
        networkSucceeded.current = true;
        consecutiveFailures.current = 0;
        retryAfter.current = 0;
        setData(result as T);
        setError(undefined);
        if (OFFLINE_READ_SNAPSHOTS.has(actionRef)) {
          void writeCachedSnapshot(`${actionRef}:${argsRef.current}`, result).catch(() => undefined);
        }
      }
    } catch (err) {
      console.warn("usePollAction error:", err);
      consecutiveFailures.current = Math.min(6, consecutiveFailures.current + 1);
      retryAfter.current = Date.now() + Math.min(60_000, intervalMs * 2 ** consecutiveFailures.current);
      if (mounted.current) {
        setError(err instanceof Error ? err : new Error(String(err)));
      }
    } finally {
      inFlight.current = false;
      if (mounted.current) {
        setLoading(false);
        hasLoadedRef.current = true;
        setHasLoaded(true);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runAction, intervalMs]);

  useEffect(() => {
    mounted.current = true;
    consecutiveFailures.current = 0;
    retryAfter.current = 0;
    if (!enabled) {
      setLoading(false);
      return () => {
        mounted.current = false;
      };
    }
    if (args !== null && OFFLINE_READ_SNAPSHOTS.has(actionRef)) {
      networkSucceeded.current = false;
      void readCachedSnapshot<T>(`${actionRef}:${argsKey}`).then((cached) => {
        if (cached !== undefined && mounted.current && !networkSucceeded.current) {
          setData(cached);
          setLoading(false);
          hasLoadedRef.current = true;
          setHasLoaded(true);
        }
      }).catch(() => undefined);
    }
    // Les sondes ne partent pas toutes à la même milliseconde : le serveur
    // et la base reçoivent moins de requêtes à la fois.
    const startDelayMs = Math.floor(Math.random() * 400);
    const startId = window.setTimeout(() => void run(), startDelayMs);
    const id = window.setInterval(() => void run(), intervalMs);
    // Retour sur l'onglet : on redemande tout de suite.
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") void run();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      mounted.current = false;
      window.clearTimeout(startId);
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [run, argsKey, tick, intervalMs, enabled]);

  const refresh = useCallback(() => setTick((t) => t + 1), []);
  return { data, loading, hasLoaded, error, refresh };
}
