/**
 * DriverMap – carte OpenStreetMap affichant les livreurs actifs.
 * Utilise react-leaflet + tuiles OSM gratuites (aucune clé API requise).
 * Affiche aussi le tracé de la route prévue et le chemin déjà parcouru.
 */
import { useEffect } from "react";
import { MapContainer, TileLayer, Marker, Popup, Polyline, useMap } from "react-leaflet";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { formatFcfa } from "@/lib/chopmboa";

// Fix pour les icônes Leaflet cassées avec les bundlers (Vite/Webpack)
// Leaflet cherche les images en relatif depuis son propre chemin, on les override.
delete (L.Icon.Default.prototype as Record<string, unknown>)._getIconUrl;
L.Icon.Default.mergeOptions({
  iconUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon.png",
  iconRetinaUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon-2x.png",
  shadowUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-shadow.png",
});

export type LatLng = [number, number];

export interface DriverLocation {
  userId: string;
  fullName: string;
  avatarUrl?: string | null;
  lat: number;
  lng: number;
  updatedAt: string;
  activeOrders: {
    id: string;
    orderNumber: string;
    status: string;
    customerName: string | null;
    deliveryAddress: string | null;
    totalFcfa?: number;
  }[];
}

/** Route renvoyée par l'action delivery.liveRoute */
export interface LiveRoute {
  driver: { userId: string; fullName: string; lat: number | null; lng: number | null; updatedAt: string | null } | null;
  restaurant: { name: string; lat: number; lng: number } | null;
  order: { id: string; orderNumber: string; status: string; customerName: string | null; deliveryAddress: string | null } | null;
  destination: { lat: number; lng: number; label: string } | null;
  nextRoute: { distanceM: number; durationS: number; points: LatLng[] } | null;
  deliveryRoute: { distanceM: number; durationS: number; points: LatLng[] } | null;
  trail: { lat: number; lng: number; at: string }[];
}

/** Crée une icône moto colorée pour chaque livreur */
function makeDriverIcon(initials: string) {
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="36" height="44" viewBox="0 0 36 44">
      <ellipse cx="18" cy="42" rx="8" ry="2.5" fill="rgba(0,0,0,0.2)"/>
      <circle cx="18" cy="18" r="18" fill="#f97316"/>
      <text x="18" y="23" text-anchor="middle" font-size="13" font-weight="bold"
            font-family="system-ui,sans-serif" fill="white">${initials}</text>
      <polygon points="12,36 18,44 24,36" fill="#f97316"/>
    </svg>`;
  return L.divIcon({
    html: svg,
    className: "",
    iconSize: [36, 44],
    iconAnchor: [18, 44],
    popupAnchor: [0, -44],
  });
}

/** Petit point coloré (restaurant, client) */
function makeDotIcon(color: string, glyph: string) {
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="30" height="30" viewBox="0 0 30 30">
      <circle cx="15" cy="15" r="13" fill="${color}" stroke="white" stroke-width="3"/>
      <text x="15" y="20" text-anchor="middle" font-size="12" font-family="system-ui,sans-serif" fill="white">${glyph}</text>
    </svg>`;
  return L.divIcon({ html: svg, className: "", iconSize: [30, 30], iconAnchor: [15, 15], popupAnchor: [0, -15] });
}

function getInitials(name: string) {
  return name
    .split(" ")
    .map((w) => w[0])
    .join("")
    .toUpperCase()
    .slice(0, 2);
}

/** Composant interne qui recentre la carte quand les drivers changent */
function AutoBounds({ drivers }: { drivers: DriverLocation[] }) {
  const map = useMap();
  useEffect(() => {
    if (drivers.length === 0) return;
    const bounds = L.latLngBounds(drivers.map((d) => [d.lat, d.lng]));
    map.fitBounds(bounds, { padding: [40, 40], maxZoom: 15 });
  }, [drivers, map]);
  return null;
}

/** Recentre la carte quand la sélection change (pas à chaque rafraîchissement). */
function FitTo({ points, fitKey }: { points: LatLng[]; fitKey: string }) {
  const map = useMap();
  useEffect(() => {
    if (points.length === 0) return;
    if (points.length === 1) { map.setView(points[0], 15); return; }
    map.fitBounds(L.latLngBounds(points), { padding: [40, 40], maxZoom: 16 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitKey, map]);
  return null;
}

/** Formate "il y a X min" */
function timeAgo(iso: string) {
  const diff = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (diff < 60) return `il y a ${diff}s`;
  return `il y a ${Math.floor(diff / 60)}min`;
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
  height?: number;
  /** Routes à dessiner (route du livreur, route vers le client…) */
  paths?: MapPath[];
  /** Chemin déjà parcouru */
  trail?: LatLng[];
  restaurant?: { name: string; lat: number; lng: number } | null;
  destination?: { lat: number; lng: number; label: string } | null;
  /** Change quand la sélection change : recadre la carte une seule fois */
  fitKey?: string;
}

export function DriverMap({ drivers, center = [3.848, 11.502], height = 420, paths = [], trail = [], restaurant = null, destination = null, fitKey }: DriverMapProps) {
  const fitPoints: LatLng[] = [
    ...drivers.map((d) => [d.lat, d.lng] as LatLng),
    ...paths.flatMap((p) => (p.points.length > 1 ? [p.points[0], p.points[p.points.length - 1]] : p.points)),
    ...(destination ? [[destination.lat, destination.lng] as LatLng] : []),
    ...(restaurant ? [[restaurant.lat, restaurant.lng] as LatLng] : []),
  ];

  return (
    <div style={{ height, borderRadius: "0.75rem", overflow: "hidden", border: "1px solid hsl(var(--border))" }}>
      <MapContainer
        center={drivers.length > 0 ? [drivers[0].lat, drivers[0].lng] : center}
        zoom={13}
        style={{ height: "100%", width: "100%" }}
        scrollWheelZoom
      >
        <TileLayer
          attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
          url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
        />

        {/* Chemin déjà parcouru */}
        {trail.length > 1 && (
          <Polyline positions={trail} pathOptions={{ color: "#64748b", weight: 4, opacity: 0.75, dashArray: "6 8" }} />
        )}

        {/* Routes prévues */}
        {paths.map((path, index) => (
          path.points.length > 1 ? (
            <Polyline
              key={`path-${index}`}
              positions={path.points}
              pathOptions={{ color: path.color ?? "#2563eb", weight: 5, opacity: 0.85, dashArray: path.dashed ? "8 8" : undefined }}
            />
          ) : null
        ))}

        {restaurant && (
          <Marker position={[restaurant.lat, restaurant.lng]} icon={makeDotIcon("#059669", "R")}>
            <Popup>
              <span style={{ fontFamily: "system-ui, sans-serif", fontSize: 13 }}>
                🍽️ {restaurant.name || "Restaurant"}
              </span>
            </Popup>
          </Marker>
        )}

        {destination && (
          <Marker position={[destination.lat, destination.lng]} icon={makeDotIcon("#dc2626", "C")}>
            <Popup>
              <span style={{ fontFamily: "system-ui, sans-serif", fontSize: 13 }}>
                📍 Client<br />{destination.label}
              </span>
            </Popup>
          </Marker>
        )}

        {drivers.map((driver) => (
          <Marker
            key={driver.userId}
            position={[driver.lat, driver.lng]}
            icon={makeDriverIcon(getInitials(driver.fullName))}
          >
            <Popup minWidth={200}>
              <div style={{ fontFamily: "system-ui, sans-serif", fontSize: 13 }}>
                <p style={{ fontWeight: 700, margin: "0 0 4px" }}>🏍️ {driver.fullName}</p>
                <p style={{ color: "#888", margin: "0 0 6px", fontSize: 11 }}>
                  Mis à jour {timeAgo(driver.updatedAt)}
                </p>
                {driver.activeOrders.length === 0 ? (
                  <p style={{ color: "#888" }}>Aucune course active</p>
                ) : (
                  driver.activeOrders.map((o) => (
                    <div
                      key={o.id}
                      style={{
                        background: "#fff7ed",
                        border: "1px solid #fed7aa",
                        borderRadius: 6,
                        padding: "6px 8px",
                        marginBottom: 4,
                      }}
                    >
                      <p style={{ fontWeight: 600, margin: 0 }}>
                        {o.orderNumber}{o.totalFcfa ? ` — ${formatFcfa(o.totalFcfa)}` : ""}
                      </p>
                      {o.customerName && (
                        <p style={{ margin: "2px 0 0", color: "#555" }}>👤 {o.customerName}</p>
                      )}
                      {o.deliveryAddress && (
                        <p style={{ margin: "2px 0 0", color: "#555" }}>📍 {o.deliveryAddress}</p>
                      )}
                    </div>
                  ))
                )}
              </div>
            </Popup>
          </Marker>
        ))}

        {fitKey ? <FitTo points={fitPoints} fitKey={fitKey} /> : drivers.length > 1 && <AutoBounds drivers={drivers} />}
      </MapContainer>
    </div>
  );
}

/**
 * Carte de suivi d'un livreur : sa position, le restaurant, le client,
 * la route prévue et le chemin déjà parcouru.
 */
export function DeliveryTrackingMap({ route, center, height = 380 }: { route?: LiveRoute; center?: [number, number]; height?: number }) {
  const driver = route?.driver;
  const driverLat = driver?.lat ?? null;
  const driverLng = driver?.lng ?? null;
  const drivers: DriverLocation[] =
    driver && driverLat != null && driverLng != null
      ? [{
          userId: driver.userId,
          fullName: driver.fullName,
          lat: driverLat,
          lng: driverLng,
          updatedAt: driver.updatedAt ?? new Date().toISOString(),
          activeOrders: route?.order
            ? [{
                id: route.order.id,
                orderNumber: route.order.orderNumber,
                status: route.order.status,
                customerName: route.order.customerName,
                deliveryAddress: route.order.deliveryAddress,
              }]
            : [],
        }]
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
