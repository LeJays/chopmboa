import { useCallback } from "react";

export type ActionRef = string;

export const api = new Proxy({}, {
  get: (_target, moduleName: string) => new Proxy({}, {
    get: (_module, actionName: string) => `${moduleName}.${actionName}`,
  }),
}) as Record<string, Record<string, ActionRef>>;

const SAFE_READ_ACTIONS = new Set([
  "auth.me", "staff.whoAmI", "restaurants.listMine", "restaurants.listMembers", "restaurants.kpis",
  "restaurants.usage", "orders.listRecent", "orders.activeWithItems", "orders.get", "menu.listItems",
  "menu.listCategories", "tables.list", "tables.usage", "tables.resolveByToken", "audit.listByRestaurant",
  "inventory.list", "inventory.report", "inventory.history", "inventory.recipes", "inventory.serviceDay", "suggestions.owner", "permissions.list", "delivery.listDriverLocations", "delivery.myAvailability",
  "reports.ownerComparison", "reports.owner", "superAdmin.overview", "superAdmin.dashboardOverview",
  "superAdmin.listAccounts", "superAdmin.listRestaurants", "superAdmin.listPlans", "superAdmin.listAudit",
  "superAdmin.accountHistory", "superAdmin.supportList", "superAdmin.runtimeStatus", "superAdmin.financialOverview", "superAdmin.listDrivers",
  "support.listMine", "plans.current", "dashboard.ownerBootstrap", "kitchen.capabilities", "kitchen.listStations", "kitchen.listMenuRouting",
  "orders.markPaid", "orders.setStatus", "tables.activeOrders",
  "delivery.listDelivered", "delivery.stats", "delivery.listDrivers", "delivery.liveRoute", "delivery.driverStats", "delivery.myDelivered", "delivery.listDriverLocations",
  "delivery.mySession", "delivery.myFinance", "delivery.financeReport", "delivery.myProfile", "delivery.driverProfile",
]);

export function createRequestId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
}

export function isTemporaryConnectionError(error: unknown): boolean {
  if (typeof navigator !== "undefined" && !navigator.onLine) return true;
  if (error && typeof error === "object") {
    const candidate = error as { status?: number; name?: string; message?: string };
    if ([502, 503, 504].includes(candidate.status ?? 0)) return true;
    if (candidate.name === "TypeError" || candidate.name === "AbortError" || candidate.name === "TimeoutError" || candidate.name === "NetworkError") return true;
    return /failed to fetch|network|hors connexion|connexion.*indisponible|temporarily unavailable/i.test(candidate.message ?? "");
  }
  return false;
}

const wait = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

export async function requestAction<T = unknown>(actionRef: ActionRef, args?: object, retrySafe = false): Promise<T> {
  const bodyArgs = { ...(args ?? {}) } as Record<string, unknown>;
  const orderWrite = actionRef === "orders.create" || actionRef === "orders.createByQr";
  if (orderWrite && typeof bodyArgs.requestId !== "string") bodyArgs.requestId = createRequestId();
  const canRetry = retrySafe || SAFE_READ_ACTIONS.has(actionRef) || orderWrite;
  const attempts = orderWrite ? 2 : canRetry ? 3 : 1;
  if (canRetry && typeof navigator !== "undefined" && !navigator.onLine) {
    throw Object.assign(new Error("Hors connexion"), { name: "NetworkError" });
  }

  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(`/api/actions/${actionRef}`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(bodyArgs),
        signal: AbortSignal.timeout(40_000),
      });
      const text = await response.text();
      let result: any;
      try {
        result = JSON.parse(text);
      } catch {
        if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}: ${text}`), { status: response.status });
        throw new Error(`Réponse inattendue: ${text}`);
      }
      if (!response.ok) throw Object.assign(new Error(result?.error || "La requête a échoué."), { status: response.status, code: result?.code });
      return result as T;
    } catch (error) {
      // Le serveur a déjà eu 40 s : inutile de recommencer et de faire attendre.
      if ((error as { name?: string })?.name === "TimeoutError") throw error;
      if (attempt >= attempts || !isTemporaryConnectionError(error)) throw error;
      await wait(350 * 2 ** (attempt - 1) + Math.floor(Math.random() * 150));
    }
  }
}

export function useAction<TArgs extends object = Record<string, unknown>, TResult = unknown>(actionRef: ActionRef) {
  return useCallback(async (args?: TArgs): Promise<TResult> => {
    return requestAction<TResult>(actionRef, args);
  }, [actionRef]);
}

export function useMutation<TArgs extends object = Record<string, unknown>, TResult = unknown>(actionRef: ActionRef) {
  return useAction<TArgs, TResult>(actionRef);
}
