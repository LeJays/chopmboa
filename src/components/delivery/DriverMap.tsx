/**
 * DriverMap – carte des livreurs en temps réel.
 * Utilise MapLibre GL + tuiles vectorielles OpenFreeMap (gratuites, sans clé API).
 * Affiche aussi le tracé de la route prévue et le chemin déjà parcouru.
 */
import { useEffect, useRef, useState } from "react";
import { LngLatBounds, Map as MapLibreMap, Marker, NavigationControl, Popup } from "maplibre-gl";
import { formatFcfa } from "@/lib/chopmboa";
import { MAP_ATTRIBUTION, MAP_STYLE_URL } from "@/lib/maplibre";

export type LatLng = [number, number];

export interface DriverLocation {
  userId: string;
  fullName: string;
  avatarUrl?: string | null;
  lat: number;
  lng: number;
  updatedAt: string;
  online?: boolean;
  activeOrders: {
    id: string;
    orderNumber: string;
    status: string;
    pickupStartedAt?: string | null;
    customerName: string | null;
    deliveryAddress: string | null;
    totalFcfa?: number;
  }[];
}

/** Route renvoyée par l'action delivery.liveRoute */
export interface LiveRoute {
  driver: { userId: string; fullName: string; lat: number | null; lng: number | null; updatedAt: string | null } | null;
  restaurant: { name: string; lat: number; lng: number } | null;
  order: { id: string; orderNumber: string; status: string; pickupStartedAt?: string | null; customerName: string | null; deliveryAddress: string | null } | null;
  destination: { lat: number; lng: number; label: string } | null;
  nextRoute: { distanceM: number; durationS: number; points: LatLng[] } | null;
  deliveryRoute: { distanceM: number; durationS: number; points: LatLng[] } | null;
  trail: { lat: number; lng: number; at: string }[];
}

export interface MapPath {
  points: LatLng[];
  color?: string;
  dashed?: boolean;
}

interface DriverMapProps {
  drivers: DriverLocation[];
  /** Centre par défaut si aucun livreur (coordonnées du restaurant ou Yaoundé) */
  center?: [number, number];
  /** Hauteur en pixels, ou "100%" pour remplir le conteneur parent. */
  height?: number | string;
  /** Routes à dessiner (route du livreur, route vers le client…) */
  paths?: MapPath[];
  /** Chemin déjà parcouru */
  trail?: LatLng[];
  restaurant?: { name: string; lat: number; lng: number } | null;
  destination?: { lat: number; lng: number; label: string } | null;
  /** Change quand la sélection change : recadre la carte une seule fois */
  fitKey?: string;
}

/** Icône moto colorée pour chaque livreur */
function driverSvg(initials: string) {
  return `
    <svg xmlns="http://www.w3.org/2000/svg" width="36" height="44" viewBox="0 0 36 44">
      <ellipse cx="18" cy="42" rx="8" ry="2.5" fill="rgba(0,0,0,0.2)"/>
      <circle cx="18" cy="18" r="18" fill="#f97316"/>
      <text x="18" y="23" text-anchor="middle" font-size="13" font-weight="bold"
            font-family="system-ui,sans-serif" fill="white">${initials}</text>
      <polygon points="12,36 18,44 24,36" fill="#f97316"/>
    </svg>`;
}

/** Petit point coloré (restaurant, client) */
function dotSvg(color: string, glyph: string) {
  return `
    <svg xmlns="http://www.w3.org/2000/svg" width="30" height="30" viewBox="0 0 30 30">
      <circle cx="15" cy="15" r="13" fill="${color}" stroke="white" stroke-width="3"/>
      <text x="15" y="20" text-anchor="middle" font-size="12" font-family="system-ui,sans-serif" fill="white">${glyph}</text>
    </svg>`;
}

function markerElement(svg: string, size: [number, number]) {
  const el = document.createElement("div");
  el.style.width = `${size[0]}px`;
  el.style.height = `${size[1]}px`;
  el.innerHTML = svg;
  return el;
}

function getInitials(name: string) {
  return name
    .split(" ")
    .map((w) => w[0])
    .join("")
    .toUpperCase()
    .slice(0, 2);
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (char) => {
    const map: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
    return map[char] ?? char;
  });
}

/** Formate "il y a X min" */
function timeAgo(iso: string) {
  const diff = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (diff < 60) return `il y a ${diff}s`;
  return `il y a ${Math.floor(diff / 60)}min`;
}

function lineFeature(points: LatLng[]) {
  return {
    type: "Feature" as const,
    properties: {},
    geometry: {
      type: "LineString" as const,
      coordinates: points.map(([lat, lng]) => [lng, lat]),
    },
  };
}

function boundsOf(points: LatLng[]) {
  const bounds = new LngLatBounds();
  points.forEach(([lat, lng]) => bounds.extend([lng, lat]));
  return bounds;
}

/** Dessine (ou redessine) un tracé sur la carte. */
function setLine(
  map: MapLibreMap,
  id: string,
  points: LatLng[],
  options: { color: string; width: number; opacity?: number; dashed?: boolean },
) {
  const sourceId = `line-${id}`;
  const layerId = `line-${id}-layer`;
  if (map.getLayer(layerId)) map.removeLayer(layerId);
  if (map.getSource(sourceId)) map.removeSource(sourceId);
  if (points.length < 2) return;

  map.addSource(sourceId, { type: "geojson", data: lineFeature(points) });
  map.addLayer({
    id: layerId,
    type: "line",
    source: sourceId,
    layout: { "line-cap": "round", "line-join": "round" },
    paint: {
      "line-color": options.color,
      "line-width": options.width,
      "line-opacity": options.opacity ?? 0.85,
      ...(options.dashed ? { "line-dasharray": [2, 2] } : {}),
    },
  });
}

function driverPopupHtml(driver: DriverLocation) {
  const orders = driver.activeOrders.length
    ? driver.activeOrders
        .map(
          (order) => `
        <div style="background:#fff7ed;border:1px solid #fed7aa;border-radius:6px;padding:6px 8px;margin-bottom:4px">
          <p style="font-weight:600;margin:0">${escapeHtml(order.orderNumber)}${
            order.totalFcfa ? ` — ${escapeHtml(formatFcfa(order.totalFcfa))}` : ""
          }</p>
          ${order.customerName ? `<p style="margin:2px 0 0;color:#555">👤 ${escapeHtml(order.customerName)}</p>` : ""}
          <p style="margin:2px 0 0;color:#555">${order.status === "out_for_delivery" ? "📦 En route vers le client" : order.pickupStartedAt ? "🏍️ En route vers le restaurant" : "⏳ À récupérer"}</p>
          ${order.deliveryAddress ? `<p style="margin:2px 0 0;color:#555">📍 ${escapeHtml(order.deliveryAddress)}</p>` : ""}
        </div>`,
        )
        .join("")
    : '<p style="color:#888">Aucune course active</p>';

  return `
    <div style="font-family:system-ui,sans-serif;font-size:13px">
      <p style="font-weight:700;margin:0 0 4px">🏍️ ${escapeHtml(driver.fullName)}</p>
      <p style="color:#888;margin:0 0 6px;font-size:11px">Mis à jour ${timeAgo(driver.updatedAt)}</p>
      ${orders}
    </div>`;
}

export function DriverMap({
  drivers,
  center = [3.848, 11.502],
  height = 420,
  paths = [],
  trail = [],
  restaurant = null,
  destination = null,
  fitKey,
}: DriverMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const markersRef = useRef<Marker[]>([]);
  const lastFitRef = useRef<string | null>(null);
  const [ready, setReady] = useState(false);

  const initialCenter: [number, number] = drivers.length > 0 ? [drivers[0].lng, drivers[0].lat] : [center[1], center[0]];

  // Création de la carte (une seule fois)
  useEffect(() => {
    if (!containerRef.current) return;
    const map = new MapLibreMap({
      container: containerRef.current,
      style: MAP_STYLE_URL,
      center: initialCenter,
      zoom: 13,
      attributionControl: { compact: true, customAttribution: MAP_ATTRIBUTION },
    });
    map.addControl(new NavigationControl({ showCompass: false }), "top-right");
    const onLoad = () => {
      map.resize();
      setReady(true);
    };
    map.on("load", onLoad);
    mapRef.current = map;

    const resizeObserver = new ResizeObserver(() => {
      try { map.resize(); } catch { /* carte détruite */ }
    });
    if (containerRef.current) resizeObserver.observe(containerRef.current);

    return () => {
      map.off("load", onLoad);
      resizeObserver.disconnect();
      markersRef.current.forEach((marker) => marker.remove());
      markersRef.current = [];
      map.remove();
      mapRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Mise à jour des tracés, marqueurs et du cadrage
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;

    // La carte peut avoir changé de taille (onglet devenu visible) :
    // on recalcule avant de dessiner les marqueurs.
    try { map.resize(); } catch { /* ignore */ }

    setLine(map, "trail", trail, { color: "#64748b", width: 4, opacity: 0.75, dashed: true });
    paths.forEach((path, index) => {
      setLine(map, `path-${index}`, path.points, {
        color: path.color ?? "#2563eb",
        width: 5,
        opacity: path.dashed ? 0.75 : 0.85,
        dashed: path.dashed,
      });
    });
    // Efface les anciens tracés si la liste raccourcit
    for (let index = paths.length; index < 6; index += 1) {
      setLine(map, `path-${index}`, [], { color: "#2563eb", width: 5 });
    }

    markersRef.current.forEach((marker) => marker.remove());
    markersRef.current = [];

    if (restaurant) {
      const marker = new Marker({ element: markerElement(dotSvg("#059669", "R"), [30, 30]), anchor: "center" })
        .setLngLat([restaurant.lng, restaurant.lat])
        .setPopup(
          new Popup({ offset: 16 }).setHTML(
            `<div style="font-family:system-ui,sans-serif;font-size:13px">🍽️ ${escapeHtml(restaurant.name || "Restaurant")}</div>`,
          ),
        )
        .addTo(map);
      markersRef.current.push(marker);
    }

    if (destination) {
      const marker = new Marker({ element: markerElement(dotSvg("#dc2626", "C"), [30, 30]), anchor: "center" })
        .setLngLat([destination.lng, destination.lat])
        .setPopup(
          new Popup({ offset: 16 }).setHTML(
            `<div style="font-family:system-ui,sans-serif;font-size:13px">📍 Client<br />${escapeHtml(destination.label)}</div>`,
          ),
        )
        .addTo(map);
      markersRef.current.push(marker);
    }

    drivers.forEach((driver) => {
      const marker = new Marker({ element: markerElement(driverSvg(getInitials(driver.fullName)), [36, 44]), anchor: "bottom" })
        .setLngLat([driver.lng, driver.lat])
        .setPopup(new Popup({ offset: 20, maxWidth: "260px" }).setHTML(driverPopupHtml(driver)))
        .addTo(map);
      markersRef.current.push(marker);
    });

    const fitPoints: LatLng[] = [
      ...drivers.map((driver) => [driver.lat, driver.lng] as LatLng),
      ...(destination ? [[destination.lat, destination.lng] as LatLng] : []),
      ...(restaurant ? [[restaurant.lat, restaurant.lng] as LatLng] : []),
    ];
    const autoKey =
      fitKey ?? drivers.map((driver) => `${driver.userId}:${driver.lat.toFixed(4)},${driver.lng.toFixed(4)}`).join("|");

    if (fitPoints.length > 0 && lastFitRef.current !== autoKey) {
      // Ne recadre que si la carte a une taille réelle : sinon fitBounds
      // produit des coordonnées invalides (carte masquée dans un onglet).
      const canvas = map.getCanvas();
      if (canvas && canvas.clientWidth > 0 && canvas.clientHeight > 0) {
        lastFitRef.current = autoKey;
        if (fitPoints.length === 1) {
          map.easeTo({ center: [fitPoints[0][1], fitPoints[0][0]], zoom: 15, duration: 0 });
        } else {
          try { map.fitBounds(boundsOf(fitPoints), { padding: 48, maxZoom: 16, duration: 0 }); } catch { /* ignore */ }
        }
      }
    }
  }, [ready, drivers, paths, trail, restaurant, destination, fitKey]);

  return (
    <div style={{ height, borderRadius: "0.75rem", overflow: "hidden", border: "1px solid hsl(var(--border))" }}>
      <div ref={containerRef} style={{ height: "100%", width: "100%" }} />
    </div>
  );
}

/**
 * Carte de suivi d'un livreur : sa position, le restaurant, le client,
 * la route prévue et le chemin déjà parcouru.
 */
export function DeliveryTrackingMap({ route, center, height = 380 }: { route?: LiveRoute; center?: [number, number]; height?: number | string }) {
  const driver = route?.driver;
  const driverLat = driver?.lat ?? null;
  const driverLng = driver?.lng ?? null;
  const drivers: DriverLocation[] =
    driver && driverLat != null && driverLng != null
      ? [
          {
            userId: driver.userId,
            fullName: driver.fullName,
            lat: driverLat,
            lng: driverLng,
            updatedAt: driver.updatedAt ?? new Date().toISOString(),
            activeOrders: route?.order
              ? [
                  {
                    id: route.order.id,
                    orderNumber: route.order.orderNumber,
                    status: route.order.status,
                    pickupStartedAt: route.order.pickupStartedAt,
                    customerName: route.order.customerName,
                    deliveryAddress: route.order.deliveryAddress,
                  },
                ]
              : [],
          },
        ]
      : [];

  const paths: MapPath[] = [];
  if (route?.nextRoute?.points.length) paths.push({ points: route.nextRoute.points, color: "#f97316", dashed: true });
  if (route?.deliveryRoute?.points.length) paths.push({ points: route.deliveryRoute.points, color: "#2563eb" });

  return (
    <DriverMap
      drivers={drivers}
      center={center}
      height={height}
      paths={paths}
      trail={(route?.trail ?? []).map((p) => [p.lat, p.lng] as LatLng)}
      restaurant={route?.restaurant ?? null}
      destination={route?.destination ?? null}
      fitKey={`${driver?.userId ?? "none"}:${route?.order?.id ?? "none"}`}
    />
  );
}
