import { useEffect, useRef, useState } from "react";
import {
  LngLatBounds,
  Map as MapLibreMap,
  Marker,
  NavigationControl,
} from "maplibre-gl";
import type { MarketplaceRestaurant } from "@/lib/api-client";
import { MAP_ATTRIBUTION, MAP_STYLE_URL } from "@/lib/maplibre";

interface Coordinates {
  latitude: number;
  longitude: number;
}

interface MarketplaceMapProps {
  restaurants: MarketplaceRestaurant[];
  userLocation: Coordinates | null;
  selectedRestaurantId: string | null;
  onSelectRestaurant: (id: string) => void;
}

function restaurantCoordinates(
  restaurant: MarketplaceRestaurant,
): [number, number] | null {
  if (restaurant.latitude == null || restaurant.longitude == null) return null;
  return [restaurant.longitude, restaurant.latitude];
}

export function MarketplaceMap({
  restaurants,
  userLocation,
  selectedRestaurantId,
  onSelectRestaurant,
}: MarketplaceMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const markersRef = useRef<Marker[]>([]);
  const fitKeyRef = useRef<string | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (!containerRef.current) return;
    const initialCenter: [number, number] = userLocation
      ? [userLocation.longitude, userLocation.latitude]
      : [11.502, 3.848];
    const map = new MapLibreMap({
      container: containerRef.current,
      style: MAP_STYLE_URL,
      center: initialCenter,
      zoom: userLocation ? 13 : 6,
      attributionControl: {
        compact: true,
        customAttribution: MAP_ATTRIBUTION,
      },
    });
    map.addControl(new NavigationControl({ showCompass: false }), "top-right");
    const onLoad = () => {
      map.resize();
      setReady(true);
    };
    map.on("load", onLoad);
    mapRef.current = map;

    const resizeObserver = new ResizeObserver(() => map.resize());
    resizeObserver.observe(containerRef.current);

    return () => {
      map.off("load", onLoad);
      resizeObserver.disconnect();
      markersRef.current.forEach((marker) => marker.remove());
      markersRef.current = [];
      map.remove();
      mapRef.current = null;
    };
    // The map instance is intentionally created once; later location changes recenter it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;

    markersRef.current.forEach((marker) => marker.remove());
    markersRef.current = [];

    const points: [number, number][] = [];
    restaurants.forEach((restaurant) => {
      const coordinates = restaurantCoordinates(restaurant);
      if (!coordinates) return;
      points.push(coordinates);

      const element = document.createElement("button");
      element.type = "button";
      element.title = restaurant.name;
      element.setAttribute("aria-label", restaurant.name);
      element.textContent = "R";
      Object.assign(element.style, {
        width: "34px",
        height: "34px",
        border: selectedRestaurantId === restaurant.id ? "3px solid white" : "2px solid white",
        borderRadius: "50%",
        background: selectedRestaurantId === restaurant.id ? "#c2410c" : "#f97316",
        boxShadow: "0 2px 8px rgba(0,0,0,.3)",
        color: "white",
        cursor: "pointer",
        font: "700 13px system-ui, sans-serif",
      });
      element.addEventListener("click", () => onSelectRestaurant(restaurant.id));
      markersRef.current.push(
        new Marker({ element, anchor: "center" })
          .setLngLat(coordinates)
          .addTo(map),
      );
    });

    if (userLocation) {
      const userPoint: [number, number] = [
        userLocation.longitude,
        userLocation.latitude,
      ];
      const element = document.createElement("div");
      element.setAttribute("aria-label", "Votre position");
      element.title = "Votre position";
      Object.assign(element.style, {
        width: "18px",
        height: "18px",
        border: "3px solid white",
        borderRadius: "50%",
        background: "#2563eb",
        boxShadow: "0 0 0 5px rgba(37,99,235,.25)",
      });
      markersRef.current.push(
        new Marker({ element, anchor: "center" })
          .setLngLat(userPoint)
          .addTo(map),
      );
      points.push(userPoint);
    }

    const fitKey = `${userLocation?.latitude ?? ""}:${userLocation?.longitude ?? ""}:${restaurants.map((restaurant) => restaurant.id).join(",")}`;
    if (points.length > 0 && fitKeyRef.current !== fitKey) {
      fitKeyRef.current = fitKey;
      if (points.length === 1) {
        map.easeTo({ center: points[0], zoom: 14, duration: 500 });
      } else {
        const bounds = new LngLatBounds();
        points.forEach((point) => bounds.extend(point));
        map.fitBounds(bounds, { padding: 64, maxZoom: 14, duration: 500 });
      }
    }
  }, [ready, restaurants, userLocation, selectedRestaurantId, onSelectRestaurant]);

  return (
    <div className="relative h-full min-h-[440px] w-full">
      <div ref={containerRef} className="h-full w-full" />
      <div className="pointer-events-none absolute bottom-3 left-3 flex items-center gap-2 rounded-lg border bg-background/95 px-3 py-2 text-xs shadow-sm">
        <span className="flex size-5 items-center justify-center rounded-full bg-orange-500 text-[10px] font-bold text-white">
          R
        </span>
        Restaurants
        {userLocation && (
          <>
            <span className="mx-1 h-3 border-l" />
            <span className="size-2.5 rounded-full bg-blue-600 ring-2 ring-blue-600/20" />
            Votre position
          </>
        )}
      </div>
      {restaurants.length > 0 &&
        restaurants.every((restaurant) => restaurantCoordinates(restaurant) == null) && (
          <div className="absolute inset-0 flex items-center justify-center bg-background/85 p-6 text-center text-sm text-muted-foreground">
            Les restaurants n’ont pas encore renseigné leurs coordonnées GPS.
          </div>
        )}
    </div>
  );
}
