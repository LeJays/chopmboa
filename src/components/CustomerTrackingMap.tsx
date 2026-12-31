/**
 * Carte de suivi client : restaurant, client, livreur animé (moto),
 * itinéraire prévu, itinéraire restant et chemin déjà parcouru.
 */
import { useEffect, useRef, useState } from "react";
import {
  type GeoJSONSource,
  LngLatBounds,
  Map as MapLibreMap,
  Marker,
} from "maplibre-gl";
import type { OrderTracking } from "@/lib/api-client";
import { MAP_ATTRIBUTION, MAP_STYLE_URL } from "@/lib/maplibre";

type LatLng = [number, number];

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

const EMPTY_LINE = {
  type: "Feature" as const,
  properties: {},
  geometry: { type: "LineString" as const, coordinates: [] as number[][] },
};

function dotMarker(color: string, glyph: string, label: string) {
  const element = document.createElement("div");
  element.title = label;
  element.setAttribute("aria-label", label);
  element.style.cssText = "width:34px;height:34px;";
  element.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="34" height="34" viewBox="0 0 34 34"><circle cx="17" cy="17" r="15" fill="${color}" stroke="#fff" stroke-width="3"/><text x="17" y="22" text-anchor="middle" font-size="14" font-weight="700" font-family="system-ui,sans-serif" fill="#fff">${glyph}</text></svg>`;
  return element;
}

function driverMarkerElement() {
  const element = document.createElement("div");
  element.title = "Livreur en direct";
  element.setAttribute("aria-label", "Position du livreur");
  // La transition CSS lisse les déplacements entre deux positions GPS.
  element.style.cssText =
    "width:44px;height:44px;transition:transform 1.1s linear;will-change:transform;";
  element.innerHTML = `
    <div style="position:relative;width:44px;height:44px;display:flex;align-items:center;justify-content:center;">
      <span class="absolute inset-0 animate-ping rounded-full bg-orange-500/35"></span>
      <svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 40 40" style="position:relative">
        <circle cx="20" cy="20" r="18" fill="#f97316" stroke="#fff" stroke-width="3"/>
        <g fill="none" stroke="#fff" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="13.5" cy="25.5" r="3.4"/>
          <circle cx="27" cy="25.5" r="3.4"/>
          <path d="M13.5 25.5 L17.5 16.5 H23 L26.5 21.5 M23 21.5 L27 25.5 M19.5 16.5 H25"/>
        </g>
      </svg>
    </div>`;
  return element;
}

export function CustomerTrackingMap({ tracking }: { tracking: OrderTracking }) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const restaurantMarkerRef = useRef<Marker | null>(null);
  const destinationMarkerRef = useRef<Marker | null>(null);
  const driverMarkerRef = useRef<Marker | null>(null);
  const latestTrackingRef = useRef(tracking);
  latestTrackingRef.current = tracking;
  const lastFitKeyRef = useRef<string>("");
  const [ready, setReady] = useState(false);

  const restaurantPoint: LatLng | null =
    tracking.restaurant.lat != null && tracking.restaurant.lng != null
      ? [tracking.restaurant.lat, tracking.restaurant.lng]
      : null;
  const destinationPoint: LatLng | null = tracking.destination
    ? [tracking.destination.lat, tracking.destination.lng]
    : null;
  const driverPoint: LatLng | null =
    tracking.driver?.lat != null && tracking.driver?.lng != null
      ? [tracking.driver.lat, tracking.driver.lng]
      : null;

  // Création de la carte (une seule fois).
  useEffect(() => {
    if (!containerRef.current) return;
    const first = latestTrackingRef.current;
    const start: LatLng | null =
      first.restaurant.lat != null && first.restaurant.lng != null
        ? [first.restaurant.lat, first.restaurant.lng]
        : first.driver?.lat != null && first.driver?.lng != null
          ? [first.driver.lat, first.driver.lng]
          : first.destination
            ? [first.destination.lat, first.destination.lng]
            : null;
    const map = new MapLibreMap({
      container: containerRef.current,
      style: MAP_STYLE_URL,
      center: start ? [start[1], start[0]] : [11.502, 3.848],
      zoom: start ? 14 : 6,
      attributionControl: { compact: true, customAttribution: MAP_ATTRIBUTION },
    });
    const onLoad = () => {
      map.resize();
      setReady(true);
    };
    map.on("load", onLoad);
    mapRef.current = map;

    const resizeObserver = new ResizeObserver(() => {
      try { map.resize(); } catch { /* carte détruite */ }
    });
    resizeObserver.observe(containerRef.current);

    return () => {
      map.off("load", onLoad);
      resizeObserver.disconnect();
      restaurantMarkerRef.current?.remove();
      destinationMarkerRef.current?.remove();
      driverMarkerRef.current?.remove();
      restaurantMarkerRef.current = null;
      destinationMarkerRef.current = null;
      driverMarkerRef.current = null;
      map.remove();
      mapRef.current = null;
    };
  }, []);

  // Sources et calques des tracés.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    const ensure = (id: string) => {
      if (!map.getSource(id)) {
        map.addSource(id, {
          type: "geojson",
          data: EMPTY_LINE as unknown as GeoJSON.GeoJSON,
        });
      }
    };
    ensure("track-delivery");
    ensure("track-trail");
    ensure("track-next");
    if (!map.getLayer("track-delivery-line")) {
      map.addLayer({
        id: "track-delivery-line",
        type: "line",
        source: "track-delivery",
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": "#2563eb", "line-width": 4, "line-opacity": 0.4 },
      });
    }
    if (!map.getLayer("track-trail-line")) {
      map.addLayer({
        id: "track-trail-line",
        type: "line",
        source: "track-trail",
        layout: { "line-cap": "round", "line-join": "round" },
        paint: {
          "line-color": "#64748b",
          "line-width": 3.5,
          "line-opacity": 0.8,
          "line-dasharray": [2, 2],
        },
      });
    }
    // MapLibre n'a pas de contour de ligne : le liseré blanc est une ligne plus large en dessous.
    if (!map.getLayer("track-next-casing")) {
      map.addLayer({
        id: "track-next-casing",
        type: "line",
        source: "track-next",
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": "#ffffff", "line-width": 9, "line-opacity": 0.95 },
      });
    }
    if (!map.getLayer("track-next-line")) {
      map.addLayer({
        id: "track-next-line",
        type: "line",
        source: "track-next",
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": "#f97316", "line-width": 5, "line-opacity": 0.95 },
      });
    }
  }, [ready]);

  // Mise à jour des tracés, marqueurs et cadrage.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    try { map.resize(); } catch { /* carte détruite */ }

    const setData = (id: string, points: LatLng[]) => {
      const source = map.getSource(id) as GeoJSONSource | undefined;
      if (!source) return;
      source.setData(
        (points.length >= 2 ? lineFeature(points) : EMPTY_LINE) as unknown as GeoJSON.GeoJSON,
      );
    };
    setData("track-delivery", (tracking.deliveryRoute?.points ?? []).map((p) => [p[0], p[1]] as LatLng));
    setData("track-trail", tracking.trail.map((point) => [point.lat, point.lng] as LatLng));
    setData("track-next", (tracking.nextRoute?.points ?? []).map((p) => [p[0], p[1]] as LatLng));

    if (restaurantPoint) {
      if (!restaurantMarkerRef.current) {
        restaurantMarkerRef.current = new Marker({
          element: dotMarker("#059669", "R", "Restaurant"),
          anchor: "center",
        })
          .setLngLat([restaurantPoint[1], restaurantPoint[0]])
          .addTo(map);
      }
    } else {
      restaurantMarkerRef.current?.remove();
      restaurantMarkerRef.current = null;
    }

    if (destinationPoint) {
      if (!destinationMarkerRef.current) {
        destinationMarkerRef.current = new Marker({
          element: dotMarker("#dc2626", "C", "Adresse de livraison"),
          anchor: "center",
        })
          .setLngLat([destinationPoint[1], destinationPoint[0]])
          .addTo(map);
      }
    } else {
      destinationMarkerRef.current?.remove();
      destinationMarkerRef.current = null;
    }

    if (driverPoint) {
      if (!driverMarkerRef.current) {
        driverMarkerRef.current = new Marker({
          element: driverMarkerElement(),
          anchor: "center",
        })
          .setLngLat([driverPoint[1], driverPoint[0]])
          .addTo(map);
      } else {
        driverMarkerRef.current.setLngLat([driverPoint[1], driverPoint[0]]);
      }
    } else {
      driverMarkerRef.current?.remove();
      driverMarkerRef.current = null;
    }

    // Recadre une fois par commande et à chaque changement d'état important.
    const fitKey = `${tracking.order.id}:${tracking.order.status}:${destinationPoint ? "dest" : "nodest"}:${driverPoint ? "driver" : "nodriver"}`;
    if (lastFitKeyRef.current !== fitKey) {
      const points: LatLng[] = [];
      if (restaurantPoint) points.push(restaurantPoint);
      if (destinationPoint) points.push(destinationPoint);
      if (driverPoint) points.push(driverPoint);
      (tracking.deliveryRoute?.points ?? []).forEach((p) => points.push([p[0], p[1]]));
      (tracking.nextRoute?.points ?? []).forEach((p) => points.push([p[0], p[1]]));
      if (points.length > 0) {
        const canvas = map.getCanvas();
        if (canvas && canvas.clientWidth > 0 && canvas.clientHeight > 0) {
          lastFitKeyRef.current = fitKey;
          if (points.length === 1) {
            map.easeTo({ center: [points[0][1], points[0][0]], zoom: 15, duration: 0 });
          } else {
            const bounds = new LngLatBounds();
            points.forEach(([lat, lng]) => bounds.extend([lng, lat]));
            map.fitBounds(bounds, { padding: 56, maxZoom: 15.5, duration: 600 });
          }
        }
      }
    }
  }, [ready, tracking, restaurantPoint, destinationPoint, driverPoint]);

  const recenter = () => {
    const map = mapRef.current;
    if (!map) return;
    const current = latestTrackingRef.current;
    const points: LatLng[] = [];
    if (current.restaurant.lat != null && current.restaurant.lng != null) points.push([current.restaurant.lat, current.restaurant.lng]);
    if (current.destination) points.push([current.destination.lat, current.destination.lng]);
    if (current.driver?.lat != null && current.driver?.lng != null) points.push([current.driver.lat, current.driver.lng]);
    (current.nextRoute?.points ?? []).forEach((p) => points.push([p[0], p[1]]));
    (current.deliveryRoute?.points ?? []).forEach((p) => points.push([p[0], p[1]]));
    if (points.length === 0) return;
    // Le bouton force un nouveau cadrage.
    lastFitKeyRef.current = "";
    if (points.length === 1) {
      map.easeTo({ center: [points[0][1], points[0][0]], zoom: 15, duration: 500 });
    } else {
      const bounds = new LngLatBounds();
      points.forEach(([lat, lng]) => bounds.extend([lng, lat]));
      map.fitBounds(bounds, { padding: 56, maxZoom: 15.5, duration: 500 });
    }
  };

  return (
    <div className="relative h-full min-h-0 w-full">
      <div ref={containerRef} className="absolute inset-0" />
      <button
        type="button"
        onClick={recenter}
        className="absolute right-3 top-3 z-10 rounded-full border bg-background/95 px-3 py-1.5 text-xs font-semibold shadow-md backdrop-blur"
      >
        Recentrer
      </button>
    </div>
  );
}
