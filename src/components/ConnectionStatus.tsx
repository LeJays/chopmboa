import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation } from "react-router";
import { useAuth } from "@/hooks/use-auth";
import { useStaffContext } from "@/hooks/use-staff-context";
import { announceOrderSynced, listOfflineOrders, OFFLINE_QUEUE_EVENT, removeOfflineOrder, updateOfflineOrder, type OfflineOrder } from "@/lib/offline-orders";
import { isTemporaryConnectionError, requestAction } from "@/lib/neon-actions";

type DatabaseState = "checking" | "connected" | "unavailable";

export function ConnectionStatus() {
  const { pathname } = useLocation();
  const isMarketplace = pathname === "/";
  const [online, setOnline] = useState(() => navigator.onLine);
  const [database, setDatabase] = useState<DatabaseState>("checking");
  const [queue, setQueue] = useState<OfflineOrder[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const syncingRef = useRef(false);
  const { user } = useAuth();
  const { context: staffContext } = useStaffContext();
  const allowed =
    !!user &&
    (user.role === "owner" ||
      user.role === "super_admin" ||
      user.isSuperAdmin === true ||
      staffContext?.role === "manager" ||
      staffContext?.role === "owner");

  const refreshQueue = useCallback(() => {
    void listOfflineOrders().then(setQueue).catch((error) => console.warn("File hors ligne inaccessible", error));
  }, []);

  const syncQueue = useCallback(async () => {
    if (!navigator.onLine || syncingRef.current) return;
    syncingRef.current = true;
    setSyncing(true);
    try {
      const pending = (await listOfflineOrders()).filter((order) => order.status === "queued");
      for (const order of pending) {
        try {
          let serverOrderId = order.serverOrderId;
          let serverOrder: any = order.serverOrder;
          if (!serverOrderId) {
            serverOrder = await requestAction<any>(order.action, order.payload);
            serverOrderId = serverOrder.id;
            order.serverOrderId = serverOrderId;
            order.serverOrder = serverOrder;
            await updateOfflineOrder(order);
          }
          if (order.paymentAfterSync && serverOrderId) {
            await requestAction("orders.markPaid", { orderId: serverOrderId }, true);
          }
          if (serverOrder) announceOrderSynced(order.requestId, serverOrder);
          await removeOfflineOrder(order.requestId);
        } catch (error) {
          if (isTemporaryConnectionError(error)) break;
          order.status = "failed";
          order.error = error instanceof Error ? error.message : "Synchronisation impossible.";
          await updateOfflineOrder(order);
        }
      }
    } catch (error) {
      console.warn("Synchronisation hors ligne interrompue", error);
    } finally {
      syncingRef.current = false;
      setSyncing(false);
      refreshQueue();
    }
  }, [refreshQueue]);

  const checkDatabase = useCallback(async () => {
    if (!navigator.onLine) {
      setDatabase("unavailable");
      return;
    }
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 20_000);
    try {
      const response = await fetch("/api/health", { cache: "no-store", signal: controller.signal });
      const result = await response.json() as { database?: string };
      const connected = response.ok && result.database === "connected";
      setDatabase(connected ? "connected" : "unavailable");
      if (connected) void syncQueue();
    } catch {
      setDatabase("unavailable");
    } finally {
      window.clearTimeout(timeout);
    }
  }, [syncQueue]);

  useEffect(() => {
    if (!allowed) return;
    const onOnline = () => { setOnline(true); void checkDatabase(); };
    const onOffline = () => { setOnline(false); setDatabase("unavailable"); };
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    const onQueueChanged = () => {
      refreshQueue();
      if (database === "connected") void syncQueue();
    };
    window.addEventListener(OFFLINE_QUEUE_EVENT, onQueueChanged);
    refreshQueue();
    void checkDatabase();
    const timer = window.setInterval(() => void checkDatabase(), 20_000);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener(OFFLINE_QUEUE_EVENT, onQueueChanged);
    };
  }, [allowed, checkDatabase, database, refreshQueue, syncQueue]);

  const retry = async (order: OfflineOrder) => {
    await updateOfflineOrder({ ...order, status: "queued", error: undefined });
    void syncQueue();
  };
  const pendingCount = queue.length;
  const tone = !online || database === "unavailable" ? "border-red-300 bg-red-50 text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200" : pendingCount || syncing ? "border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200" : "border-emerald-300 bg-emerald-50 text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-200";
  const label = !online ? "Hors connexion" : database === "checking" ? "Vérification de la base…" : database === "unavailable" ? "Base indisponible" : syncing ? "Synchronisation…" : pendingCount ? `${pendingCount} commande(s) à synchroniser` : "Connecté à la base";

  if (!allowed) return null;

  return <div className={`fixed right-3 z-[80] max-w-[calc(100vw-1.5rem)] ${isMarketplace ? "bottom-24 lg:bottom-3" : "bottom-3"}`}>
    <button type="button" className={`rounded-full border px-3 py-2 text-xs font-semibold shadow-lg ${tone}`} onClick={() => setExpanded((value) => !value)} aria-expanded={expanded}>
      <span className="mr-2 inline-block size-2 rounded-full bg-current align-middle" />{label}
    </button>
    {expanded && <div className="mt-2 max-h-80 w-80 max-w-[calc(100vw-1.5rem)] space-y-2 overflow-auto rounded-xl border bg-background p-3 text-foreground shadow-xl">
      <p className="text-sm font-semibold">Commandes hors ligne</p>
      {!queue.length && <p className="text-xs text-muted-foreground">Aucune commande en attente.</p>}
      {queue.map((order) => <div key={order.requestId} className="rounded-lg border p-2 text-xs">
        <p className="font-medium">{order.payload.customerName ? `Client : ${String(order.payload.customerName)}` : "Commande"} · {new Date(order.queuedAt).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}</p>
        {order.error && <p className="mt-1 text-destructive">{order.error}</p>}
        {order.status === "failed" && <button className="mt-2 underline" onClick={() => void retry(order)}>Réessayer</button>}
      </div>)}
    </div>}
  </div>;
}
