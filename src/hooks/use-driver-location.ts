import { useAction } from "@/lib/neon-actions";
import { api } from "@/lib/neon-actions";
import { useCallback, useEffect, useRef, useState } from "react";

/* ====================================================================== */
/* ChopMboa — partage de la position du livreur                            */
/* Tant que l'espace livreur est ouvert, la position est envoyée au        */
/* restaurant (propriétaire + manager) et reste visible sur sa propre     */
/* carte. Les erreurs de l'API sont remontées, plus jamais masquées.      */
/* ====================================================================== */

export type LocationShareStatus = "idle" | "active" | "denied" | "unsupported" | "error";

export interface LocationShare {
  status: LocationShareStatus;
  /** Message lisible à afficher quand le partage ne fonctionne pas. */
  message: string | null;
  /** Date (ms) du dernier envoi accepté par le serveur. */
  lastSentAt: number | null;
  /** Dernière position connue sur cet appareil. */
  coords: { lat: number; lng: number } | null;
  /** Relance le partage (bouton « Réessayer »). */
  retry: () => void;
}

const GEO_OPTIONS: PositionOptions = {
  enableHighAccuracy: true,
  maximumAge: 15_000,
  timeout: 20_000,
};

function errorMessage(error: unknown) {
  if (error instanceof Error && error.message.trim()) return error.message;
  return "Position refusée par le serveur.";
}

export function useDriverLocationShare(restaurantId: string | null, enabled = true): LocationShare {
  const updateLoc = useAction(api.delivery.updateLocation);
  const [status, setStatus] = useState<LocationShareStatus>("idle");
  const [message, setMessage] = useState<string | null>(null);
  const [lastSentAt, setLastSentAt] = useState<number | null>(null);
  const [coords, setCoords] = useState<{ lat: number; lng: number } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const lastSentRef = useRef(0);
  const updateLocRef = useRef(updateLoc);
  updateLocRef.current = updateLoc;

  const retry = useCallback(() => {
    setMessage(null);
    setStatus("idle");
    setAttempt((value) => value + 1);
  }, []);

  useEffect(() => {
    if (!enabled || !restaurantId) {
      setStatus("idle");
      return;
    }
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      setStatus("unsupported");
      setMessage("Ce navigateur ne donne pas accès au GPS.");
      return;
    }

    let cancelled = false;
    let watchId: number | null = null;

    const send = (position: GeolocationPosition) => {
      const lat = position.coords.latitude;
      const lng = position.coords.longitude;
      setCoords({ lat, lng });
      // Un envoi au maximum toutes les 10 s, même si le GPS bouge vite.
      if (Date.now() - lastSentRef.current < 10_000) return;
      lastSentRef.current = Date.now();
      void updateLocRef
        .current({ restaurantId, lat, lng })
        .then(() => {
          if (cancelled) return;
          setStatus("active");
          setMessage(null);
          setLastSentAt(Date.now());
        })
        .catch((error: unknown) => {
          if (cancelled) return;
          setStatus("error");
          setMessage(errorMessage(error));
        });
    };

    const start = () => {
      if (watchId != null) return;
      navigator.geolocation.getCurrentPosition(
        (position) => {
          if (cancelled) return;
          setStatus((current) => (current === "error" ? current : "active"));
          send(position);
        },
        (error) => {
          if (cancelled) return;
          setStatus(error.code === error.PERMISSION_DENIED ? "denied" : "error");
          setMessage(
            error.code === error.PERMISSION_DENIED
              ? "GPS refusé. Autorisez la localisation pour partager votre position."
              : "Position GPS indisponible. Vérifiez le signal et réessayez.",
          );
        },
        GEO_OPTIONS,
      );
      watchId = navigator.geolocation.watchPosition(send, (error) => {
        if (cancelled) return;
        if (error.code === error.PERMISSION_DENIED) {
          setStatus("denied");
          setMessage("GPS refusé. Autorisez la localisation pour partager votre position.");
        }
      }, GEO_OPTIONS);
    };

    start();

    // Retour sur l'onglet : on relance tout de suite, le navigateur peut
    // avoir suspendu le suivi en arrière-plan.
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      if (watchId != null) {
        navigator.geolocation.clearWatch(watchId);
        watchId = null;
      }
      start();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (watchId != null) navigator.geolocation.clearWatch(watchId);
    };
  }, [restaurantId, enabled, attempt]);

  return { status, message, lastSentAt, coords, retry };
}
