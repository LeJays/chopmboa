import { createRequestId, isTemporaryConnectionError, useAction, api } from "@/lib/neon-actions";
import { enqueueOfflineOrder, ORDER_SYNCED_EVENT } from "@/lib/offline-orders";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  Bell, Check, ChefHat, Clock, ExternalLink, Loader2, MapPin,
  Minus, Navigation, Phone, Plus, RefreshCw, Store, UtensilsCrossed,
  XCircle,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useParams } from "react-router";
import { toast } from "sonner";
import { formatFcfa } from "@/lib/chopmboa";
import { mapCategory, mapItem, mapOrder, type UIMenuItem } from "@/lib/neonMappers";
import { readCachedSnapshot, writeCachedSnapshot } from "@/lib/offline-orders";
import logo from "@/assets/logo.svg";

interface TableInfo {
  tableId: string; tableNumber: string; restaurantId: string;
  restaurantName: string; restaurantDescription: string | null;
  restaurantAddress: string | null; restaurantPhone: string | null;
  logoUrl?: string | null; latitude?: number | null; longitude?: number | null;
  landmark?: string | null;
  momoActive?: boolean; momoNumber?: string | null; momoName?: string | null;
  omActive?: boolean;   omNumber?: string | null;  omName?: string | null;
  cashActive?: boolean; paymentInstructions?: string | null;
}

export default function TableMenu() {
  const { token = "" } = useParams();
  const resolveTable  = useAction(api.tables.resolveByToken);
  const loadMenu      = useAction(api.menu.listItems);
  const loadCategories= useAction(api.menu.listCategories);
  const submitOrder   = useAction(api.orders.createByQr);
  const getOrder      = useAction(api.orders.get);

  const [info, setInfo]           = useState<TableInfo | null>(null);
  const [infoError, setInfoError] = useState<string | null>(null);
  const [items, setItems]         = useState<UIMenuItem[]>([]);
  const [categories, setCategories] = useState<{ id: string; name: string }[]>([]);
  const [menuLoading, setMenuLoading] = useState(false);
  const [menuUnavailable, setMenuUnavailable] = useState(false);
  const [cart, setCart]           = useState<Record<string, number>>({});
  const [name, setName]           = useState("");
  const [phone, setPhone]         = useState("");
  const [checkoutOpen, setCheckoutOpen] = useState(false);
  const [paymentMethod, setPaymentMethod] = useState<"cash" | "mobile_money">("cash");
  const [pending, setPending]     = useState(false);
  const [placed, setPlaced]       = useState<{
    id: string; orderNumber: string; totalFcfa: number;
    paymentMethod?: string; status: string;
    waiterName?: string | null; waiterAvatar?: string | null;
    requestId?: string; queued?: boolean;
  } | null>(null);
  const [trackingLoading, setTrackingLoading] = useState(false);
  const checkoutRequest = useRef<{ signature: string; requestId: string } | null>(null);

  const statusLabel = (s: string) => ({ pending: "En attente", confirmed: "Confirmée", in_kitchen: "En préparation", ready: "Prête !", served: "Servie", delivered: "Livrée", cancelled: "Annulée" }[s] ?? s);

  const fetchTracking = async () => {
    if (!placed?.id) return;
    try {
      const raw = await getOrder({ orderId: placed.id }) as any;
      const mapped = mapOrder(raw);
      setPlaced((prev) => {
        if (!prev) return null;
        if (prev.status !== mapped.status) toast.info(`Statut : ${statusLabel(mapped.status)}`);
        return { ...prev, status: mapped.status, waiterName: raw.waiter_name ?? prev.waiterName, waiterAvatar: raw.waiter_avatar ?? prev.waiterAvatar };
      });
    } catch { /* silencieux */ }
  };

  useEffect(() => {
    if (!placed?.id || placed.queued) return;
    void fetchTracking();
    const id = setInterval(() => void fetchTracking(), 10_000);
    return () => clearInterval(id);
  }, [placed?.id]);

  useEffect(() => {
    const onOrderSynced = (event: Event) => {
      const detail = (event as CustomEvent<{requestId:string;order:any}>).detail;
      setPlaced((current) => {
        if (!current || current.requestId !== detail?.requestId) return current;
        const mapped = mapOrder(detail.order);
        return { id: mapped.id, orderNumber: mapped.orderNumber, totalFcfa: mapped.totalFcfa, paymentMethod: current.paymentMethod, status: mapped.status || "pending" };
      });
    };
    window.addEventListener(ORDER_SYNCED_EVENT, onOrderSynced);
    return () => window.removeEventListener(ORDER_SYNCED_EVENT, onOrderSynced);
  }, []);

  useEffect(() => {
    if (!token) return;
    void (async () => {
      const args = { token };
      try {
        const result = await resolveTable(args) as TableInfo;
        setInfo(result);
        void writeCachedSnapshot(`tables.resolveByToken:${JSON.stringify(args)}`, result).catch(() => undefined);
      } catch (err) {
        const cached = await readCachedSnapshot<TableInfo>(`tables.resolveByToken:${JSON.stringify(args)}`).catch(() => undefined);
        if (cached) setInfo(cached);
        else setInfoError(err instanceof Error ? err.message : "QR Code invalide.");
      }
    })();
  }, [token, resolveTable]);

  useEffect(() => {
    if (!info) return;
    setMenuLoading(true);
    void (async () => {
      const itemArgs = { restaurantId: info.restaurantId };
      const [itemsResult, categoriesResult] = await Promise.allSettled([loadMenu(itemArgs), loadCategories(itemArgs)]);
      if (itemsResult.status === "fulfilled") {
        setMenuUnavailable(false);
        void writeCachedSnapshot(`menu.listItems:${JSON.stringify(itemArgs)}`, itemsResult.value).catch(() => undefined);
        setItems((itemsResult.value as never[]).map((i) => mapItem(i as never)));
      } else {
        const cached = await readCachedSnapshot<never[]>(`menu.listItems:${JSON.stringify(itemArgs)}`).catch(() => undefined);
        if (cached) setItems(cached.map((item) => mapItem(item as never)));
        else setMenuUnavailable(true);
      }
      if (categoriesResult.status === "fulfilled") {
        void writeCachedSnapshot(`menu.listCategories:${JSON.stringify(itemArgs)}`, categoriesResult.value).catch(() => undefined);
        setCategories((categoriesResult.value as never[]).map((c) => mapCategory(c as never)));
      } else {
        const cached = await readCachedSnapshot<never[]>(`menu.listCategories:${JSON.stringify(itemArgs)}`).catch(() => undefined);
        if (cached) setCategories(cached.map((category) => mapCategory(category as never)));
      }
      setMenuLoading(false);
    })();
  }, [info, loadMenu, loadCategories]);

  const add    = (id: string) => { checkoutRequest.current = null; setCart((c) => ({ ...c, [id]: (c[id] ?? 0) + 1 })); };
  const remove = (id: string) => { checkoutRequest.current = null; setCart((c) => { const n = { ...c }; if (!n[id]) return c; n[id]--; if (n[id] <= 0) delete n[id]; return n; }); };

  const available = items.filter((i) => i.isAvailable);
  const total     = available.reduce((s, i) => s + (cart[i.id] ?? 0) * i.priceFcfa, 0);
  const lineCount = Object.values(cart).reduce((s, q) => s + q, 0);

  const submit = async () => {
    if (!info || !name.trim() || lineCount === 0 || pending) return;
    setPending(true);
    const basePayload = { tableToken: token, customerName: name.trim(), customerPhone: phone.trim() || undefined, paymentMethod, items: Object.entries(cart).map(([menuItemId, quantity]) => ({ menuItemId, quantity })) };
    const signature = JSON.stringify(basePayload);
    if (checkoutRequest.current?.signature !== signature) checkoutRequest.current = { signature, requestId: createRequestId() };
    const requestId = checkoutRequest.current.requestId;
    const payload = { ...basePayload, requestId };
    try {
      const res = await submitOrder(payload) as any;
      const mapped = mapOrder(res);
      setPlaced({ id: mapped.id, orderNumber: mapped.orderNumber, totalFcfa: mapped.totalFcfa, paymentMethod, status: mapped.status || "pending" });
      checkoutRequest.current = null;
      setCart({}); setCheckoutOpen(false);
    } catch (err) {
      if (isTemporaryConnectionError(err)) {
        try {
          await enqueueOfflineOrder({ requestId, action: "orders.createByQr", payload, restaurantId: info.restaurantId, queuedAt: Date.now(), paymentAfterSync: false, status: "queued" });
          checkoutRequest.current = null;
          setPlaced({ id: `offline-${requestId}`, orderNumber: "À synchroniser", totalFcfa: total, paymentMethod, status: "pending", requestId, queued: true });
          setCart({}); setCheckoutOpen(false);
          toast.info("Commande gardée sur cet appareil. Elle sera envoyée dès le retour de la connexion.");
        } catch {
          toast.error("La connexion est coupée et le stockage hors ligne est indisponible. Garde cette page ouverte et réessaie.");
        }
      } else toast.error(err instanceof Error ? err.message : "Échec de la commande.");
    }
    finally { setPending(false); }
  };

  /* ── Error ───────────────────────────────────────────────────────── */
  if (infoError) {
    return (
      <main className="flex min-h-screen flex-col items-center justify-center bg-background px-6 text-center">
        <img src={logo} alt="ChopMboa" className="mx-auto size-10 rounded-xl" />
        <h1 className="mt-6 text-lg font-bold tracking-tight">QR Code invalide</h1>
        <p className="mt-3 max-w-xs text-sm text-muted-foreground">{infoError}</p>
      </main>
    );
  }

  /* ── Loading ─────────────────────────────────────────────────────── */
  if (!info) {
    return (
      <main className="min-h-screen bg-background px-6 py-12">
        <div className="mx-auto max-w-md space-y-4">
          <Skeleton className="h-7 w-48" />
          <Skeleton className="h-4 w-64" />
          {Array.from({ length: 3 }).map((_, i) => <Skeleton key={i} className="h-16" />)}
        </div>
      </main>
    );
  }

  /* ── Tracking ────────────────────────────────────────────────────── */
  if (placed) {
    const s = placed.status;
    const cancelled = s === "cancelled";
    const steps = [
      { key: "pending",    label: "Reçue",        done: ["in_kitchen","ready","served","delivered"].includes(s), active: s === "pending" },
      { key: "in_kitchen", label: "En préparation",done: ["ready","served","delivered"].includes(s),              active: s === "in_kitchen" || s === "confirmed" },
      { key: "ready",      label: "Prête !",       done: ["served","delivered"].includes(s),                      active: s === "ready" },
      { key: "served",     label: "Servie",        done: ["served","delivered"].includes(s),                      active: ["served","delivered"].includes(s) },
    ];

    return (
      <main className="mx-auto flex min-h-screen max-w-sm flex-col bg-background px-4 py-8">
        {/* Header */}
        <div className="mb-6 flex items-center gap-2">
          <img src={logo} alt="ChopMboa" className="size-7 rounded-lg" />
          <span className="text-sm font-bold tracking-tight">{info.restaurantName}</span>
        </div>

        {/* Status badge */}
        <div className="mb-5 text-center">
          {cancelled ? (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-destructive/10 px-3 py-1 text-[10px] font-semibold text-destructive">
              <XCircle className="size-3.5" /> Annulée
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-primary/10 px-3 py-1 text-[10px] font-semibold text-primary">
              <span className="relative flex size-1.5">
                <span className="absolute inline-flex size-full animate-ping rounded-full bg-primary opacity-60" />
                <span className="relative inline-flex size-1.5 rounded-full bg-primary" />
              </span>
              {placed.queued ? "En attente de connexion" : "Suivi en temps réel"}
            </span>
          )}
          <h1 className="mt-3 text-lg font-bold tracking-tight">
            {cancelled ? "Commande annulée" : placed.queued ? "Commande enregistrée sur cet appareil" : "Où en est ma commande ?"}
          </h1>
          {placed.queued && <p className="mt-2 text-xs text-muted-foreground">Elle sera envoyée au restaurant dès que la connexion à la base sera rétablie. Garde cette page ouverte.</p>}
        </div>

        {/* Timeline */}
        {!cancelled && !placed.queued && (
          <div className="mb-6 space-y-5 rounded-lg border border-border/60 bg-card p-5">
            {steps.map((step, i) => (
              <div key={step.key} className="flex items-start gap-3">
                <div className={[
                  "flex size-7 shrink-0 items-center justify-center rounded-full border text-xs font-bold transition-colors",
                  step.done   ? "border-primary/30 bg-primary/10 text-primary" :
                  step.active ? "border-primary bg-primary text-primary-foreground" :
                                "border-border bg-muted text-muted-foreground",
                ].join(" ")}>
                  {step.done ? <Check className="size-3.5" /> : i + 1}
                </div>
                <div className="pt-0.5">
                  <p className={["text-sm font-semibold", step.active ? "text-primary" : step.done ? "text-foreground" : "text-muted-foreground"].join(" ")}>
                    {step.label}
                  </p>
                  {/* Waiter slot */}
                  {step.key === "ready" && ["ready","served","delivered"].includes(s) && placed.waiterName && (
                    <div className="mt-1.5 flex items-center gap-2 text-xs text-muted-foreground">
                      {placed.waiterAvatar
                        ? <img src={placed.waiterAvatar} alt={placed.waiterName} className="size-5 rounded-full object-cover" />
                        : <div className="flex size-5 items-center justify-center rounded-full bg-muted text-[9px] font-bold">{placed.waiterName[0]}</div>}
                      <span>{placed.waiterName}</span>
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Order summary */}
        <div className="mb-6 space-y-2 rounded-lg border border-border/60 bg-card p-4 text-xs">
          {[
            { label: "Commande",  value: placed.orderNumber },
            { label: "Total",     value: formatFcfa(placed.totalFcfa) },
            { label: "Table",     value: `Table ${info.tableNumber}` },
            { label: "Paiement",  value: placed.paymentMethod === "mobile_money" ? "Mobile Money" : "Espèces" },
          ].map((r) => (
            <div key={r.label} className="flex justify-between">
              <span className="text-muted-foreground">{r.label}</span>
              <span className="font-semibold">{r.value}</span>
            </div>
          ))}
        </div>

        {/* Mobile Money instructions */}
        {placed.paymentMethod === "mobile_money" && s === "pending" && (info.momoActive || info.omActive) && (
          <div className="mb-6 space-y-2 rounded-lg border border-border/60 bg-muted/40 p-3 text-xs">
            <p className="font-medium text-muted-foreground">Effectuez votre transfert :</p>
            {info.momoActive && info.momoNumber && (
              <div className="rounded-md border border-border/60 bg-card px-3 py-2">
                <p className="text-muted-foreground">MTN MoMo</p>
                <p className="font-bold">{info.momoNumber}</p>
                {info.momoName && <p className="text-muted-foreground">{info.momoName}</p>}
              </div>
            )}
            {info.omActive && info.omNumber && (
              <div className="rounded-md border border-border/60 bg-card px-3 py-2">
                <p className="text-muted-foreground">Orange Money</p>
                <p className="font-bold">{info.omNumber}</p>
                {info.omName && <p className="text-muted-foreground">{info.omName}</p>}
              </div>
            )}
          </div>
        )}

        {/* Actions */}
        <div className="mt-auto space-y-2">
          <Button variant="outline" className="w-full" onClick={async () => { setTrackingLoading(true); await fetchTracking(); setTrackingLoading(false); }} disabled={trackingLoading}>
            <RefreshCw className={["size-3.5", trackingLoading ? "animate-spin" : ""].join(" ")} />
            Actualiser
          </Button>
          <Button variant="ghost" className="w-full text-muted-foreground" onClick={() => setPlaced(null)}>
            Retourner au menu
          </Button>
        </div>
      </main>
    );
  }

  /* ── Menu ────────────────────────────────────────────────────────── */
  return (
    <main className="min-h-screen bg-background pb-28">

      {/* Header */}
      <header className="border-b border-border/60 bg-card">
        <div className="mx-auto max-w-xl px-4 py-5">
          <div className="flex items-center gap-3">
            <div className="flex size-12 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-border/60 bg-muted">
              {info.logoUrl
                ? <img src={info.logoUrl} alt={info.restaurantName} className="size-full object-cover" />
                : <Store className="size-5 text-muted-foreground" />}
            </div>
            <div>
              <h1 className="text-base font-bold tracking-tight">{info.restaurantName}</h1>
              <p className="text-xs text-muted-foreground">Table {info.tableNumber}</p>
            </div>
          </div>

          {info.landmark && (
            <div className="mt-3 flex items-center gap-1.5 text-xs text-muted-foreground">
              <MapPin className="size-3.5 shrink-0 text-primary" />
              <span>{info.landmark}</span>
            </div>
          )}

          <div className="mt-2 flex flex-wrap gap-3 text-xs text-muted-foreground">
            {info.restaurantAddress && <span className="flex items-center gap-1"><MapPin className="size-3" />{info.restaurantAddress}</span>}
            {info.restaurantPhone   && <span className="flex items-center gap-1"><Phone className="size-3" />{info.restaurantPhone}</span>}
            {info.latitude != null && info.longitude != null && (
              <a href={`https://www.google.com/maps?q=${info.latitude},${info.longitude}`} target="_blank" rel="noreferrer" className="flex items-center gap-1 text-primary">
                <Navigation className="size-3" /> Itinéraire <ExternalLink className="size-3" />
              </a>
            )}
          </div>
        </div>
      </header>

      {menuUnavailable && <div className="mx-auto max-w-xl px-4 pt-4"><p className="rounded-lg border border-amber-400/60 bg-amber-500/10 p-3 text-xs text-amber-900 dark:text-amber-200">Le réseau est indisponible et ce menu n’est pas encore enregistré sur cet appareil. Réessaie quand la connexion revient.</p></div>}

      {/* Body */}
      <div className="mx-auto max-w-xl px-4 py-5">
        {/* Category pills */}
        {categories.length > 0 && (
          <div className="mb-4 flex flex-wrap gap-1.5">
            {categories.map((c) => (
              <span key={c.id} className="rounded-md border border-border bg-muted/50 px-2.5 py-0.5 text-xs">
                {c.name}
              </span>
            ))}
          </div>
        )}

        {/* Items */}
        {menuLoading ? (
          <div className="space-y-2.5">{Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-20" />)}</div>
        ) : available.length === 0 ? (
          <div className="flex flex-col items-center rounded-lg border border-border py-12 text-center">
            <ChefHat className="size-7 text-muted-foreground/40" />
            <p className="mt-3 text-sm font-semibold">Menu indisponible</p>
            <p className="mt-1 text-xs text-muted-foreground">Aucun plat disponible pour l'instant.</p>
          </div>
        ) : (
          <div className="space-y-2.5">
            {available.map((item) => {
              const qty = cart[item.id] ?? 0;
              return (
                <div key={item.id} className="flex items-center gap-3 rounded-lg border border-border/60 bg-card p-3 transition-colors hover:border-primary/30">
                  <div className="flex size-16 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border/60 bg-muted">
                    {item.imageUrl
                      ? <img src={item.imageUrl} alt={item.name} className="size-full object-cover" />
                      : <UtensilsCrossed className="size-5 text-muted-foreground/40" />}
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-semibold tracking-tight">{item.name}</p>
                    {item.description && <p className="line-clamp-1 text-xs text-muted-foreground">{item.description}</p>}
                    <p className="mt-1 text-sm font-bold text-primary">{formatFcfa(item.priceFcfa)}</p>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <Button size="sm" variant="outline" className="size-7 p-0" disabled={!qty} onClick={() => remove(item.id)}>
                      <Minus className="size-3" />
                    </Button>
                    <span className="w-4 text-center text-sm font-bold">{qty || ""}</span>
                    <Button size="sm" className="size-7 p-0" onClick={() => add(item.id)}>
                      <Plus className="size-3" />
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Sticky cart bar */}
      {lineCount > 0 && (
        <div className="fixed inset-x-0 bottom-0 z-40 border-t border-border/60 bg-background/95 px-6 py-3 backdrop-blur-md">
          <div className="mx-auto flex max-w-xl items-center justify-between gap-3">
            <div>
              <p className="text-sm font-bold tracking-tight">{lineCount} article{lineCount > 1 ? "s" : ""} · {formatFcfa(total)}</p>
              <p className="text-xs text-muted-foreground">Table {info.tableNumber}</p>
            </div>
            <Button onClick={() => setCheckoutOpen(true)}>Commander</Button>
          </div>
        </div>
      )}

      {/* Checkout dialog */}
      <Dialog open={checkoutOpen} onOpenChange={setCheckoutOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Votre commande</DialogTitle>
            <DialogDescription>{lineCount} article{lineCount > 1 ? "s" : ""} · {formatFcfa(total)} · Table {info.tableNumber}</DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="tc-name" className="text-xs font-medium text-muted-foreground">Votre nom *</Label>
              <Input id="tc-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Ex: Jean" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="tc-phone" className="text-xs font-medium text-muted-foreground">Téléphone (optionnel)</Label>
              <Input id="tc-phone" value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" placeholder="+237 6…" />
            </div>

            {/* Payment */}
            <div className="space-y-2">
              <p className="text-xs font-medium text-muted-foreground">Mode de règlement</p>
              <div className="grid grid-cols-2 gap-2">
                {info.cashActive !== false && (
                  <button
                    type="button"
                    onClick={() => setPaymentMethod("cash")}
                    className={["flex flex-col items-center gap-1 rounded-lg border p-3 text-center transition-colors",
                      paymentMethod === "cash" ? "border-primary/40 bg-primary/5 text-primary" : "border-border hover:bg-muted/30"].join(" ")}
                  >
                    <span className="text-lg">💵</span>
                    <span className="text-[11px] font-semibold tracking-tight">Espèces</span>
                  </button>
                )}
                {(info.momoActive || info.omActive) && (
                  <button
                    type="button"
                    onClick={() => setPaymentMethod("mobile_money")}
                    className={["flex flex-col items-center gap-1 rounded-lg border p-3 text-center transition-colors",
                      paymentMethod === "mobile_money" ? "border-primary/40 bg-primary/5 text-primary" : "border-border hover:bg-muted/30"].join(" ")}
                  >
                    <span className="text-lg">📱</span>
                    <span className="text-[11px] font-semibold tracking-tight">Mobile Money</span>
                  </button>
                )}
              </div>

              {paymentMethod === "mobile_money" && (
                <div className="space-y-1.5 rounded-lg border border-border/60 bg-muted/40 p-3 text-xs">
                  {info.momoActive && info.momoNumber && (
                    <div>
                      <p className="text-muted-foreground">MTN MoMo</p>
                      <p className="font-bold">{info.momoNumber}{info.momoName ? ` · ${info.momoName}` : ""}</p>
                    </div>
                  )}
                  {info.omActive && info.omNumber && (
                    <div>
                      <p className="text-muted-foreground">Orange Money</p>
                      <p className="font-bold">{info.omNumber}{info.omName ? ` · ${info.omName}` : ""}</p>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setCheckoutOpen(false)}>Annuler</Button>
            <Button onClick={submit} disabled={pending || !name.trim()}>
              {pending && <Loader2 className="mr-2 size-3.5 animate-spin" />}
              Envoyer en cuisine
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </main>
  );
}
