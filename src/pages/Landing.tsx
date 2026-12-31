import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMatch, useNavigate } from "react-router";
import {
  ArrowLeft,
  ArrowRight,
  Bike,
  ChefHat,
  CircleCheck,
  LocateFixed,
  Loader2,
  LogOut,
  Minus,
  MapPin,
  Navigation,
  PackageCheck,
  Phone,
  Plus,
  Search,
  ShoppingBag,
  Star,
  Store,
  Truck,
  User,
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
  type CustomerSession,
  type MarketplaceMenuItem,
  type MarketplaceRestaurant,
} from "@/lib/api-client";
import { formatFcfa } from "@/lib/chopmboa";
import { api, useAction } from "@/lib/neon-actions";
import { toast } from "sonner";
import logo from "@/assets/logo.svg";
import { MarketplaceMap } from "@/components/MarketplaceMap";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  CustomerAccountDialog,
  CustomerOrdersDialog,
} from "@/components/CustomerAccountDialog";

interface Coordinates {
  latitude: number;
  longitude: number;
  accuracy?: number;
}

interface DishSuggestion {
  item: MarketplaceMenuItem;
  restaurant: MarketplaceRestaurant;
  distance: number | null;
}

const NEARBY_RADIUS_KM = 25;

type MarketplaceMode = "all" | "open" | "delivery" | "pickup";
type BasketLine = { restaurantId: string; itemId: string; quantity: number };
type MarketplaceOrder = { id: string; orderNumber: string; totalFcfa: number; restaurant: MarketplaceRestaurant; orderType: "delivery" | "takeout"; paymentMethod: "cash" | "mobile_money" };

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

/** Même règle que le serveur : base jusqu'à deliveryBaseKm, puis + perKm par km commencé, arrondi supérieur. */
function estimateDeliveryFee(restaurant: MarketplaceRestaurant | null, location: Coordinates | null) {
  if (!restaurant) return 0;
  const base = Math.max(0, Number(restaurant.deliveryFeeFcfa ?? 0));
  if (base <= 0) return 0;
  const baseKm = Number(restaurant.deliveryBaseKm ?? 2.5) || 2.5;
  const perKm = Math.max(0, Number(restaurant.deliveryPerKmFcfa ?? 150));
  const step = Math.max(5, Number(restaurant.deliveryRoundStepFcfa ?? 25));
  const straight = restaurantDistance(restaurant, location);
  const distanceKm = straight != null ? straight * 1.3 : 0;
  const extraKm = distanceKm > baseKm ? Math.ceil(Math.round((distanceKm - baseKm) * 100) / 100) : 0;
  let fee = base + extraKm * perKm;
  const nightSurcharge = Math.max(0, Number(restaurant.deliveryNightSurchargeFcfa ?? 0));
  const doualaHour = new Date(Date.now() + 60 * 60_000).getUTCHours();
  if (nightSurcharge > 0 && (doualaHour >= 21 || doualaHour < 6)) fee += nightSurcharge;
  return Math.ceil(fee / step) * step;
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
  const [locationFocusVersion, setLocationFocusVersion] = useState(0);
  const [locationLoading, setLocationLoading] = useState(false);
  const [locationTracking, setLocationTracking] = useState(false);
  const [geocodingCity, setGeocodingCity] = useState(false);
  const [locationMessage, setLocationMessage] = useState<string | null>(null);
  const [city, setCity] = useState("");
  const [query, setQuery] = useState("");
  const [searchFocused, setSearchFocused] = useState(false);
  const [showAllRestaurants, setShowAllRestaurants] = useState(false);
  const [mobileView, setMobileView] = useState<"map" | "list">("map");
  const [restaurantDrawerOpen, setRestaurantDrawerOpen] = useState(false);
  const [selectedRestaurantId, setSelectedRestaurantId] = useState<
    string | null
  >(null);
  const [mapSelectionVersion, setMapSelectionVersion] = useState(0);
  const [basketOpen, setBasketOpen] = useState(false);
  const [pendingReplace, setPendingReplace] = useState<{
    restaurant: MarketplaceRestaurant;
    item: MarketplaceMenuItem;
  } | null>(null);
  const [marketplaceMode, setMarketplaceMode] = useState<MarketplaceMode>("all");
  const [basket, setBasket] = useState<BasketLine[]>([]);
  const [checkoutOpen, setCheckoutOpen] = useState(false);
  const [orderDialogOpen, setOrderDialogOpen] = useState(false);
  const [orderMode, setOrderMode] = useState<"delivery" | "takeout">("delivery");
  const [customerName, setCustomerName] = useState("");
  const [customerPhone, setCustomerPhone] = useState("");
  const [deliveryAddress, setDeliveryAddress] = useState("");
  const [deliveryAddressFromGps, setDeliveryAddressFromGps] = useState(false);
  const [deliveryNote, setDeliveryNote] = useState("");
  const [paymentMethod, setPaymentMethod] = useState<"cash" | "mobile_money">("cash");
  const [checkoutPending, setCheckoutPending] = useState(false);
  const [placedOrder, setPlacedOrder] = useState<MarketplaceOrder | null>(null);
  const [orderStatus, setOrderStatus] = useState<string>("pending");
  const [orderReview, setOrderReview] = useState<{ rating: number; comment: string | null } | null>(null);
  const [reviewRating, setReviewRating] = useState(0);
  const [reviewComment, setReviewComment] = useState("");
  const [reviewPending, setReviewPending] = useState(false);
  const [customer, setCustomer] = useState<CustomerSession | null>(null);
  const [accountDialogOpen, setAccountDialogOpen] = useState(false);
  const [accountFromOrder, setAccountFromOrder] = useState(false);
  const [ordersDialogOpen, setOrdersDialogOpen] = useState(false);
  const createOrder = useAction(api.orders.create);
  const navigate = useNavigate();
  const restaurantMatch = useMatch("/r/:restaurantId");
  const searchRef = useRef<HTMLInputElement>(null);
  const locationRequestInFlight = useRef(false);
  const LOCATION_AUTHORIZED_KEY = "chopmboa_location_authorized";

  const openRestaurantFromMap = useCallback((id: string) => {
    setSelectedRestaurantId(id);
    navigate(`/r/${id}`);
  }, [navigate]);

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

  const autoLocate = useCallback(() => {
    if (!navigator.geolocation || !window.isSecureContext) return;
    if (locationRequestInFlight.current) return;
    locationRequestInFlight.current = true;
    setLocationLoading(true);
    setLocationMessage(null);
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => {
        setLocation({ latitude: coords.latitude, longitude: coords.longitude, accuracy: coords.accuracy });
        setCity("");
        setShowAllRestaurants(false);
        setLocationTracking(true);
        setLocationFocusVersion((version) => version + 1);
        try { window.localStorage.setItem(LOCATION_AUTHORIZED_KEY, "1"); } catch { /* ignore */ }
        locationRequestInFlight.current = false;
        setLocationLoading(false);
        setLocationMessage(null);
      },
      (error) => {
        locationRequestInFlight.current = false;
        setLocationLoading(false);
        if (error.code === error.PERMISSION_DENIED) {
          try { window.localStorage.removeItem(LOCATION_AUTHORIZED_KEY); } catch { /* ignore */ }
          setLocationTracking(false);
          setLocationMessage("Position non autorisée. Saisissez votre ville ou autorisez la localisation pour voir les restaurants proches.");
        } else {
          setLocationMessage("Position indisponible pour le moment. Saisissez votre ville ou réessayez.");
        }
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: 30_000 },
    );
  }, []);

  const locateUser = useCallback((startTracking = false) => {
    if (!navigator.geolocation) {
      setLocationMessage(
        "La géolocalisation n’est pas disponible sur cet appareil. Saisissez votre ville pour trouver les restaurants proches.",
      );
      return;
    }

    if (!window.isSecureContext) {
      setLocationMessage("La localisation nécessite une connexion HTTPS. Ouvrez ChopMboa avec son adresse sécurisée, puis réessayez.");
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
          accuracy: coords.accuracy,
        });
        if (startTracking) {
          setCity("");
          setShowAllRestaurants(false);
          setLocationTracking(true);
          setLocationFocusVersion((version) => version + 1);
          try { window.localStorage.setItem(LOCATION_AUTHORIZED_KEY, "1"); } catch { /* ignore */ }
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
        if (error.code === error.PERMISSION_DENIED) {
          try { window.localStorage.removeItem(LOCATION_AUTHORIZED_KEY); } catch { /* ignore */ }
          setLocationTracking(false);
        }
        setLocationMessage(
          error.code === error.PERMISSION_DENIED
            ? "Position non autorisée. Saisissez votre ville ou autorisez la localisation pour voir les restaurants proches."
            : "Position indisponible pour le moment. Saisissez votre ville ou réessayez.",
        );
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: 30_000 },
    );
  }, []);

  const geocodeCity = useCallback(async () => {
    const trimmed = city.trim();
    if (!trimmed) return;
    setGeocodingCity(true);
    setLocationMessage(null);
    try {
      const response = await fetch(
        `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(trimmed + ", Cameroun")}&format=json&limit=1`,
        { headers: { "Accept-Language": "fr" } },
      );
      if (!response.ok) throw new Error("Géocodage indisponible");
      const results = (await response.json()) as Array<{ lat: string; lon: string; display_name: string }>;
      if (!results.length) {
        setLocationMessage(`Ville « ${trimmed} » introuvable. Essayez un autre nom.`);
        return;
      }
      const { lat, lon } = results[0];
      setLocation({ latitude: Number(lat), longitude: Number(lon), accuracy: 5000 });
      setLocationTracking(false);
      setLocationFocusVersion((version) => version + 1);
      setLocationMessage(`Position définie sur ${results[0].display_name.split(",")[0]}.`);
    } catch {
      setLocationMessage("Impossible de localiser cette ville pour le moment. Réessayez.");
    } finally {
      setGeocodingCity(false);
    }
  }, [city]);

  const fillDeliveryAddressFromLocation = useCallback(async () => {
    if (!location) {
      setLocationMessage("Activez d’abord votre position pour remplir l’adresse de livraison.");
      return;
    }
    const fallback = `${location.latitude.toFixed(5)}, ${location.longitude.toFixed(5)}`;
    setDeliveryAddress(fallback);
    setDeliveryAddressFromGps(true);
    try {
      const response = await fetch(
        `https://nominatim.openstreetmap.org/reverse?lat=${location.latitude}&lon=${location.longitude}&format=json`,
        { headers: { "Accept-Language": "fr" } },
      );
      if (response.ok) {
        const data = (await response.json()) as { display_name?: string };
        if (data.display_name) setDeliveryAddress(data.display_name);
      }
    } catch { /* garde les coordonnées */ }
  }, [location]);

  const selectMapRestaurant = useCallback((id: string) => {
    setSelectedRestaurantId(id);
    setMapSelectionVersion((version) => version + 1);
  }, []);

  const showRestaurantRoute = useCallback((id: string) => {
    setSelectedRestaurantId(id);
    setMapSelectionVersion((version) => version + 1);
    setMobileView("map");
    if (!location) locateUser(true);
  }, [location, locateUser]);

  useEffect(() => {
    void loadMarketplace();
  }, [loadMarketplace]);

  // Localisation automatique dès que la permission est déjà accordée (sans clic).
  useEffect(() => {
    let permission: PermissionStatus | null = null;
    const trySilent = () => {
      try {
        if (window.localStorage.getItem(LOCATION_AUTHORIZED_KEY) === "1") autoLocate();
      } catch { /* ignore */ }
    };
    const handleState = (state: PermissionState) => {
      if (state === "granted") {
        autoLocate();
      } else if (state === "denied") {
        try { window.localStorage.removeItem(LOCATION_AUTHORIZED_KEY); } catch { /* ignore */ }
        setLocationTracking(false);
        setLocationMessage("Position non autorisée. Saisissez votre ville ou autorisez la localisation pour voir les restaurants proches.");
      }
      // "prompt" : on garde le bouton (clic obligatoire pour demander la permission).
    };

    (async () => {
      if (navigator.permissions && typeof navigator.permissions.query === "function") {
        try {
          permission = await navigator.permissions.query({ name: "geolocation" as PermissionName });
          handleState(permission.state);
          permission.onchange = () => { if (permission) handleState(permission.state); };
          return;
        } catch { /* repli ci-dessous */ }
      }
      trySilent();
    })();

    return () => {
      if (permission) permission.onchange = null;
    };
  }, [autoLocate]);

  useEffect(() => {
    let active = true;
    void apiClient.customerMe()
      .then(({ customer: current }) => { if (active) setCustomer(current); })
      .catch(() => { /* visiteur sans compte client */ });
    return () => { active = false; };
  }, []);

  // Un client connecté retrouve son nom et son téléphone dans le formulaire de commande.
  useEffect(() => {
    if (!customer) return;
    setCustomerName((current) => current || customer.name || "");
    setCustomerPhone((current) => current || customer.phone || "");
  }, [customer]);

  const handleCustomerSignOut = async () => {
    try {
      await apiClient.customerSignOut();
      setCustomer(null);
      toast.success("Vous êtes déconnecté.");
    } catch {
      toast.error("La déconnexion a échoué. Réessayez.");
    }
  };

  useEffect(() => {
    if (!locationTracking) return;
    const mapVisible = mobileView === "map" || window.matchMedia("(min-width: 1024px)").matches;
    if (!mapVisible || !navigator.geolocation) return;

    const watchId = navigator.geolocation.watchPosition(
      ({ coords }) => {
        setLocation({ latitude: coords.latitude, longitude: coords.longitude, accuracy: coords.accuracy });
        setLocationMessage(null);
      },
      (error) => {
        if (error.code === error.PERMISSION_DENIED) {
          setLocationTracking(false);
          setLocationMessage("La permission de localisation a été bloquée. Autorisez la position dans les réglages du navigateur, puis réessayez.");
        }
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: 30_000 },
    );
    return () => navigator.geolocation.clearWatch(watchId);
  }, [locationTracking, mobileView]);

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

  const visibleRestaurants = useMemo(
    () => nearbyRestaurants.filter(({ restaurant }) => {
      if (marketplaceMode === "open") return restaurant.acceptingOrders;
      if (marketplaceMode === "delivery") return restaurant.acceptingOrders && restaurant.deliveryEnabled;
      if (marketplaceMode === "pickup") return restaurant.acceptingOrders && restaurant.pickupEnabled;
      return true;
    }),
    [nearbyRestaurants, marketplaceMode],
  );

  const basketRestaurant = basket.length
    ? restaurants.find((restaurant) => restaurant.id === basket[0].restaurantId) ?? null
    : null;
  const basketItems = basket.flatMap((line) => {
    const restaurant = restaurants.find((candidate) => candidate.id === line.restaurantId);
    const item = restaurant?.menuItems.find((candidate) => candidate.id === line.itemId);
    return item && restaurant ? [{ ...line, item, restaurant }] : [];
  });
  const basketCount = basket.reduce((count, line) => count + line.quantity, 0);
  const basketSubtotal = basketItems.reduce((sum, line) => sum + line.item.priceFcfa * line.quantity, 0);
  const deliveryFee = orderMode === "delivery" ? estimateDeliveryFee(basketRestaurant, location) : 0;
  const basketTotal = basketSubtotal + deliveryFee;

  const addToBasket = (restaurant: MarketplaceRestaurant, item: MarketplaceMenuItem) => {
    if (!restaurant.acceptingOrders) {
      toast.error("Ce restaurant ne prend pas de commandes actuellement.");
      return;
    }
    if (!restaurant.deliveryEnabled && !restaurant.pickupEnabled) {
      toast.error("Ce restaurant ne propose pas encore de commande en ligne.");
      return;
    }
    setBasket((current) => {
      // Un panier ne contient que des plats d'un seul restaurant.
      if (current.length && current[0].restaurantId !== restaurant.id) return current;
      const existing = current.find((line) => line.itemId === item.id);
      return existing
        ? current.map((line) => line.itemId === item.id ? { ...line, quantity: line.quantity + 1 } : line)
        : [...current, { restaurantId: restaurant.id, itemId: item.id, quantity: 1 }];
    });
  };

  // Clic sur un plat : ajoute au panier et ouvre directement le panier.
  const addDishToBasket = (restaurant: MarketplaceRestaurant, item: MarketplaceMenuItem) => {
    if (!restaurant.acceptingOrders) {
      toast.error("Ce restaurant ne prend pas de commandes actuellement.");
      return;
    }
    if (!restaurant.deliveryEnabled && !restaurant.pickupEnabled) {
      toast.error("Ce restaurant ne propose pas encore de commande en ligne.");
      return;
    }
    if (basket.length && basket[0].restaurantId !== restaurant.id) {
      setPendingReplace({ restaurant, item });
      return;
    }
    addToBasket(restaurant, item);
    setBasketOpen(true);
  };

  const confirmReplaceBasket = () => {
    if (!pendingReplace) return;
    setBasket([{ restaurantId: pendingReplace.restaurant.id, itemId: pendingReplace.item.id, quantity: 1 }]);
    setPendingReplace(null);
    setBasketOpen(true);
  };

  const changeBasketQuantity = (itemId: string, delta: number) => {
    setBasket((current) => current
      .map((line) => line.itemId === itemId ? { ...line, quantity: line.quantity + delta } : line)
      .filter((line) => line.quantity > 0));
  };

  const submitMarketplaceOrder = async () => {
    if (!basketRestaurant || basketItems.length === 0 || !customerName.trim()) return;
    if (orderMode === "delivery" && !deliveryAddress.trim() && location) {
      await fillDeliveryAddressFromLocation();
    }
    if (orderMode === "delivery" && !deliveryAddress.trim()) {
      toast.error("Indique l’adresse de livraison ou activez votre position.");
      return;
    }
    setCheckoutPending(true);
    try {
      const result = await createOrder({
        restaurantId: basketRestaurant.id,
        orderType: orderMode,
        customerName: customerName.trim(),
        customerPhone: customerPhone.trim() || undefined,
        deliveryAddress: orderMode === "delivery" ? deliveryAddress.trim() : undefined,
        deliveryNote: deliveryNote.trim() || undefined,
        paymentMethod,
        items: basketItems.map(({ item, quantity }) => ({ menuItemId: item.id, quantity })),
      }) as { id: string; order_number: string; total_fcfa: number; payment_method: "cash" | "mobile_money" };
      setPlacedOrder({ id: result.id, orderNumber: result.order_number, totalFcfa: Number(result.total_fcfa), restaurant: basketRestaurant, orderType: orderMode, paymentMethod: result.payment_method });
      setOrderDialogOpen(true);
      setOrderStatus("pending");
      setOrderReview(null);
      setReviewRating(0);
      setReviewComment("");
      setBasket([]);
      setCheckoutOpen(false);
      setBasketOpen(false);
      navigate("/");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "La commande n’a pas pu être envoyée.");
    } finally {
      setCheckoutPending(false);
    }
  };

  const submitReview = async () => {
    if (!placedOrder || reviewRating < 1 || reviewPending) return;
    setReviewPending(true);
    try {
      await apiClient.reviewMarketplaceOrder({ orderId: placedOrder.id, rating: reviewRating, comment: reviewComment.trim() });
      setOrderReview({ rating: reviewRating, comment: reviewComment.trim() || null });
      toast.success("Merci pour ton avis !");
      void loadMarketplace();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Impossible d’enregistrer cet avis.");
    } finally {
      setReviewPending(false);
    }
  };

  useEffect(() => {
    if (!placedOrder) return;
    let active = true;
    const refresh = async () => {
      try {
        const current = await apiClient.marketplaceOrder(placedOrder.id);
        if (!active) return;
        setOrderStatus(current.status);
        setOrderReview(current.review);
      } catch { /* Le suivi réessaiera au prochain cycle. */ }
    };
    void refresh();
    const interval = window.setInterval(() => void refresh(), 8_000);
    return () => { active = false; window.clearInterval(interval); };
  }, [placedOrder?.id]);

  useEffect(() => {
    if (mobileView !== "list" || !selectedRestaurantId) return;
    document.getElementById(`restaurant-${selectedRestaurantId}`)?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [mobileView, selectedRestaurantId]);

  const suggestions = useMemo<DishSuggestion[]>(() => {
    const search = normalize(query.trim());
    return visibleRestaurants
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
  }, [visibleRestaurants, query]);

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

  const restaurantListContent = (
    <>
              {loading && restaurants.length === 0 ? (
                <div className="grid gap-3">
                  {[0, 1, 2].map((item) => (
                    <div
                      key={item}
                      className="h-32 animate-pulse rounded-2xl border bg-card"
                    />
                  ))}
                </div>
              ) : visibleRestaurants.length > 0 ? (
                <div className="grid gap-3">
                  {visibleRestaurants.map(({ restaurant, distance }) => {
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
                                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                                  <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${restaurant.acceptingOrders ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" : "bg-muted text-muted-foreground"}`}>
                                    {restaurant.acceptingOrders ? "Commandes ouvertes" : "Fermé"}
                                  </span>
                                  {restaurant.averageRating != null && restaurant.reviewCount > 0 ? (
                                    <span className="inline-flex items-center gap-1 text-[11px] font-semibold">
                                      <Star className="size-3 fill-amber-400 text-amber-500" /> {restaurant.averageRating.toFixed(1)}
                                      <span className="font-normal text-muted-foreground">({restaurant.reviewCount})</span>
                                    </span>
                                  ) : <span className="text-[10px] text-muted-foreground">Sans avis</span>}
                                </div>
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

                        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-muted-foreground sm:mt-3 sm:text-xs">
                          {restaurant.deliveryEnabled && <span className="inline-flex items-center gap-1"><Truck className="size-3" /> Livraison · {restaurant.deliveryEtaMin} min · {restaurant.deliveryFeeFcfa ? `dès ${formatFcfa(restaurant.deliveryFeeFcfa)}` : "gratuite"}</span>}
                          {restaurant.pickupEnabled && <span className="inline-flex items-center gap-1"><PackageCheck className="size-3" /> Retrait</span>}
                        </div>

                        <div className="mt-2 space-y-2 sm:mt-3">
                          {matchingItems.length > 0 ? (
                            matchingItems.map((item) => (
                              <div
                                key={item.id}
                                className="flex w-full items-center gap-2 rounded-xl bg-muted/60 px-2 py-1.5"
                              >
                                {item.imageUrl ? <img src={item.imageUrl} alt="" className="size-9 shrink-0 rounded-lg object-cover" /> : <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary"><ChefHat className="size-4" /></span>}
                                <button type="button" onClick={() => addDishToBasket(restaurant, item)} className="min-w-0 flex-1 text-left">
                                  <span className="block truncate text-xs font-medium">{item.name}</span>
                                  <span className="text-[11px] font-semibold">{formatFcfa(item.priceFcfa)}</span>
                                </button>
                                <Button type="button" size="icon" variant="outline" className="size-8 shrink-0 rounded-full" aria-label={`Ajouter ${item.name} au panier`} disabled={!restaurant.acceptingOrders} onClick={() => addDishToBasket(restaurant, item)}><Plus className="size-4" /></Button>
                              </div>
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
                          <div className="flex items-center gap-1">
                            <Button type="button" variant="ghost" size="sm" className="h-8 px-2 text-xs" onClick={() => showRestaurantRoute(restaurant.id)}><Navigation className="size-3.5" /> Itinéraire</Button>
                            <Button type="button" variant="ghost" size="sm" className="h-8 px-2 text-xs" onClick={() => navigate(`/r/${restaurant.id}`)}>Menu <ArrowRight className="size-3.5" /></Button>
                          </div>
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
    </>
  );

  const activeRestaurantId = restaurantMatch?.params.restaurantId ?? null;
  const activeRestaurant = activeRestaurantId
    ? restaurants.find((restaurant) => restaurant.id === activeRestaurantId) ?? null
    : null;

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-[#faf9f6] text-foreground">
      <header className="sticky top-0 z-40 border-b border-border/60 bg-background/95 backdrop-blur">
        <div className="mx-auto flex h-14 w-full max-w-[1600px] shrink-0 items-center justify-between gap-3 px-3 sm:h-16 sm:px-6 lg:px-8">
          <a href="/" aria-label="ChopMboa, accueil" className="flex items-center gap-2.5">
            <img src={logo} alt="" className="size-8 rounded-xl sm:size-9" />
            <span className="text-base font-bold tracking-tight sm:text-lg">ChopMboa</span>
          </a>
          <div className="flex items-center gap-2">
            {customer ? (
              <>
                <span className="hidden text-sm text-muted-foreground md:inline">
                  Bonjour {customer.name.split(" ")[0]}
                </span>
                <Button type="button" variant="ghost" size="sm" onClick={() => setOrdersDialogOpen(true)}>
                  <PackageCheck className="size-4" />
                  <span className="hidden sm:inline">Mes commandes</span>
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="Se déconnecter"
                  title="Se déconnecter"
                  onClick={() => void handleCustomerSignOut()}
                >
                  <LogOut className="size-4" />
                </Button>
              </>
            ) : (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => { setAccountFromOrder(false); setAccountDialogOpen(true); }}
              >
                <User className="size-4" />
                <span className="hidden sm:inline">Se connecter</span>
              </Button>
            )}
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

      <main className="mx-auto flex w-full min-h-0 max-w-[1600px] flex-1 flex-col overflow-hidden px-2 pb-2 pt-2 sm:px-4 lg:px-6 lg:pb-3 lg:pt-3">
        <section className="relative shrink-0 overflow-visible rounded-xl bg-[#17231b] px-3 py-2 text-white shadow-lg shadow-black/10 sm:rounded-2xl sm:px-4 sm:py-3">
          <div className="pointer-events-none absolute inset-0 overflow-hidden rounded-3xl">
            <div className="absolute -right-16 -top-24 size-72 rounded-full bg-primary/20 blur-3xl" />
            <div className="absolute -bottom-40 left-1/3 size-72 rounded-full bg-orange-500/10 blur-3xl" />
          </div>
          <div className="relative z-10 w-full">
            <h1 className="hidden text-sm font-bold leading-tight tracking-tight sm:block sm:text-base">
              Qu’est-ce qui vous ferait plaisir aujourd’hui ?
            </h1>

            <div className="relative w-full">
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

            <div className="relative z-10 mt-2 flex flex-col gap-2 sm:flex-row sm:items-center">
              <div className="flex min-h-7 items-center gap-2 text-[11px] text-white/80 sm:min-h-9 sm:text-sm">
                <MapPin className="size-4 shrink-0 text-primary" />
                {locationLoading ? (
                  <span>Recherche de votre position…</span>
                ) : location ? (
                  <>
                    <span className="sm:hidden">
                      GPS ±{Math.round((location.accuracy ?? 0) / 1000)} km{(location.accuracy ?? 0) > 1000 ? " · approx." : ""}
                    </span>
                    <span className="hidden sm:inline">
                      GPS · précision estimée ±{Math.round(location.accuracy ?? 0)} m · restaurants à moins de {NEARBY_RADIUS_KM} km{(location.accuracy ?? 0) > 1000 ? " · Position approximative : activez le GPS précis dans les réglages du navigateur" : ""}
                    </span>
                  </>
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
                  <>
                    <Input
                      id="marketplace-city"
                      value={city}
                      onChange={(event) => setCity(event.target.value)}
                      onKeyDown={(event) => { if (event.key === "Enter") void geocodeCity(); }}
                      placeholder="Ville ou quartier"
                      className="h-9 w-44 border-white/20 bg-white/10 text-sm text-white placeholder:text-white/55 focus-visible:border-white/40 focus-visible:ring-white/20"
                    />
                    {city.trim() && (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={geocodingCity}
                        onClick={() => void geocodeCity()}
                        className="h-9"
                      >
                        <span className="hidden sm:inline">{geocodingCity ? "Recherche…" : "Utiliser cette ville"}</span>
                        <span className="sm:hidden">{geocodingCity ? "…" : "OK"}</span>
                      </Button>
                    )}
                  </>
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
                  <span className="hidden sm:inline">
                    {locationLoading
                      ? "Localisation…"
                      : locationTracking
                        ? "Actualiser ma position · suivi actif"
                        : location
                          ? "Actualiser ma position"
                          : "Me localiser"}
                  </span>
                </Button>
                {location && (location.accuracy ?? 0) > 1000 && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => { setLocation(null); setLocationTracking(false); }}
                    className="h-9 text-white/80 hover:text-white"
                  >
                    <MapPin className="size-4 sm:hidden" />
                    <span className="hidden sm:inline">Saisir ma ville</span>
                  </Button>
                )}
              </div>
            </div>
          </div>
        </section>

        <section className="mt-2 flex min-h-0 flex-1 flex-col overflow-hidden sm:mt-3">
          <div className="mb-2 hidden shrink-0 flex-wrap items-end justify-between gap-2 sm:mb-3 sm:flex sm:gap-3">
            <div>
              <p className="text-xs font-semibold uppercase tracking-[0.16em] text-primary">
                Le marketplace
              </p>
              <h2 className="mt-1 text-2xl font-bold tracking-tight">
                {query.trim()
                  ? `Résultats pour « ${query.trim()} »`
                  : city.trim()
                    ? `Restaurants à ${city.trim()}`
                    : location
                      ? "Restaurants près de vous"
                      : "Restaurants à découvrir"}
              </h2>
              <p className="mt-1 text-sm text-muted-foreground">
                {loading
                  ? "Chargement des restaurants et des menus…"
                  : `${visibleRestaurants.length} restaurant${visibleRestaurants.length > 1 ? "s" : ""} trouvé${visibleRestaurants.length > 1 ? "s" : ""}${location && !showAllRestaurants && !city.trim() ? ` dans un rayon de ${NEARBY_RADIUS_KM} km` : ""}`}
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

          <div className="mb-2 flex shrink-0 items-center gap-2 sm:mb-3" role="group" aria-label="Filtrer les restaurants">
            <div className="sm:hidden">
              <Select value={marketplaceMode} onValueChange={(value) => setMarketplaceMode(value as MarketplaceMode)}>
                <SelectTrigger size="sm" className="h-8 w-36 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Tout</SelectItem>
                  <SelectItem value="open">Commandes ouvertes</SelectItem>
                  <SelectItem value="delivery">Livraison</SelectItem>
                  <SelectItem value="pickup">Retrait</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="hidden shrink-0 gap-2 overflow-x-auto pb-1 sm:flex" role="group" aria-label="Filtrer les restaurants">
              {([
                ["all", "Tout"],
                ["open", "Commandes ouvertes"],
                ["delivery", "Livraison"],
                ["pickup", "Retrait"],
              ] as const).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={marketplaceMode === value}
                  onClick={() => setMarketplaceMode(value)}
                  className={`shrink-0 rounded-full border px-3 py-1.5 text-xs font-semibold transition-colors ${marketplaceMode === value ? "border-primary bg-primary text-primary-foreground" : "bg-card text-muted-foreground hover:border-primary/40 hover:text-foreground"}`}
                >
                  {label}
                </button>
              ))}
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

          <div className="grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)] gap-2 overflow-hidden lg:grid-cols-[minmax(0,1.25fr)_minmax(350px,0.75fr)] lg:gap-4">
            <div className="flex order-1 min-h-0 min-w-0 flex-col overflow-hidden rounded-xl border bg-muted/40 shadow-sm sm:rounded-2xl lg:min-h-0">
              <MarketplaceMap
                restaurants={visibleRestaurants.map((result) => result.restaurant)}
                userLocation={location}
                locationLoading={locationLoading}
                locationFocusVersion={locationFocusVersion}
                selectedRestaurantId={selectedRestaurantId}
                selectionVersion={mapSelectionVersion}
                onSelectRestaurant={selectMapRestaurant}
                onOpenRestaurant={openRestaurantFromMap}
                onRequestLocation={() => locateUser(true)}
              />
            </div>

            <div className="hidden min-h-0 min-w-0 overflow-y-auto lg:block">
              {restaurantListContent}
            </div>
          </div>
        </section>
      </main>

      <footer className="hidden border-t bg-background">
        <div className="mx-auto flex w-full max-w-[1600px] flex-col gap-3 px-4 py-6 text-sm text-muted-foreground sm:flex-row sm:items-center sm:justify-between sm:px-6 lg:px-8">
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

      {activeRestaurantId && (
        <div className="fixed inset-0 z-40 flex flex-col bg-background">
          <header className="flex h-14 shrink-0 items-center gap-2 border-b bg-background/95 px-3 backdrop-blur sm:px-5">
            <Button type="button" variant="ghost" size="icon" aria-label="Retour aux restaurants" onClick={() => navigate("/")}>
              <ArrowLeft className="size-5" />
            </Button>
            <p className="min-w-0 flex-1 truncate text-sm font-bold">{activeRestaurant?.name ?? "Restaurant"}</p>
            {activeRestaurant?.phone && (
              <Button asChild variant="ghost" size="icon" aria-label="Appeler le restaurant">
                <a href={`tel:${activeRestaurant.phone}`}><Phone className="size-4" /></a>
              </Button>
            )}
          </header>
          {activeRestaurant ? (
            <>
              <div className="flex-1 overflow-y-auto">
                <div className="mx-auto w-full max-w-2xl px-3 pb-28 pt-4 sm:px-5">
                  <div className="flex items-start gap-3">
                    <RestaurantLogo restaurant={activeRestaurant} className="size-16" />
                    <div className="min-w-0 flex-1">
                      <h1 className="text-xl font-bold tracking-tight">{activeRestaurant.name}</h1>
                      <p className="mt-1 flex items-center gap-1 text-xs text-muted-foreground">
                        <MapPin className="size-3.5 shrink-0" />
                        <span>{activeRestaurant.address || "Adresse non renseignée"}</span>
                      </p>
                      <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px]">
                        <span className={`rounded-full px-2.5 py-1 font-semibold ${activeRestaurant.acceptingOrders ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" : "bg-muted text-muted-foreground"}`}>{activeRestaurant.acceptingOrders ? "Commandes ouvertes" : "Fermé"}</span>
                        {activeRestaurant.averageRating != null && activeRestaurant.reviewCount > 0 && (
                          <span className="inline-flex items-center gap-1"><Star className="size-3 fill-amber-400 text-amber-500" />{activeRestaurant.averageRating.toFixed(1)} · {activeRestaurant.reviewCount} avis</span>
                        )}
                        {activeRestaurant.deliveryEnabled && (
                          <span className="text-muted-foreground">Livraison · {activeRestaurant.deliveryEtaMin} min · {activeRestaurant.deliveryFeeFcfa ? `dès ${formatFcfa(activeRestaurant.deliveryFeeFcfa)}` : "gratuite"}</span>
                        )}
                        {activeRestaurant.pickupEnabled && <span className="text-muted-foreground">Retrait possible</span>}
                      </div>
                    </div>
                  </div>
                  {activeRestaurant.description && (
                    <p className="mt-3 text-sm text-muted-foreground">{activeRestaurant.description}</p>
                  )}
                  {activeRestaurant.phone && (
                    <a href={`tel:${activeRestaurant.phone}`} className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-primary">
                      <Phone className="size-3.5" /> Contacter le restaurant · {activeRestaurant.phone}
                    </a>
                  )}
                  <div className="mt-4 divide-y rounded-2xl border bg-card shadow-sm">
                    {activeRestaurant.menuItems.length > 0 ? (
                      activeRestaurant.menuItems.map((item) => {
                        const quantity = basket.find((line) => line.restaurantId === activeRestaurant.id && line.itemId === item.id)?.quantity ?? 0;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            disabled={!activeRestaurant.acceptingOrders}
                            onClick={() => addDishToBasket(activeRestaurant, item)}
                            aria-label={`Ajouter ${item.name} au panier`}
                            className="flex w-full items-center gap-3 p-3 text-left transition-colors hover:bg-muted/50 disabled:opacity-60"
                          >
                            {item.imageUrl ? (
                              <img src={item.imageUrl} alt="" className="size-14 shrink-0 rounded-xl object-cover" />
                            ) : (
                              <span className="flex size-14 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
                                <Utensils className="size-5" />
                              </span>
                            )}
                            <span className="min-w-0 flex-1">
                              <span className="block font-semibold">{item.name}</span>
                              {item.description && (
                                <span className="mt-0.5 block line-clamp-2 text-sm text-muted-foreground">{item.description}</span>
                              )}
                              <span className="mt-1 block text-sm font-semibold">{formatFcfa(item.priceFcfa)}</span>
                            </span>
                            {quantity > 0 && (
                              <span className="shrink-0 rounded-full bg-primary/10 px-2 py-0.5 text-xs font-bold text-primary">×{quantity}</span>
                            )}
                            <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground">
                              <Plus className="size-4" />
                            </span>
                          </button>
                        );
                      })
                    ) : (
                      <p className="p-6 text-center text-sm text-muted-foreground">Aucun plat disponible pour le moment.</p>
                    )}
                  </div>
                </div>
              </div>
              {basketCount > 0 && basketRestaurant?.id === activeRestaurant.id && (
                <div className="absolute inset-x-0 bottom-0 border-t bg-background/95 p-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] backdrop-blur">
                  <Button
                    type="button"
                    className="mx-auto flex h-12 w-full max-w-xl items-center justify-between rounded-2xl px-4 shadow-lg"
                    onClick={() => setBasketOpen(true)}
                  >
                    <span className="flex items-center gap-2"><ShoppingBag className="size-4" /> Voir mon panier · {basketCount}</span>
                    <span>{formatFcfa(basketSubtotal)}</span>
                  </Button>
                </div>
              )}
            </>
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
              {loading ? (
                <>
                  <Loader2 className="size-6 animate-spin text-primary" />
                  <p className="text-sm text-muted-foreground">Chargement du restaurant…</p>
                </>
              ) : (
                <>
                  <Store className="size-8 text-muted-foreground" />
                  <p className="font-semibold">Restaurant introuvable</p>
                  <p className="text-sm text-muted-foreground">Ce restaurant n’est plus disponible sur ChopMboa.</p>
                  <Button type="button" onClick={() => navigate("/")}>Voir les restaurants</Button>
                </>
              )}
            </div>
          )}
        </div>
      )}

      <Dialog
        open={pendingReplace != null}
        onOpenChange={(open) => {
          if (!open) setPendingReplace(null);
        }}
      >
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Remplacer ton panier ?</DialogTitle>
            <DialogDescription>
              Ton panier contient déjà des plats de {basketRestaurant?.name ?? "un autre restaurant"}. Veux-tu le vider pour commander chez {pendingReplace?.restaurant.name ?? "ce restaurant"} ?
            </DialogDescription>
          </DialogHeader>
          <div className="flex gap-2">
            <Button type="button" variant="outline" className="flex-1" onClick={() => setPendingReplace(null)}>
              Annuler
            </Button>
            <Button type="button" className="flex-1" onClick={confirmReplaceBasket}>
              Remplacer
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <Sheet
        open={basketOpen && basketRestaurant != null && basketItems.length > 0}
        onOpenChange={setBasketOpen}
      >
        <SheetContent side="bottom" className="max-h-[88dvh] overflow-y-auto rounded-t-2xl p-0 lg:mx-auto lg:max-w-lg">
          {basketRestaurant && (
            <div className="flex flex-col">
              <div className="border-b px-4 pb-3 pt-4">
                <SheetTitle className="flex items-center gap-2 text-left"><ShoppingBag className="size-4" /> Mon panier</SheetTitle>
                <p className="mt-1 text-xs text-muted-foreground">
                  {basketRestaurant.name} · {basketCount} article{basketCount > 1 ? "s" : ""}
                </p>
              </div>
              <div className="space-y-4 px-4 py-3">
                <div className="space-y-2">
                  {basketItems.map(({ item, quantity }) => (
                    <div key={item.id} className="flex items-center gap-3 rounded-xl border p-2.5">
                      {item.imageUrl ? (
                        <img src={item.imageUrl} alt="" className="size-11 shrink-0 rounded-lg object-cover" />
                      ) : (
                        <span className="flex size-11 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary"><Utensils className="size-4" /></span>
                      )}
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-semibold">{item.name}</p>
                        <p className="text-xs text-muted-foreground">{formatFcfa(item.priceFcfa)}</p>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <Button type="button" size="icon" variant="outline" className="size-8" aria-label={`Retirer un ${item.name}`} onClick={() => changeBasketQuantity(item.id, -1)}><Minus className="size-3.5" /></Button>
                        <span className="w-5 text-center text-sm font-semibold">{quantity}</span>
                        <Button type="button" size="icon" variant="outline" className="size-8" aria-label={`Ajouter un ${item.name}`} onClick={() => changeBasketQuantity(item.id, 1)}><Plus className="size-3.5" /></Button>
                      </div>
                    </div>
                  ))}
                </div>
                <div className="flex items-center justify-between rounded-xl bg-muted/50 px-3 py-2 text-sm">
                  <span className="text-muted-foreground">Sous-total</span>
                  <strong>{formatFcfa(basketSubtotal)}</strong>
                </div>
                <Button
                  type="button"
                  className="h-11 w-full"
                  onClick={() => {
                    setOrderMode(basketRestaurant.deliveryEnabled ? "delivery" : "takeout");
                    setPaymentMethod(basketRestaurant.cashActive ? "cash" : "mobile_money");
                    setBasketOpen(false);
                    setCheckoutOpen(true);
                  }}
                >
                  <ArrowRight className="mr-2 size-4" /> Passer la commande · {formatFcfa(basketSubtotal)}
                </Button>
                <div>
                  <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Ajouter d’autres plats</p>
                  <div className="divide-y rounded-xl border">
                    {basketRestaurant.menuItems.map((item) => {
                      const quantity = basket.find((line) => line.itemId === item.id)?.quantity ?? 0;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => addToBasket(basketRestaurant, item)}
                          aria-label={`Ajouter ${item.name} au panier`}
                          className="flex w-full items-center gap-2.5 p-2.5 text-left transition-colors hover:bg-muted/50"
                        >
                          {item.imageUrl ? (
                            <img src={item.imageUrl} alt="" className="size-10 shrink-0 rounded-lg object-cover" />
                          ) : (
                            <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary"><Utensils className="size-4" /></span>
                          )}
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm font-medium">{item.name}</span>
                            <span className="text-xs text-muted-foreground">{formatFcfa(item.priceFcfa)}</span>
                          </span>
                          {quantity > 0 && (
                            <span className="shrink-0 rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-semibold text-primary">×{quantity}</span>
                          )}
                          <span className="flex size-8 shrink-0 items-center justify-center rounded-full border bg-background"><Plus className="size-4" /></span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            </div>
          )}
        </SheetContent>
      </Sheet>

      <Dialog open={checkoutOpen} onOpenChange={setCheckoutOpen}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Finaliser ma commande</DialogTitle>
            <DialogDescription>{basketRestaurant?.name} · {basketCount} article{basketCount > 1 ? "s" : ""}</DialogDescription>
          </DialogHeader>
          {basketRestaurant && (
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-2 rounded-xl bg-muted/50 p-1">
                {basketRestaurant.deliveryEnabled && <button type="button" onClick={() => setOrderMode("delivery")} className={`rounded-lg px-3 py-2 text-sm font-semibold ${orderMode === "delivery" ? "bg-background shadow-sm" : "text-muted-foreground"}`}><Truck className="mr-1.5 inline size-4" />Livraison</button>}
                {basketRestaurant.pickupEnabled && <button type="button" onClick={() => setOrderMode("takeout")} className={`rounded-lg px-3 py-2 text-sm font-semibold ${orderMode === "takeout" ? "bg-background shadow-sm" : "text-muted-foreground"}`}><PackageCheck className="mr-1.5 inline size-4" />Retrait</button>}
              </div>

              <div className="space-y-2">
                {basketItems.map(({ item, quantity }) => (
                  <div key={item.id} className="flex items-center gap-3 rounded-xl border p-2.5">
                    <div className="min-w-0 flex-1"><p className="truncate text-sm font-semibold">{item.name}</p><p className="text-xs text-muted-foreground">{formatFcfa(item.priceFcfa)}</p></div>
                    <div className="flex items-center gap-1.5">
                      <Button type="button" size="icon" variant="outline" className="size-8" aria-label={`Retirer un ${item.name}`} onClick={() => changeBasketQuantity(item.id, -1)}><Minus className="size-3.5" /></Button>
                      <span className="w-5 text-center text-sm font-semibold">{quantity}</span>
                      <Button type="button" size="icon" variant="outline" className="size-8" aria-label={`Ajouter un ${item.name}`} onClick={() => changeBasketQuantity(item.id, 1)}><Plus className="size-3.5" /></Button>
                    </div>
                  </div>
                ))}
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5"><label htmlFor="marketplace-customer-name" className="text-xs font-medium">Ton nom *</label><Input id="marketplace-customer-name" autoComplete="name" value={customerName} onChange={(event) => setCustomerName(event.target.value)} placeholder="Nom complet" /></div>
                <div className="space-y-1.5"><label htmlFor="marketplace-customer-phone" className="text-xs font-medium">Téléphone *</label><Input id="marketplace-customer-phone" autoComplete="tel" inputMode="tel" value={customerPhone} onChange={(event) => setCustomerPhone(event.target.value)} placeholder="+237 6…" /></div>
              </div>
              {orderMode === "delivery" && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="marketplace-delivery-address" className="text-xs font-medium">Adresse de livraison *</label>
                    <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={() => void fillDeliveryAddressFromLocation()} disabled={!location}>
                      <LocateFixed className="mr-1 size-3.5" /> Ma position
                    </Button>
                  </div>
                  <Input id="marketplace-delivery-address" autoComplete="street-address" value={deliveryAddress} onChange={(event) => { setDeliveryAddress(event.target.value); setDeliveryAddressFromGps(false); }} placeholder="Quartier, rue, repère ou position GPS" />
                  {deliveryAddressFromGps && <p className="text-[11px] text-muted-foreground">Position GPS récupérée. Complète si besoin.</p>}
                </div>
              )}
              <div className="space-y-1.5"><label htmlFor="marketplace-order-note" className="text-xs font-medium">Précision pour le restaurant (facultatif)</label><Input id="marketplace-order-note" value={deliveryNote} onChange={(event) => setDeliveryNote(event.target.value)} placeholder="Repère, cuisson, consigne…" /></div>

              <div className="space-y-2">
                <p className="text-xs font-medium">Mode de paiement</p>
                <div className="grid grid-cols-2 gap-2">
                  {basketRestaurant.cashActive && <button type="button" onClick={() => setPaymentMethod("cash")} className={`rounded-xl border p-3 text-sm font-semibold ${paymentMethod === "cash" ? "border-primary bg-primary/5 text-primary" : "text-muted-foreground"}`}>Espèces</button>}
                  {(basketRestaurant.momoActive || basketRestaurant.omActive) && <button type="button" onClick={() => setPaymentMethod("mobile_money")} className={`rounded-xl border p-3 text-sm font-semibold ${paymentMethod === "mobile_money" ? "border-primary bg-primary/5 text-primary" : "text-muted-foreground"}`}>Mobile Money</button>}
                </div>
                {paymentMethod === "mobile_money" && <div className="rounded-xl bg-muted/50 p-3 text-xs">
                  {basketRestaurant.momoActive && basketRestaurant.momoNumber && <p><strong>MTN MoMo :</strong> {basketRestaurant.momoNumber}{basketRestaurant.momoName ? ` · ${basketRestaurant.momoName}` : ""}</p>}
                  {basketRestaurant.omActive && basketRestaurant.omNumber && <p className="mt-1"><strong>Orange Money :</strong> {basketRestaurant.omNumber}{basketRestaurant.omName ? ` · ${basketRestaurant.omName}` : ""}</p>}
                  {basketRestaurant.paymentInstructions && <p className="mt-2 text-muted-foreground">{basketRestaurant.paymentInstructions}</p>}
                </div>}
              </div>

              <div className="space-y-1 rounded-xl bg-muted/50 p-3 text-sm">
                <div className="flex justify-between text-muted-foreground"><span>Sous-total</span><span>{formatFcfa(basketSubtotal)}</span></div>
                {orderMode === "delivery" && <div className="flex justify-between text-muted-foreground"><span>Livraison{deliveryFee && basketRestaurant && (basketRestaurant.deliveryPerKmFcfa ?? 150) > 0 ? " (selon la distance)" : ""}</span><span>{deliveryFee ? formatFcfa(deliveryFee) : "Gratuite"}</span></div>}
                {orderMode === "delivery" && basketRestaurant && basketRestaurant.deliveryFeeFcfa > 0 && (
                  <p className="text-[10px] leading-snug text-muted-foreground">
                    {formatFcfa(basketRestaurant.deliveryFeeFcfa)} jusqu’à {basketRestaurant.deliveryBaseKm ?? 2.5} km, puis +{formatFcfa(basketRestaurant.deliveryPerKmFcfa ?? 150)} par km commencé. Prix exact confirmé à la commande, sans virgule (arrondi FCFA).
                  </p>
                )}
                <div className="mt-2 flex justify-between border-t pt-2 font-bold"><span>Total</span><span>{formatFcfa(basketTotal)}</span></div>
              </div>
              <Button type="button" className="h-11 w-full" disabled={checkoutPending || !customerName.trim() || !customerPhone.trim() || (orderMode === "delivery" && !deliveryAddress.trim()) || (!basketRestaurant.cashActive && !basketRestaurant.momoActive && !basketRestaurant.omActive)} onClick={() => void submitMarketplaceOrder()}>
                {checkoutPending ? <Loader2 className="mr-2 size-4 animate-spin" /> : <ShoppingBag className="mr-2 size-4" />}
                Confirmer · {formatFcfa(basketTotal)}
              </Button>
            </div>
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={placedOrder != null && orderDialogOpen} onOpenChange={setOrderDialogOpen}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-md">
          {placedOrder && (
            <>
              <DialogHeader className="items-center text-center">
                <div className="flex size-14 items-center justify-center rounded-full bg-emerald-500/10 text-emerald-600"><CircleCheck className="size-8" /></div>
                <DialogTitle className="mt-2">Commande envoyée</DialogTitle>
                <DialogDescription>{placedOrder.restaurant.name} · {placedOrder.orderNumber}</DialogDescription>
              </DialogHeader>
              <div className="space-y-3 rounded-xl border bg-card p-4">
                <div className="flex items-center justify-between gap-3"><span className="text-sm text-muted-foreground">État</span><span className={`rounded-full px-2.5 py-1 text-xs font-semibold ${orderStatus === "cancelled" ? "bg-destructive/10 text-destructive" : "bg-primary/10 text-primary"}`}>{({ pending: "Reçue par le restaurant", confirmed: "Confirmée", in_kitchen: "En préparation", ready: placedOrder.orderType === "delivery" ? "Prête à livrer" : "Prête à retirer", out_for_delivery: "En livraison", delivered: "Livrée", served: "Retirée", cancelled: "Annulée" } as Record<string, string>)[orderStatus] ?? "En attente"}</span></div>
                <div className="flex justify-between text-sm"><span className="text-muted-foreground">Total</span><strong>{formatFcfa(placedOrder.totalFcfa)}</strong></div>
                <p className="text-xs text-muted-foreground">Mise à jour automatique du statut de la commande.</p>
              </div>
              {placedOrder.paymentMethod === "mobile_money" && <div className="rounded-xl bg-muted/50 p-3 text-xs text-muted-foreground">
                {placedOrder.restaurant.momoActive && placedOrder.restaurant.momoNumber && <p><strong>MTN MoMo :</strong> {placedOrder.restaurant.momoNumber}{placedOrder.restaurant.momoName ? ` · ${placedOrder.restaurant.momoName}` : ""}</p>}
                {placedOrder.restaurant.omActive && placedOrder.restaurant.omNumber && <p className="mt-1"><strong>Orange Money :</strong> {placedOrder.restaurant.omNumber}{placedOrder.restaurant.omName ? ` · ${placedOrder.restaurant.omName}` : ""}</p>}
                {placedOrder.restaurant.paymentInstructions && <p className="mt-2">{placedOrder.restaurant.paymentInstructions}</p>}
              </div>}
              {orderStatus === "delivered" || orderStatus === "served" ? orderReview ? (
                <div className="rounded-xl bg-primary/5 p-4 text-center"><p className="font-semibold">Merci pour ton avis</p><div className="mt-1 flex justify-center gap-1">{Array.from({ length: orderReview.rating }).map((_, index) => <Star key={index} className="size-4 fill-amber-400 text-amber-500" />)}</div>{orderReview.comment && <p className="mt-2 text-sm text-muted-foreground">{orderReview.comment}</p>}</div>
              ) : (
                <div className="space-y-3 rounded-xl border p-4"><div><p className="font-semibold">Comment s’est passée ta commande ?</p><p className="text-xs text-muted-foreground">Ton avis vérifié aidera les prochains clients.</p></div><div className="flex gap-1" role="group" aria-label="Note de 1 à 5 étoiles">{Array.from({ length: 5 }).map((_, index) => <button key={index} type="button" aria-label={`${index + 1} étoile${index ? "s" : ""}`} aria-pressed={reviewRating === index + 1} onClick={() => setReviewRating(index + 1)}><Star className={`size-7 ${index < reviewRating ? "fill-amber-400 text-amber-500" : "text-muted-foreground/40"}`} /></button>)}</div><textarea value={reviewComment} onChange={(event) => setReviewComment(event.target.value)} maxLength={800} placeholder="Un commentaire (facultatif)" className="min-h-20 w-full resize-y rounded-lg border bg-background p-2.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring" /><Button type="button" className="w-full" disabled={reviewRating < 1 || reviewPending} onClick={() => void submitReview()}>{reviewPending && <Loader2 className="mr-2 size-4 animate-spin" />}Publier mon avis</Button></div>
              ) : (
                <div className="rounded-xl bg-muted/50 p-3 text-center text-xs text-muted-foreground">{orderStatus === "cancelled" ? "Cette commande a été annulée." : "Tu pourras noter le restaurant une fois la commande livrée ou retirée."}</div>
              )}
              {customer ? (
                <div className="rounded-xl border border-primary/20 bg-primary/5 p-3 text-center text-xs text-muted-foreground">
                  Commande liée à votre compte. Retrouvez-la dans « Mes commandes ».
                </div>
              ) : (
                <div className="space-y-2 rounded-xl border p-4 text-center">
                  <p className="font-semibold">Retrouvez vos commandes</p>
                  <p className="text-xs text-muted-foreground">
                    Créez votre compte en une minute : un code à 6 chiffres part par email. Sans compte, cette commande reste valide.
                  </p>
                  <Button
                    type="button"
                    className="w-full"
                    onClick={() => {
                      setOrderDialogOpen(false);
                      setAccountFromOrder(true);
                      setAccountDialogOpen(true);
                    }}
                  >
                    <User className="mr-2 size-4" /> Créer mon compte pour retrouver mes commandes
                  </Button>
                </div>
              )}
              <Button type="button" className="w-full" onClick={() => { setOrderDialogOpen(false); navigate(`/suivi/${placedOrder.id}`); }}>
                <Navigation className="mr-2 size-4" /> Suivre en direct sur la carte
              </Button>
              <Button type="button" variant="outline" className="w-full" onClick={() => setOrderDialogOpen(false)}>Continuer à explorer</Button>
            </>
          )}
        </DialogContent>
      </Dialog>

      {!activeRestaurant && basketCount > 0 && basketRestaurant && (
        <div className="fixed inset-x-3 bottom-[calc(5.25rem+env(safe-area-inset-bottom))] z-50 lg:bottom-4">
          <Button type="button" className="mx-auto flex h-12 w-full max-w-lg items-center justify-between rounded-2xl px-4 shadow-xl" onClick={() => setBasketOpen(true)}>
            <span className="flex items-center gap-2"><ShoppingBag className="size-4" /> Panier · {basketCount} article{basketCount > 1 ? "s" : ""}</span>
            <span>{formatFcfa(basketTotal)}</span>
          </Button>
        </div>
      )}
      {!activeRestaurant && placedOrder && !orderDialogOpen && (
        <Button type="button" variant="secondary" className={`fixed right-3 z-50 rounded-full shadow-lg ${basketCount > 0 ? "bottom-[calc(10rem+env(safe-area-inset-bottom))] lg:bottom-20" : "bottom-[calc(5.25rem+env(safe-area-inset-bottom))] lg:bottom-4"}`} onClick={() => navigate(`/suivi/${placedOrder.id}`)}><PackageCheck className="mr-2 size-4" />Suivre {placedOrder.orderNumber} en direct</Button>
      )}

      <CustomerAccountDialog
        open={accountDialogOpen}
        onOpenChange={(value) => {
          setAccountDialogOpen(value);
          if (!value) setAccountFromOrder(false);
        }}
        prefill={accountFromOrder && placedOrder
          ? { fullName: customerName, phone: customerPhone, orderId: placedOrder.id }
          : undefined}
        onAuthenticated={(nextCustomer) => {
          setCustomer(nextCustomer);
          if (placedOrder) setOrderDialogOpen(true);
        }}
      />
      <CustomerOrdersDialog open={ordersDialogOpen} onOpenChange={setOrdersDialogOpen} />

      <Sheet open={restaurantDrawerOpen} onOpenChange={setRestaurantDrawerOpen}>
        <SheetContent side="bottom" className="max-h-[80vh] overflow-y-auto rounded-t-2xl lg:hidden">
          <SheetHeader>
            <SheetTitle>Restaurants ({visibleRestaurants.length})</SheetTitle>
          </SheetHeader>
          <div className="px-4 pb-4">
            {restaurantListContent}
          </div>
        </SheetContent>
      </Sheet>

      <button
        type="button"
        onClick={() => setRestaurantDrawerOpen((value) => !value)}
        aria-label="Afficher les restaurants"
        className="fixed bottom-[calc(5.5rem+env(safe-area-inset-bottom))] left-1/2 z-40 -translate-x-1/2 rounded-full bg-primary px-5 py-3 text-sm font-semibold text-primary-foreground shadow-xl lg:hidden"
      >
        <Store className="mr-2 inline size-4" />
        Restaurants ({visibleRestaurants.length})
      </button>
    </div>
  );
}
