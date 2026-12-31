import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { RoleShell } from "@/components/RoleShell";
import { DeliveryTrackingMap, type LiveRoute } from "@/components/delivery/DriverMap";
import type { LocationShare } from "@/hooks/use-driver-location";
import { usePollAction } from "@/hooks/use-poll";
import type { StaffContext } from "@/hooks/use-staff-context";
import { api, createRequestId, isTemporaryConnectionError, useAction } from "@/lib/neon-actions";
import { enqueueOfflineOrder, listOfflineOrders } from "@/lib/offline-orders";
import { compressDeliveryPhoto } from "@/lib/delivery-photo";
import {
  DriverFinanceView, DriverProfileView, DriverSessionBanner, useDriverSession,
} from "@/components/delivery/DriverFinance";
import { formatFcfa, formatTime } from "@/lib/chopmboa";
import {
  AlertCircle,
  ArrowRight,
  Bike,
  Camera,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock,
  FileText,
  Loader2,
  MapPin,
  MessageCircle,
  Navigation,
  PackageCheck,
  Phone,
  RefreshCw,
  ShieldCheck,
  User,
  Utensils,
  Wallet,
} from "lucide-react";
import { BarChart3 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

/* ====================================================================== */
/* ChopMboa — espace livreur                                              */
/* Tableau de bord personnel, carte plein écran, courses et confirmation  */
/* de livraison avec code client à 4 chiffres et photo de preuve.         */
/* ====================================================================== */

interface DriverOrder {
  id: string;
  order_number: string;
  status: string;
  order_type: "dine_in" | "delivery" | "takeout";
  payment_method: "cash" | "mobile_money";
  payment_status: "pending" | "paid";
  total_fcfa: number;
  customer_name: string | null;
  customer_phone?: string | null;
  delivery_address: string | null;
  delivery_note?: string | null;
  dispatched_at?: string | null;
  delivery_driver_id?: string | null;
  pickup_started_at?: string | null;
  delivery_driver_name?: string | null;
  route_distance_m?: number | null;
  route_duration_s?: number | null;
  created_at: string | Date;
  items: { id: string; quantity: number; item_name: string; price_fcfa: number; notes?: string | null }[];
}

interface DeliveredOrder {
  id: string;
  order_number: string;
  customer_name: string | null;
  customer_phone: string | null;
  delivery_address: string | null;
  total_fcfa: number;
  payment_method: string;
  payment_status: string;
  dispatched_at: string | null;
  delivered_at: string | null;
  delivery_proof_photo?: string | null;
  delivery_proof_at?: string | null;
  delivery_fee_fcfa?: number | null;
  delivery_surcharge_fcfa?: number | null;
  driver_earning_fcfa?: number | null;
  driver_provision_fcfa?: number | null;
  items: { item_name: string; quantity: number }[];
}

function minutesSince(iso: string | Date) {
  return Math.floor((Date.now() - new Date(iso).getTime()) / 60_000);
}

function elapsedLabel(since: string | Date) {
  const mins = Math.max(0, minutesSince(since));
  return mins < 60 ? `${mins} min` : `${Math.floor(mins / 60)}h${String(mins % 60).padStart(2, "0")}`;
}

function initialsOf(name: string) {
  return name
    .split(" ")
    .filter(Boolean)
    .map((word) => word[0])
    .join("")
    .toUpperCase()
    .slice(0, 2) || "L";
}

/** Lien WhatsApp avec préfixe Cameroun pour les numéros locaux à 9 chiffres. */
function whatsappHref(phone: string, message: string) {
  const digits = phone.replace(/\D/g, "");
  const international = digits.length === 9 ? `237${digits}` : digits;
  return `https://wa.me/${international}?text=${encodeURIComponent(message)}`;
}

function ElapsedBadge({ since }: { since: string | Date | null }) {
  if (!since) return null;
  const mins = minutesSince(since);
  const cls =
    mins >= 30
      ? "bg-red-500/10 text-red-600 dark:text-red-400"
      : mins >= 15
        ? "bg-amber-500/10 text-amber-600 dark:text-amber-400"
        : "bg-muted text-muted-foreground";
  return (
    <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold ${cls}`}>
      <Clock className="size-2.5" />
      {elapsedLabel(since)}
    </span>
  );
}

export function DriverWorkspace({
  restaurantId,
  context,
  restaurants = [],
  restaurantName,
  onSelectRestaurant,
  locationShare,
  availabilityOnline = false,
  availabilitySaving = false,
  onToggleAvailability,
  driverApproved = false,
  driverApprovalKnown = false,
  driverMissingDocuments = [],
}: {
  restaurantId: string;
  context: StaffContext;
  restaurants?: { id: string; name: string; isOwner: boolean }[];
  restaurantName?: string | null;
  onSelectRestaurant?: (id: string) => void;
  locationShare?: LocationShare;
  availabilityOnline?: boolean;
  availabilitySaving?: boolean;
  onToggleAvailability?: () => void;
  driverApproved?: boolean;
  driverApprovalKnown?: boolean;
  driverMissingDocuments?: string[];
}) {
  const approvalBlocked = driverApprovalKnown && !driverApproved;
  const poll = usePollAction<DriverOrder[]>(api.orders.activeWithItems, { restaurantId }, 10_000);
  const myDeliveredPoll = usePollAction<DeliveredOrder[]>(api.delivery.myDelivered, { restaurantId }, 15_000);
  const liveRoutePoll = usePollAction<LiveRoute>(
    api.delivery.liveRoute,
    { restaurantId, driverUserId: context.userId },
    10_000,
  );

  const setStatus = useAction(api.orders.setStatus);
  const claimOrder = useAction<{ orderId: string; restaurantId: string }, { id: string; pickupStartedAt: string }>(
    api.delivery.claimOrder,
  );
  const markFailed = useAction<{ orderId: string; restaurantId?: string; reason?: string }, { id: string; status: string }>(
    api.delivery.markFailed,
  );

  const [tab, setTab] = useState<"courses" | "finances" | "profile">("courses");
  const sessionState = useDriverSession(restaurantId);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [showDelivered, setShowDelivered] = useState(false);
  const [deliverTarget, setDeliverTarget] = useState<DriverOrder | null>(null);
  const [deliverCode, setDeliverCode] = useState("");
  const [deliverPhoto, setDeliverPhoto] = useState<string | null>(null);
  const [deliverPhotoBusy, setDeliverPhotoBusy] = useState(false);
  const [deliverError, setDeliverError] = useState<string | null>(null);
  const [proofPreview, setProofPreview] = useState<string | null>(null);
  const [failTarget, setFailTarget] = useState<DriverOrder | null>(null);
  const [failReason, setFailReason] = useState("");
  const codeInputRef = useRef<HTMLInputElement | null>(null);

  const gps = locationShare?.status ?? "idle";
  const gpsMessage = locationShare?.message ?? null;
  const liveRoute = liveRoutePoll.data;
  const effectiveRestaurantName = restaurantName ?? context.primaryRestaurantName ?? "le restaurant";

  const orders = useMemo(() => (poll.data ?? []).filter((o) => o.order_type === "delivery"), [poll.data]);
  const toPick = orders.filter((o) => o.status === "ready");
  const enRoute = orders.filter((o) => o.status === "out_for_delivery");
  const myDelivered = useMemo(() => (myDeliveredPoll.data ?? []) as DeliveredOrder[], [myDeliveredPoll.data]);

  const deliveredCount = myDelivered.length;
  // Gain du livreur = sa part des frais de livraison (figée à la livraison), pas le total de la commande.
  const gainsToday = myDelivered.reduce((sum, order) => sum + Number(order.driver_earning_fcfa ?? 0), 0);
  const cashActive = [...enRoute, ...toPick]
    .filter((order) => order.payment_method === "cash" && order.payment_status !== "paid")
    .reduce((sum, order) => sum + Number(order.total_fcfa || 0), 0);

  // Alerte sonore + vibration quand une nouvelle course arrive pour ce livreur.
  const knownIdsRef = useRef<Set<string>>(new Set());
  const hasInitializedRef = useRef(false);
  useEffect(() => {
    const mine = [...toPick, ...enRoute].filter((o) => !o.delivery_driver_id || o.delivery_driver_id === context.userId);
    const currentIds = new Set(mine.map((o) => o.id));
    if (hasInitializedRef.current) {
      const newOnes = mine.filter((o) => !knownIdsRef.current.has(o.id));
      if (newOnes.length) {
        try {
          const audio = new AudioContext();
          const osc = audio.createOscillator();
          const gain = audio.createGain();
          osc.connect(gain);
          gain.connect(audio.destination);
          osc.frequency.value = 880;
          gain.gain.setValueAtTime(0.2, audio.currentTime);
          gain.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.8);
          osc.start();
          osc.stop(audio.currentTime + 0.8);
        } catch { /**/ }
        try { navigator.vibrate?.([180, 90, 180]); } catch { /**/ }
        newOnes.forEach((o) =>
          toast(`📦 Nouvelle course : ${o.order_number}`, {
            description: o.delivery_address ?? o.customer_name ?? "",
            duration: 8000,
          }),
        );
      }
    } else {
      hasInitializedRef.current = true;
    }
    knownIdsRef.current = currentIds;
  }, [toPick, enRoute, context.userId]);

  useEffect(() => {
    if (!deliverTarget) return;
    const id = window.setTimeout(() => codeInputRef.current?.focus(), 140);
    return () => window.clearTimeout(id);
  }, [deliverTarget]);

  const move = async (
    o: DriverOrder,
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
      poll.refresh();
      liveRoutePoll.refresh();
      if (to === "delivered") {
        toast.success(`${o.order_number} livrée !`);
        myDeliveredPoll.refresh();
      }
      return null;
    } catch (err) {
      const message = err instanceof Error ? err.message : "Erreur.";
      if (to !== "delivered" && isTemporaryConnectionError(err)) {
        try {
          await enqueueOfflineOrder({
            requestId: createRequestId(),
            action: "orders.setStatus",
            payload,
            restaurantId,
            queuedAt: Date.now(),
            status: "queued",
          });
          toast.info(`${o.order_number} sera mise à jour dès le retour de la connexion.`);
          return null;
        } catch { /**/ }
      }
      toast.error(message);
      return message;
    } finally {
      setPendingId(null);
    }
  };

  const openDeliverDialog = (o: DriverOrder) => {
    setDeliverTarget(o);
    setDeliverCode("");
    setDeliverPhoto(null);
    setDeliverError(null);
  };

  const confirmDeliver = async () => {
    if (!deliverTarget) return;
    const code = deliverCode.replace(/\D/g, "");
    if (code.length !== 4) {
      setDeliverError("Saisis le code à 4 chiffres donné par le client.");
      return;
    }
    setDeliverError(null);
    const error = await move(deliverTarget, "delivered", { deliveryCode: code, proofPhoto: deliverPhoto });
    if (error == null) {
      setDeliverTarget(null);
      setDeliverCode("");
      setDeliverPhoto(null);
      setDeliverError(null);
    } else {
      setDeliverError(error);
      codeInputRef.current?.focus();
    }
  };

  const takeOrder = async (o: DriverOrder) => {
    setPendingId(o.id);
    try {
      if (!navigator.onLine) throw Object.assign(new Error("Hors connexion"), { name: "NetworkError" });
      await claimOrder({ orderId: o.id, restaurantId });
      toast.success(`${o.order_number} prise en charge. Dirige-toi vers le restaurant.`);
      poll.refresh();
      liveRoutePoll.refresh();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Impossible de prendre cette livraison.");
    } finally {
      setPendingId(null);
    }
  };

  const failOrder = async (o: DriverOrder, reason: string) => {
    setPendingId(o.id);
    try {
      if (!navigator.onLine) throw Object.assign(new Error("Hors connexion"), { name: "NetworkError" });
      await markFailed({ orderId: o.id, restaurantId, reason });
      toast.success(`${o.order_number} signalée en échec.`);
      poll.refresh();
      liveRoutePoll.refresh();
      myDeliveredPoll.refresh();
    } catch (err) {
      if (isTemporaryConnectionError(err)) {
        try {
          await enqueueOfflineOrder({
            requestId: createRequestId(),
            action: "delivery.markFailed",
            payload: { orderId: o.id, restaurantId, reason },
            restaurantId,
            queuedAt: Date.now(),
            status: "queued",
          });
        } catch { /**/ }
        toast.info(`${o.order_number} sera mise à jour dès le retour de la connexion.`);
      } else {
        toast.error(err instanceof Error ? err.message : "Erreur.");
      }
    } finally {
      setPendingId(null);
    }
  };

  const confirmFail = async (o: DriverOrder) => {
    await failOrder(o, failReason.trim());
    setFailTarget(null);
    setFailReason("");
  };

  // File hors ligne : envoi au retour de la connexion.
  useEffect(() => {
    const flush = async () => {
      try {
        const entries = await listOfflineOrders();
        const mine = entries.filter((entry) => entry.restaurantId === restaurantId);
        if (!mine.length) return;
        for (const entry of mine) {
          try {
            if (entry.action === "orders.setStatus") await setStatus(entry.payload as { orderId: string; status: string });
            else if (entry.action === "delivery.markFailed") await markFailed(entry.payload as { orderId: string });
          } catch { /**/ }
        }
        poll.refresh();
        liveRoutePoll.refresh();
      } catch { /**/ }
    };
    window.addEventListener("online", flush);
    const onVisible = () => {
      if (document.visibilityState === "visible") void flush();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("online", flush);
      document.removeEventListener("visibilitychange", onVisible);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [restaurantId]);

  const OrderCard = ({ o }: { o: DriverOrder }) => {
    const isExpanded = expandedId === o.id;
    const isEnRoute = o.status === "out_for_delivery";
    const pickupStarted = Boolean(o.pickup_started_at);
    const assignedToMe = o.delivery_driver_id === context.userId;
    const lockedByOther = Boolean(o.delivery_driver_id) && !assignedToMe;
    const needsGps = !isEnRoute && gps !== "active";
    const busy = pendingId === o.id;
    const isCashDue = o.payment_method === "cash" && o.payment_status !== "paid";

    const actionLabel = isEnRoute
      ? "Confirmer la livraison"
      : pickupStarted
        ? "J’ai récupéré — En route"
        : assignedToMe
          ? "Démarrer vers le restaurant"
          : "Prendre la course";
    const disabledReason = lockedByOther
      ? null
      : !availabilityOnline
        ? "Passe en ligne pour agir sur cette course."
        : needsGps
          ? "En attente du signal GPS pour continuer."
          : null;

    const badge = isEnRoute
      ? { label: "Vers le client", cls: "bg-violet-500/10 text-violet-700 dark:text-violet-300" }
      : pickupStarted
        ? { label: "À récupérer", cls: "bg-sky-500/10 text-sky-700 dark:text-sky-300" }
        : assignedToMe
          ? { label: "À toi", cls: "bg-primary/10 text-primary" }
          : { label: "Disponible", cls: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" };

    const accent = isEnRoute
      ? "border-violet-200/80 dark:border-violet-900/60"
      : lockedByOther
        ? "border-border/70 opacity-90"
        : "border-emerald-200/80 dark:border-emerald-900/60";

    return (
      <article className={`overflow-hidden rounded-2xl border bg-card shadow-sm transition-shadow hover:shadow-md ${accent}`}>
        <button
          type="button"
          className="flex w-full items-center gap-2 px-3.5 pt-3 text-left"
          onClick={() => setExpandedId(isExpanded ? null : o.id)}
          aria-expanded={isExpanded}
        >
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-sm font-bold tracking-tight">{o.order_number}</span>
              <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${badge.cls}`}>{badge.label}</span>
              {(isEnRoute || pickupStarted) && (
                <ElapsedBadge since={isEnRoute ? o.dispatched_at ?? o.created_at : o.pickup_started_at ?? o.created_at} />
              )}
            </div>
            <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
              <span className="flex items-center gap-1">
                <Clock className="size-3" />
                {formatTime(new Date(o.created_at).getTime())}
              </span>
              {(o.route_distance_m != null || o.route_duration_s != null) && (
                <span className="flex items-center gap-1">
                  <Navigation className="size-3" />
                  {o.route_distance_m != null && `≈ ${(o.route_distance_m / 1000).toFixed(1)} km`}
                  {o.route_distance_m != null && o.route_duration_s != null && " · "}
                  {o.route_duration_s != null && `≈ ${Math.max(1, Math.round(o.route_duration_s / 60))} min`}
                </span>
              )}
            </p>
          </div>
          <ChevronDown
            className={`size-4 shrink-0 text-muted-foreground transition-transform ${isExpanded ? "rotate-180" : ""}`}
          />
        </button>

        <div className="space-y-3 px-3.5 pb-3.5 pt-2.5">
          {(pickupStarted || isEnRoute) && (
            <div className="flex items-center gap-2 text-[10px] font-semibold">
              <span className={`flex items-center gap-1.5 ${pickupStarted ? "text-primary" : "text-muted-foreground"}`}>
                <span
                  className={`flex size-4 items-center justify-center rounded-full text-[9px] ${
                    pickupStarted ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground"
                  }`}
                >
                  {pickupStarted ? <Check className="size-2.5" /> : "1"}
                </span>
                Restaurant
              </span>
              <span className={`h-px flex-1 ${isEnRoute ? "bg-primary" : "bg-border"}`} />
              <span className={`flex items-center gap-1.5 ${isEnRoute ? "text-primary" : "text-muted-foreground"}`}>
                <span
                  className={`flex size-4 items-center justify-center rounded-full text-[9px] ${
                    isEnRoute ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground"
                  }`}
                >
                  2
                </span>
                Client
              </span>
            </div>
          )}

          {(o.customer_name || o.customer_phone) && (
            <div className="flex items-center gap-2">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
                <User className="size-4" />
              </span>
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs font-semibold">{o.customer_name ?? "Client"}</p>
                {o.customer_phone && <p className="truncate text-[11px] text-muted-foreground">{o.customer_phone}</p>}
              </div>
              {o.customer_phone && (
                <>
                  <a
                    href={`tel:${o.customer_phone}`}
                    aria-label={`Appeler ${o.customer_name ?? "le client"}`}
                    className="flex size-10 items-center justify-center rounded-full border border-border text-primary transition-colors hover:bg-primary/5"
                  >
                    <Phone className="size-4" />
                  </a>
                  <a
                    href={whatsappHref(
                      o.customer_phone,
                      [
                        `Bonjour${o.customer_name ? ` ${o.customer_name}` : ""}, je suis votre livreur ChopMboa pour la commande ${o.order_number}.`,
                        o.items.length > 0
                          ? `Articles à livrer :\n${o.items.map((it) => `• ${it.quantity}× ${it.item_name}`).join("\n")}`
                          : null,
                      ]
                        .filter(Boolean)
                        .join("\n\n"),
                    )}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={`Écrire à ${o.customer_name ?? "au client"} sur WhatsApp`}
                    className="flex size-10 items-center justify-center rounded-full border border-emerald-200 bg-emerald-50 text-emerald-600 transition-colors hover:bg-emerald-100 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-400"
                  >
                    <MessageCircle className="size-4" />
                  </a>
                </>
              )}
            </div>
          )}

          {o.delivery_address && (
            <p className="flex items-start gap-2 rounded-xl bg-muted/50 p-2.5 text-xs leading-snug">
              <MapPin className="mt-0.5 size-4 shrink-0 text-primary" />
              <span>{o.delivery_address}</span>
            </p>
          )}

          {o.delivery_note && (
            <p className="flex items-start gap-1.5 rounded-xl bg-amber-50 px-2.5 py-2 text-[11px] text-amber-800 dark:bg-amber-950/30 dark:text-amber-300">
              <FileText className="mt-0.5 size-3.5 shrink-0" />
              <span>{o.delivery_note}</span>
            </p>
          )}

          {isEnRoute && !lockedByOther && (
            <p className="flex items-start gap-1.5 rounded-xl bg-primary/5 px-2.5 py-2 text-[11px] font-medium text-primary">
              <ShieldCheck className="mt-0.5 size-3.5 shrink-0" />
              <span>Demande le code à 4 chiffres au client pour confirmer la livraison.</span>
            </p>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <span className="text-base font-bold text-primary">{formatFcfa(o.total_fcfa)}</span>
            <span
              className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                o.payment_status === "paid"
                  ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                  : "bg-amber-500/10 text-amber-700 dark:text-amber-300"
              }`}
            >
              {o.payment_status === "paid"
                ? "Payé"
                : isCashDue
                  ? "À encaisser en espèces"
                  : "Paiement à la livraison"}
            </span>
            {o.items.length > 0 && (
              <button
                type="button"
                className="ml-auto flex items-center gap-1 text-[11px] font-semibold text-muted-foreground hover:text-foreground"
                onClick={() => setExpandedId(isExpanded ? null : o.id)}
              >
                {isExpanded ? "Masquer les articles" : `Voir les articles (${o.items.length})`}
                <ChevronDown className={`size-3.5 transition-transform ${isExpanded ? "rotate-180" : ""}`} />
              </button>
            )}
          </div>

          {isExpanded && o.items.length > 0 && (
            <div className="space-y-1 rounded-xl border border-border/60 bg-muted/40 px-3 py-2.5">
              {o.items.map((it) => (
                <div key={it.id} className="flex items-start justify-between gap-2 text-[11px]">
                  <span className="min-w-0">
                    <span className="font-bold text-primary">{it.quantity}×</span> {it.item_name}
                    {it.notes && <span className="text-muted-foreground"> · {it.notes}</span>}
                  </span>
                  <span className="shrink-0 text-muted-foreground">{formatFcfa(it.price_fcfa * it.quantity)}</span>
                </div>
              ))}
              <div className="flex justify-end border-t border-border/60 pt-1.5 text-[11px] font-bold">
                Total : {formatFcfa(o.total_fcfa)}
              </div>
            </div>
          )}

          {lockedByOther ? (
            <p className="rounded-xl bg-muted/60 px-3 py-2 text-center text-[11px] text-muted-foreground">
              Course assignée à <span className="font-semibold text-foreground">{o.delivery_driver_name ?? "un autre livreur"}</span>.
            </p>
          ) : (
            <>
              <div className="grid grid-cols-2 gap-2">
                {o.delivery_address && (
                  <a
                    href={`https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(o.delivery_address)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex h-9 items-center justify-center gap-1.5 rounded-lg border border-border px-2 text-[11px] font-semibold text-primary transition-colors hover:bg-primary/5"
                  >
                    <Navigation className="size-3.5" />
                    Itinéraire client
                  </a>
                )}
                {liveRoute?.restaurant && (
                  <a
                    href={`https://www.google.com/maps/dir/?api=1&destination=${liveRoute.restaurant.lat},${liveRoute.restaurant.lng}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex h-9 items-center justify-center gap-1.5 rounded-lg border border-border px-2 text-[11px] font-semibold text-foreground transition-colors hover:bg-muted"
                  >
                    <Utensils className="size-3.5" />
                    Restaurant
                  </a>
                )}
                {(isEnRoute || pickupStarted) && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setFailTarget(o);
                      setFailReason("");
                    }}
                    className="col-span-2 inline-flex h-9 items-center justify-center gap-1.5 rounded-lg border border-destructive/30 px-2 text-[11px] font-semibold text-destructive transition-colors hover:bg-destructive/5 disabled:opacity-50"
                  >
                    <AlertCircle className="size-3.5" />
                    Signaler un échec
                  </button>
                )}
              </div>

              <Button
                size="sm"
                className={`h-11 w-full text-sm font-bold ${isEnRoute ? "bg-emerald-600 text-white hover:bg-emerald-700" : ""}`}
                disabled={busy || disabledReason != null}
                onClick={() => {
                  if (isEnRoute) openDeliverDialog(o);
                  else if (pickupStarted) void move(o, "out_for_delivery");
                  else void takeOrder(o);
                }}
              >
                {busy ? <Loader2 className="mr-2 size-4 animate-spin" /> : null}
                {actionLabel}
              </Button>
              {disabledReason && (
                <p className="text-center text-[11px] font-medium text-amber-600 dark:text-amber-400">{disabledReason}</p>
              )}
            </>
          )}
        </div>
      </article>
    );
  };

  const content = (
    <div className="space-y-5">
      {restaurants.length > 1 && onSelectRestaurant && (
        <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-border/70 bg-card p-3">
          <span className="text-xs font-semibold text-muted-foreground">Restaurant</span>
          <Select value={restaurantId} onValueChange={onSelectRestaurant}>
            <SelectTrigger className="h-9 w-auto min-w-[180px] text-xs">
              <SelectValue placeholder="Choisir un restaurant" />
            </SelectTrigger>
            <SelectContent>
              {restaurants.map((restaurant) => (
                <SelectItem key={restaurant.id} value={restaurant.id}>
                  {restaurant.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}

      {approvalBlocked && (
        <section className="flex items-start gap-3 rounded-2xl border border-amber-300/60 bg-amber-50 p-4 text-xs text-amber-900 dark:border-amber-700/50 dark:bg-amber-950/30 dark:text-amber-200">
          <ShieldCheck className="mt-0.5 size-4 shrink-0" />
          <div className="min-w-0 flex-1">
            <p className="font-bold">Validation du super-admin requise</p>
            <p className="mt-0.5">
              {driverMissingDocuments.length > 0
                ? `Documents à compléter : ${driverMissingDocuments.slice(0, 3).join(", ")}${driverMissingDocuments.length > 3 ? "…" : ""}.`
                : "Tes documents (CNI et permis) sont enregistrés et attendent la validation du super-admin."}
              {" "}Sans validation, ton compte ne peut pas prendre de courses.
            </p>
          </div>
          <Button type="button" size="sm" variant="outline" onClick={() => setTab("profile")}>Mon profil</Button>
        </section>
      )}

      {/* Tableau de bord du livreur : disponibilité + gains du jour */}
      <section
        className={[
          "rounded-2xl border p-4 transition-colors",
          availabilityOnline
            ? "border-emerald-400/40 bg-gradient-to-br from-emerald-500 via-emerald-600 to-teal-700 text-white shadow-lg shadow-emerald-600/20"
            : "border-border bg-card text-foreground shadow-sm",
        ].join(" ")}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <span
              className={[
                "flex size-11 shrink-0 items-center justify-center rounded-full text-sm font-bold",
                availabilityOnline ? "bg-white/20 text-white" : "bg-primary/10 text-primary",
              ].join(" ")}
            >
              {initialsOf(context.fullName)}
            </span>
            <div className="min-w-0">
              <p className="truncate text-base font-bold leading-tight">{context.fullName}</p>
              <p className={`truncate text-xs ${availabilityOnline ? "text-white/80" : "text-muted-foreground"}`}>
                Livreur · {effectiveRestaurantName}
              </p>
            </div>
          </div>
          {onToggleAvailability && (
            <button
              type="button"
              role="switch"
              aria-checked={availabilityOnline}
              aria-label={approvalBlocked ? "Validation du super-admin requise" : availabilityOnline ? "Passer hors ligne" : "Se mettre en ligne"}
              disabled={availabilitySaving || approvalBlocked}
              onClick={onToggleAvailability}
              className={[
                "flex shrink-0 items-center gap-2 rounded-full py-1 pl-1 pr-3 text-xs font-bold transition-colors disabled:opacity-60",
                availabilityOnline ? "bg-white/20 text-white hover:bg-white/25" : "bg-primary text-primary-foreground hover:bg-primary/90",
              ].join(" ")}
            >
              <span
                className={[
                  "relative inline-flex h-6 w-11 shrink-0 items-center rounded-full p-0.5 transition-colors",
                  availabilityOnline ? "bg-white" : "bg-muted",
                ].join(" ")}
              >
                <span
                  className={[
                    "size-5 rounded-full shadow transition-transform",
                    availabilityOnline ? "translate-x-5 bg-emerald-600" : "translate-x-0 bg-background",
                  ].join(" ")}
                />
              </span>
              {availabilitySaving ? <Loader2 className="size-3.5 animate-spin" /> : availabilityOnline ? "En ligne" : "Hors ligne"}
            </button>
          )}
        </div>

        <p className={`mt-2.5 text-xs ${availabilityOnline ? "text-white/90" : "text-muted-foreground"}`}>
          {availabilityOnline
            ? "Tu reçois les courses en direct. Ta position aide le restaurant et le client à te suivre."
            : approvalBlocked
              ? "Ton compte doit être validé par le super-admin avant de passer en ligne."
              : "Tu es hors ligne : aucune nouvelle course ne t’est proposée. Passe en ligne pour commencer."}
        </p>

        <div className={`mt-3 flex items-center gap-2 text-[11px] ${availabilityOnline ? "text-white/90" : "text-muted-foreground"}`}>
          <span
            className={`size-2 shrink-0 rounded-full ${
              !availabilityOnline
                ? "bg-muted-foreground/50"
                : gps === "active"
                  ? "bg-emerald-300"
                  : gps === "denied" || gps === "error" || gps === "unsupported"
                    ? "bg-red-400"
                    : "bg-amber-300"
            }`}
          />
          <span className="flex-1">
            {!availabilityOnline
              ? "Position non partagée."
              : gps === "active"
                ? `Position partagée avec ${effectiveRestaurantName}.`
                : gps === "denied" || gps === "error" || gps === "unsupported"
                  ? gpsMessage ?? "Le partage de position ne fonctionne pas."
                  : "Demande de localisation en cours…"}
          </span>
          {availabilityOnline && (gps === "denied" || gps === "error" || gps === "unsupported") && locationShare && (
            <button
              type="button"
              onClick={locationShare.retry}
              className="inline-flex items-center gap-1 rounded-full bg-white/20 px-2.5 py-1 text-[10px] font-bold text-white hover:bg-white/30"
            >
              <RefreshCw className="size-3" />
              Réessayer
            </button>
          )}
        </div>

        <div className="mt-3 grid grid-cols-3 gap-2">
          {[
            { icon: <PackageCheck className="size-3.5" />, label: "Livrées", value: String(deliveredCount) },
            { icon: <Wallet className="size-3.5" />, label: "Ma part", value: formatFcfa(gainsToday) },
            { icon: <CheckCircle2 className="size-3.5" />, label: "À encaisser", value: formatFcfa(cashActive) },
          ].map((tile) => (
            <div
              key={tile.label}
              title={
                tile.label === "Livrées"
                  ? "Livraisons terminées aujourd’hui"
                  : tile.label === "Ma part"
                    ? "Ta part des frais de livraison des courses terminées aujourd’hui"
                    : "Espèces à encaisser sur tes courses actives"
              }
              className={[
                "rounded-xl px-2.5 py-2",
                availabilityOnline ? "bg-white/15" : "bg-muted/50",
              ].join(" ")}
            >
              <span className={`flex items-center gap-1 text-[10px] font-medium ${availabilityOnline ? "text-white/80" : "text-muted-foreground"}`}>
                {tile.icon}
                <span className="truncate">{tile.label}</span>
              </span>
              <p className="mt-1 text-sm font-bold tabular-nums leading-tight">{tile.value}</p>
            </div>
          ))}
        </div>
      </section>

      {enRoute.length > 0 && (
        <section>
          <div className="mb-2 flex items-center gap-2">
            <Bike className="size-4 text-violet-500" />
            <span className="text-xs font-semibold uppercase tracking-wide text-violet-600 dark:text-violet-400">
              En cours de livraison
            </span>
            <span className="rounded-full bg-violet-100 px-2 py-0.5 text-[10px] font-bold text-violet-700 dark:bg-violet-950/40 dark:text-violet-300">
              {enRoute.length}
            </span>
            {enRoute.some((o) => minutesSince(o.dispatched_at ?? o.created_at) >= 30) && (
              <span className="ml-auto flex items-center gap-1 text-[10px] font-semibold text-red-600 dark:text-red-400">
                <AlertCircle className="size-3" />
                Retard détecté
              </span>
            )}
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            {enRoute.map((o) => (
              <OrderCard key={o.id} o={o} />
            ))}
          </div>
        </section>
      )}

      <section>
        <div className="mb-2 flex items-center gap-2">
          <Utensils className="size-4 text-emerald-500" />
          <span className="text-xs font-semibold uppercase tracking-wide text-emerald-600 dark:text-emerald-400">
            Courses à récupérer
          </span>
          <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300">
            {toPick.length}
          </span>
        </div>
        {toPick.length > 0 ? (
          <div className="grid gap-3 md:grid-cols-2">
            {toPick.map((o) => (
              <OrderCard key={o.id} o={o} />
            ))}
          </div>
        ) : enRoute.length === 0 ? (
          <div className="flex flex-col items-center gap-2 rounded-2xl border border-dashed bg-card p-8 text-center">
            <span className="flex size-12 items-center justify-center rounded-full bg-emerald-500/10 text-emerald-600">
              <Bike className="size-6" />
            </span>
            <p className="text-sm font-semibold">Aucune course pour le moment</p>
            <p className="max-w-xs text-xs text-muted-foreground">
              {availabilityOnline
                ? "Reste en ligne : une alerte sonne dès qu’une commande est prête à livrer."
                : "Passe en ligne pour recevoir des courses."}
            </p>
          </div>
        ) : (
          <p className="rounded-2xl border border-dashed p-4 text-xs text-muted-foreground">
            Aucune nouvelle course prête au restaurant.
          </p>
        )}
      </section>

      <section>
        <button
          type="button"
          className="mb-2 flex w-full items-center gap-2 rounded-xl px-0.5 py-1 text-left"
          onClick={() => setShowDelivered((value) => !value)}
          aria-expanded={showDelivered}
        >
          <CheckCircle2 className="size-4 text-sky-500" />
          <span className="text-xs font-semibold uppercase tracking-wide text-sky-600 dark:text-sky-400">
            Livrées aujourd’hui
          </span>
          <span className="rounded-full bg-sky-100 px-2 py-0.5 text-[10px] font-bold text-sky-700 dark:bg-sky-950/40 dark:text-sky-300">
            {deliveredCount}
          </span>
          <span className="ml-auto mr-1 text-[11px] font-semibold text-sky-700 dark:text-sky-300">
            {formatFcfa(gainsToday)}
          </span>
          <ChevronDown className={`size-4 text-muted-foreground transition-transform ${showDelivered ? "rotate-180" : ""}`} />
        </button>

        {showDelivered &&
          (myDelivered.length > 0 ? (
            <div className="space-y-2">
              {myDelivered.map((o) => (
                <div key={o.id} className="rounded-2xl border border-border/60 bg-card p-3">
                  <div className="flex items-center gap-3">
                    {o.delivery_proof_photo ? (
                      <button
                        type="button"
                        onClick={() => setProofPreview(o.delivery_proof_photo ?? null)}
                        className="size-12 shrink-0 overflow-hidden rounded-xl border"
                        aria-label="Voir la photo de preuve"
                      >
                        <img src={o.delivery_proof_photo} alt="" className="size-full object-cover" />
                      </button>
                    ) : (
                      <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-emerald-500/10 text-emerald-600">
                        <CheckCircle2 className="size-5" />
                      </span>
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs font-bold">{o.order_number}</span>
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                            o.payment_status === "paid"
                              ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                              : "bg-amber-500/10 text-amber-700 dark:text-amber-300"
                          }`}
                        >
                          {o.payment_status === "paid" ? "Payé" : "À encaisser"}
                        </span>
                      </div>
                      <p className="truncate text-[11px] text-muted-foreground">
                        {o.customer_name ?? "Client"}
                        {o.delivered_at ? ` · livrée à ${formatTime(new Date(o.delivered_at).getTime())}` : ""}
                      </p>
                      {o.delivery_address && (
                        <p className="flex items-center gap-1 truncate text-[11px] text-muted-foreground">
                          <MapPin className="size-3 shrink-0" />
                          {o.delivery_address}
                        </p>
                      )}
                    </div>
                    <span className="shrink-0 text-sm font-bold text-primary">{formatFcfa(Number(o.total_fcfa))}</span>
                  </div>
                  {o.items?.length > 0 && (
                    <p className="mt-1.5 truncate text-[11px] text-muted-foreground">
                      {o.items.map((it) => `${it.quantity}× ${it.item_name}`).join(", ")}
                    </p>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <p className="rounded-2xl border border-dashed p-4 text-xs text-muted-foreground">
              Aucune livraison terminée aujourd’hui.
            </p>
          ))}
      </section>
    </div>
  );

  /* ── Dialogues ─────────────────────────────────────────────────────── */

  const deliverDialog = (
    <Dialog
      open={deliverTarget != null}
      onOpenChange={(open) => {
        if (!open && pendingId == null) {
          setDeliverTarget(null);
          setDeliverError(null);
        }
      }}
    >
      <DialogContent className="max-h-[92dvh] overflow-y-auto rounded-2xl sm:max-w-sm">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <span className="flex size-8 items-center justify-center rounded-full bg-emerald-500/10 text-emerald-600">
              <PackageCheck className="size-4" />
            </span>
            Confirmer la livraison
          </DialogTitle>
          <DialogDescription>
            {deliverTarget
              ? `${deliverTarget.order_number} · ${deliverTarget.customer_name ?? "Client"}`
              : ""}
          </DialogDescription>
        </DialogHeader>

        {deliverTarget && (
          <div className="space-y-4">
            {deliverTarget.delivery_address && (
              <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
                <MapPin className="mt-0.5 size-3.5 shrink-0" />
                <span>{deliverTarget.delivery_address}</span>
              </p>
            )}

            <div className="flex items-center justify-between rounded-xl bg-muted/50 px-3 py-2">
              <span className="text-xs text-muted-foreground">Montant de la commande</span>
              <span className="text-sm font-bold">{formatFcfa(deliverTarget.total_fcfa)}</span>
            </div>

            {deliverTarget.payment_method === "cash" && deliverTarget.payment_status !== "paid" && (
              <p className="flex items-center gap-2 rounded-xl bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-800 dark:bg-amber-950/30 dark:text-amber-300">
                <Wallet className="size-4 shrink-0" />
                Encaisse {formatFcfa(deliverTarget.total_fcfa)} en espèces.
              </p>
            )}

            <div className="space-y-2">
              <label htmlFor="delivery-code-input" className="text-xs font-semibold">
                Code de remise (4 chiffres)
              </label>
              <div
                className="relative"
                onClick={() => codeInputRef.current?.focus()}
              >
                <div className="flex justify-center gap-2.5" aria-hidden="true">
                  {[0, 1, 2, 3].map((index) => (
                    <span
                      key={index}
                      className={[
                        "flex size-14 items-center justify-center rounded-xl border-2 text-2xl font-black transition-colors",
                        deliverError
                          ? "border-destructive bg-destructive/5 text-destructive"
                          : deliverCode[index]
                            ? "border-primary bg-primary/5 text-primary"
                            : "border-border bg-muted/30 text-muted-foreground",
                        !deliverError && deliverCode.length === index ? "border-primary/70 ring-2 ring-primary/20" : "",
                      ].join(" ")}
                    >
                      {deliverCode[index] ?? ""}
                    </span>
                  ))}
                </div>
                <Input
                  ref={codeInputRef}
                  id="delivery-code-input"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={4}
                  value={deliverCode}
                  onChange={(event) => {
                    setDeliverCode(event.target.value.replace(/\D/g, "").slice(0, 4));
                    if (deliverError) setDeliverError(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && deliverCode.length === 4) void confirmDeliver();
                  }}
                  aria-label="Code de remise à 4 chiffres"
                  className="absolute inset-0 h-full w-full cursor-text opacity-0"
                />
              </div>
              <p className="text-center text-[11px] text-muted-foreground">
                Le client lit ce code sur sa page de suivi.
              </p>
            </div>

            <div className="space-y-2">
              <span className="text-xs font-semibold">Photo de preuve (facultatif)</span>
              {deliverPhoto ? (
                <div className="relative overflow-hidden rounded-xl border">
                  <img src={deliverPhoto} alt="Preuve de livraison" className="max-h-44 w-full object-cover" />
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="absolute right-2 top-2 h-7"
                    onClick={() => setDeliverPhoto(null)}
                  >
                    Retirer
                  </Button>
                </div>
              ) : (
                <label className="flex cursor-pointer items-center justify-center gap-2 rounded-xl border border-dashed p-3.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/50">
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
              <p role="alert" className="rounded-xl bg-destructive/10 px-3 py-2.5 text-xs font-semibold text-destructive">
                {deliverError}
              </p>
            )}

            <div className="flex gap-2">
              <Button
                type="button"
                variant="outline"
                className="h-11 flex-1"
                disabled={pendingId != null}
                onClick={() => {
                  setDeliverTarget(null);
                  setDeliverError(null);
                }}
              >
                Annuler
              </Button>
              <Button
                type="button"
                className="h-11 flex-1 bg-emerald-600 text-white hover:bg-emerald-700"
                disabled={pendingId != null || deliverPhotoBusy}
                onClick={() => void confirmDeliver()}
              >
                {pendingId != null ? <Loader2 className="mr-2 size-4 animate-spin" /> : <CheckCircle2 className="mr-2 size-4" />}
                Livrée
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );

  const failDialog = (
    <Dialog
      open={failTarget != null}
      onOpenChange={(open) => {
        if (!open) {
          setFailTarget(null);
          setFailReason("");
        }
      }}
    >
      <DialogContent className="rounded-2xl sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>Signaler un échec</DialogTitle>
          <DialogDescription>
            {failTarget ? `${failTarget.order_number} · ${failTarget.customer_name ?? "Client"}` : ""}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="flex flex-wrap gap-2">
            {["Client absent", "Client ne répond pas", "Adresse introuvable"].map((reason) => (
              <button
                key={reason}
                type="button"
                onClick={() => setFailReason(reason)}
                className={[
                  "rounded-full border px-3 py-1.5 text-[11px] font-semibold transition-colors",
                  failReason === reason
                    ? "border-destructive/40 bg-destructive/10 text-destructive"
                    : "border-border text-muted-foreground hover:text-foreground",
                ].join(" ")}
              >
                {reason}
              </button>
            ))}
          </div>
          <Input
            value={failReason}
            onChange={(event) => setFailReason(event.target.value)}
            placeholder="Motif (optionnel)"
            className="h-10 text-xs"
          />
          <div className="flex gap-2">
            <Button
              type="button"
              variant="outline"
              className="h-11 flex-1"
              disabled={pendingId != null}
              onClick={() => {
                setFailTarget(null);
                setFailReason("");
              }}
            >
              Annuler
            </Button>
            <Button
              type="button"
              variant="destructive"
              className="h-11 flex-1"
              disabled={pendingId != null}
              onClick={() => {
                if (failTarget) void confirmFail(failTarget);
              }}
            >
              {pendingId != null && <Loader2 className="mr-2 size-4 animate-spin" />}
              Confirmer
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );

  const proofDialog = (
    <Dialog open={proofPreview != null} onOpenChange={(open) => { if (!open) setProofPreview(null); }}>
      <DialogContent className="max-w-sm rounded-2xl p-2">
        <DialogHeader className="sr-only">
          <DialogTitle>Preuve de livraison</DialogTitle>
          <DialogDescription>Photo prise à la livraison</DialogDescription>
        </DialogHeader>
        {proofPreview && <img src={proofPreview} alt="Preuve de livraison" className="w-full rounded-xl object-contain" />}
      </DialogContent>
    </Dialog>
  );

  /* ── Rendu : carte plein écran + liste des courses ─────────────────── */

  const mapCenter: [number, number] | undefined = liveRoute?.restaurant
    ? [liveRoute.restaurant.lat, liveRoute.restaurant.lng]
    : undefined;

  const tabs = [
    { key: "courses", label: "Courses", icon: <Bike className="size-5" /> },
    { key: "finances", label: "Revenus", icon: <BarChart3 className="size-5" /> },
    { key: "profile", label: "Profil", icon: <User className="size-5" /> },
  ] as const;

  return (
    <RoleShell context={context} title="Livraison" icon={<Bike className="size-3.5" />}>
      <div className="mx-auto max-w-5xl pb-24">

        {tab === "courses" && (
          <>
            <div className="relative h-[calc(100dvh-3.5rem-5rem)] min-h-[320px] w-full overflow-hidden rounded-2xl border bg-muted shadow-sm">
              <DeliveryTrackingMap route={liveRoute} center={mapCenter} height="100%" />

              <div className="pointer-events-none absolute inset-x-3 top-3 flex items-start justify-between gap-2">
                <div className="pointer-events-auto flex items-center gap-2 rounded-full border bg-card/95 px-3 py-1.5 text-[11px] font-semibold shadow-sm backdrop-blur">
                  <span
                    className={`size-2 rounded-full ${
                      !availabilityOnline
                        ? "bg-muted-foreground/50"
                        : gps === "active"
                          ? "bg-emerald-500"
                          : "bg-amber-500"
                    }`}
                  />
                  {availabilityOnline ? (gps === "active" ? "En ligne · GPS actif" : "En ligne · GPS en attente") : "Hors ligne"}
                </div>
                <a
                  href="#courses"
                  className="pointer-events-auto rounded-full border bg-card/95 px-3 py-1.5 text-[11px] font-semibold shadow-sm backdrop-blur"
                >
                  Mes courses ↓
                </a>
              </div>

              <div className="pointer-events-none absolute inset-x-3 bottom-3">
                {liveRoute?.order ? (
                  <div className="pointer-events-auto flex items-center gap-3 rounded-2xl border bg-card/95 p-3 shadow-lg backdrop-blur">
                    <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
                      <Bike className="size-5" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs font-bold">
                        {liveRoute.order.orderNumber} ·{" "}
                        {liveRoute.order.status === "out_for_delivery" ? "Vers le client" : "Vers le restaurant"}
                      </p>
                      <p className="truncate text-[11px] text-muted-foreground">
                        {liveRoute.order.status === "out_for_delivery"
                          ? liveRoute.order.deliveryAddress ?? liveRoute.order.customerName ?? "Adresse du client"
                          : liveRoute.restaurant?.name ?? "Restaurant"}
                      </p>
                    </div>
                    {liveRoute.nextRoute && (
                      <span className="hidden shrink-0 rounded-full bg-primary/10 px-2.5 py-1 text-[11px] font-bold text-primary sm:inline">
                        {(liveRoute.nextRoute.distanceM / 1000).toFixed(1)} km ·{" "}
                        {Math.max(1, Math.round(liveRoute.nextRoute.durationS / 60))} min
                      </span>
                    )}
                    <a
                      href="#courses"
                      className="flex size-10 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground"
                      aria-label="Voir ma course"
                    >
                      <ArrowRight className="size-4" />
                    </a>
                  </div>
                ) : (
                  <div className="pointer-events-auto flex items-center gap-2 rounded-2xl border bg-card/95 px-3 py-2.5 text-xs shadow-lg backdrop-blur">
                    <span className="relative flex size-2">
                      {availabilityOnline && (
                        <span className="absolute inline-flex size-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                      )}
                      <span
                        className={`relative inline-flex size-2 rounded-full ${
                          availabilityOnline ? "bg-emerald-500" : "bg-muted-foreground/50"
                        }`}
                      />
                    </span>
                    <span className="font-medium">
                      {availabilityOnline ? "En ligne — en attente d’une course" : "Hors ligne — passe en ligne pour recevoir des courses"}
                    </span>
                  </div>
                )}
              </div>
            </div>

            <div id="courses" className="space-y-5 pb-10 pt-5">
              <DriverSessionBanner
                restaurantId={restaurantId}
                sessionData={sessionState.data}
                refresh={sessionState.refresh}
                onOpenFinance={() => setTab("finances")}
              />
              {content}
            </div>
          </>
        )}

        {tab === "finances" && (
          <div className="pb-24">
            <DriverFinanceView
              restaurantId={restaurantId}
              context={context}
              sessionData={sessionState.data}
              restaurantName={effectiveRestaurantName}
            />
          </div>
        )}

        {tab === "profile" && (
          <div className="pb-24">
            <DriverProfileView context={context} />
          </div>
        )}
      </div>

      {/* Menu mobile en bas : Courses / Revenus / Profil */}
      <nav
        aria-label="Menu livreur"
        className="fixed bottom-0 inset-x-0 z-30 border-t border-border/70 bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/80 pb-[env(safe-area-inset-bottom)]"
      >
        <div className="mx-auto flex max-w-md items-center justify-around px-2 py-1.5">
          {tabs.map((item) => (
            <button
              key={item.key}
              type="button"
              aria-current={tab === item.key ? "page" : undefined}
              onClick={() => setTab(item.key)}
              className={`flex flex-1 flex-col items-center gap-0.5 rounded-xl px-2 py-1.5 text-[10px] font-bold transition-colors ${
                tab === item.key ? "text-emerald-600" : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {item.icon}
              <span>{item.label}</span>
            </button>
          ))}
        </div>
      </nav>

      {deliverDialog}
      {failDialog}
      {proofDialog}
    </RoleShell>
  );
}
