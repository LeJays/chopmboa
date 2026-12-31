export interface SessionUser {
  id: string;
  name: string;
  email: string | null;
  role: string;
  isSuperAdmin?: boolean;
}

export interface CustomerSession {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
}

export interface CustomerOrderSummary {
  id: string;
  order_number: string;
  status: string;
  order_type: "delivery" | "takeout" | "dine_in";
  total_fcfa: number;
  payment_method: string;
  restaurant_name: string;
  created_at: string;
  review: { rating: number; comment: string | null } | null;
}

export interface TrackingRoute {
  distanceM: number;
  durationS: number;
  /** Points [latitude, longitude]. */
  points: [number, number][];
}

export interface OrderTracking {
  order: {
    id: string;
    orderNumber: string;
    status: string;
    orderType: "delivery" | "takeout" | string;
    totalFcfa: number;
    deliveryAddress: string | null;
    createdAt: string;
    pickupStartedAt: string | null;
    dispatchedAt: string | null;
    deliveredAt: string | null;
  };
  restaurant: {
    id: string;
    name: string;
    lat: number | null;
    lng: number | null;
    phone: string | null;
    logoUrl: string | null;
  };
  driver: {
    fullName: string;
    phone: string | null;
    avatarUrl: string | null;
    lat: number | null;
    lng: number | null;
    updatedAt: string | null;
  } | null;
  destination: { lat: number; lng: number; label: string } | null;
  deliveryRoute: TrackingRoute | null;
  nextRoute: TrackingRoute | null;
  trail: { lat: number; lng: number; at: string }[];
  /** Code de remise à 4 chiffres (commandes en livraison uniquement). */
  deliveryCode: string | null;
  /** Preuve de livraison : photo facultative et heure de validation. */
  proof: { photo: string | null; at: string | null } | null;
}

export interface MarketplaceMenuItem {
  id: string;
  name: string;
  description: string | null;
  priceFcfa: number;
  imageUrl: string | null;
}

export interface MarketplaceRestaurant {
  id: string;
  name: string;
  description: string | null;
  address: string | null;
  logoUrl: string | null;
  phone: string | null;
  landmark: string | null;
  latitude: number | null;
  longitude: number | null;
  acceptingOrders: boolean;
  deliveryEnabled: boolean;
  pickupEnabled: boolean;
  deliveryFeeFcfa: number;
  deliveryBaseKm?: number;
  deliveryPerKmFcfa?: number;
  deliveryNightSurchargeFcfa?: number;
  deliveryRoundStepFcfa?: number;
  deliveryEtaMin: number;
  cashActive: boolean;
  momoActive: boolean;
  omActive: boolean;
  paymentInstructions: string | null;
  momoNumber: string | null;
  momoName: string | null;
  omNumber: string | null;
  omName: string | null;
  averageRating: number | null;
  reviewCount: number;
  menuItems: MarketplaceMenuItem[];
}

async function request<T>(path: string, init?: RequestInit, retrySafe = false): Promise<T> {
  const attempts = retrySafe ? 3 : 1;
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(path, {
        ...init,
        credentials: "include",
        headers: { "Content-Type": "application/json", ...init?.headers },
        signal: init?.signal ?? AbortSignal.timeout(20_000),
      });
      if (retrySafe && [502, 503, 504].includes(response.status) && attempt < attempts) {
        await new Promise((resolve) => window.setTimeout(resolve, 300 * 2 ** (attempt - 1)));
        continue;
      }
      const text = await response.text();
      let body: any;
      try {
        body = JSON.parse(text);
      } catch {
        if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}: ${text}`), { status: response.status });
        throw new Error(`Réponse inattendue du serveur: ${text}`);
      }
      if (!response.ok) throw Object.assign(new Error(body?.error || "La requête a échoué."), { status: response.status });
      return body;
    } catch (error) {
      const status = (error as { status?: number })?.status;
      const errorName = (error as { name?: string })?.name;
      const retryable = error instanceof TypeError || errorName === "AbortError" || errorName === "TimeoutError" || [502,503,504].includes(status ?? 0);
      if (!retrySafe || !retryable || attempt >= attempts) throw error;
      await new Promise((resolve) => window.setTimeout(resolve, 300 * 2 ** (attempt - 1)));
    }
  }
}

export const apiClient = {
  marketplace: () => request<MarketplaceRestaurant[]>("/api/marketplace", undefined, true),
  marketplaceOrder: (id: string) => request<{
    id: string;
    order_number: string;
    status: string;
    order_type: "delivery" | "takeout";
    total_fcfa: number;
    payment_method: string;
    restaurant_name: string;
    review: { rating: number; comment: string | null } | null;
  }>(`/api/marketplace/orders/${encodeURIComponent(id)}`, undefined, true),
  marketplaceOrderTracking: (id: string) => request<OrderTracking>(`/api/marketplace/orders/${encodeURIComponent(id)}/tracking`, undefined, true),
  reviewMarketplaceOrder: (data: { orderId: string; rating: number; comment: string }) => request<{ ok: true }>("/api/marketplace/reviews", {
    method: "POST",
    body: JSON.stringify(data),
  }),
  me: async () => {
    try {
      const result = await request<{ user: SessionUser | null }>("/api/auth/me", undefined, true);
      try { sessionStorage.setItem("chopmboa:session-user", JSON.stringify(result)); } catch { /* stockage navigateur désactivé */ }
      return result;
    } catch (error) {
      try {
        const cached = sessionStorage.getItem("chopmboa:session-user");
        if (cached) return JSON.parse(cached) as { user: SessionUser | null };
      } catch { /* ignore corrupted session cache */ }
      throw error;
    }
  },
  superAdminSetupStatus: () =>
    request<{
      configured: boolean;
      available: boolean;
      completed: boolean;
      missingSuperAdminEmails: boolean;
      missingSetupToken: boolean;
    }>("/api/auth/super-admin/setup-status"),
  bootstrapSuperAdmin: (data: {
    fullName: string;
    email: string;
    password: string;
    setupToken: string;
  }) =>
    request<{ ok: true }>("/api/auth/super-admin/bootstrap", {
      method: "POST",
      body: JSON.stringify(data),
    }),
  customerMe: () => request<{ customer: CustomerSession | null }>("/api/customer/me", undefined, true),
  customerSignupRequest: (data: { fullName: string; phone: string; email: string; orderId?: string; remember: boolean }) =>
    request<{ ok: true; message: string }>("/api/customer/signup/request", {
      method: "POST",
      body: JSON.stringify(data),
    }),
  customerLoginRequest: (data: { email?: string; fullName?: string; phone?: string; remember: boolean }) =>
    request<{ ok: true; message: string }>("/api/customer/login/request", {
      method: "POST",
      body: JSON.stringify(data),
    }),
  customerVerify: (data: { email?: string; fullName?: string; phone?: string; code: string }) =>
    request<{ ok: true; customer: CustomerSession }>("/api/customer/verify", {
      method: "POST",
      body: JSON.stringify(data),
    }),
  customerOrders: () => request<CustomerOrderSummary[]>("/api/customer/orders", undefined, true),
  customerSignOut: () => request<{ ok: true }>("/api/customer/signout", { method: "POST" }),
  driverSignup: (data: {
    fullName: string; email: string; phone: string; password: string;
    city: string; districts?: string; vehicleType: string; vehicleModel?: string; vehiclePlate?: string;
  }) =>
    request<{ ok: true }>("/api/driver/signup", {
      method: "POST",
      body: JSON.stringify(data),
    }),
  signIn: (email: string, password: string) =>
    request<{ ok: true }>("/api/auth/signin", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    }),
  signUp: (fullName: string, email: string, password: string) =>
    request<{ ok: true; emailSent: boolean }>("/api/auth/signup", {
      method: "POST",
      body: JSON.stringify({ fullName, email, password }),
    }),
  requestEmailVerification: (email: string) =>
    request<{ ok: true }>("/api/auth/email-verification/request", {
      method: "POST",
      body: JSON.stringify({ email }),
    }),
  verifyEmail: (token: string) =>
    request<{ ok: true }>("/api/auth/email-verification/confirm", {
      method: "POST",
      body: JSON.stringify({ token }),
    }),
  requestPasswordReset: (email: string) =>
    request<{ ok: true; message: string }>("/api/auth/password-reset/request", {
      method: "POST",
      body: JSON.stringify({ email }),
    }),
  verifyPasswordResetCode: (email: string, code: string) =>
    request<{ ok: true; resetToken: string }>("/api/auth/password-reset/verify-code", {
      method: "POST",
      body: JSON.stringify({ email, code }),
    }),
  resetPassword: (email: string, resetToken: string, password: string) =>
    request<{ ok: true }>("/api/auth/password-reset/confirm", {
      method: "POST",
      body: JSON.stringify({ email, resetToken, password }),
    }),
  signOut: async () => {
    try {
      return await request<{ ok: true }>("/api/auth/signout", { method: "POST" });
    } finally {
      try { sessionStorage.removeItem("chopmboa:session-user"); } catch { /* stockage navigateur désactivé */ }
    }
  },
};
