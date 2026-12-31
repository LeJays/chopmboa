/**
 * Suivi client en direct d'une commande marketplace : carte plein écran,
 * position du livreur, itinéraire, compte à rebours, ligne de vie,
 * fiche livreur, alertes et partage WhatsApp.
 * La clé de suivi est l'identifiant de la commande (URL /suivi/:orderId).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router";
import {
  ArrowLeft,
  Bell,
  BellRing,
  Check,
  ChefHat,
  CircleCheck,
  Clock,
  Copy,
  Loader2,
  MapPin,
  PackageCheck,
  Phone,
  Share2,
  Truck,
  Utensils,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { CustomerTrackingMap } from "@/components/CustomerTrackingMap";
import { apiClient, type OrderTracking, type TrackingRoute } from "@/lib/api-client";
import { formatFcfa } from "@/lib/chopmboa";
import { isPushAvailable, subscribeOrderPush } from "@/lib/push-notifications";
import { toast } from "sonner";

const STATUS_LABEL: Record<string, string> = {
  pending: "Commande reçue",
  confirmed: "Commande confirmée",
  in_kitchen: "En préparation",
  ready: "Commande prête",
  out_for_delivery: "En route vers toi",
  delivered: "Commande livrée",
  served: "Commande retirée",
  cancelled: "Commande annulée",
};

const STATUS_RANK: Record<string, number> = {
  pending: 0,
  confirmed: 1,
  in_kitchen: 1,
  ready: 2,
  out_for_delivery: 3,
  delivered: 4,
  served: 4,
  cancelled: -1,
};

function formatTime(iso: string | null | undefined) {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
}

function formatAgo(iso: string | null) {
  if (!iso) return null;
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (seconds < 10) return "à l'instant";
  if (seconds < 60) return `il y a ${seconds} s`;
  return `il y a ${Math.min(59, Math.floor(seconds / 60))} min`;
}

function initials(name: string) {
  return name
    .split(" ")
    .filter(Boolean)
    .map((part) => part[0])
    .join("")
    .toUpperCase()
    .slice(0, 2);
}

export default function OrderTrackingPage() {
  const { orderId } = useParams<{ orderId: string }>();
  const navigate = useNavigate();
  const [data, setData] = useState<OrderTracking | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notifyEnabled, setNotifyEnabled] = useState(false);
  const [lastUpdate, setLastUpdate] = useState<Date | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [etaTargetAt, setEtaTargetAt] = useState<number | null>(null);
  const [fallbackDestination, setFallbackDestination] = useState<{ lat: number; lng: number; label: string } | null>(null);
  const [fallbackRoute, setFallbackRoute] = useState<TrackingRoute | null>(null);
  const statusRef = useRef<string | null>(null);
  const hasDataRef = useRef(false);
  const notifyRef = useRef(false);
  notifyRef.current = notifyEnabled;

  const refresh = useCallback(async () => {
    if (!orderId) return;
    try {
      const next = await apiClient.marketplaceOrderTracking(orderId);
      hasDataRef.current = true;
      setData(next);
      setError(null);
      setLastUpdate(new Date());
      // Alerte locale quand l'état change (si le client a activé les alertes).
      if (
        notifyRef.current &&
        statusRef.current &&
        statusRef.current !== next.order.status &&
        typeof Notification !== "undefined" &&
        Notification.permission === "granted"
      ) {
        try {
          new Notification(`ChopMboa · ${next.order.orderNumber}`, {
            body: STATUS_LABEL[next.order.status] ?? next.order.status,
            tag: `tracking-${next.order.id}`,
          });
        } catch { /* notification refusée par le navigateur */ }
      }
      statusRef.current = next.order.status;
    } catch (caught) {
      if (!hasDataRef.current) {
        setError(caught instanceof Error ? caught.message : "Suivi indisponible pour le moment.");
      }
    } finally {
      setLoading(false);
    }
  }, [orderId]);

  // Polling : 5 s quand l'écran est visible, pause quand l'onglet est caché (économie de batterie).
  useEffect(() => {
    if (!orderId) return;
    let stopped = false;
    let timer: number | null = null;
    const done = () => {
      const status = statusRef.current;
      return status === "delivered" || status === "served" || status === "cancelled";
    };
    const loop = async () => {
      if (stopped) return;
      if (document.visibilityState === "visible") await refresh();
      if (!stopped) timer = window.setTimeout(loop, done() ? 20_000 : 5_000);
    };
    void loop();
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      if (timer != null) window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [orderId, refresh]);

  // Horloge pour le compte à rebours.
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    if (typeof Notification !== "undefined" && Notification.permission === "granted") {
      setNotifyEnabled(true);
    }
  }, []);

  // Repli sans clé ORS : géocodage de l'adresse de livraison avec Nominatim.
  useEffect(() => {
    const address = data?.order.deliveryAddress?.trim();
    if (!data || data.order.orderType !== "delivery" || data.destination || fallbackDestination || !address) return;
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetch(
          `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(address)}&format=json&limit=1`,
          { headers: { "Accept-Language": "fr" } },
        );
        if (!response.ok) return;
        const results = (await response.json()) as Array<{ lat: string; lon: string; display_name: string }>;
        if (cancelled || !results.length) return;
        setFallbackDestination({
          lat: Number(results[0].lat),
          lng: Number(results[0].lon),
          label: results[0].display_name,
        });
      } catch { /* pas de destination : la carte montre le livreur et le restaurant */ }
    })();
    return () => { cancelled = true; };
  }, [data, fallbackDestination]);

  const destination = data?.destination ?? fallbackDestination;
  const driverLat = data?.driver?.lat ?? null;
  const driverLng = data?.driver?.lng ?? null;
  const targetLat = data?.order.status === "out_for_delivery"
    ? destination?.lat ?? null
    : data?.restaurant.lat ?? null;
  const targetLng = data?.order.status === "out_for_delivery"
    ? destination?.lng ?? null
    : data?.restaurant.lng ?? null;

  // Repli sans clé ORS : itinéraire OSRM public entre le livreur et sa prochaine étape.
  useEffect(() => {
    if (!data || data.nextRoute || driverLat == null || driverLng == null || targetLat == null || targetLng == null) {
      if (data?.nextRoute) setFallbackRoute(null);
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(
          `https://router.project-osrm.org/route/v1/driving/${driverLng},${driverLat};${targetLng},${targetLat}?overview=full&geometries=geojson`,
          { signal: controller.signal },
        );
        if (!response.ok) return;
        const result = (await response.json()) as {
          code?: string;
          routes?: Array<{ distance: number; duration: number; geometry: { coordinates: [number, number][] } }>;
        };
        const route = result.routes?.[0];
        if (cancelled || result.code !== "Ok" || !route || route.geometry.coordinates.length < 2) return;
        setFallbackRoute({
          distanceM: Math.round(route.distance),
          durationS: Math.round(route.duration),
          points: route.geometry.coordinates.map(([lng, lat]) => [lat, lng] as [number, number]),
        });
      } catch { /* itinéraire indisponible */ }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [data, driverLat, driverLng, targetLat, targetLng]);

  const activeRoute = data?.nextRoute ?? fallbackRoute;

  useEffect(() => {
    if (activeRoute && data?.order.status === "out_for_delivery" && activeRoute.durationS > 0) {
      setEtaTargetAt(Date.now() + activeRoute.durationS * 1_000);
    } else {
      setEtaTargetAt(null);
    }
  }, [activeRoute, data?.order.status]);

  const mapData = useMemo<OrderTracking | null>(() => {
    if (!data) return null;
    return {
      ...data,
      destination,
      nextRoute: activeRoute,
    };
  }, [data, destination, activeRoute]);

  const enableNotifications = async () => {
    // 1. Push serveur : alertes même page fermée (HTTPS et clé VAPID requis).
    if (orderId && isPushAvailable()) {
      const pushOk = await subscribeOrderPush(orderId);
      if (pushOk) {
        setNotifyEnabled(true);
        toast.success("Alertes push activées : tu seras prévenu à chaque étape.");
        return;
      }
    }
    // 2. Repli : notification locale du navigateur tant que la page est ouverte.
    if (typeof Notification === "undefined") {
      toast.error("Cet appareil ne propose pas les notifications.");
      return;
    }
    if (Notification.permission === "granted") {
      setNotifyEnabled(true);
      toast.success("Alertes déjà activées.");
      return;
    }
    try {
      const permission = await Notification.requestPermission();
      if (permission === "granted") {
        setNotifyEnabled(true);
        toast.success("Alertes activées : tu seras prévenu à chaque étape.");
      } else {
        toast.error("Autorise les notifications dans le navigateur pour les alertes.");
      }
    } catch {
      toast.error("Impossible d'activer les alertes sur cet appareil.");
    }
  };

  const shareUrl = data && typeof window !== "undefined"
    ? `${window.location.origin}/suivi/${data.order.id}`
    : "";

  const shareWhatsApp = () => {
    if (!data) return;
    const text = `Suis ma commande ${data.order.orderNumber} chez ${data.restaurant.name} en direct sur ChopMboa : ${shareUrl}`;
    window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, "_blank", "noopener,noreferrer");
  };

  const copyLink = async () => {
    if (!shareUrl) return;
    try {
      await navigator.clipboard.writeText(shareUrl);
      toast.success("Lien de suivi copié.");
    } catch {
      toast.error("Copie impossible. Copie le lien depuis la barre d'adresse.");
    }
  };

  const status = data?.order.status ?? "pending";
  const rank = STATUS_RANK[status] ?? 0;
  const isDelivery = data?.order.orderType === "delivery";
  const finished = status === "delivered" || status === "served";
  const cancelled = status === "cancelled";

  const steps = data
    ? [
        { label: "Reçue", at: formatTime(data.order.createdAt), threshold: 0 },
        { label: "En cuisine", at: null, threshold: 1 },
        {
          label: isDelivery ? (rank >= 3 ? "En route" : "Prête") : "Prête",
          at: formatTime(data.order.dispatchedAt ?? data.order.pickupStartedAt),
          threshold: 2,
        },
        {
          label: isDelivery ? "Livrée" : "Retirée",
          at: formatTime(data.order.deliveredAt),
          threshold: 4,
        },
      ]
    : [];

  const maxDone = data ? steps.reduce((acc, step, index) => (rank >= step.threshold ? index : acc), 0) : -1;

  const etaMinutes = etaTargetAt ? Math.max(0, Math.ceil((etaTargetAt - now) / 60_000)) : null;
  const remainingKm = activeRoute ? activeRoute.distanceM / 1000 : null;

  let headline = data ? STATUS_LABEL[status] ?? "Suivi de commande" : "Suivi de commande";
  let subline = "";
  if (data) {
    if (cancelled) {
      subline = "Cette commande a été annulée. Contacte le restaurant pour plus d'informations.";
    } else if (finished) {
      subline = isDelivery ? "Bon appétit ! Ta commande est bien arrivée." : "Ta commande a bien été retirée. Bon appétit !";
    } else if (status === "out_for_delivery") {
      if (etaMinutes != null) {
        headline = etaMinutes > 0 ? `Arrivée dans ${etaMinutes} min` : "Le livreur arrive";
        subline = remainingKm != null && remainingKm > 0.05
          ? `Encore ${remainingKm.toFixed(1)} km jusqu'à toi.`
          : "Le livreur est tout proche de toi.";
      } else {
        subline = "Le livreur est en route vers toi. La position se met à jour toutes les 5 secondes.";
      }
    } else if (status === "ready") {
      subline = isDelivery
        ? "La commande est prête. Le livreur la récupère au restaurant."
        : "Ta commande est prête. Présente-toi au restaurant pour la retirer.";
    } else if (status === "in_kitchen") {
      subline = "Le restaurant prépare ta commande.";
    } else if (status === "confirmed") {
      subline = "Le restaurant a confirmé ta commande.";
    } else {
      subline = "Le restaurant va confirmer ta commande.";
    }
  }

  const driverVisible = data?.driver != null && (isDelivery && (status === "out_for_delivery" || (status === "ready" && data.driver !== null)));

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-[#faf9f6] text-foreground">
      <header className="z-20 flex h-14 shrink-0 items-center gap-2 border-b border-border/60 bg-background/95 px-3 backdrop-blur sm:px-5">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label="Retour à l'accueil"
          onClick={() => navigate("/")}
        >
          <ArrowLeft className="size-5" />
        </Button>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-bold">
            Suivi {data ? data.order.orderNumber : "de commande"}
          </p>
          <p className="truncate text-[11px] text-muted-foreground">
            {data ? data.restaurant.name : "ChopMboa Live"}
          </p>
        </div>
        {data && !finished && !cancelled && (
          <span className="flex items-center gap-1.5 rounded-full bg-emerald-500/10 px-2.5 py-1 text-[11px] font-semibold text-emerald-700">
            <span className="relative flex size-2">
              <span className="absolute inline-flex size-full animate-ping rounded-full bg-emerald-500/70" />
              <span className="relative inline-flex size-2 rounded-full bg-emerald-600" />
            </span>
            En direct
          </span>
        )}
      </header>

      {loading && !data ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <Loader2 className="size-7 animate-spin text-primary" />
          <p className="text-sm text-muted-foreground">Connexion au suivi en direct…</p>
        </div>
      ) : !data ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <PackageCheck className="size-9 text-muted-foreground" />
          <p className="font-semibold">Suivi indisponible</p>
          <p className="max-w-sm text-sm text-muted-foreground">
            {error ?? "Cette commande est introuvable ou le lien de suivi n'est pas valide."}
          </p>
          <div className="flex gap-2">
            <Button type="button" variant="outline" onClick={() => void refresh()}>Réessayer</Button>
            <Button type="button" onClick={() => navigate("/")}>Retour à l'accueil</Button>
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
          <div className="relative min-h-0 flex-1">
            {mapData && <CustomerTrackingMap tracking={mapData} />}
            <div className="pointer-events-none absolute left-3 top-3 z-10 flex items-center gap-2 rounded-full border bg-background/95 px-3 py-1.5 text-[11px] shadow-md backdrop-blur">
              <span className="size-2.5 rounded-full bg-orange-500" /> Restaurant
              <span className="mx-0.5 h-3 border-l" />
              <span className="size-2.5 rounded-full bg-red-600" /> Toi
              {data.driver?.lat != null && (
                <>
                  <span className="mx-0.5 h-3 border-l" />
                  <span className="size-2.5 rounded-full bg-orange-500 ring-2 ring-orange-500/30" /> Livreur
                </>
              )}
            </div>
          </div>

          <section className="max-h-[56%] shrink-0 overflow-y-auto rounded-t-2xl border-t bg-background px-4 pb-[calc(1rem+env(safe-area-inset-bottom))] pt-4 shadow-[0_-8px_24px_rgba(0,0,0,.08)] lg:max-h-none lg:w-[420px] lg:rounded-none lg:border-l lg:border-t-0 lg:pb-6 lg:shadow-none">
            <div className="flex items-start gap-3">
              <span className={`flex size-11 shrink-0 items-center justify-center rounded-2xl ${cancelled ? "bg-destructive/10 text-destructive" : finished ? "bg-emerald-500/10 text-emerald-600" : "bg-primary/10 text-primary"}`}>
                {cancelled ? <Clock className="size-5" /> : finished ? <CircleCheck className="size-6" /> : status === "out_for_delivery" ? <Truck className="size-5" /> : <ChefHat className="size-5" />}
              </span>
              <div className="min-w-0 flex-1">
                <h1 className="text-lg font-bold leading-tight tracking-tight">{headline}</h1>
                <p className="mt-0.5 text-sm text-muted-foreground">{subline}</p>
                {lastUpdate && !finished && !cancelled && (
                  <p className="mt-1 text-[11px] text-muted-foreground/80">
                    Dernière position {formatAgo(lastUpdate.toISOString())} · mise à jour automatique
                  </p>
                )}
              </div>
            </div>

            {!cancelled && steps.length > 0 && (
              <ol className="mt-4 grid grid-cols-4 gap-1.5" aria-label="Étapes de la commande">
                {steps.map((step, index) => {
                  const done = rank >= step.threshold;
                  const current = index === maxDone && !finished;
                  return (
                    <li key={step.label} className="flex flex-col gap-1">
                      <span className={`h-1.5 rounded-full ${done ? "bg-emerald-500" : "bg-muted"}`} />
                      <span className="flex items-center gap-1">
                        <span className={`flex size-4 items-center justify-center rounded-full text-[9px] font-bold ${done ? "bg-emerald-500 text-white" : "bg-muted text-muted-foreground"} ${current ? "ring-4 ring-emerald-500/15" : ""}`}>
                          {done ? <Check className="size-2.5" /> : index + 1}
                        </span>
                        <span className={`truncate text-[11px] font-semibold ${done ? "text-foreground" : "text-muted-foreground"}`}>
                          {step.label}
                        </span>
                      </span>
                      <span className="pl-5 text-[10px] text-muted-foreground">{step.at ?? "—"}</span>
                    </li>
                  );
                })}
              </ol>
            )}

            {isDelivery && data.deliveryCode && (status === "out_for_delivery" || (status === "ready" && data.order.pickupStartedAt)) && (
              <div className="mt-4 rounded-2xl border border-primary/30 bg-primary/5 p-3 text-center">
                <p className="text-xs font-semibold uppercase tracking-wide text-primary">Code de remise</p>
                <p className="mt-1 text-3xl font-black tracking-[0.35em] text-foreground">{data.deliveryCode}</p>
                <p className="mt-1 text-[11px] text-muted-foreground">
                  Donne ce code à 4 chiffres au livreur à la réception. Ne le partage pas avant.
                </p>
              </div>
            )}

            {driverVisible && data.driver && (
              <div className="mt-4 flex items-center gap-3 rounded-2xl border bg-card p-3">
                {data.driver.avatarUrl ? (
                  <img src={data.driver.avatarUrl} alt="" className="size-11 shrink-0 rounded-full object-cover" />
                ) : (
                  <span className="flex size-11 shrink-0 items-center justify-center rounded-full bg-primary/10 text-sm font-bold text-primary">
                    {initials(data.driver.fullName)}
                  </span>
                )}
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold">{data.driver.fullName}</p>
                  <p className="text-xs text-muted-foreground">
                    Livreur{data.driver.updatedAt ? ` · position ${formatAgo(data.driver.updatedAt) ?? ""}` : ""}
                  </p>
                </div>
                {data.driver.phone && (
                  <Button asChild size="sm" className="shrink-0 rounded-full">
                    <a href={`tel:${data.driver.phone}`} aria-label={`Appeler ${data.driver.fullName}`}>
                      <Phone className="mr-1.5 size-3.5" /> Appeler
                    </a>
                  </Button>
                )}
              </div>
            )}

            <div className="mt-4 grid gap-2 rounded-2xl border bg-card p-3 text-sm">
              <div className="flex items-start gap-2">
                <Utensils className="mt-0.5 size-4 shrink-0 text-primary" />
                <div className="min-w-0 flex-1">
                  <p className="font-semibold">{data.restaurant.name}</p>
                  {data.restaurant.phone && (
                    <a href={`tel:${data.restaurant.phone}`} className="text-xs font-medium text-primary">
                      Appeler le restaurant · {data.restaurant.phone}
                    </a>
                  )}
                </div>
              </div>
              {isDelivery && data.order.deliveryAddress && (
                <div className="flex items-start gap-2 text-xs text-muted-foreground">
                  <MapPin className="mt-0.5 size-4 shrink-0" />
                  <span>{data.order.deliveryAddress}</span>
                </div>
              )}
              <div className="flex items-center justify-between border-t pt-2 text-sm">
                <span className="text-muted-foreground">Total</span>
                <strong>{formatFcfa(data.order.totalFcfa)}</strong>
              </div>
            </div>

            {isDelivery && finished && data.proof && (
              <div className="mt-4 overflow-hidden rounded-2xl border bg-card">
                {data.proof.photo && (
                  <img src={data.proof.photo} alt="Preuve de livraison" className="max-h-56 w-full object-cover" />
                )}
                <div className="p-3 text-xs text-muted-foreground">
                  <p className="flex items-center gap-1.5 font-semibold text-foreground">
                    <CircleCheck className="size-4 text-emerald-600" /> Preuve de livraison
                  </p>
                  <p className="mt-0.5">{data.proof.at ? `Livraison confirmée à ${formatTime(data.proof.at)}` : "Livraison confirmée"}.</p>
                </div>
              </div>
            )}

            {!cancelled && (
              <div className="mt-4 grid grid-cols-2 gap-2">
                <Button type="button" variant="outline" className="h-10" onClick={shareWhatsApp}>
                  <Share2 className="mr-2 size-4" /> WhatsApp
                </Button>
                <Button type="button" variant="outline" className="h-10" onClick={() => void copyLink()}>
                  <Copy className="mr-2 size-4" /> Copier le lien
                </Button>
              </div>
            )}

            {!finished && !cancelled && (
              <Button
                type="button"
                variant={notifyEnabled ? "secondary" : "outline"}
                className="mt-2 h-10 w-full"
                onClick={() => void enableNotifications()}
              >
                {notifyEnabled ? <BellRing className="mr-2 size-4" /> : <Bell className="mr-2 size-4" />}
                {notifyEnabled ? "Alertes activées à chaque étape" : "M'alerter à chaque étape"}
              </Button>
            )}

            {(finished || cancelled) && (
              <Button type="button" className="mt-4 h-10 w-full" onClick={() => navigate("/")}>
                {finished ? "Commander encore" : "Voir les restaurants"}
              </Button>
            )}

            <p className="mt-3 text-center text-[11px] text-muted-foreground">
              Partage ce lien pour que tes proches suivent la commande en direct.
            </p>
          </section>
        </div>
      )}
    </div>
  );
}
