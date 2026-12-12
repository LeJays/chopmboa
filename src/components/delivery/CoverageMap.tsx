/**
 * Carte de couverture : un point par restaurant (vert = actif, rouge = désactivé).
 * Même fond de carte que le suivi des livreurs (MapLibre + OpenFreeMap).
 */
import { useEffect, useRef, useState } from "react";
import { LngLatBounds, Map as MapLibreMap, Marker, Popup } from "maplibre-gl";
import { MAP_ATTRIBUTION, MAP_STYLE_URL } from "@/lib/maplibre";

export interface CoveragePoint {
  id: string;
  lat: number;
  lng: number;
  title: string;
  lines: string[];
  active: boolean;
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (char) => {
    const map: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
    return map[char] ?? char;
  });
}

function dotElement(active: boolean) {
  const el = document.createElement("div");
  el.style.width = "16px";
  el.style.height = "16px";
  el.style.borderRadius = "9999px";
  el.style.border = "3px solid white";
  el.style.background = active ? "#22c55e" : "#ef4444";
  el.style.boxShadow = "0 1px 4px rgba(0,0,0,0.35)";
  return el;
}

export function CoverageMap({ points, height = 480 }: { points: CoveragePoint[]; height?: number }) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const markersRef = useRef<Marker[]>([]);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (!containerRef.current) return;
    const map = new MapLibreMap({
      container: containerRef.current,
      style: MAP_STYLE_URL,
      center: [11.502, 3.848],
      zoom: 6,
      attributionControl: { compact: true, customAttribution: MAP_ATTRIBUTION },
    });
    const onLoad = () => setReady(true);
    map.on("load", onLoad);
    mapRef.current = map;

    return () => {
      map.off("load", onLoad);
      markersRef.current.forEach((marker) => marker.remove());
      markersRef.current = [];
      map.remove();
      mapRef.current = null;
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;

    markersRef.current.forEach((marker) => marker.remove());
    markersRef.current = [];

    points.forEach((point) => {
      const html = `
        <div style="font-family:system-ui,sans-serif;font-size:13px">
          <strong>${escapeHtml(point.title)}</strong><br />
          ${point.lines.filter(Boolean).map((line) => escapeHtml(line)).join("<br />")}
        </div>`;
      const marker = new Marker({ element: dotElement(point.active), anchor: "center" })
        .setLngLat([point.lng, point.lat])
        .setPopup(new Popup({ offset: 14 }).setHTML(html))
        .addTo(map);
      markersRef.current.push(marker);
    });

    if (points.length === 1) {
      map.easeTo({ center: [points[0].lng, points[0].lat], zoom: 12, duration: 0 });
    } else if (points.length > 1) {
      const bounds = new LngLatBounds();
      points.forEach((point) => bounds.extend([point.lng, point.lat]));
      map.fitBounds(bounds, { padding: 36, maxZoom: 12, duration: 0 });
    }
  }, [ready, points]);

  return (
    <div style={{ height, width: "100%" }}>
      <div ref={containerRef} style={{ height: "100%", width: "100%" }} />
    </div>
  );
}
