import { useEffect, useRef, useState } from "react";
import { MapPin, Navigation } from "lucide-react";
import {
  GeoJSONSource,
  LngLatBounds,
  Map as MapLibreMap,
  Marker,
  NavigationControl,
  Popup,
} from "maplibre-gl";
import type { MarketplaceRestaurant } from "@/lib/api-client";
import { MAP_ATTRIBUTION, MAP_STYLE_URL } from "@/lib/maplibre";

interface Coordinates {
  latitude: number;
  longitude: number;
  accuracy?: number;
}

interface MarketplaceMapProps {
  restaurants: MarketplaceRestaurant[];
  userLocation: Coordinates | null;
  locationLoading?: boolean;
  locationFocusVersion: number;
  selectedRestaurantId: string | null;
  selectionVersion: number;
  onSelectRestaurant: (id: string) => void;
  onOpenRestaurant: (id: string) => void;
  onRequestLocation: () => void;
}

interface RouteSummary {
  distanceKm: number;
  durationMin: number;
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
  locationLoading = false,
  locationFocusVersion,
  selectedRestaurantId,
  selectionVersion,
  onSelectRestaurant,
  onOpenRestaurant,
  onRequestLocation,
}: MarketplaceMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const userLocationRef = useRef(userLocation);
  userLocationRef.current = userLocation;
  const markersRef = useRef<Marker[]>([]);
  const fitKeyRef = useRef<string | null>(null);
  const lastFocusedRestaurantRef = useRef<{ id: string; version: number } | null>(null);
  const popupRef = useRef<Popup | null>(null);
  const [ready, setReady] = useState(false);
  const [routeSummary, setRouteSummary] = useState<RouteSummary | null>(null);
  const [routeLoading, setRouteLoading] = useState(false);
  const [routeError, setRouteError] = useState(false);

  const selectedRestaurant = restaurants.find((restaurant) => restaurant.id === selectedRestaurantId) ?? null;
  const selectedCoordinates = selectedRestaurant ? restaurantCoordinates(selectedRestaurant) : null;
  const directionsUrl = userLocation && selectedCoordinates
    ? `https://www.google.com/maps/dir/?api=1&origin=${userLocation.latitude},${userLocation.longitude}&destination=${selectedCoordinates[1]},${selectedCoordinates[0]}&travelmode=driving`
    : null;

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
      popupRef.current?.remove();
      popupRef.current = null;
      map.remove();
      mapRef.current = null;
    };
    // The map instance is intentionally created once; later location changes recenter it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    const currentLocation = userLocationRef.current;
    if (!map || !ready || !currentLocation || locationFocusVersion < 1) return;
    map.easeTo({
      center: [currentLocation.longitude, currentLocation.latitude],
      zoom: Math.max(map.getZoom(), 15),
      duration: 550,
    });
  }, [ready, locationFocusVersion]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;

    const accuracySourceId = "marketplace-user-accuracy";
    if (!map.getSource(accuracySourceId)) {
      map.addSource(accuracySourceId, {
        type: "geojson",
        data: { type: "FeatureCollection", features: [] },
      });
      map.addLayer({
        id: "marketplace-user-accuracy-fill",
        type: "fill",
        source: accuracySourceId,
        paint: { "fill-color": "#2563eb", "fill-opacity": 0.1 },
      });
      map.addLayer({
        id: "marketplace-user-accuracy-outline",
        type: "line",
        source: accuracySourceId,
        paint: { "line-color": "#2563eb", "line-opacity": 0.35, "line-width": 1.5 },
      });
    }
    const accuracySource = map.getSource(accuracySourceId) as GeoJSONSource;
    if (userLocation && userLocation.accuracy != null && Number.isFinite(userLocation.accuracy)) {
      const earthRadiusMeters = 6_371_000;
      const angularRadius = Math.max(userLocation.accuracy, 5) / earthRadiusMeters;
      const latitudeRadians = (userLocation.latitude * Math.PI) / 180;
      const longitudeScale = Math.max(Math.cos(latitudeRadians), 0.01);
      const ring = Array.from({ length: 65 }, (_, index) => {
        const angle = (index / 64) * Math.PI * 2;
        const latitude = userLocation.latitude + (angularRadius * Math.sin(angle) * 180) / Math.PI;
        const longitude = userLocation.longitude + (angularRadius * Math.cos(angle) * 180) / (Math.PI * longitudeScale);
        return [longitude, latitude];
      });
      accuracySource.setData({
        type: "FeatureCollection",
        features: [{
          type: "Feature",
          properties: {},
          geometry: { type: "Polygon", coordinates: [ring] },
        }],
      });
    } else {
      accuracySource.setData({ type: "FeatureCollection", features: [] });
    }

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
      Object.assign(element.style, {
        width: selectedRestaurantId === restaurant.id ? "46px" : "42px",
        height: selectedRestaurantId === restaurant.id ? "46px" : "42px",
        border: selectedRestaurantId === restaurant.id ? "3px solid white" : "2px solid white",
        borderRadius: "50%",
        background: "white",
        boxShadow: "0 2px 8px rgba(0,0,0,.3)",
        color: "white",
        cursor: "pointer",
        font: "700 13px system-ui, sans-serif",
        padding: "0",
        overflow: "hidden",
      });
      if (restaurant.logoUrl) {
        const image = document.createElement("img");
        image.src = restaurant.logoUrl;
        image.alt = "";
        Object.assign(image.style, { width: "100%", height: "100%", objectFit: "cover", borderRadius: "50%" });
        element.append(image);
      } else {
        element.textContent = "R";
        element.style.background = selectedRestaurantId === restaurant.id ? "#c2410c" : "#f97316";
      }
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
      const accuracy = Math.round(userLocation.accuracy ?? 0);
      element.setAttribute("aria-label", `Votre position, précision estimée à ${accuracy} mètres`);
      element.title = `Votre position · précision estimée ±${accuracy} m`;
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

    const fitKey = `${userLocation ? "with-user" : "without-user"}:${restaurants.map((restaurant) => restaurant.id).join(",")}`;
    if (points.length > 0 && fitKeyRef.current !== fitKey) {
      fitKeyRef.current = fitKey;
      if (userLocation && locationFocusVersion > 0 && !selectedRestaurantId) {
        map.easeTo({ center: [userLocation.longitude, userLocation.latitude], zoom: 15, duration: 550 });
      } else if (points.length === 1) {
        map.easeTo({ center: points[0], zoom: 14, duration: 500 });
      } else {
        const bounds = new LngLatBounds();
        points.forEach((point) => bounds.extend(point));
        map.fitBounds(bounds, { padding: 64, maxZoom: 14, duration: 500 });
      }
    }

    const selectionChanged = selectedRestaurantId && (
      lastFocusedRestaurantRef.current?.id !== selectedRestaurantId ||
      lastFocusedRestaurantRef.current.version !== selectionVersion
    );
    if (selectionChanged) {
      const selectedRestaurant = restaurants.find((restaurant) => restaurant.id === selectedRestaurantId);
      const selectedCoordinates = selectedRestaurant && restaurantCoordinates(selectedRestaurant);
      if (selectedRestaurant && selectedCoordinates) {
        map.flyTo({ center: selectedCoordinates, zoom: Math.max(map.getZoom(), 14), duration: 450 });

        const content = document.createElement("div");
        content.className = "w-[min(260px,calc(100vw-5rem))] p-1 text-foreground";
        const heading = document.createElement("div");
        heading.className = "flex items-center gap-3";
        if (selectedRestaurant.logoUrl) {
          const image = document.createElement("img");
          image.src = selectedRestaurant.logoUrl;
          image.alt = "";
          image.className = "size-11 shrink-0 rounded-xl border object-cover";
          heading.append(image);
        } else {
          const fallback = document.createElement("span");
          fallback.className = "flex size-11 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-sm font-bold text-primary";
          fallback.textContent = "R";
          heading.append(fallback);
        }
        const details = document.createElement("div");
        details.className = "min-w-0 flex-1";
        const name = document.createElement("p");
        name.className = "truncate text-sm font-semibold";
        name.textContent = selectedRestaurant.name;
        const address = document.createElement("p");
        address.className = "mt-0.5 truncate text-xs text-muted-foreground";
        address.textContent = selectedRestaurant.address || "Adresse non renseignée";
        details.append(name, address);
        heading.append(details);
        content.append(heading);

        const metadata = document.createElement("div");
        metadata.className = "mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground";
        const open = document.createElement("span");
        open.className = selectedRestaurant.acceptingOrders ? "font-semibold text-emerald-700" : "font-semibold text-muted-foreground";
        open.textContent = selectedRestaurant.acceptingOrders ? "Commandes ouvertes" : "Fermé";
        metadata.append(open);
        if (selectedRestaurant.averageRating != null && selectedRestaurant.reviewCount > 0) {
          const rating = document.createElement("span");
          rating.textContent = `★ ${selectedRestaurant.averageRating.toFixed(1)} · ${selectedRestaurant.reviewCount} avis`;
          metadata.append(rating);
        }
        if (selectedRestaurant.deliveryEnabled) {
          const delivery = document.createElement("span");
          delivery.textContent = `Livraison · ${selectedRestaurant.deliveryEtaMin} min`;
          metadata.append(delivery);
        }
        content.append(metadata);

        const action = document.createElement("button");
        action.type = "button";
        action.className = "mt-3 flex h-9 w-full items-center justify-center rounded-lg bg-primary px-3 text-xs font-semibold text-primary-foreground";
        action.textContent = "Voir la fiche et le menu";
        action.addEventListener("click", () => {
          popupRef.current?.remove();
          popupRef.current = null;
          onOpenRestaurant(selectedRestaurant.id);
        });
        content.append(action);

        popupRef.current?.remove();
        popupRef.current = new Popup({ closeButton: true, closeOnClick: false, offset: 26, maxWidth: "290px" })
          .setLngLat(selectedCoordinates)
          .setDOMContent(content)
          .addTo(map);
      }
      lastFocusedRestaurantRef.current = { id: selectedRestaurantId, version: selectionVersion };
    }
    if (!selectedRestaurantId) {
      lastFocusedRestaurantRef.current = null;
      popupRef.current?.remove();
      popupRef.current = null;
    }
  }, [ready, restaurants, userLocation, selectedRestaurantId, selectionVersion, onSelectRestaurant, onOpenRestaurant]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    const sourceId = "marketplace-selected-route";
    const casingId = "marketplace-selected-route-casing";
    const lineId = "marketplace-selected-route-line";
    if (!map.getSource(sourceId)) {
      map.addSource(sourceId, {
        type: "geojson",
        data: { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: [] } },
      });
    }
    // MapLibre has no line outline: the white border is a thicker line below.
    if (!map.getLayer(casingId)) {
      map.addLayer({
        id: casingId,
        type: "line",
        source: sourceId,
        paint: {
          "line-color": "#ffffff",
          "line-width": 9,
          "line-opacity": 0.95,
        },
        layout: { "line-cap": "round", "line-join": "round" },
      });
    }
    if (!map.getLayer(lineId)) {
      map.addLayer({
        id: lineId,
        type: "line",
        source: sourceId,
        paint: {
          "line-color": "#ea580c",
          "line-width": 5,
          "line-opacity": 0.95,
        },
        layout: { "line-cap": "round", "line-join": "round" },
      });
    }

    const source = map.getSource(sourceId) as GeoJSONSource | undefined;
    if (!source) return;
    const clearRoute = () => source.setData({ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: [] } });
    if (!selectedCoordinates || !userLocation) {
      clearRoute();
      setRouteSummary(null);
      setRouteLoading(false);
      setRouteError(false);
      return;
    }

    const controller = new AbortController();
    setRouteLoading(true);
    setRouteError(false);
    setRouteSummary(null);
    const origin = `${userLocation.longitude},${userLocation.latitude}`;
    const destination = `${selectedCoordinates[0]},${selectedCoordinates[1]}`;
    void fetch(`https://router.project-osrm.org/route/v1/driving/${origin};${destination}?overview=full&geometries=geojson`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("Itinéraire indisponible");
        return response.json() as Promise<{ code?: string; routes?: Array<{ distance: number; duration: number; geometry: { type?: string; coordinates: [number, number][] } }> }>;
      })
      .then((result) => {
        const route = result.routes?.[0];
        const coordinates = route?.geometry?.coordinates;
        if (result.code !== "Ok" || !route || !Array.isArray(coordinates) || coordinates.length < 2) {
          throw new Error("Itinéraire indisponible");
        }
        source.setData({
          type: "Feature",
          properties: {},
          geometry: { type: "LineString", coordinates },
        });
        setRouteSummary({ distanceKm: route.distance / 1000, durationMin: Math.max(1, Math.round(route.duration / 60)) });
        const bounds = new LngLatBounds();
        coordinates.forEach((point) => bounds.extend(point));
        map.fitBounds(bounds, { padding: { top: 100, right: 70, bottom: 100, left: 70 }, maxZoom: 15, duration: 650 });
      })
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        console.warn("Itinéraire indisponible", error);
        clearRoute();
        setRouteError(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setRouteLoading(false);
      });

    return () => controller.abort();
  }, [ready, selectedRestaurantId, selectedCoordinates?.[0], selectedCoordinates?.[1], userLocation?.latitude?.toFixed(3), userLocation?.longitude?.toFixed(3)]);

  return (
    <div className="relative h-full min-h-0 w-full">
      <div ref={containerRef} className="h-full w-full" />
      {selectedRestaurant && selectedCoordinates && (
        <div className="absolute left-3 right-3 top-3 z-10 flex items-center gap-3 rounded-2xl border bg-background/95 p-3 shadow-lg backdrop-blur sm:left-4 sm:right-auto sm:min-w-72">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
            <MapPin className="size-5" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-semibold">{selectedRestaurant.name}</p>
            <p className="text-xs text-muted-foreground">
              {locationLoading
                ? "Localisation en cours…"
                : !userLocation
                  ? "Activez votre position pour calculer le trajet"
                  : routeLoading
                    ? "Calcul de l’itinéraire…"
                    : routeSummary
                      ? `${routeSummary.distanceKm.toFixed(1)} km · environ ${routeSummary.durationMin} min`
                      : routeError
                        ? "Trajet indisponible pour le moment"
                        : "Votre itinéraire"}
            </p>
          </div>
          {locationLoading ? (
            <span className="shrink-0 rounded-xl bg-muted px-3 py-2 text-xs font-semibold text-muted-foreground">Localisation…</span>
          ) : !userLocation ? (
            <button type="button" onClick={onRequestLocation} className="shrink-0 rounded-xl bg-primary px-3 py-2 text-xs font-semibold text-primary-foreground">Activer</button>
          ) : directionsUrl ? (
            <a href={directionsUrl} target="_blank" rel="noreferrer" className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-primary px-3 py-2 text-xs font-semibold text-primary-foreground">
              <Navigation className="size-3.5" /> Y aller
            </a>
          ) : null}
        </div>
      )}
      <div className="pointer-events-none absolute bottom-3 left-3 flex items-center gap-2 rounded-lg border bg-background/95 px-3 py-2 text-xs shadow-sm">
        <span className="flex size-5 items-center justify-center rounded-full bg-orange-500 text-[10px] font-bold text-white">
          R
        </span>
        Restaurants
        {userLocation && (
          <>
            <span className="mx-1 h-3 border-l" />
            <span className="size-2.5 rounded-full bg-blue-600 ring-2 ring-blue-600/20" />
            GPS ±{Math.round(userLocation.accuracy ?? 0)} m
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
