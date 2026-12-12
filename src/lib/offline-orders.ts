export interface OfflineOrder {
  requestId: string;
  action: "orders.create" | "orders.createByQr" | "orders.setStatus" | "delivery.markFailed";
  payload: Record<string, unknown>;
  restaurantId?: string;
  queuedAt: number;
  paymentAfterSync?: boolean;
  serverOrderId?: string;
  serverOrder?: unknown;
  status: "queued" | "failed";
  error?: string;
}

const DB_NAME = "chopmboa-offline";
const STORE_NAME = "orders";
const SNAPSHOT_STORE = "snapshots";
export const OFFLINE_QUEUE_EVENT = "chopmboa:offline-queue-changed";
export const ORDER_SYNCED_EVENT = "chopmboa:offline-order-synced";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 2);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME, { keyPath: "requestId" });
      }
      if (!request.result.objectStoreNames.contains(SNAPSHOT_STORE)) {
        request.result.createObjectStore(SNAPSHOT_STORE, { keyPath: "key" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Le stockage hors ligne est indisponible."));
  });
}

async function withStore<T>(storeName: string, mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(storeName, mode);
    const request = run(transaction.objectStore(storeName));
    let result: T;
    request.onsuccess = () => { result = request.result; };
    request.onerror = () => { db.close(); reject(request.error ?? new Error("Impossible de lire la file hors ligne.")); };
    transaction.oncomplete = () => { db.close(); resolve(result); };
    transaction.onerror = () => { db.close(); reject(transaction.error); };
  });
}

export async function readCachedSnapshot<T>(key: string): Promise<T | undefined> {
  const result = await withStore(SNAPSHOT_STORE, "readonly", (store) => store.get(key)) as { key: string; value: T } | undefined;
  if (result && Date.now() - ((result as { savedAt?: number }).savedAt ?? 0) > 12 * 60 * 60 * 1000) {
    await withStore(SNAPSHOT_STORE, "readwrite", (store) => store.delete(key));
    return undefined;
  }
  return result?.value;
}

export async function writeCachedSnapshot(key: string, value: unknown): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(SNAPSHOT_STORE, "readwrite");
    transaction.objectStore(SNAPSHOT_STORE).put({ key, value, savedAt: Date.now() });
    transaction.oncomplete = () => { db.close(); resolve(); };
    transaction.onerror = () => { db.close(); reject(transaction.error); };
  });
}

function notifyQueueChanged() {
  window.dispatchEvent(new Event(OFFLINE_QUEUE_EVENT));
}

export async function listOfflineOrders(): Promise<OfflineOrder[]> {
  return withStore(STORE_NAME, "readonly", (store) => store.getAll());
}

export async function enqueueOfflineOrder(order: OfflineOrder): Promise<void> {
  await withStore(STORE_NAME, "readwrite", (store) => store.put(order));
  notifyQueueChanged();
}

export async function updateOfflineOrder(order: OfflineOrder): Promise<void> {
  await withStore(STORE_NAME, "readwrite", (store) => store.put(order));
  notifyQueueChanged();
}

export async function removeOfflineOrder(requestId: string): Promise<void> {
  await withStore(STORE_NAME, "readwrite", (store) => store.delete(requestId));
  notifyQueueChanged();
}

export function announceOrderSynced(requestId: string, order: unknown) {
  window.dispatchEvent(new CustomEvent(ORDER_SYNCED_EVENT, { detail: { requestId, order } }));
}
