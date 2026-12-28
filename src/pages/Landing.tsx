import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowRight,
  Bike,
  ChefHat,
  LocateFixed,
  MapPin,
  Search,
  Store,
  Utensils,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  apiClient,
  type MarketplaceMenuItem,
  type MarketplaceRestaurant,
} from "@/lib/api-client";
import { formatFcfa } from "@/lib/chopmboa";
import logo from "@/assets/logo.svg";
import { MarketplaceMap } from "@/components/MarketplaceMap";

interface Coordinates {
  latitude: number;
  longitude: number;
}

interface DishSuggestion {
  item: MarketplaceMenuItem;
  restaurant: MarketplaceRestaurant;
  distance: number | null;
}

const NEARBY_RADIUS_KM = 25;

function normalize(value: string) {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase("fr");
}

function distanceInKm(from: Coordinates, to: Coordinates) {
  const radians = (degrees: number) => (degrees * Math.PI) / 180;
  const latitudeDelta = radians(to.latitude - from.latitude);
  const longitudeDelta = radians(to.longitude - from.longitude);
  const a =
    Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(radians(from.latitude)) *
      Math.cos(radians(to.latitude)) *
      Math.sin(longitudeDelta / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function restaurantDistance(
  restaurant: MarketplaceRestaurant,
  location: Coordinates | null,
) {
  if (
    !location ||
    restaurant.latitude == null ||
    restaurant.longitude == null
  ) {
    return null;
  }
  return distanceInKm(location, {
    latitude: restaurant.latitude,
    longitude: restaurant.longitude,
  });
}

function RestaurantLogo({
  restaurant,
  className = "size-14",
}: {
  restaurant: MarketplaceRestaurant;
  className?: string;
}) {
  return restaurant.logoUrl ? (
    <img
      src={restaurant.logoUrl}
      alt=""
      className={`${className} rounded-xl object-cover`}
    />
  ) : (
    <div
      className={`${className} flex shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary`}
    >
      <Store className="size-6" />
    </div>
  );
}

export default function Landing() {
  const [restaurants, setRestaurants] = useState<MarketplaceRestaurant[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [location, setLocation] = useState<Coordinates | null>(null);
  const [locationLoading, setLocationLoading] = useState(false);
  const [locationTracking, setLocationTracking] = useState(false);
  const [locationMessage, setLocationMessage] = useState<string | null>(null);
  const [city, setCity] = useState("");
  const [query, setQuery] = useState("");
  const [searchFocused, setSearchFocused] = useState(false);
  const [showAllRestaurants, setShowAllRestaurants] = useState(false);
  const [mobileView, setMobileView] = useState<"map" | "list">("map");
  const [selectedRestaurantId, setSelectedRestaurantId] = useState<
    string | null
  >(null);
  const [menuRestaurant, setMenuRestaurant] =
    useState<MarketplaceRestaurant | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const locationRequestInFlight = useRef(false);

  const selectMapRestaurant = useCallback((id: string) => {
    setSelectedRestaurantId(id);
    setMobileView("list");
  }, []);

  const loadMarketplace = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      setRestaurants(await apiClient.marketplace());
    } catch (error) {
      setLoadError(
        error instanceof Error
          ? error.message
          : "Impossible de charger les restaurants.",
      );
    } finally {
      setLoading(false);
    }
  }, []);

  const locateUser = useCallback((startTracking = false) => {
    if (!navigator.geolocation) {
      setLocationMessage(
        "La géolocalisation n’est pas disponible sur cet appareil. Saisissez votre ville pour trouver les restaurants proches.",
      );
      return;
    }

    if (locationRequestInFlight.current) return;
    locationRequestInFlight.current = true;
    if (startTracking) {
      setLocationLoading(true);
      setLocationMessage(null);
    }
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => {
        setLocation({
          latitude: coords.latitude,
          longitude: coords.longitude,
        });
        if (startTracking) {
          setCity("");
          setShowAllRestaurants(false);
          setLocationTracking(true);
        }
        locationRequestInFlight.current = false;
        if (startTracking) {
          setLocationLoading(false);
          setLocationMessage(null);
        }
      },
      (error) => {
        locationRequestInFlight.current = false;
        if (startTracking) setLocationLoading(false);
        if (error.code === error.PERMISSION_DENIED) setLocationTracking(false);
        setLocationMessage(
          error.code === error.PERMISSION_DENIED
            ? "Position non autorisée. Saisissez votre ville ou autorisez la localisation pour voir les restaurants proches."
            : "Position indisponible pour le moment. Saisissez votre ville ou réessayez.",
        );
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: 10_000 },
    );
  }, []);

  useEffect(() => {
    void loadMarketplace();
  }, [loadMarketplace]);

  useEffect(() => {
    if (!locationTracking) return;
    const intervalId = window.setInterval(() => {
      if (document.visibilityState === "visible") locateUser();
    }, 2_000);
    return () => window.clearInterval(intervalId);
  }, [locationTracking, locateUser]);

  const nearbyRestaurants = useMemo(() => {
    const cityQuery = normalize(city.trim());
    const filtered = restaurants
      .map((restaurant) => ({
        restaurant,
        distance: restaurantDistance(restaurant, location),
      }))
      .filter(({ restaurant, distance }) => {
        if (cityQuery) {
          return normalize(restaurant.address ?? "").includes(cityQuery);
        }
        if (location && !showAllRestaurants) {
          return distance != null && distance <= NEARBY_RADIUS_KM;
        }
        return true;
      })
      .sort((a, b) => {
        if (a.distance != null && b.distance != null) {
          return a.distance - b.distance;
        }
        if (a.distance != null) return -1;
        if (b.distance != null) return 1;
        return a.restaurant.name.localeCompare(b.restaurant.name, "fr");
      });

    const search = normalize(query.trim());
    return filtered.filter(({ restaurant }) => {
      if (!search) return true;
      return (
        normalize(restaurant.name).includes(search) ||
        normalize(restaurant.address ?? "").includes(search) ||
        restaurant.menuItems.some(
          (item) =>
            normalize(item.name).includes(search) ||
            normalize(item.description ?? "").includes(search),
        )
      );
    });
  }, [restaurants, location, city, query, showAllRestaurants]);

  const suggestions = useMemo<DishSuggestion[]>(() => {
    const search = normalize(query.trim());
    return nearbyRestaurants
      .flatMap(({ restaurant, distance }) =>
        restaurant.menuItems
          .filter(
            (item) =>
              !search ||
              normalize(item.name).includes(search) ||
              normalize(item.description ?? "").includes(search),
          )
          .map((item) => ({ item, restaurant, distance })),
      )
      .slice(0, 7);
  }, [nearbyRestaurants, query]);

  const selectSuggestion = (suggestion: DishSuggestion) => {
    setQuery(suggestion.item.name);
    setSelectedRestaurantId(suggestion.restaurant.id);
    setMobileView("list");
    setSearchFocused(false);
    searchRef.current?.blur();
  };

  const resetSearch = () => {
    setQuery("");
    setSelectedRestaurantId(null);
    searchRef.current?.focus();
  };

  const activeRestaurant = menuRestaurant;

  return (
    <div className="min-h-screen bg-[#faf9f6] pb-20 text-foreground lg:pb-0">
      <header className="sticky top-0 z-40 border-b border-border/60 bg-background/95 backdrop-blur">
        <div className="mx-auto flex h-14 max-w-7xl items-center justify-between gap-3 px-3 sm:h-16 sm:px-6">
          <a href="/" aria-label="ChopMboa, accueil" className="flex items-center gap-2.5">
            <img src={logo} alt="" className="size-8 rounded-xl sm:size-9" />
            <span className="text-base font-bold tracking-tight sm:text-lg">ChopMboa</span>
          </a>
          <div className="flex items-center gap-2">
            <span className="hidden text-sm text-muted-foreground lg:inline">
              Vous êtes restaurateur ?
            </span>
            <Button asChild variant="ghost" size="sm" className="hidden lg:inline-flex">
              <a href="/restaurateurs">Découvrir la solution</a>
            </Button>
            <Button asChild size="sm" className="hidden h-8 px-3 sm:h-9 sm:px-4 lg:inline-flex">
              <a href="/auth?mode=signin&returnTo=%2Fdashboard">
                <span className="sm:hidden">Pro</span>
                <span className="hidden sm:inline">Connexion pro</span>
                <ArrowRight className="size-4" />
              </a>
            </Button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl px-3 pb-12 pt-3 sm:px-6 sm:pb-16 sm:pt-8">
        <section className="relative overflow-visible rounded-2xl bg-[#17231b] px-3 py-3 text-white shadow-lg shadow-black/10 sm:rounded-3xl sm:px-10 sm:py-10">
          <div className="pointer-events-none absolute inset-0 overflow-hidden rounded-3xl">
            <div className="absolute -right-16 -top-24 size-72 rounded-full bg-primary/20 blur-3xl" />
            <div className="absolute -bottom-40 left-1/3 size-72 rounded-full bg-orange-500/10 blur-3xl" />
          </div>
          <div className="relative z-10 max-w-4xl">
            <div className="mb-2 hidden items-center gap-2 rounded-full border border-white/15 bg-white/10 px-3 py-1 text-[11px] font-medium text-white/85 sm:mb-4 sm:inline-flex sm:py-1.5 sm:text-xs">
              <Utensils className="size-3 text-primary sm:size-3.5" />
              Les bonnes tables autour de vous
            </div>
            <h1 className="max-w-2xl text-lg font-bold leading-tight tracking-tight sm:text-5xl">
              Qu’est-ce qui vous ferait plaisir aujourd’hui ?
            </h1>
            <p className="mt-1.5 hidden max-w-xl text-xs leading-relaxed text-white/70 sm:mt-3 sm:block sm:text-base">
              Trouvez un plat et découvrez les restaurants qui le préparent près
              de vous. Explorez librement, sans créer de compte.
            </p>

            <div className="relative mt-2 max-w-3xl sm:mt-6">
              <div className="flex items-center gap-2 rounded-2xl bg-white p-1.5 pl-3 shadow-lg shadow-black/20 sm:gap-3 sm:p-2 sm:pl-4">
                <Search className="size-5 shrink-0 text-muted-foreground" />
                <Input
                  ref={searchRef}
                  value={query}
                  onChange={(event) => {
                    setQuery(event.target.value);
                    setSelectedRestaurantId(null);
                  }}
                  onFocus={() => setSearchFocused(true)}
                  onBlur={() => setSearchFocused(false)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") setSearchFocused(false);
                  }}
                  placeholder="Un plat, un restaurant… (ex. ndolé)"
                  aria-label="Rechercher un plat ou un restaurant"
                  aria-expanded={searchFocused}
                  className="h-10 border-0 bg-transparent px-0 text-sm text-foreground shadow-none focus-visible:border-0 focus-visible:ring-0 sm:h-11 sm:text-base"
                />
                {query && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label="Effacer la recherche"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={resetSearch}
                  >
                    <X className="size-4" />
                  </Button>
                )}
                <Button
                  type="button"
                  className="h-9 shrink-0 rounded-xl px-2.5 text-xs sm:h-11 sm:px-4 sm:text-sm"
                  onClick={() => {
                    setMobileView("list");
                    setSearchFocused(false);
                    searchRef.current?.blur();
                  }}
                >
                  Rechercher
                </Button>
              </div>

              {searchFocused && suggestions.length > 0 && (
                <div
                  role="listbox"
                  aria-label="Plats disponibles à proximité"
                  className="absolute left-0 right-0 top-full z-30 mt-2 overflow-hidden rounded-2xl border bg-background p-2 text-foreground shadow-xl"
                >
                  <p className="px-3 pb-1 pt-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    {query.trim()
                      ? "Plats disponibles"
                      : location
                        ? "Plats disponibles près de vous"
                        : "Suggestions de plats"}
                  </p>
                  {suggestions.map((suggestion) => (
                    <button
                      key={`${suggestion.restaurant.id}-${suggestion.item.id}`}
                      type="button"
                      role="option"
                      aria-selected={false}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => selectSuggestion(suggestion)}
                      className="flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2.5 text-left transition-colors hover:bg-muted"
                    >
                      <span className="min-w-0">
                        <span className="block truncate text-sm font-semibold">
                          {suggestion.item.name}
                        </span>
                        <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                          {suggestion.restaurant.name}
                          {suggestion.distance != null
                            ? ` · ${suggestion.distance.toFixed(1)} km`
                            : ""}
                        </span>
                      </span>
                      <span className="shrink-0 text-sm font-semibold">
                        {formatFcfa(suggestion.item.priceFcfa)}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="relative z-10 mt-2 flex flex-col gap-2 sm:mt-4 sm:flex-row sm:items-center">
              <div className="flex min-h-7 items-center gap-2 text-[11px] text-white/80 sm:min-h-9 sm:text-sm">
                <MapPin className="size-4 shrink-0 text-primary" />
                {locationLoading ? (
                  <span>Recherche de votre position…</span>
                ) : location ? (
                  <span>Restaurants à moins de {NEARBY_RADIUS_KM} km</span>
                ) : (
                  <span>
                    {locationMessage ?? "Activez la position pour voir les restaurants proches."}
                  </span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2 sm:ml-2">
                {!location && (
                  <label className="sr-only" htmlFor="marketplace-city">
                    Votre ville ou quartier
                  </label>
                )}
                {!location && (
                  <Input
                    id="marketplace-city"
                    value={city}
                    onChange={(event) => setCity(event.target.value)}
                    placeholder="Ville ou quartier"
                    className="h-9 w-44 border-white/20 bg-white/10 text-sm text-white placeholder:text-white/55 focus-visible:border-white/40 focus-visible:ring-white/20"
                  />
                )}
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={locationLoading}
                  onClick={() => locateUser(true)}
                  className="h-9"
                >
                  <LocateFixed className="size-4" />
                  {locationLoading
                    ? "Localisation…"
                    : locationTracking
                      ? "Actualiser ma position · suivi actif"
                      : location
                        ? "Actualiser ma position"
                        : "Me localiser"}
                </Button>
              </div>
            </div>
          </div>
        </section>

        <section className="mt-5 sm:mt-8">
          <div className="mb-3 flex flex-wrap items-end justify-between gap-2 sm:mb-4 sm:gap-3">
            <div>
              <p className="hidden text-xs font-semibold uppercase tracking-[0.16em] text-primary sm:block">
                Le marketplace
              </p>
              <h2 className="text-lg font-bold tracking-tight sm:mt-1 sm:text-2xl">
                {query.trim()
                  ? `Résultats pour « ${query.trim()} »`
                  : city.trim()
                    ? `Restaurants à ${city.trim()}`
                    : location
                      ? "Restaurants près de vous"
                      : "Restaurants à découvrir"}
              </h2>
              <p className="mt-0.5 text-xs text-muted-foreground sm:mt-1 sm:text-sm">
                {loading
                  ? "Chargement des restaurants et des menus…"
                  : `${nearbyRestaurants.length} restaurant${nearbyRestaurants.length > 1 ? "s" : ""} trouvé${nearbyRestaurants.length > 1 ? "s" : ""}${location && !showAllRestaurants && !city.trim() ? ` dans un rayon de ${NEARBY_RADIUS_KM} km` : ""}`}
              </p>
            </div>
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              {location && !city.trim() && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-8"
                  onClick={() => setShowAllRestaurants((value) => !value)}
                >
                  {showAllRestaurants
                    ? "Restaurants proches"
                    : "Voir tout le marché"}
                </Button>
              )}
            </div>
          </div>

          {loadError && (
            <div
              role="alert"
              className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/30 bg-destructive/5 p-4 text-sm"
            >
              <span>{loadError}</span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void loadMarketplace()}
              >
                Réessayer
              </Button>
            </div>
          )}

          <div className="grid gap-3 sm:gap-5 lg:grid-cols-[minmax(0,1.25fr)_minmax(350px,0.75fr)]">
            <div className={`${mobileView === "map" ? "block" : "hidden"} order-1 h-[min(76dvh,820px)] min-h-[500px] overflow-hidden rounded-2xl border bg-muted/40 shadow-sm lg:sticky lg:top-20 lg:block lg:h-[calc(100vh-6rem)] lg:min-h-[620px]`}>
              <MarketplaceMap
                restaurants={nearbyRestaurants.map((result) => result.restaurant)}
                userLocation={location}
                selectedRestaurantId={selectedRestaurantId}
                onSelectRestaurant={selectMapRestaurant}
              />
            </div>

            <div className={`${mobileView === "list" ? "block" : "hidden"} order-2 min-w-0 lg:block`}>
              {loading && restaurants.length === 0 ? (
                <div className="grid gap-3">
                  {[0, 1, 2].map((item) => (
                    <div
                      key={item}
                      className="h-32 animate-pulse rounded-2xl border bg-card"
                    />
                  ))}
                </div>
              ) : nearbyRestaurants.length > 0 ? (
                <div className="grid gap-3">
                  {nearbyRestaurants.map(({ restaurant, distance }) => {
                    const queryText = normalize(query.trim());
                    const matchingDishes = queryText
                      ? restaurant.menuItems.filter(
                          (item) =>
                            normalize(item.name).includes(queryText) ||
                            normalize(item.description ?? "").includes(queryText),
                        )
                      : [];
                    const matchingItems =
                      matchingDishes.length > 0
                        ? matchingDishes
                        : restaurant.menuItems.slice(0, 1);
                    const selected = selectedRestaurantId === restaurant.id;

                    return (
                      <article
                        key={restaurant.id}
                        id={`restaurant-${restaurant.id}`}
                        onMouseEnter={() => setSelectedRestaurantId(restaurant.id)}
                        onMouseLeave={() => setSelectedRestaurantId(null)}
                        className={`rounded-2xl border bg-card p-3 shadow-sm transition-all sm:p-4 ${selected ? "border-primary/50 ring-2 ring-primary/10" : "hover:border-primary/30 hover:shadow-md"}`}
                      >
                        <div className="flex items-start gap-3">
                          <RestaurantLogo
                            restaurant={restaurant}
                            className="size-11 sm:size-14"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-start justify-between gap-2">
                              <div className="min-w-0">
                                <h3 className="truncate font-bold">
                                  {restaurant.name}
                                </h3>
                                <p className="mt-1 flex items-center gap-1 text-xs text-muted-foreground">
                                  <MapPin className="size-3 shrink-0" />
                                  <span className="truncate">
                                    {restaurant.address || "Adresse non renseignée"}
                                  </span>
                                </p>
                              </div>
                              {distance != null && (
                                <span className="shrink-0 rounded-full bg-primary/10 px-2.5 py-1 text-xs font-semibold text-primary">
                                  {distance.toFixed(1)} km
                                </span>
                              )}
                            </div>
                          </div>
                        </div>

                        {restaurant.description && (
                          <p className="mt-2 hidden line-clamp-2 text-sm text-muted-foreground sm:block">
                            {restaurant.description}
                          </p>
                        )}

                        <div className="mt-2 space-y-2 sm:mt-3">
                          {matchingItems.length > 0 ? (
                            matchingItems.map((item) => (
                              <button
                                key={item.id}
                                type="button"
                                onClick={() => {
                                  setSelectedRestaurantId(restaurant.id);
                                  setMenuRestaurant(restaurant);
                                }}
                                className="flex w-full items-center justify-between gap-3 rounded-xl bg-muted/60 px-3 py-2 text-left transition-colors hover:bg-primary/10"
                              >
                                <span className="flex min-w-0 items-center gap-2 text-sm">
                                  <ChefHat className="size-4 shrink-0 text-primary" />
                                  <span className="truncate">{item.name}</span>
                                </span>
                                <span className="shrink-0 text-sm font-semibold">
                                  {formatFcfa(item.priceFcfa)}
                                </span>
                              </button>
                            ))
                          ) : (
                            <p className="text-sm text-muted-foreground">
                              Aucun plat disponible pour le moment.
                            </p>
                          )}
                        </div>

                        <div className="mt-2 flex items-center justify-between gap-3 border-t pt-2 sm:mt-3 sm:pt-3">
                          <span className="text-[11px] text-muted-foreground sm:text-xs">
                            {restaurant.menuItems.length} plat
                            {restaurant.menuItems.length > 1 ? "s" : ""} au menu
                          </span>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => setMenuRestaurant(restaurant)}
                          >
                            Voir le menu <ArrowRight className="size-3.5" />
                          </Button>
                        </div>
                      </article>
                    );
                  })}
                </div>
              ) : (
                !loadError && (
                  <div className="flex min-h-64 flex-col items-center justify-center rounded-2xl border border-dashed bg-card px-6 text-center">
                    <div className="flex size-12 items-center justify-center rounded-2xl bg-primary/10 text-primary">
                      {query.trim() ? (
                        <Search className="size-5" />
                      ) : (
                        <Bike className="size-5" />
                      )}
                    </div>
                    <h3 className="mt-4 font-semibold">
                      {restaurants.length === 0
                        ? "Aucun restaurant disponible pour le moment"
                        : query.trim()
                          ? "Aucun plat ou restaurant trouvé"
                          : city.trim()
                            ? "Aucun restaurant trouvé dans cette zone"
                            : "Aucun restaurant à proximité"}
                    </h3>
                    <p className="mt-1 max-w-sm text-sm text-muted-foreground">
                      {restaurants.length === 0
                        ? "Les restaurants apparaîtront ici dès qu’ils auront publié leur menu."
                        : query.trim()
                          ? "Essayez un autre plat ou un autre nom de restaurant."
                          : "Essayez une autre ville ou élargissez la recherche à tout le marketplace."}
                    </p>
                    {location && !showAllRestaurants && !query.trim() && (
                      <Button
                        type="button"
                        variant="outline"
                        className="mt-4"
                        onClick={() => setShowAllRestaurants(true)}
                      >
                        Voir tout le marché
                      </Button>
                    )}
                  </div>
                )
              )}
            </div>
          </div>
        </section>
      </main>

      <footer className="border-t bg-background">
        <div className="mx-auto flex max-w-7xl flex-col gap-3 px-4 py-6 text-sm text-muted-foreground sm:flex-row sm:items-center sm:justify-between sm:px-6">
          <a href="/" className="flex items-center gap-2 font-semibold text-foreground">
            <img src={logo} alt="" className="size-6 rounded-md" />
            ChopMboa
          </a>
          <p>Yaoundé · Douala · Cameroun</p>
          <a
            href="/restaurateurs"
            className="hover:text-foreground"
          >
            Espace restaurateur
          </a>
        </div>
      </footer>

      <Dialog
        open={activeRestaurant != null}
        onOpenChange={(open) => {
          if (!open) setMenuRestaurant(null);
        }}
      >
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-xl">
          {activeRestaurant && (
            <>
              <DialogHeader>
                <div className="flex items-center gap-3 pr-7">
                  <RestaurantLogo
                    restaurant={activeRestaurant}
                    className="size-12"
                  />
                  <div className="min-w-0">
                    <DialogTitle>{activeRestaurant.name}</DialogTitle>
                    <DialogDescription className="mt-1">
                      {activeRestaurant.address || "Adresse non renseignée"}
                    </DialogDescription>
                  </div>
                </div>
                {activeRestaurant.description && (
                  <p className="pt-2 text-sm text-muted-foreground">
                    {activeRestaurant.description}
                  </p>
                )}
              </DialogHeader>
              <div className="divide-y rounded-xl border">
                {activeRestaurant.menuItems.length > 0 ? (
                  activeRestaurant.menuItems.map((item) => (
                    <div
                      key={item.id}
                      className="flex items-center gap-3 p-3"
                    >
                      {item.imageUrl ? (
                        <img
                          src={item.imageUrl}
                          alt=""
                          className="size-14 shrink-0 rounded-lg object-cover"
                        />
                      ) : (
                        <div className="flex size-14 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                          <Utensils className="size-5" />
                        </div>
                      )}
                      <div className="min-w-0 flex-1">
                        <p className="font-semibold">{item.name}</p>
                        {item.description && (
                          <p className="mt-0.5 text-sm text-muted-foreground">
                            {item.description}
                          </p>
                        )}
                      </div>
                      <span className="shrink-0 text-sm font-semibold">
                        {formatFcfa(item.priceFcfa)}
                      </span>
                    </div>
                  ))
                ) : (
                  <p className="p-5 text-center text-sm text-muted-foreground">
                    Aucun plat disponible pour le moment.
                  </p>
                )}
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>

      <nav
        aria-label="Navigation du marketplace"
        className="fixed inset-x-0 bottom-0 z-40 border-t bg-background/95 px-4 pt-2 shadow-[0_-6px_24px_rgba(0,0,0,0.08)] backdrop-blur lg:hidden"
        style={{ paddingBottom: "max(env(safe-area-inset-bottom), 0.75rem)" }}
      >
        <div className="mx-auto grid max-w-lg grid-cols-2 gap-2">
          <button
            type="button"
            aria-pressed={mobileView === "map"}
            onClick={() => setMobileView("map")}
            className={`flex h-11 items-center justify-center gap-2 rounded-xl text-sm font-semibold transition-colors ${mobileView === "map" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted"}`}
          >
            <MapPin className="size-4" />
            Carte
          </button>
          <button
            type="button"
            aria-pressed={mobileView === "list"}
            onClick={() => setMobileView("list")}
            className={`flex h-11 items-center justify-center gap-2 rounded-xl text-sm font-semibold transition-colors ${mobileView === "list" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted"}`}
          >
            <Store className="size-4" />
            Restaurants ({nearbyRestaurants.length})
          </button>
        </div>
      </nav>
    </div>
  );
}
