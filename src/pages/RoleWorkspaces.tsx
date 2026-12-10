import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NoWorkspace, RoleShell } from "@/components/RoleShell";
import { usePollAction } from "@/hooks/use-poll";
import { useStaffContext, type StaffContext } from "@/hooks/use-staff-context";
import { createRequestId, isTemporaryConnectionError, useAction, api } from "@/lib/neon-actions";
import { enqueueOfflineOrder, listOfflineOrders, OFFLINE_QUEUE_EVENT } from "@/lib/offline-orders";
import { formatFcfa, formatTime, ORDER_TYPE_LABELS, PAYMENT_METHOD_LABELS } from "@/lib/chopmboa";
import {
  Bike, Check, ChefHat, CircleCheck, Clock, CookingPot, Loader2,
  Minus, Plus, Receipt, Search, Trash2, Utensils,
  Coins, Percent, CheckCircle2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

/* ── Shared types ─────────────────────────────────────────────────────── */
interface ActiveOrder {
  id: string; order_number: string; status: string;
  order_type: "dine_in" | "delivery"; payment_method: "cash" | "mobile_money";
  payment_status: "pending" | "paid"; total_fcfa: number;
  customer_name: string | null; delivery_address: string | null;
  table_id: string | null; created_at: string | Date;
  items: { id: string; quantity: number; item_name: string; menu_item_id: string; price_fcfa: number; notes: string | null; kitchen_status?: "pending"|"in_progress"|"ready"; station_id?:string|null; station_name?:string|null }[];
}

function StatusPill({ status }: { status: string }) {
  const map: Record<string, { label: string; cls: string }> = {
    pending:           { label: "En attente",     cls: "bg-amber-500/10 text-amber-700" },
    confirmed:         { label: "Confirmée",       cls: "bg-sky-500/10 text-sky-700" },
    in_kitchen:        { label: "En préparation",  cls: "bg-orange-500/10 text-orange-700" },
    ready:             { label: "Prête",           cls: "bg-emerald-500/10 text-emerald-700" },
    out_for_delivery:  { label: "En livraison",    cls: "bg-violet-500/10 text-violet-700" },
  };
  const { label, cls } = map[status] ?? { label: status, cls: "bg-muted text-muted-foreground" };
  return <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${cls}`}>{label}</span>;
}

function minutesSince(iso: string | Date) {
  return Math.floor((Date.now() - new Date(iso).getTime()) / 60_000);
}

function TimeBadge({ iso }: { iso: string | Date }) {
  const mins = minutesSince(iso);
  const cls = mins >= 15 ? "bg-red-500/10 text-red-600" : mins >= 8 ? "bg-amber-500/10 text-amber-600" : "bg-muted text-muted-foreground";
  return <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold ${cls}`}><Clock className="size-3" />{mins}m</span>;
}

function useRoleGuard() {
  const { context, loading } = useStaffContext();
  if (loading) return { node: <div className="flex min-h-screen items-center justify-center"><Loader2 className="size-5 animate-spin text-muted-foreground" /></div>, context: undefined };
  if (!context?.primaryRestaurantId) return { node: <NoWorkspace />, context: undefined };
  return { node: null, context };
}

/* ═══════════════════════════════════════════════════════════════════════
   KDS — Kitchen Display System
   ═══════════════════════════════════════════════════════════════════════ */
export function KitchenPage() {
  const g = useRoleGuard();
  if (g.node) return g.node;
  return <KitchenView restaurantId={g.context!.primaryRestaurantId!} context={g.context!} />;
}

export function KitchenView({ restaurantId, context, embedded, advanced = false }: { restaurantId: string; context: StaffContext; embedded?: boolean; advanced?: boolean }) {
  const poll      = usePollAction<ActiveOrder[]>(api.orders.activeWithItems, { restaurantId }, 10_000);
  const capabilities = usePollAction<{hasAdvancedKds:boolean}>(api.kitchen.capabilities,{restaurantId},60_000);
  const advancedMode = advanced || Boolean(capabilities.data?.hasAdvancedKds);
  const stationsPoll = usePollAction<{id:string;name:string}[]>(api.kitchen.listStations,{restaurantId},30_000,advancedMode);
  const routingPoll = usePollAction<{id:string;name:string;station_id:string|null}[]>(api.kitchen.listMenuRouting,{restaurantId},30_000,advancedMode);
  const setStatus = useAction(api.orders.setStatus);
  const createStation = useAction<{restaurantId:string;name:string}>(api.kitchen.createStation);
  const updateKitchenItem = useAction<{restaurantId:string;itemId:string;stationId?:string|null;status:string}>(api.kitchen.updateItem);
  const routeMenuItem = useAction<{restaurantId:string;menuItemId:string;stationId:string|null}>(api.kitchen.routeMenuItem);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [stationName,setStationName]=useState("");
  const [stationFilter,setStationFilter]=useState("all");
  const prevCount = useRef<number | null>(null);
  const orders    = [...(poll.data ?? [])].sort((a,b)=>advancedMode ? new Date(a.created_at).getTime()-new Date(b.created_at).getTime() : new Date(b.created_at).getTime()-new Date(a.created_at).getTime());
  const cols = [
    { key: "new",     title: "Nouvelles",       icon: <ChefHat className="size-3.5 text-primary" />,        list: orders.filter(o => o.status === "pending" || o.status === "confirmed"), action: { label: "Commencer", to: "in_kitchen" as const } },
    { key: "kitchen", title: "En préparation",  icon: <CookingPot className="size-3.5 text-orange-500" />,  list: orders.filter(o => o.status === "in_kitchen"),                           action: { label: "Marquer prête", to: "ready" as const } },
    { key: "ready",   title: "Prêtes",          icon: <CircleCheck className="size-3.5 text-emerald-500" />,list: orders.filter(o => o.status === "ready"),                                action: { label: "Servie", to: "served" as const } },
  ];

  const inner = (
    <div className="space-y-4">
      {advancedMode && <><div className="grid gap-3 sm:grid-cols-3"><div className="rounded-lg border bg-card p-3"><p className="text-xs text-muted-foreground">Tickets actifs</p><p className="text-xl font-bold">{orders.length}</p></div><div className="rounded-lg border bg-card p-3"><p className="text-xs text-muted-foreground">Plus ancienne commande</p><p className="text-xl font-bold">{orders.length ? `${minutesSince(orders[0].created_at)} min` : "—"}</p></div><div className="rounded-lg border bg-card p-3"><p className="text-xs text-muted-foreground">Priorité</p><p className="text-sm font-semibold">Les plus anciennes en premier</p></div></div><div className="flex flex-wrap items-center gap-2 rounded-lg border bg-card p-3"><Input className="w-48" value={stationName} onChange={(event)=>setStationName(event.target.value)} placeholder="Nouveau poste (grill, bar…)"/><Button size="sm" disabled={!stationName.trim()} onClick={()=>void createStation({restaurantId,name:stationName}).then(()=>{setStationName("");stationsPoll.refresh();}).catch((error:unknown)=>toast.error(error instanceof Error?error.message:"Création du poste impossible."))}>Ajouter un poste</Button><select className="ml-auto h-9 rounded-md border bg-background px-3 text-sm" value={stationFilter} onChange={(event)=>setStationFilter(event.target.value)}><option value="all">Tous les postes</option>{(stationsPoll.data??[]).map((station)=><option key={station.id} value={station.id}>{station.name}</option>)}</select></div><div className="rounded-lg border bg-card p-3"><p className="mb-2 text-sm font-semibold">Routage permanent des plats</p><p className="mb-3 text-xs text-muted-foreground">Chaque nouveau ticket enverra ces plats au poste choisi.</p><div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">{(routingPoll.data??[]).map(item=><label key={item.id} className="flex items-center justify-between gap-2 rounded-md border p-2 text-xs"><span className="truncate">{item.name}</span><select className="h-8 max-w-36 rounded border bg-background px-1" value={item.station_id??""} onChange={(event)=>void routeMenuItem({restaurantId,menuItemId:item.id,stationId:event.target.value||null}).then(()=>{routingPoll.refresh();poll.refresh();}).catch((error:unknown)=>toast.error(error instanceof Error?error.message:"Routage impossible."))}><option value="">Aucun poste</option>{(stationsPoll.data??[]).map(station=><option key={station.id} value={station.id}>{station.name}</option>)}</select></label>)}</div></div></>}
    <div className="flex flex-col gap-5 lg:flex-row">
      {cols.map(col => (
        <div key={col.key} className="flex-1 space-y-3">
          <div className="flex items-center gap-2">
            {col.icon}
            <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{col.title}</span>
            <span className="ml-auto rounded-full bg-muted px-2 py-0.5 text-[10px] font-semibold text-muted-foreground">{col.list.filter(order=>!advancedMode||stationFilter==="all"||order.items.some(item=>item.station_id===stationFilter)).length}</span>
          </div>
          <div className="space-y-2">
            {col.list.filter(order=>!advancedMode||stationFilter==="all"||order.items.some(item=>item.station_id===stationFilter)).map(o => (
              <div key={o.id} className="rounded-lg border border-border/60 bg-card p-3 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-bold tracking-tight">{o.order_number}</span>
                  <div className="flex items-center gap-1.5">
                    <TimeBadge iso={o.created_at} />
                    <StatusPill status={o.status} />
                  </div>
                </div>
                <p className="text-xs text-muted-foreground">
                  {ORDER_TYPE_LABELS[o.order_type]}{o.customer_name ? ` · ${o.customer_name}` : ""} · {formatTime(new Date(o.created_at).getTime())}
                </p>
                <ul className="space-y-0.5">
                  {(o.items || []).filter(it=>!advancedMode||stationFilter==="all"||it.station_id===stationFilter).map(it => (
                    <li key={it.id} className="flex gap-1.5 text-xs">
                      <span className="font-bold text-primary">{it.quantity}×</span>
                      <span>{it.item_name}</span>
                      {it.notes && <span className="text-muted-foreground"> · {it.notes}</span>}
                      {advancedMode && <div className="ml-auto flex items-center gap-1"><select className="h-7 rounded border bg-background px-1 text-[10px]" value={it.station_id??""} aria-label={`Poste pour ${it.item_name}`} onChange={(event)=>void updateKitchenItem({restaurantId,itemId:it.id,stationId:event.target.value||null,status:it.kitchen_status??"pending"}).then(()=>poll.refresh()).catch((error:unknown)=>toast.error(error instanceof Error?error.message:"Affectation impossible."))}><option value="">Sans poste</option>{(stationsPoll.data??[]).map(station=><option key={station.id} value={station.id}>{station.name}</option>)}</select><Button size="sm" variant="outline" className="h-7 px-2 text-[10px]" disabled={pendingId===it.id} onClick={()=>{const status=it.kitchen_status==="ready"?"pending":it.kitchen_status==="in_progress"?"ready":"in_progress";setPendingId(it.id);void updateKitchenItem({restaurantId,itemId:it.id,stationId:it.station_id,status}).then(()=>poll.refresh()).catch((error:unknown)=>toast.error(error instanceof Error?error.message:"Mise à jour impossible.")).finally(()=>setPendingId(null));}}>{it.kitchen_status==="ready"?"Prêt":it.kitchen_status==="in_progress"?"Terminer":"Démarrer"}</Button></div>}
                    </li>
                  ))}
                </ul>
                {(!advancedMode || col.key === "ready") && <Button size="sm" className="w-full h-7 text-xs" disabled={pendingId === o.id} onClick={() => void move(o, col.action.to)}>
                  {pendingId === o.id && <Loader2 className="mr-1.5 size-3 animate-spin" />}
                  {col.action.label}
                </Button>}
              </div>
            ))}
            {col.list.filter(order=>!advancedMode||stationFilter==="all"||order.items.some(item=>item.station_id===stationFilter)).length === 0 && <p className="text-xs text-muted-foreground">Rien ici.</p>}
          </div>
        </div>
      ))}
    </div>
    </div>
  );

  useEffect(() => {
    if (prevCount.current !== null && orders.length > prevCount.current) {
      try { const a = new AudioContext(), o = a.createOscillator(), g = a.createGain(); o.connect(g); g.connect(a.destination); o.frequency.value = 880; g.gain.setValueAtTime(0.15, a.currentTime); g.gain.exponentialRampToValueAtTime(0.001, a.currentTime + 0.6); o.start(); o.stop(a.currentTime + 0.6); } catch { /**/ }
      toast("Nouvelle commande !", { icon: "🔔" });
    }
    prevCount.current = orders.length;
  }, [orders.length]);

  const move = async (o: ActiveOrder, to: "in_kitchen" | "ready" | "served") => {
    setPendingId(o.id);
    try { await setStatus({ orderId: o.id, status: to }); poll.refresh(); }
    catch (err) { toast.error(err instanceof Error ? err.message : "Erreur."); }
    finally { setPendingId(null); }
  };

  if (embedded) return inner;
  return <RoleShell context={context} title="Cuisine" icon={<CookingPot className="size-3.5" />}>{inner}</RoleShell>;
}

/* ═══════════════════════════════════════════════════════════════════════
   POS — Point of Sale
   ═══════════════════════════════════════════════════════════════════════ */
export function PosPage() {
  const g = useRoleGuard();
  if (g.node) return g.node;
  return <PosView restaurantId={g.context!.primaryRestaurantId!} context={g.context!} />;
}

export function PosView({ restaurantId, context, embedded }: { restaurantId: string; context: StaffContext; embedded?: boolean }) {
  const ordersPoll      = usePollAction<ActiveOrder[]>(api.orders.activeWithItems, { restaurantId }, 10_000);
  const menuPoll        = usePollAction<any[]>(api.menu.listItems,       { restaurantId });
  const categoriesPoll  = usePollAction<any[]>(api.menu.listCategories,  { restaurantId });
  const tablesPoll      = usePollAction<any[]>(api.tables.list,          { restaurantId });
  const markPaid        = useAction(api.orders.markPaid);
  const setStatus       = useAction(api.orders.setStatus);
  const createOrder     = useAction<{ restaurantId: string; orderType: "dine_in" | "delivery"; tableId?: string; customerName?: string; paymentMethod: "cash" | "mobile_money"; items: { menuItemId: string; quantity: number }[] }, { id: string; order_number: string }>(api.orders.create);

  const [mode, setMode]   = useState<"terminal" | "tickets">("terminal");
  const [cart, setCart]   = useState<Record<string, { id: string; name: string; price_fcfa: number; quantity: number }>>({});
  const [catId, setCatId] = useState("all");
  const [search, setSearch]           = useState("");
  const [ticketSearch, setTicketSearch] = useState("");
  const [orderType, setOrderType]     = useState<"dine_in" | "delivery">("dine_in");
  const [tableId, setTableId]         = useState("");
  const [customerName, setCustomerName] = useState("");
  const [paymentMethod, setPaymentMethod] = useState<"cash" | "mobile_money">("cash");
  const [discount, setDiscount]       = useState(0);
  const [cashReceived, setCashReceived] = useState("");
  const [checkoutPending, setCheckoutPending] = useState(false);
  const [pendingId, setPendingId]     = useState<string | null>(null);
  const [editingId, setEditingId]     = useState<string | null>(null);
  const [editingNumber, setEditingNumber] = useState<string | null>(null);
  const [thankYou, setThankYou]       = useState<{ orderNumber: string; amount: number } | null>(null);
  const [offlinePending, setOfflinePending] = useState(0);
  const checkoutRequest = useRef<{ signature: string; requestId: string } | null>(null);

  const refreshOfflineQueue = useCallback(() => {
    void listOfflineOrders().then((entries) => setOfflinePending(entries.filter((entry) => entry.restaurantId === restaurantId).length));
  }, [restaurantId]);
  useEffect(() => {
    refreshOfflineQueue();
    window.addEventListener(OFFLINE_QUEUE_EVENT, refreshOfflineQueue);
    return () => window.removeEventListener(OFFLINE_QUEUE_EVENT, refreshOfflineQueue);
  }, [refreshOfflineQueue]);

  const orders     = ordersPoll.data ?? [];
  const menuItems  = menuPoll.data ?? [];
  const categories = categoriesPoll.data ?? [];
  const tables     = tablesPoll.data ?? [];
  const toCollect  = orders.filter(o => o.payment_status === "pending").length;

  const products = useMemo(() => menuItems.filter(i =>
    (catId === "all" || i.category_id === catId) &&
    (i.name.toLowerCase().includes(search.toLowerCase())) &&
    i.is_available
  ), [menuItems, catId, search]);

  const tickets = useMemo(() => orders.filter(o =>
    !ticketSearch || o.order_number.toLowerCase().includes(ticketSearch.toLowerCase()) || (o.customer_name ?? "").toLowerCase().includes(ticketSearch.toLowerCase())
  ), [orders, ticketSearch]);

  const addToCart = (item: any) => {
    if (editingId) { toast.warning("Terminez ou annulez le ticket en cours."); return; }
    setCart(p => ({ ...p, [item.id]: { id: item.id, name: item.name, price_fcfa: Number(item.price_fcfa), quantity: (p[item.id]?.quantity ?? 0) + 1 } }));
  };
  const updateQty = (id: string, d: number) => {
    if (editingId) return;
    setCart(p => { const q = (p[id]?.quantity ?? 0) + d; if (q <= 0) { const n = { ...p }; delete n[id]; return n; } return { ...p, [id]: { ...p[id], quantity: q } }; });
  };
  const clearCart = () => { checkoutRequest.current = null; setCart({}); setDiscount(0); setCashReceived(""); setCustomerName(""); setTableId(""); setEditingId(null); setEditingNumber(null); };

  const loadTicket = (o: ActiveOrder) => {
    const c: typeof cart = {};
    (o.items || []).forEach(it => { c[it.menu_item_id] = { id: it.menu_item_id, name: it.item_name, price_fcfa: Number(it.price_fcfa || 0), quantity: it.quantity }; });
    setCart(c); setOrderType(o.order_type); setTableId(o.table_id || ""); setCustomerName(o.customer_name || "");
    setPaymentMethod(o.payment_method || "cash"); setEditingId(o.id); setEditingNumber(o.order_number);
    toast.info(`Ticket ${o.order_number} chargé.`);
  };

  const subtotal   = useMemo(() => Object.values(cart).reduce((s, l) => s + l.price_fcfa * l.quantity, 0), [cart]);
  const discountAmt= Math.round(subtotal * discount / 100);
  const totalToPay = subtotal - discountAmt;
  const change     = useMemo(() => { const r = Number(cashReceived); return r > totalToPay ? r - totalToPay : 0; }, [cashReceived, totalToPay]);

  const handleCheckout = async () => {
    if (Object.keys(cart).length === 0) { toast.error("Panier vide."); return; }
    if (orderType === "dine_in" && !tableId && !editingId) { toast.error("Sélectionnez une table."); return; }
    setCheckoutPending(true);
    try {
      if (editingId) {
        await markPaid({ orderId: editingId });
        setThankYou({ orderNumber: editingNumber ?? "", amount: totalToPay });
      } else {
        const basePayload = { restaurantId, orderType, tableId: orderType === "dine_in" ? tableId : undefined, customerName: customerName.trim() || undefined, paymentMethod, items: Object.values(cart).map(l => ({ menuItemId: l.id, quantity: l.quantity })) };
        const signature = JSON.stringify(basePayload);
        if (checkoutRequest.current?.signature !== signature) checkoutRequest.current = { signature, requestId: createRequestId() };
        const requestId = checkoutRequest.current.requestId;
        const payload = { ...basePayload, requestId };
        let res;
        try {
          res = await createOrder(payload);
        } catch (error) {
          if (!isTemporaryConnectionError(error)) throw error;
          await enqueueOfflineOrder({ requestId, action: "orders.create", payload, restaurantId, queuedAt: Date.now(), paymentAfterSync: true, status: "queued" });
          checkoutRequest.current = null;
          toast.info("Vente enregistrée sur cet appareil. Elle sera envoyée dès le retour de la connexion.");
          clearCart();
          ordersPoll.refresh();
          return;
        }
        try {
          await markPaid({ orderId: res.id });
        } catch (error) {
          if (isTemporaryConnectionError(error)) {
            await enqueueOfflineOrder({ requestId, action: "orders.create", payload, restaurantId, queuedAt: Date.now(), paymentAfterSync: true, serverOrderId: res.id, serverOrder: res, status: "queued" });
            checkoutRequest.current = null;
            toast.info("Commande créée. Son encaissement sera synchronisé avec le retour de la connexion.");
          } else {
            toast.error("Commande créée, mais son encaissement reste à confirmer dans l’onglet tickets.");
          }
          clearCart();
          ordersPoll.refresh();
          return;
        }
        checkoutRequest.current = null;
        setThankYou({ orderNumber: res.order_number, amount: totalToPay });
      }
      clearCart(); ordersPoll.refresh(); setMode("terminal");
    } catch (err) { toast.error(err instanceof Error ? err.message : "Erreur."); }
    finally { setCheckoutPending(false); }
  };

  const collect = async (o: ActiveOrder) => {
    setPendingId(o.id);
    try { await markPaid({ orderId: o.id }); setThankYou({ orderNumber: o.order_number, amount: o.total_fcfa }); ordersPoll.refresh(); }
    catch (err) { toast.error(err instanceof Error ? err.message : "Erreur."); }
    finally { setPendingId(null); }
  };

  const inner = (
    <div className="space-y-4">
      {offlinePending > 0 && <div className="rounded-lg border border-amber-400/60 bg-amber-500/10 px-4 py-3 text-sm text-amber-900 dark:text-amber-200">{offlinePending} commande(s) de ce restaurant attendent la synchronisation. Garde cet appareil connecté jusqu’à leur envoi.</div>}
      {/* Thank-you overlay */}
      {thankYou && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm" onClick={() => setThankYou(null)}>
          <div className="w-full max-w-xs rounded-xl border border-border bg-card p-7 text-center space-y-4 shadow-xl" onClick={e => e.stopPropagation()}>
            <div className="text-4xl">🎉</div>
            <div>
              <p className="text-lg font-bold">Merci !</p>
              <p className="text-xs text-muted-foreground">Paiement confirmé</p>
            </div>
            <div className="rounded-lg border border-border bg-muted/40 py-3">
              <p className="text-2xl font-bold">{formatFcfa(thankYou.amount)}</p>
              {thankYou.orderNumber && <p className="text-xs text-muted-foreground">#{thankYou.orderNumber}</p>}
            </div>
            <Button className="w-full" size="sm" onClick={() => setThankYou(null)}>
              <Check className="size-3.5 mr-1.5" /> Nouvelle vente
            </Button>
          </div>
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-12">
        {/* Left — catalog / tickets */}
        <div className="space-y-4 lg:col-span-8">
          {/* Mode tabs */}
          <div className="flex border-b border-border/60">
            {[
              { key: "terminal", label: "Nouvelle vente", icon: <Receipt className="size-3.5" /> },
              { key: "tickets",  label: "Factures", icon: <Coins className="size-3.5" />, badge: toCollect },
            ].map(t => (
              <button key={t.key} onClick={() => setMode(t.key as "terminal" | "tickets")}
                className={["flex items-center gap-1.5 px-4 py-2.5 text-xs font-medium border-b-2 transition-colors",
                  mode === t.key ? "border-primary text-primary" : "border-transparent text-muted-foreground hover:text-foreground"].join(" ")}>
                {t.icon} {t.label}
                {t.badge ? <span className="ml-1 rounded-full bg-primary text-primary-foreground px-1.5 py-0.5 text-[9px] font-bold">{t.badge}</span> : null}
              </button>
            ))}
          </div>

          {mode === "terminal" ? (
            <div className="space-y-3">
              {/* Filters */}
              <div className="flex flex-wrap gap-2">
                <div className="relative min-w-40">
                  <Search className="absolute left-2.5 top-2.5 size-3.5 text-muted-foreground" />
                  <Input value={search} onChange={e => setSearch(e.target.value)} placeholder="Rechercher…" className="pl-8 h-8 text-xs" />
                </div>
                <div className="flex flex-wrap gap-1">
                  <button onClick={() => setCatId("all")} className={["rounded-md border px-2.5 py-1 text-xs font-medium transition-colors", catId === "all" ? "border-primary/40 bg-primary/5 text-primary" : "border-border text-muted-foreground hover:text-foreground"].join(" ")}>Tous</button>
                  {categories.map((c: any) => (
                    <button key={c.id} onClick={() => setCatId(c.id)} className={["rounded-md border px-2.5 py-1 text-xs font-medium transition-colors", catId === c.id ? "border-primary/40 bg-primary/5 text-primary" : "border-border text-muted-foreground hover:text-foreground"].join(" ")}>{c.name}</button>
                  ))}
                </div>
              </div>

              {/* Product grid */}
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-4">
                {products.map((item: any) => (
                  <button key={item.id} onClick={() => addToCart(item)}
                    className="group flex flex-col gap-1.5 rounded-lg border border-border/60 bg-card p-3 text-left hover:border-primary/30 hover:bg-primary/3 transition-colors">
                    <span className="text-[10px] text-muted-foreground">{categories.find((c: any) => c.id === item.category_id)?.name ?? "Plat"}</span>
                    <span className="text-xs font-semibold leading-snug tracking-tight">{item.name}</span>
                    <span className="text-xs font-bold text-primary">{formatFcfa(Number(item.price_fcfa))}</span>
                  </button>
                ))}
                {products.length === 0 && <p className="col-span-full py-8 text-center text-xs text-muted-foreground">Aucun plat trouvé.</p>}
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="relative max-w-xs">
                <Search className="absolute left-2.5 top-2.5 size-3.5 text-muted-foreground" />
                <Input value={ticketSearch} onChange={e => setTicketSearch(e.target.value)} placeholder="N° ou client…" className="pl-8 h-8 text-xs" />
              </div>
              <div className="grid gap-3 md:grid-cols-2">
                {tickets.map(o => (
                  <div key={o.id} onClick={() => loadTicket(o)}
                    className={["rounded-lg border border-border/60 bg-card p-3 cursor-pointer transition-colors space-y-2",
                      editingId === o.id ? "border-primary/30 bg-primary/3" : "border-transparent hover:border-primary/20 hover:bg-primary/3"].join(" ")}>
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-1.5">
                        <Receipt className="size-3.5 text-primary" />
                        <span className="text-xs font-bold">{o.order_number}</span>
                      </div>
                      <Badge variant={o.payment_status === "paid" ? "secondary" : "destructive"} className="text-[9px]">
                        {o.payment_status === "paid" ? "Payé" : "À encaisser"}
                      </Badge>
                    </div>
                    <p className="text-[10px] text-muted-foreground">{ORDER_TYPE_LABELS[o.order_type]} · {formatTime(new Date(o.created_at).getTime())}</p>
                    <div className="rounded-md border border-border/60 bg-muted px-2.5 py-2 space-y-0.5">
                      {(o.items || []).map(it => (
                        <div key={it.id} className="flex justify-between text-[10px]">
                          <span><span className="font-bold text-primary">{it.quantity}×</span> {it.item_name}</span>
                        </div>
                      ))}
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold text-primary">{formatFcfa(o.total_fcfa)}</span>
                      {o.payment_status === "pending" && (
                        <Button size="sm" className="h-6 px-2 text-[10px]" disabled={pendingId === o.id}
                          onClick={e => { e.stopPropagation(); void collect(o); }}>
                          {pendingId === o.id ? <Loader2 className="size-3 animate-spin" /> : "Encaisser"}
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
                {tickets.length === 0 && <p className="col-span-2 py-8 text-center text-xs text-muted-foreground">Aucune facture en attente.</p>}
              </div>
            </div>
          )}
        </div>

        {/* Right — receipt panel */}
        <div className="lg:col-span-4">
          <div className="sticky top-4 rounded-lg border border-border bg-card">
            {/* Header */}
            <div className="flex items-center justify-between border-b border-border px-3 py-2.5">
              <div className="flex items-center gap-1.5 text-xs font-bold">
                <Receipt className="size-3.5 text-primary" />
                {editingNumber ? `FACTURE ${editingNumber}` : "TICKET"}
              </div>
              {Object.keys(cart).length > 0 && (
                <button onClick={clearCart} className="text-[10px] text-muted-foreground hover:text-destructive">Vider</button>
              )}
            </div>

            <div className="p-3 space-y-3">
              {/* Order type */}
              <div className="grid grid-cols-2 gap-1 rounded-md bg-muted/50 p-0.5 text-xs">
                {["dine_in", "delivery"].map(t => (
                  <button key={t} disabled={!!editingId} onClick={() => !editingId && setOrderType(t as any)}
                    className={["rounded px-2 py-1 font-medium transition-colors",
                      orderType === t ? "bg-background text-foreground shadow-sm" : "text-muted-foreground"].join(" ")}>
                    {t === "dine_in" ? "Sur place" : "À emporter"}
                  </button>
                ))}
              </div>

              {/* Table / Name */}
              {orderType === "dine_in" ? (
                <select value={tableId} disabled={!!editingId} onChange={e => !editingId && setTableId(e.target.value)}
                  className="w-full h-8 rounded-md border border-input bg-background px-2 text-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring">
                  <option value="">— Table —</option>
                  {tables.map((t: any) => <option key={t.id} value={t.id}>Table {t.table_number}</option>)}
                </select>
              ) : (
                <Input value={customerName} disabled={!!editingId} onChange={e => !editingId && setCustomerName(e.target.value)} placeholder="Nom / Référence" className="h-8 text-xs" />
              )}

              {/* Cart lines */}
              <div className="space-y-1.5 max-h-48 overflow-y-auto">
                {Object.values(cart).map(line => (
                  <div key={line.id} className="flex items-center gap-2 rounded-md border border-border/60 bg-muted/20 px-2 py-1.5 text-xs">
                    <span className="flex-1 truncate font-medium">{line.name}</span>
                    <div className="flex items-center gap-1 shrink-0">
                      <button disabled={!!editingId} onClick={() => updateQty(line.id, -1)} className="flex size-5 items-center justify-center rounded border border-border bg-background hover:bg-muted disabled:opacity-40">
                        <Minus className="size-2.5" />
                      </button>
                      <span className="w-4 text-center font-bold">{line.quantity}</span>
                      <button disabled={!!editingId} onClick={() => updateQty(line.id, 1)} className="flex size-5 items-center justify-center rounded border border-border bg-background hover:bg-muted disabled:opacity-40">
                        <Plus className="size-2.5" />
                      </button>
                    </div>
                    <span className="shrink-0 font-semibold">{formatFcfa(line.price_fcfa * line.quantity)}</span>
                    <button disabled={!!editingId} onClick={() => { const c = { ...cart }; delete c[line.id]; setCart(c); }} className="text-muted-foreground hover:text-destructive disabled:opacity-40">
                      <Trash2 className="size-3" />
                    </button>
                  </div>
                ))}
                {Object.keys(cart).length === 0 && (
                  <p className="py-5 text-center text-[10px] text-muted-foreground">Cliquez sur un plat pour l'ajouter.</p>
                )}
              </div>

              {/* Totals */}
              {Object.keys(cart).length > 0 && (
                <div className="space-y-2 border-t border-border pt-2 text-xs">
                  <div className="flex justify-between text-muted-foreground">
                    <span>Sous-total</span><span>{formatFcfa(subtotal)}</span>
                  </div>

                  {/* Discount presets */}
                  <div className="flex items-center justify-between">
                    <span className="flex items-center gap-1 text-muted-foreground"><Percent className="size-3" /> Remise</span>
                    <div className="flex gap-1">
                      {[0, 5, 10, 15].map(p => (
                        <button key={p} onClick={() => setDiscount(p)}
                          className={["rounded border px-1.5 py-0.5 text-[10px] font-semibold transition-colors",
                            discount === p ? "border-primary/40 bg-primary/10 text-primary" : "border-border text-muted-foreground hover:text-foreground"].join(" ")}>
                          {p}%
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Net total */}
                  <div className="flex items-center justify-between rounded-md bg-muted/40 px-2.5 py-2 font-bold">
                    <span>Total</span>
                    <span className="text-sm text-primary">{formatFcfa(totalToPay)}</span>
                  </div>

                  {/* Cash calc */}
                  <div className="rounded-md border border-border bg-muted/20 p-2 space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="text-muted-foreground">Reçu</span>
                      <Input type="number" value={cashReceived} onChange={e => setCashReceived(e.target.value)} placeholder="0" className="h-6 w-20 text-right text-xs" />
                    </div>
                    <div className="grid grid-cols-4 gap-1">
                      {[1000, 2000, 5000, 10000].map(a => (
                        <button key={a} onClick={() => setCashReceived(String(a))} className="rounded border border-border bg-background py-0.5 text-[9px] font-medium hover:bg-muted">{a}</button>
                      ))}
                    </div>
                    {Number(cashReceived) > 0 && (
                      <div className="flex justify-between pt-1 border-t border-border text-[10px]">
                        <span className="text-muted-foreground">Rendu</span>
                        <span className={change >= 0 ? "font-bold text-emerald-600" : "text-destructive"}>{change >= 0 ? formatFcfa(change) : "Insuffisant"}</span>
                      </div>
                    )}
                  </div>

                  {/* Payment method */}
                  <div className="grid grid-cols-2 gap-1.5">
                    {[{ v: "cash", l: "Espèces" }, { v: "mobile_money", l: "Mobile Money" }].map(p => (
                      <button key={p.v} onClick={() => setPaymentMethod(p.v as any)}
                        className={["rounded-md border py-1.5 text-[11px] font-semibold transition-colors",
                          paymentMethod === p.v ? "border-primary/40 bg-primary/5 text-primary" : "border-border text-muted-foreground hover:text-foreground"].join(" ")}>
                        {p.l}
                      </button>
                    ))}
                  </div>

                  <Button onClick={handleCheckout} disabled={checkoutPending} className="w-full h-9 text-xs font-bold">
                    {checkoutPending ? <Loader2 className="size-3.5 animate-spin" /> : <CheckCircle2 className="size-3.5 mr-1.5" />}
                    {editingId ? "Confirmer encaissement" : "Valider & encaisser"}
                  </Button>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );

  if (embedded) return inner;
  return <RoleShell context={context} title="Caisse / POS" icon={<Receipt className="size-3.5" />}>{inner}</RoleShell>;
}

/* ═══════════════════════════════════════════════════════════════════════
   Waiter — service de table
   ═══════════════════════════════════════════════════════════════════════ */
export function WaiterPage() {
  const g = useRoleGuard();
  if (g.node) return g.node;
  return <WaiterView restaurantId={g.context!.primaryRestaurantId!} context={g.context!} />;
}

export function WaiterView({ restaurantId, context, embedded }: { restaurantId: string; context: StaffContext; embedded?: boolean }) {
  const poll        = usePollAction<ActiveOrder[]>(api.orders.activeWithItems, { restaurantId }, 6_000);
  const setStatus   = useAction(api.orders.setStatus);
  const claimOrder  = useAction(api.orders.claimOrder);
  const unclaimOrder= useAction(api.orders.unclaimOrder);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const prevReadyIds = useRef<Set<string>>(new Set());
  const [localPatches, setLocalPatches] = useState<Record<string, any>>({});

  const myId     = context.userId;
  const rawOrders= poll.data ?? [];
  const orders   = rawOrders.map(o => ({ ...o, ...(localPatches[o.id] ?? {}) })).filter(o => !["served","delivered","cancelled"].includes(o.status));

  useEffect(() => { if (rawOrders.length > 0) setLocalPatches({}); }, [rawOrders]);

  useEffect(() => {
    const readyMine = orders.filter(o => o.status === "ready" && (o as any).waiter_id === myId);
    readyMine.forEach(o => {
      if (!prevReadyIds.current.has(o.id)) {
        try { const a = new AudioContext(), os = a.createOscillator(), g = a.createGain(); os.connect(g); g.connect(a.destination); os.frequency.value = 1047; g.gain.setValueAtTime(0.2, a.currentTime); g.gain.exponentialRampToValueAtTime(0.001, a.currentTime + 0.8); os.start(); os.stop(a.currentTime + 0.8); } catch { /**/ }
        toast(`🍽️ ${o.order_number} prête !`, { duration: 8000 });
      }
    });
    prevReadyIds.current = new Set(readyMine.map(o => o.id));
  }, [orders, myId]);

  const patch = (id: string, data: any) => setLocalPatches(p => ({ ...p, [id]: data }));
  const unpatch = (id: string) => setLocalPatches(p => { const n = { ...p }; delete n[id]; return n; });

  const claim = async (o: ActiveOrder) => {
    setPendingId(o.id); patch(o.id, { waiter_id: myId, waiter_name: context.fullName, waiter_avatar: null });
    try {
      const res = await claimOrder({ orderId: o.id }) as any;
      patch(o.id, { waiter_id: res.waiter_id ?? myId, waiter_name: res.waiter_name ?? context.fullName, waiter_avatar: res.waiter_avatar ?? null });
      toast.success(`${o.order_number} prise en charge.`); poll.refresh();
    } catch (err) { unpatch(o.id); toast.error(err instanceof Error ? err.message : "Erreur."); }
    finally { setPendingId(null); }
  };

  const unclaim = async (o: ActiveOrder) => {
    setPendingId(o.id); patch(o.id, { waiter_id: null, waiter_name: null, waiter_avatar: null });
    try { await unclaimOrder({ orderId: o.id }); poll.refresh(); }
    catch (err) { unpatch(o.id); toast.error(err instanceof Error ? err.message : "Erreur."); }
    finally { setPendingId(null); }
  };

  const serve = async (o: ActiveOrder) => {
    setPendingId(o.id);
    try { await setStatus({ orderId: o.id, status: "served" }); toast.success(`${o.order_number} servie.`); poll.refresh(); }
    catch (err) { toast.error(err instanceof Error ? err.message : "Erreur."); }
    finally { setPendingId(null); }
  };

  const mine   = orders.filter(o => (o as any).waiter_id === myId);
  const others = orders.filter(o => (o as any).waiter_id !== myId);

  const OrderCard = ({ o }: { o: ActiveOrder }) => {
    const isMe      = (o as any).waiter_id === myId;
    const isClaimed = !!(o as any).waiter_id;
    const waiterName= (o as any).waiter_name as string | null;
    const tableNum  = (o as any).table_number as string | null;
    const isReady   = o.status === "ready";

    return (
      <div className={["rounded-lg border border-border/60 bg-card p-3 space-y-2.5 transition-colors",
        isMe && isReady ? "border-emerald-300/40 bg-emerald-50/40" : isMe ? "border-primary/30 bg-primary/5" : "border-transparent"].join(" ")}>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <span className="text-sm font-bold">{o.order_number}</span>
            {tableNum && <span className="rounded border border-border/60 px-1.5 py-0.5 text-[10px] text-muted-foreground">T{tableNum}</span>}
          </div>
          <div className="flex items-center gap-1.5">
            {isMe && <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-semibold text-primary">Ma commande</span>}
            <StatusPill status={o.status} />
          </div>
        </div>

        <ul className="space-y-0.5">
          {(o.items || []).map(it => (
            <li key={it.id} className="flex gap-1.5 text-xs">
              <span className="font-bold text-primary">{it.quantity}×</span>
              <span>{it.item_name}</span>
            </li>
          ))}
        </ul>

        {isClaimed && !isMe && waiterName && (
          <p className="text-[10px] text-muted-foreground">Pris par <span className="font-semibold text-foreground">{waiterName}</span></p>
        )}

        <div className="flex gap-2 pt-0.5">
          {!isClaimed && (
            <Button size="sm" className="flex-1 h-7 text-xs" disabled={pendingId === o.id} onClick={() => void claim(o)}>
              {pendingId === o.id && <Loader2 className="mr-1 size-3 animate-spin" />} Prendre
            </Button>
          )}
          {isMe && !isReady && (
            <Button size="sm" variant="outline" className="h-7 text-xs text-muted-foreground" disabled={pendingId === o.id} onClick={() => void unclaim(o)}>
              Relâcher
            </Button>
          )}
          {isMe && isReady && (
            <Button size="sm" className="flex-1 h-7 text-xs bg-emerald-600 hover:bg-emerald-700 text-white" disabled={pendingId === o.id} onClick={() => void serve(o)}>
              {pendingId === o.id && <Loader2 className="mr-1 size-3 animate-spin" />} Servir
            </Button>
          )}
        </div>
      </div>
    );
  };

  const inner = (
    <div className="space-y-5">
      {mine.length > 0 && (
        <section>
          <div className="mb-2 flex items-center gap-2">
            <Utensils className="size-3.5 text-primary" />
            <span className="text-xs font-semibold uppercase tracking-wide text-primary">Mes commandes</span>
            <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-bold text-primary">{mine.length}</span>
          </div>
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {mine.map(o => <OrderCard key={o.id} o={o} />)}
          </div>
        </section>
      )}
      <section>
        <div className="mb-2 flex items-center gap-2">
          <CircleCheck className="size-3.5 text-muted-foreground" />
          <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Toutes les commandes</span>
          <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-bold text-muted-foreground">{others.length}</span>
        </div>
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {others.map(o => <OrderCard key={o.id} o={o} />)}
        </div>
        {orders.length === 0 && <p className="py-10 text-center text-xs text-muted-foreground">Aucune commande en cours.</p>}
      </section>
    </div>
  );

  if (embedded) return inner;
  return <RoleShell context={context} title="Service de table" icon={<Utensils className="size-3.5" />}>{inner}</RoleShell>;
}

/* ═══════════════════════════════════════════════════════════════════════
   Deliveries — livreur
   ═══════════════════════════════════════════════════════════════════════ */
export function DeliveriesPage() {
  const g = useRoleGuard();
  if (g.node) return g.node;
  return <DeliveriesView restaurantId={g.context!.primaryRestaurantId!} context={g.context!} />;
}

export function DeliveriesView({ restaurantId, context, embedded, trackLocation = true }: { restaurantId: string; context: StaffContext; embedded?: boolean; trackLocation?: boolean }) {
  const poll         = usePollAction<ActiveOrder[]>(api.orders.activeWithItems, { restaurantId }, 10_000);
  const setStatus    = useAction(api.orders.setStatus);
  const updateLoc    = useAction(api.delivery.updateLocation);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [gps, setGps] = useState<"idle" | "active" | "denied">("idle");
  const watchRef     = useRef<number | null>(null);

  const orders   = useMemo(() => (poll.data ?? []).filter(o => o.order_type === "delivery"), [poll.data]);
  const toPick   = orders.filter(o => o.status === "ready");
  const enRoute  = orders.filter(o => o.status === "out_for_delivery");

  const sendLoc = useCallback((pos: GeolocationPosition) => {
    void updateLoc({ restaurantId, lat: pos.coords.latitude, lng: pos.coords.longitude }).catch(() => {});
  }, [restaurantId, updateLoc]);

  useEffect(() => {
    if (!trackLocation) return;
    if (!navigator.geolocation) { setGps("denied"); return; }
    navigator.geolocation.getCurrentPosition(p => { setGps("active"); sendLoc(p); }, () => setGps("denied"));
    watchRef.current = navigator.geolocation.watchPosition(p => { setGps("active"); sendLoc(p); }, () => setGps("denied"), { maximumAge: 30_000, timeout: 10_000 });
    return () => { if (watchRef.current != null) navigator.geolocation.clearWatch(watchRef.current); };
  }, [sendLoc, trackLocation]);

  const move = async (o: ActiveOrder, to: "out_for_delivery" | "delivered") => {
    setPendingId(o.id);
    try { await setStatus({ orderId: o.id, status: to }); poll.refresh(); if (to === "delivered") toast.success(`${o.order_number} livrée !`); }
    catch (err) { toast.error(err instanceof Error ? err.message : "Erreur."); }
    finally { setPendingId(null); }
  };

  const DelivCard = ({ o, label, to }: { o: ActiveOrder; label: string; to: "out_for_delivery" | "delivered" }) => (
    <div className="rounded-lg border border-border/60 bg-card overflow-hidden">
      <div className="flex items-center justify-between border-b border-border/60 px-3 py-2 bg-muted/40">
        <span className="text-xs font-bold">{o.order_number}</span>
        <span className="text-xs font-bold text-primary">{formatFcfa(o.total_fcfa)}</span>
      </div>
      <div className="p-3 space-y-1.5 text-xs">
        {o.customer_name  && <p className="text-muted-foreground">Client · <span className="font-semibold text-foreground">{o.customer_name}</span></p>}
        {o.delivery_address && <p className="text-muted-foreground">Adresse · <span className="text-foreground">{o.delivery_address}</span></p>}
        {(o.items || []).length > 0 && (
          <div className="rounded-md border border-border/60 bg-muted px-2.5 py-2 space-y-0.5">
            {o.items.map(it => (
              <div key={it.id} className="flex justify-between text-[10px]">
                <span>{it.quantity}× {it.item_name}</span>
                <span className="text-muted-foreground">{formatFcfa(it.price_fcfa * it.quantity)}</span>
              </div>
            ))}
          </div>
        )}
        <Button size="sm" className="w-full h-7 text-xs mt-1" disabled={pendingId === o.id} onClick={() => void move(o, to)}>
          {pendingId === o.id && <Loader2 className="mr-1 size-3 animate-spin" />} {label}
        </Button>
      </div>
    </div>
  );

  const inner = (
    <div className="space-y-5">
      {/* GPS status */}
      {trackLocation && <div className={["flex items-center gap-2 rounded-lg border px-3 py-2 text-xs font-medium",
        gps === "active"  ? "border-emerald-200 bg-emerald-50/50 text-emerald-700" :
        gps === "denied"  ? "border-red-200 bg-red-50/50 text-destructive" :
                            "border-border bg-muted/40 text-muted-foreground"].join(" ")}>
        <span>{gps === "active" ? "📡" : gps === "denied" ? "❌" : "⏳"}</span>
        {gps === "active" && `Position partagée avec ${context.primaryRestaurantName ?? "le restaurant"}`}
        {gps === "denied" && "GPS refusé — activez la localisation"}
        {gps === "idle"   && "Demande de localisation en cours…"}
      </div>}

      {/* À récupérer */}
      <section>
        <div className="mb-2 flex items-center gap-2">
          <Utensils className="size-3.5 text-orange-500" />
          <span className="text-xs font-semibold uppercase tracking-wide text-orange-600">À récupérer</span>
          <span className="rounded-full bg-orange-100 px-2 py-0.5 text-[10px] font-bold text-orange-700">{toPick.length}</span>
        </div>
        <div className="grid gap-3 md:grid-cols-2">
          {toPick.map(o => <DelivCard key={o.id} o={o} label="Partir en livraison" to="out_for_delivery" />)}
          {toPick.length === 0 && <p className="text-xs text-muted-foreground">Rien à récupérer.</p>}
        </div>
      </section>

      {/* En route */}
      <section>
        <div className="mb-2 flex items-center gap-2">
          <Bike className="size-3.5 text-blue-500" />
          <span className="text-xs font-semibold uppercase tracking-wide text-blue-600">En route</span>
          <span className="rounded-full bg-blue-100 px-2 py-0.5 text-[10px] font-bold text-blue-700">{enRoute.length}</span>
        </div>
        <div className="grid gap-3 md:grid-cols-2">
          {enRoute.map(o => <DelivCard key={o.id} o={o} label="Marquer livrée" to="delivered" />)}
          {enRoute.length === 0 && <p className="text-xs text-muted-foreground">Aucune course en cours.</p>}
        </div>
      </section>
    </div>
  );

  if (embedded) return inner;
  return <RoleShell context={context} title="Livraison" icon={<Bike className="size-3.5" />}>{inner}</RoleShell>;
}
