import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { NoWorkspace, RoleShell } from "@/components/RoleShell";
import { DeliveryTrackingMap, type LiveRoute } from "@/components/delivery/DriverMap";
import { DriverWorkspace } from "@/components/delivery/DriverWorkspace";
import { DriverUnlinkedScreen, TeamFinancePanel } from "@/components/delivery/DriverFinance";
import { compressDeliveryPhoto } from "@/lib/delivery-photo";
import { useDriverLocationShare, type LocationShare } from "@/hooks/use-driver-location";
import { usePollAction } from "@/hooks/use-poll";
import { useStaffContext, type StaffContext } from "@/hooks/use-staff-context";
import { createRequestId, isTemporaryConnectionError, useAction, api } from "@/lib/neon-actions";
import { enqueueOfflineOrder, listOfflineOrders, OFFLINE_QUEUE_EVENT } from "@/lib/offline-orders";
import { formatFcfa, formatTime, ORDER_TYPE_LABELS, PAYMENT_METHOD_LABELS } from "@/lib/chopmboa";
import {
  Bike, Camera, Check, ChefHat, CircleCheck, Clock, CookingPot, Loader2,
  Minus, Plus, Receipt, Search, Trash2, Utensils,
  Coins, Percent, CheckCircle2, Phone, MapPin, FileText,
  PackageCheck, TrendingUp, User, ChevronDown, AlertCircle, Navigation, Power,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

/* ── Shared types ─────────────────────────────────────────────────────── */
interface ActiveOrder {
  id: string; order_number: string; status: string;
  order_type: "dine_in" | "delivery" | "takeout"; payment_method: "cash" | "mobile_money";
  payment_status: "pending" | "paid"; total_fcfa: number;
  customer_name: string | null; customer_phone?: string | null;
  delivery_address: string | null; delivery_note?: string | null;
  dispatched_at?: string | null; delivery_driver_id?: string | null;
  pickup_started_at?: string | null;
  delivery_driver_name?: string | null;
  route_distance_m?: number | null; route_duration_s?: number | null;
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
  const createOrder     = useAction<{ restaurantId: string; orderType: "dine_in" | "delivery" | "takeout"; tableId?: string; customerName?: string; customerPhone?: string; deliveryAddress?: string; deliveryNote?: string; paymentMethod: "cash" | "mobile_money"; items: { menuItemId: string; quantity: number }[] }, { id: string; order_number: string }>(api.orders.create);

  const [mode, setMode]   = useState<"terminal" | "tickets">("terminal");
  const [cart, setCart]   = useState<Record<string, { id: string; name: string; price_fcfa: number; quantity: number }>>({});
  const [catId, setCatId] = useState("all");
  const [search, setSearch]           = useState("");
  const [ticketSearch, setTicketSearch] = useState("");
  const [orderType, setOrderType]     = useState<"dine_in" | "delivery" | "takeout">("dine_in");
  const [tableId, setTableId]         = useState("");
  const [customerName, setCustomerName] = useState("");
  const [customerPhone, setCustomerPhone] = useState("");
  const [deliveryAddress, setDeliveryAddress] = useState("");
  const [deliveryNote, setDeliveryNote] = useState("");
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
  const clearCart = () => { checkoutRequest.current = null; setCart({}); setDiscount(0); setCashReceived(""); setCustomerName(""); setCustomerPhone(""); setDeliveryAddress(""); setDeliveryNote(""); setTableId(""); setEditingId(null); setEditingNumber(null); };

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
    if (orderType === "delivery" && !editingId && !deliveryAddress.trim()) { toast.error("Renseignez l’adresse de livraison."); return; }
    setCheckoutPending(true);
    try {
      if (editingId) {
        await markPaid({ orderId: editingId });
        setThankYou({ orderNumber: editingNumber ?? "", amount: totalToPay });
      } else {
        const basePayload = { restaurantId, orderType, tableId: orderType === "dine_in" ? tableId : undefined, customerName: customerName.trim() || undefined, customerPhone: customerPhone.trim() || undefined, deliveryAddress: orderType === "delivery" ? deliveryAddress.trim() || undefined : undefined, deliveryNote: deliveryNote.trim() || undefined, paymentMethod, items: Object.values(cart).map(l => ({ menuItemId: l.id, quantity: l.quantity })) };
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
              <div className="grid grid-cols-3 gap-1 rounded-md bg-muted/50 p-0.5 text-xs">
                {["dine_in", "delivery", "takeout"].map(t => (
                  <button key={t} disabled={!!editingId} onClick={() => !editingId && setOrderType(t as any)}
                    className={["rounded px-2 py-1 font-medium transition-colors",
                      orderType === t ? "bg-background text-foreground shadow-sm" : "text-muted-foreground"].join(" ")}>
                    {t === "dine_in" ? "Sur place" : t === "delivery" ? "Livraison" : "À emporter"}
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
                <div className="space-y-1.5">
                  <Input value={customerName} disabled={!!editingId} onChange={e => !editingId && setCustomerName(e.target.value)} placeholder="Nom / Référence" className="h-8 text-xs" />
                  <Input type="tel" value={customerPhone} disabled={!!editingId} onChange={e => !editingId && setCustomerPhone(e.target.value)} placeholder="Téléphone du client" className="h-8 text-xs" />
                  {orderType === "delivery" && <Input value={deliveryAddress} disabled={!!editingId} onChange={e => !editingId && setDeliveryAddress(e.target.value)} placeholder="Adresse de livraison (requise)" className="h-8 text-xs" />}
                  <Input value={deliveryNote} disabled={!!editingId} onChange={e => !editingId && setDeliveryNote(e.target.value)} placeholder="Instruction (ex: sonner au portail)" className="h-8 text-xs" />
                </div>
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
  const { context, loading } = useStaffContext();
  const [selectedRestaurantId, setSelectedRestaurantId] = useState<string | null>(null);
  const restaurants = context?.restaurants ?? [];
  const restaurantId =
    (selectedRestaurantId && restaurants.some((r) => r.id === selectedRestaurantId) ? selectedRestaurantId : null)
    ?? context?.primaryRestaurantId ?? null;
  const availability = usePollAction<{ online: boolean; isApproved?: boolean; documentsComplete?: boolean; missingDocuments?: string[] }>(api.delivery.myAvailability, restaurantId ? { restaurantId } : null, 15_000, context?.role === "delivery" && Boolean(restaurantId));
  const setAvailability = useAction<{ restaurantId: string; online: boolean }, { online: boolean }>(api.delivery.setAvailability);
  const [availabilityOnline, setAvailabilityOnline] = useState(false);
  const [availabilitySaving, setAvailabilitySaving] = useState(false);
  useEffect(() => {
    if (availability.data) setAvailabilityOnline(availability.data.online);
  }, [availability.data]);
  const toggleAvailability = async () => {
    if (!restaurantId || availabilitySaving) return;
    if (!availabilityOnline && availability.data && availability.data.isApproved !== true) {
      const missing = availability.data.missingDocuments ?? [];
      toast.error(missing.length
        ? `Compte non autorisé : complète d’abord tes documents obligatoires dans Profil (${missing.slice(0, 3).join(", ")}).`
        : "Ton compte livreur attend la validation du super-admin avant de passer en ligne.");
      return;
    }
    setAvailabilitySaving(true);
    try {
      const result = await setAvailability({ restaurantId, online: !availabilityOnline });
      setAvailabilityOnline(result.online);
      availability.refresh();
      toast.success(result.online ? "Vous êtes en ligne et disponible pour les courses." : "Vous êtes hors ligne.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Impossible de modifier votre disponibilité.");
    } finally {
      setAvailabilitySaving(false);
    }
  };
  // Le GPS est partagé uniquement pendant les périodes où le livreur se déclare en ligne.
  const locationShare = useDriverLocationShare(restaurantId, Boolean(restaurantId) && availabilityOnline);
  if (loading) return <div className="flex min-h-screen items-center justify-center"><Loader2 className="size-5 animate-spin text-muted-foreground" /></div>;
  if (!context) return <NoWorkspace />;
  if (!restaurantId) {
    // Un livreur inscrit mais pas encore ajouté par un restaurant garde son espace profil.
    if (context.role === "delivery") return <DriverUnlinkedScreen context={context} />;
    return <NoWorkspace />;
  }
  const restaurantName = restaurants.find((r) => r.id === restaurantId)?.name ?? context.primaryRestaurantName ?? null;
  return <DriverWorkspace restaurantId={restaurantId} context={context} restaurants={restaurants} restaurantName={restaurantName} onSelectRestaurant={setSelectedRestaurantId} locationShare={locationShare} availabilityOnline={availabilityOnline} availabilitySaving={availabilitySaving} onToggleAvailability={toggleAvailability} driverApproved={availability.data?.isApproved === true} driverApprovalKnown={availability.hasLoaded} driverMissingDocuments={availability.data?.missingDocuments ?? []} />;
}

export function DeliveriesView({ restaurantId, context, embedded, restaurants = [], restaurantName, onSelectRestaurant, locationShare, availabilityOnline = false, availabilitySaving = false, onToggleAvailability }: { restaurantId: string; context: StaffContext; embedded?: boolean; restaurants?: { id: string; name: string; isOwner: boolean }[]; restaurantName?: string | null; onSelectRestaurant?: (id: string) => void; locationShare?: LocationShare; availabilityOnline?: boolean; availabilitySaving?: boolean; onToggleAvailability?: () => void }) {
  const tracking = Boolean(locationShare);
  const poll         = usePollAction<ActiveOrder[]>(api.orders.activeWithItems, { restaurantId }, 10_000);
  const deliveredPoll = usePollAction<{
    id: string; order_number: string; customer_name: string | null; customer_phone: string | null;
    delivery_address: string | null; delivery_note: string | null; total_fcfa: number;
    payment_method: string; payment_status: string; delivery_driver_name: string | null;
    dispatched_at: string | null; delivered_at: string | null; created_at: string;
    route_distance_m?: number | null; route_duration_s?: number | null;
    items: { item_name: string; quantity: number }[];
  }[]>(api.delivery.listDelivered, { restaurantId }, 15_000);
  const statsPoll    = usePollAction<{
    to_prepare: number; in_kitchen: number; ready: number;
    en_route: number; delivered_today: number; revenue_today: number; collected_today: number;
  }>(api.delivery.stats, { restaurantId }, 15_000);
  const driversPoll  = usePollAction<{ id: string; full_name: string; phone: string | null; avatar_url: string | null }[]>(
    api.delivery.listDrivers, { restaurantId }, 60_000,
  );

  const setStatus    = useAction(api.orders.setStatus);
  const assignOrder  = useAction<{ orderId: string; restaurantId: string; driverUserId: string | null }, { ok: true }>(api.delivery.assignOrder);
  const claimOrder = useAction<{ orderId: string; restaurantId: string }, { id: string; pickupStartedAt: string }>(api.delivery.claimOrder);
  const markFailed   = useAction<{ orderId: string; restaurantId?: string; reason?: string }, { id: string; status: string }>(api.delivery.markFailed);
  const liveRoutePoll = usePollAction<LiveRoute>(api.delivery.liveRoute, tracking ? { restaurantId, driverUserId: context.userId } : null, 10_000, tracking);
  const myDeliveredPoll = usePollAction<any[]>(api.delivery.myDelivered, tracking ? { restaurantId } : null, 15_000, tracking);

  const [pendingId, setPendingId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [showDelivered, setShowDelivered] = useState(false);
  const [deliverTarget, setDeliverTarget] = useState<ActiveOrder | null>(null);
  const [deliverCode, setDeliverCode] = useState("");
  const [deliverPhoto, setDeliverPhoto] = useState<string | null>(null);
  const [deliverPhotoBusy, setDeliverPhotoBusy] = useState(false);
  const [deliverError, setDeliverError] = useState<string | null>(null);
  const gps = locationShare?.status ?? "idle";
  const gpsMessage = locationShare?.message ?? null;

  const isManager = context.role === "owner" || context.role === "manager";

  const orders   = useMemo(() => (poll.data ?? []).filter(o => o.order_type === "delivery"), [poll.data]);
  const toPick   = orders.filter(o => o.status === "ready");
  const enRoute  = orders.filter(o => o.status === "out_for_delivery");
  const stats    = statsPoll.data;

  // Notification sonore + toast quand une nouvelle course arrive pour ce livreur.
  const knownIdsRef = useRef<Set<string>>(new Set());
  const hasInitializedRef = useRef(false);
  useEffect(() => {
    if (!tracking) return;
    const mine = [...toPick, ...enRoute].filter(o => !o.delivery_driver_id || o.delivery_driver_id === context.userId);
    const currentIds = new Set(mine.map(o => o.id));
    if (hasInitializedRef.current) {
      const newOnes = mine.filter(o => !knownIdsRef.current.has(o.id));
      if (newOnes.length) {
        try { const a = new AudioContext(), osc = a.createOscillator(), g = a.createGain(); osc.connect(g); g.connect(a.destination); osc.frequency.value = 880; g.gain.setValueAtTime(0.2, a.currentTime); g.gain.exponentialRampToValueAtTime(0.001, a.currentTime + 0.8); osc.start(); osc.stop(a.currentTime + 0.8); } catch { /**/ }
        newOnes.forEach(o => toast(`📦 Nouvelle course : ${o.order_number}`, { description: o.delivery_address ?? o.customer_name ?? "", duration: 8000 }));
      }
    } else {
      hasInitializedRef.current = true;
    }
    knownIdsRef.current = currentIds;
  }, [toPick, enRoute, tracking, context.userId]);

  const move = async (
    o: ActiveOrder,
    to: "out_for_delivery" | "delivered",
    extra?: { deliveryCode?: string; proofPhoto?: string | null },
  ): Promise<string | null> => {
    setPendingId(o.id);
    const payload = {
      orderId: o.id,
      status: to,
      ...(extra?.deliveryCode ? { deliveryCode: extra.deliveryCode } : {}),
      ...(extra?.proofPhoto ? { proofPhoto: extra.proofPhoto } : {}),
    };
    try {
      if (!navigator.onLine) throw Object.assign(new Error("Hors connexion"), { name: "NetworkError" });
      await setStatus(payload);
      poll.refresh(); statsPoll.refresh();
      if (to === "delivered") { toast.success(`${o.order_number} livrée !`); deliveredPoll.refresh(); myDeliveredPoll.refresh(); }
      return null;
    }
    catch (err) {
      const message = err instanceof Error ? err.message : "Erreur.";
      if (isTemporaryConnectionError(err)) {
        // File hors ligne : on réessaiera au retour de la connexion.
        try {
          await enqueueOfflineOrder({ requestId: createRequestId(), action: "orders.setStatus", payload, restaurantId, queuedAt: Date.now(), status: "queued" });
          toast.info(`${o.order_number} sera mise à jour dès le retour de la connexion.`);
          return null;
        } catch { /**/ }
      }
      toast.error(message);
      return message;
    }
    finally { setPendingId(null); }
  };

  const openDeliverDialog = (o: ActiveOrder) => {
    setDeliverTarget(o);
    setDeliverCode("");
    setDeliverPhoto(null);
    setDeliverError(null);
  };

  const confirmDeliver = async () => {
    if (!deliverTarget) return;
    const code = deliverCode.replace(/\D/g, "");
    if (!isManager && code.length !== 4) {
      setDeliverError("Saisis le code à 4 chiffres donné par le client.");
      return;
    }
    setDeliverError(null);
    const error = await move(deliverTarget, "delivered", { deliveryCode: code || undefined, proofPhoto: deliverPhoto });
    if (error == null) {
      setDeliverTarget(null);
      setDeliverCode("");
      setDeliverPhoto(null);
      setDeliverError(null);
    } else {
      setDeliverError(error);
    }
  };

  const takeOrder = async (o: ActiveOrder) => {
    setPendingId(o.id);
    try {
      if (!navigator.onLine) throw Object.assign(new Error("Hors connexion"), { name: "NetworkError" });
      await claimOrder({ orderId: o.id, restaurantId });
      toast.success(`${o.order_number} prise en charge. Votre position est suivie jusqu’au restaurant.`);
      poll.refresh();
      liveRoutePoll.refresh();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Impossible de prendre cette livraison.");
    } finally {
      setPendingId(null);
    }
  };

  const failOrder = async (o: ActiveOrder, reason: string) => {
    setPendingId(o.id);
    try {
      if (!navigator.onLine) throw Object.assign(new Error("Hors connexion"), { name: "NetworkError" });
      await markFailed({ orderId: o.id, restaurantId, reason });
      toast.success(`${o.order_number} marquée échouée.`);
      poll.refresh(); statsPoll.refresh();
    } catch (err) {
      if (isTemporaryConnectionError(err)) {
        try { await enqueueOfflineOrder({ requestId: createRequestId(), action: "delivery.markFailed", payload: { orderId: o.id, restaurantId, reason }, restaurantId, queuedAt: Date.now(), status: "queued" }); } catch { /**/ }
        toast.info(`${o.order_number} sera marquée échouée dès le retour de la connexion.`);
      } else {
        toast.error(err instanceof Error ? err.message : "Erreur.");
      }
    } finally { setPendingId(null); }
  };

  // Flush de la file hors ligne au retour de la connexion.
  useEffect(() => {
    const flush = async () => {
      try {
        const entries = await listOfflineOrders();
        const mine = entries.filter(e => e.restaurantId === restaurantId);
        if (!mine.length) return;
        for (const entry of mine) {
          try {
            if (entry.action === "orders.setStatus") await setStatus(entry.payload as any);
            else if (entry.action === "delivery.markFailed") await markFailed(entry.payload as any);
          } catch { /**/ }
        }
        poll.refresh();
      } catch { /**/ }
    };
    window.addEventListener("online", flush);
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") void flush(); });
    return () => { window.removeEventListener("online", flush); };
  }, [restaurantId]);

  function ElapsedBadge({ since }: { since: string | Date | null }) {
    if (!since) return null;
    const mins = Math.floor((Date.now() - new Date(since).getTime()) / 60_000);
    const cls = mins >= 30 ? "bg-red-500/10 text-red-600 dark:text-red-400" : mins >= 15 ? "bg-amber-500/10 text-amber-600 dark:text-amber-400" : "bg-muted text-muted-foreground";
    return (
      <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold ${cls}`}>
        <Clock className="size-2.5" />{mins < 60 ? `${mins} min` : `${Math.floor(mins/60)}h${mins%60}`}
      </span>
    );
  }

  const DelivCard = ({ o }: { o: ActiveOrder }) => {
    const isExpanded = expandedId === o.id;
    const isEnRoute  = o.status === "out_for_delivery";
    const pickupStarted = Boolean(o.pickup_started_at);
    const label = isEnRoute ? "Marquer livrée" : tracking ? pickupStarted ? "Récupérer" : o.delivery_driver_id === context.userId ? "Aller au restaurant" : "Prendre la livraison" : null;
    const needsGps = tracking && !isEnRoute && gps !== "active";
    const drivers = driversPoll.data ?? [];
    const lockedByOther = !isManager && Boolean(o.delivery_driver_id) && o.delivery_driver_id !== context.userId;

    return (
      <div className={["overflow-hidden rounded-xl border bg-card shadow-sm transition-shadow hover:shadow-md", isEnRoute ? "border-violet-200/80 dark:border-violet-900/60" : "border-emerald-200/80 dark:border-emerald-900/60"].join(" ")}>
        {/* Header */}
        <button
          type="button"
          className="flex w-full items-center justify-between border-b border-border/60 bg-muted/30 px-3 py-2.5 text-left"
          onClick={() => setExpandedId(isExpanded ? null : o.id)}
        >
          <div className="flex items-center gap-2">
            <ChevronDown className={["size-3.5 text-muted-foreground transition-transform", isExpanded ? "rotate-180" : ""].join(" ")} />
            <span className="text-xs font-bold">{o.order_number}</span>
            {(isEnRoute || pickupStarted) && <ElapsedBadge since={isEnRoute ? o.dispatched_at ?? o.created_at : o.pickup_started_at ?? o.created_at} />}
          </div>
          <div className="flex items-center gap-1.5">
            <span className={["rounded-full px-2 py-0.5 text-[10px] font-semibold", isEnRoute ? "bg-violet-500/10 text-violet-700 dark:text-violet-300" : "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"].join(" ")}>
              {isEnRoute ? "Vers le client" : pickupStarted ? "Vers le restaurant" : "Prête"}
            </span>
            {/* Statut paiement */}
            <span className={["rounded-full px-2 py-0.5 text-[10px] font-semibold", o.payment_status === "paid" ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" : "bg-amber-500/10 text-amber-700 dark:text-amber-300"].join(" ")}>
              {o.payment_status === "paid" ? "Payé" : "À encaisser"}
            </span>
          </div>
        </button>

        <div className="p-3 space-y-2 text-xs">
          {/* Client + téléphone */}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            {o.customer_name && (
              <span className="flex items-center gap-1 text-muted-foreground">
                <User className="size-3" />
                <span className="font-medium text-foreground">{o.customer_name}</span>
              </span>
            )}
            {o.customer_phone && (
              <a href={`tel:${o.customer_phone}`}
                className="flex items-center gap-1 rounded-md border border-border px-2 py-0.5 font-medium text-primary hover:bg-primary/5"
                onClick={e => e.stopPropagation()}>
                <Phone className="size-3" />{o.customer_phone}
              </a>
            )}
          </div>

          {/* Adresse */}
          {o.delivery_address && (
            <p className="flex items-start gap-1.5 text-muted-foreground">
              <MapPin className="mt-0.5 size-3 shrink-0" />
              <span className="text-foreground">{o.delivery_address}</span>
            </p>
          )}

          {/* Distance / durée estimées */}
          {(o.route_distance_m != null || o.route_duration_s != null) && (
            <p className="flex items-center gap-1 text-[10px] text-muted-foreground">
              <Navigation className="size-3" />
              {o.route_distance_m != null && `≈ ${(o.route_distance_m / 1000).toFixed(1)} km`}
              {o.route_distance_m != null && o.route_duration_s != null && " · "}
              {o.route_duration_s != null && `≈ ${Math.round(o.route_duration_s / 60)} min`}
            </p>
          )}

          {/* Note livraison */}
          {o.delivery_note && (
            <p className="flex items-start gap-1.5 rounded-md bg-amber-50 px-2 py-1.5 text-amber-800 dark:bg-amber-950/30 dark:text-amber-300">
              <FileText className="mt-0.5 size-3 shrink-0" />
              <span>{o.delivery_note}</span>
            </p>
          )}

          {/* Code de remise à demander au client */}
          {isEnRoute && !lockedByOther && (
            <p className="flex items-start gap-1.5 rounded-md bg-primary/5 px-2 py-1.5 text-[10px] font-medium text-primary">
              <CircleCheck className="mt-0.5 size-3 shrink-0" />
              <span>Demande le code à 4 chiffres au client pour confirmer la livraison.</span>
            </p>
          )}

          {/* Articles (expand) */}
          {isExpanded && o.items.length > 0 && (
            <div className="rounded-md border border-border/60 bg-muted px-2.5 py-2 space-y-0.5">
              {o.items.map(it => (
                <div key={it.id} className="flex justify-between text-[10px]">
                  <span><span className="font-bold text-primary">{it.quantity}×</span> {it.item_name}</span>
                  <span className="text-muted-foreground">{formatFcfa(it.price_fcfa * it.quantity)}</span>
                </div>
              ))}
              <div className="flex justify-end border-t pt-1">
                <span className="text-[10px] font-bold">{formatFcfa(o.total_fcfa)}</span>
              </div>
            </div>
          )}

          {/* Attribution livreur (manager seulement) */}
          {isManager && drivers.length > 0 && (
            <div className="flex items-center gap-2">
              <User className="size-3 shrink-0 text-muted-foreground" />
              <select
                className="h-7 flex-1 rounded-md border border-input bg-background px-2 text-xs focus:outline-none"
                value={o.delivery_driver_id ?? ""}
                  disabled={o.status !== "ready" || pickupStarted}
                onChange={async (e) => {
                  try {
                    await assignOrder({ orderId: o.id, restaurantId, driverUserId: e.target.value || null });
                    toast.success("Livreur assigné.");
                    poll.refresh();
                  } catch (err) { toast.error(err instanceof Error ? err.message : "Erreur."); }
                }}
              >
                <option value="">— Assigner un livreur —</option>
                {drivers.map(d => (
                  <option key={d.id} value={d.id}>{d.full_name}</option>
                ))}
              </select>
              {o.delivery_driver_name && !o.delivery_driver_id && (
                <span className="text-[10px] text-muted-foreground">{o.delivery_driver_name}</span>
              )}
            </div>
          )}

          {/* Attribution (livreur) */}
          {!isManager && o.delivery_driver_id && (
            o.delivery_driver_id === context.userId ? (
              <p className="text-[10px]">
                <span className="rounded-full bg-primary/10 px-2 py-0.5 font-semibold text-primary">Assignée à moi</span>
              </p>
            ) : (
              <p className="text-[10px] text-muted-foreground">
                Assignée à <span className="font-medium text-foreground">{o.delivery_driver_name ?? "un autre livreur"}</span>
              </p>
            )
          )}
          {!isManager && !o.delivery_driver_id && (
            <p className="text-[10px] text-muted-foreground">Non assignée — tu peux la prendre et te diriger vers le restaurant.</p>
          )}

          {/* Navigation + CTA */}
          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <span className="text-xs font-bold text-primary flex-1">{formatFcfa(o.total_fcfa)}</span>
            {o.delivery_address && (
              <a
                href={`https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(o.delivery_address)}`}
                target="_blank" rel="noopener noreferrer"
                className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-[10px] font-medium text-primary hover:bg-primary/5"
                onClick={e => e.stopPropagation()}
              >
                <Navigation className="size-3" /> Client
              </a>
            )}
            {tracking && liveRoutePoll.data?.restaurant && (
              <a
                href={`https://www.google.com/maps/dir/?api=1&destination=${liveRoutePoll.data.restaurant.lat},${liveRoutePoll.data.restaurant.lng}`}
                target="_blank" rel="noopener noreferrer"
                className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-[10px] font-medium text-muted-foreground hover:bg-muted"
                onClick={e => e.stopPropagation()}
              >
                <Navigation className="size-3" /> Restaurant
              </a>
            )}
            {(isEnRoute || pickupStarted) && !lockedByOther && (
              <Button size="sm" variant="outline" className="h-7 text-xs text-destructive hover:bg-destructive/10"
                disabled={pendingId === o.id}
                onClick={() => { const reason = window.prompt("Motif de l’échec (optionnel)") ?? ""; if (reason !== null) void failOrder(o, reason); }}>
                {pendingId === o.id && <Loader2 className="mr-1 size-3 animate-spin" />} Échec
              </Button>
            )}
            {label && (
              <Button size="sm" className={["h-7 text-xs", isEnRoute ? "bg-emerald-600 hover:bg-emerald-700 text-white" : ""].join(" ")}
                disabled={pendingId === o.id || lockedByOther || (tracking && !availabilityOnline) || needsGps}
                title={lockedByOther ? "Cette course est assignée à un autre livreur" : tracking && !availabilityOnline ? "Mettez-vous en ligne pour prendre ou récupérer une course" : needsGps ? "Attendez que le GPS partage votre position avec le restaurant" : undefined}
                onClick={() => {
                  if (isEnRoute) openDeliverDialog(o);
                  else if (pickupStarted) void move(o, "out_for_delivery");
                  else void takeOrder(o);
                }}>
                {pendingId === o.id && <Loader2 className="mr-1 size-3 animate-spin" />} {label}
              </Button>
            )}
          </div>
        </div>
      </div>
    );
  };

  const content = (
    <div className="space-y-5">
      {restaurants.length > 1 && onSelectRestaurant && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border/70 bg-card p-3">
          <span className="text-xs font-semibold text-muted-foreground">Restaurant</span>
          <Select value={restaurantId} onValueChange={onSelectRestaurant}>
            <SelectTrigger className="h-8 w-auto min-w-[180px] text-xs">
              <SelectValue placeholder="Choisir un restaurant" />
            </SelectTrigger>
            <SelectContent>
              {restaurants.map((r) => (
                <SelectItem key={r.id} value={r.id}>{r.name}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <span className="text-[11px] text-muted-foreground">Tous les restaurants auxquels vous êtes affilié.</span>
        </div>
      )}
      {tracking && (
        <div className={[
          "flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4",
          availabilityOnline ? "border-emerald-300 bg-emerald-50/70 dark:border-emerald-900 dark:bg-emerald-950/20" : "border-border bg-card",
        ].join(" ")}>
          <div>
            <p className="text-sm font-semibold">{availabilityOnline ? "Vous êtes en ligne" : "Vous êtes hors ligne"}</p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {availabilityOnline ? "Le restaurant peut vous assigner des courses. Votre position GPS est partagée." : "Vous ne recevrez pas de nouvelles courses et votre position n’est pas partagée."}
            </p>
          </div>
          <Button type="button" variant={availabilityOnline ? "outline" : "default"} disabled={availabilitySaving} onClick={onToggleAvailability}>
            {availabilitySaving ? <Loader2 className="mr-2 size-4 animate-spin" /> : <Power className="mr-2 size-4" />}
            {availabilityOnline ? "Passer hors ligne" : "Me mettre en ligne"}
          </Button>
        </div>
      )}
      {/* État du partage GPS (livreur uniquement) */}
      {tracking && availabilityOnline && (
        <div className={["flex items-center gap-2 rounded-lg border px-3 py-2 text-xs font-medium",
          gps === "active"  ? "border-emerald-200 bg-emerald-50/50 text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950/20 dark:text-emerald-300" :
          gps === "denied" || gps === "error" || gps === "unsupported" ? "border-red-200 bg-red-50/50 text-destructive" :
          "border-border bg-muted/40 text-muted-foreground"].join(" ")}>
          <span>{gps === "active" ? "📡" : gps === "idle" ? "⏳" : "❌"}</span>
          <span className="flex-1">
            {gps === "active" && `Position partagée avec ${restaurantName ?? context.primaryRestaurantName ?? "le restaurant"} et son manager`}
            {gps === "denied" && (gpsMessage ?? "GPS refusé — activez la localisation pour partager votre position")}
            {gps === "error" && (gpsMessage ?? "L’envoi de la position a échoué. Réessayez.")}
            {gps === "unsupported" && (gpsMessage ?? "Ce navigateur ne donne pas accès au GPS.")}
            {gps === "idle"   && "Demande de localisation en cours…"}
          </span>
          {(gps === "denied" || gps === "error" || gps === "unsupported") && locationShare && (
            <Button size="sm" variant="outline" className="h-6 px-2 text-[10px]" onClick={locationShare.retry}>Réessayer</Button>
          )}
        </div>
      )}

      {/* Détails de la course en cours (livreur) */}
      {tracking && liveRoutePoll.data?.driver && (
        <div className="rounded-lg border border-border bg-card p-3">
          <p className="mb-2 flex items-center gap-1.5 text-sm font-semibold">
            <Navigation className="size-3.5 text-primary" />
            {liveRoutePoll.data.order ? `Vers ${liveRoutePoll.data.order.status === "ready" ? "le restaurant" : "le client"} · ${liveRoutePoll.data.order.orderNumber}` : "Ma position — aucune course en cours"}
          </p>
          <div className="mt-2 flex flex-wrap gap-3 text-[11px] text-muted-foreground">
            <span className="flex items-center gap-1"><span className="inline-block h-1 w-4 rounded bg-[#2563eb]" />Route restaurant → client</span>
            <span className="flex items-center gap-1"><span className="inline-block h-1 w-4 rounded bg-[#f97316]" />Ma route</span>
            <span className="flex items-center gap-1"><span className="inline-block h-1 w-4 rounded bg-[#64748b]" />Chemin parcouru</span>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            {liveRoutePoll.data.order?.status === "ready"
              ? `Restaurant : ${liveRoutePoll.data.restaurant?.name ?? "adresse non renseignée"}`
              : liveRoutePoll.data.destination ? `Client : ${liveRoutePoll.data.destination.label}` : "Adresse du client non localisée."}
            {liveRoutePoll.data.nextRoute ? ` · reste ${(liveRoutePoll.data.nextRoute.distanceM / 1000).toFixed(1)} km (${Math.round(liveRoutePoll.data.nextRoute.durationS / 60)} min)` : ""}
          </p>
        </div>
      )}

      {/* Compteurs synthèse */}
      {stats && (
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
          {[
            { label: "À préparer",   count: (stats.to_prepare ?? 0) + (stats.in_kitchen ?? 0), color: "text-amber-700 dark:text-amber-300" },
            { label: "Prêtes",       count: stats.ready ?? 0,           color: "text-emerald-700 dark:text-emerald-300" },
            { label: "En route",     count: stats.en_route ?? 0,        color: "text-violet-700 dark:text-violet-300" },
            { label: "Livrées auj.", count: stats.delivered_today ?? 0, color: "text-sky-700 dark:text-sky-300" },
          ].map(({ label, count, color }) => (
            <div key={label} className="flex flex-col items-start rounded-xl border border-border/70 bg-card p-3 shadow-sm">
              <span className={`text-xl font-bold tabular-nums ${color}`}>{count}</span>
              <span className="mt-0.5 text-[11px] text-muted-foreground">{label}</span>
            </div>
          ))}
          <div className="col-span-2 flex flex-col items-start rounded-xl border border-border/70 bg-card p-3 shadow-sm sm:col-span-1 lg:col-span-2">
            <span className="text-xl font-bold tabular-nums text-primary">{formatFcfa(stats.revenue_today ?? 0)}</span>
            <span className="mt-0.5 text-[11px] text-muted-foreground">CA livraisons du jour</span>
          </div>
        </div>
      )}

      {/* À récupérer */}
      <section>
        <div className="mb-2 flex items-center gap-2">
          <Utensils className="size-3.5 text-emerald-500" />
          <span className="text-xs font-semibold uppercase tracking-wide text-emerald-600 dark:text-emerald-400">Prêtes à partir</span>
          <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300">{toPick.length}</span>
        </div>
        <div className="grid gap-3 md:grid-cols-2">
          {toPick.map(o => <DelivCard key={o.id} o={o} />)}
          {toPick.length === 0 && <p className="rounded-lg border border-dashed p-4 text-xs text-muted-foreground">Rien à récupérer pour le moment.</p>}
        </div>
      </section>

      {/* En route */}
      <section>
        <div className="mb-2 flex items-center gap-2">
          <Bike className="size-3.5 text-violet-500" />
          <span className="text-xs font-semibold uppercase tracking-wide text-violet-600 dark:text-violet-400">En route</span>
          <span className="rounded-full bg-violet-100 px-2 py-0.5 text-[10px] font-bold text-violet-700 dark:bg-violet-950/40 dark:text-violet-300">{enRoute.length}</span>
          {enRoute.some(o => minutesSince(o.dispatched_at ?? o.created_at) >= 30) && (
            <span className="flex items-center gap-1 text-[10px] text-red-600">
              <AlertCircle className="size-3" />Retard détecté
            </span>
          )}
        </div>
        <div className="grid gap-3 md:grid-cols-2">
          {enRoute.map(o => <DelivCard key={o.id} o={o} />)}
          {enRoute.length === 0 && <p className="rounded-lg border border-dashed p-4 text-xs text-muted-foreground">Aucune course en cours.</p>}
        </div>
      </section>

      {/* Livrées aujourd'hui */}
      <section>
        <button
          type="button"
          className="mb-2 flex w-full items-center gap-2"
          onClick={() => setShowDelivered(v => !v)}
        >
          <PackageCheck className="size-3.5 text-sky-500" />
          <span className="text-xs font-semibold uppercase tracking-wide text-sky-600 dark:text-sky-400">Livrées aujourd'hui</span>
          <span className="rounded-full bg-sky-100 px-2 py-0.5 text-[10px] font-bold text-sky-700 dark:bg-sky-950/40 dark:text-sky-300">{tracking ? (myDeliveredPoll.data?.length ?? 0) : (deliveredPoll.data?.length ?? 0)}</span>
          <span className="ml-auto mr-2 text-[10px] font-semibold text-sky-700 dark:text-sky-300">{formatFcfa(stats?.collected_today ?? 0)} encaissés</span>
          <ChevronDown className={["size-3.5 text-muted-foreground transition-transform", showDelivered ? "rotate-180" : ""].join(" ")} />
        </button>
        {showDelivered && (
          <div className="space-y-2">
            {((tracking ? (myDeliveredPoll.data ?? []) : (deliveredPoll.data ?? [])) as any[]).map(o => (
              <div key={o.id} className="overflow-hidden rounded-xl border border-border/60 bg-card">
                <div className="flex items-center justify-between border-b border-border/60 bg-muted/30 px-3 py-2">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-bold">{o.order_number}</span>
                    {o.delivery_driver_name && (
                      <span className="text-[10px] text-muted-foreground">· {o.delivery_driver_name}</span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className={["rounded-full px-2 py-0.5 text-[10px] font-semibold", o.payment_status === "paid" ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" : "bg-amber-500/10 text-amber-700 dark:text-amber-300"].join(" ")}>
                      {o.payment_status === "paid" ? "Payé" : "À encaisser"}
                    </span>
                    <span className="text-xs font-bold text-primary">{formatFcfa(o.total_fcfa)}</span>
                  </div>
                </div>
                <div className="p-3 text-xs space-y-1 text-muted-foreground">
                  {o.customer_name && (
                    <div className="flex items-center gap-1.5">
                      <User className="size-3" />
                      <span className="text-foreground font-medium">{o.customer_name}</span>
                      {o.customer_phone && (
                        <a href={`tel:${o.customer_phone}`} className="flex items-center gap-1 text-primary hover:underline">
                          <Phone className="size-3" />{o.customer_phone}
                        </a>
                      )}
                    </div>
                  )}
                  {o.delivery_address && (
                    <p className="flex items-start gap-1.5">
                      <MapPin className="mt-0.5 size-3 shrink-0" />{o.delivery_address}
                    </p>
                  )}
                  {o.items.length > 0 && (
                    <p className="text-[10px]">{o.items.map((it: { quantity: number | string; item_name: string }) => `${it.quantity}× ${it.item_name}`).join(", ")}</p>
                  )}
                  <div className="flex items-center gap-3 text-[10px] pt-0.5">
                    {o.dispatched_at && <span className="flex items-center gap-1"><Bike className="size-2.5" />Parti : {formatTime(new Date(o.dispatched_at).getTime())}</span>}
                    {o.delivered_at  && <span className="flex items-center gap-1"><PackageCheck className="size-2.5" />Livré : {formatTime(new Date(o.delivered_at).getTime())}</span>}
                  </div>
                </div>
              </div>
            ))}
            {(tracking ? (myDeliveredPoll.data ?? []) : (deliveredPoll.data ?? [])).length === 0 && (
              <p className="rounded-lg border border-dashed p-4 text-xs text-muted-foreground">Aucune livraison terminée aujourd'hui.</p>
            )}
          </div>
        )}
      </section>

      <Dialog
        open={deliverTarget != null}
        onOpenChange={(open) => {
          if (!open && pendingId == null) { setDeliverTarget(null); setDeliverError(null); }
        }}
      >
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Confirmer la livraison</DialogTitle>
            <DialogDescription>
              {deliverTarget
                ? `${deliverTarget.order_number} · ${deliverTarget.customer_name ?? "Client"}${deliverTarget.delivery_address ? ` · ${deliverTarget.delivery_address}` : ""}`
                : ""}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <label htmlFor="delivery-code-input" className="text-xs font-medium">Code de remise (4 chiffres)</label>
              <Input
                id="delivery-code-input"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={4}
                value={deliverCode}
                onChange={(event) => setDeliverCode(event.target.value.replace(/\D/g, "").slice(0, 4))}
                placeholder="••••"
                className="text-center text-lg font-bold tracking-[0.5em]"
              />
              <p className="text-[11px] text-muted-foreground">
                {isManager ? "Le gérant peut valider sans code." : "Le client lit ce code sur sa page de suivi."}
              </p>
            </div>
            <div className="space-y-1.5">
              <span className="text-xs font-medium">Photo de preuve de livraison (facultatif)</span>
              {deliverPhoto ? (
                <div className="relative overflow-hidden rounded-xl border">
                  <img src={deliverPhoto} alt="Preuve de livraison" className="max-h-44 w-full object-cover" />
                  <Button type="button" size="sm" variant="secondary" className="absolute right-2 top-2 h-7" onClick={() => setDeliverPhoto(null)}>
                    Retirer
                  </Button>
                </div>
              ) : (
                <label className="flex cursor-pointer items-center justify-center gap-2 rounded-xl border border-dashed p-3 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/50">
                  {deliverPhotoBusy ? <Loader2 className="size-4 animate-spin" /> : <Camera className="size-4" />}
                  {deliverPhotoBusy ? "Préparation de la photo…" : "Prendre une photo"}
                  <input
                    type="file"
                    accept="image/*"
                    capture="environment"
                    className="sr-only"
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      if (!file) return;
                      setDeliverPhotoBusy(true);
                      void compressDeliveryPhoto(file)
                        .then((photo) => setDeliverPhoto(photo))
                        .catch(() => toast.error("Photo illisible. Réessaie avec une autre image."))
                        .finally(() => {
                          setDeliverPhotoBusy(false);
                          event.target.value = "";
                        });
                    }}
                  />
                </label>
              )}
            </div>
            {deliverError && (
              <p role="alert" className="rounded-lg bg-destructive/10 px-3 py-2 text-xs font-medium text-destructive">
                {deliverError}
              </p>
            )}
            <div className="flex gap-2">
              <Button type="button" variant="outline" className="flex-1" disabled={pendingId != null} onClick={() => { setDeliverTarget(null); setDeliverError(null); }}>
                Annuler
              </Button>
              <Button type="button" className="flex-1 bg-emerald-600 text-white hover:bg-emerald-700" disabled={pendingId != null || deliverPhotoBusy} onClick={() => void confirmDeliver()}>
                {pendingId != null ? <Loader2 className="mr-2 size-4 animate-spin" /> : <CircleCheck className="mr-2 size-4" />}
                Livrée
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );

  if (embedded) return (
    <>
      {content}
      {isManager && <TeamFinancePanel restaurantId={restaurantId} context={context} />}
    </>
  );

  const liveRoute = liveRoutePoll.data;
  const mapCenter: [number, number] | undefined = liveRoute?.restaurant
    ? [liveRoute.restaurant.lat, liveRoute.restaurant.lng]
    : undefined;

  return (
    <RoleShell bleed context={context} title="Livraison" icon={<Bike className="size-3.5" />}>
      {/* La carte occupe toute la page ; les courses se trouvent au scroll. */}
      <div className="relative h-[calc(100dvh-3.5rem)] w-full bg-muted">
        <DeliveryTrackingMap route={liveRoute} center={mapCenter} height="100%" />
        <div className="pointer-events-none absolute inset-x-3 top-3 flex items-start justify-between gap-2">
          <div className="pointer-events-auto max-w-[70%] rounded-lg border bg-card/95 px-3 py-2 shadow-sm backdrop-blur">
            <p className="flex items-center gap-1.5 text-xs font-semibold">
              <Navigation className="size-3.5 text-primary" />
              {gps === "active" ? "Ma position partagée" : "Ma position"}
            </p>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              {gps === "active"
                ? `Visible par ${restaurantName ?? context.primaryRestaurantName ?? "le restaurant"} et son manager.`
                : gpsMessage ?? "En attente du signal GPS…"}
            </p>
          </div>
          <a
            href="#courses"
            className="pointer-events-auto rounded-lg border bg-card/95 px-3 py-2 text-[11px] font-medium shadow-sm backdrop-blur"
          >
            Mes courses ↓
          </a>
        </div>
      </div>
      <div id="courses" className="mx-auto max-w-7xl px-4 py-5">
        {content}
      </div>
    </RoleShell>
  );
}
