/** Shared ChopMboa domain constants, plan limits and formatting helpers. */

export type PlanCode = "discovery" | "pro" | "business";

export const PLANS: {
  code: PlanCode;
  name: string;
  priceFcfa: number;
  startingPrice?: boolean;
  maxRestaurants: number; // -1 = unlimited
  maxTablesPerRestaurant: number; // -1 = unlimited
  maxUsersPerRestaurant: number; // -1 = unlimited; owner excluded
  features: string[];
  highlight?: boolean;
}[] = [
  {
    code: "discovery",
    name: "Découverte",
    priceFcfa: 5_000,
    maxRestaurants: 2,
    maxTablesPerRestaurant: 6,
    maxUsersPerRestaurant: 6,
    features: [
      "2 restaurants maximum",
      "6 tables par restaurant",
      "6 utilisateurs par restaurant (propriétaire exclu)",
      "QR code de commande, service et paiements",
      "Rapports de ventes sur les 3 derniers jours",
      "Pas de comparatif consolidé multi-restaurants",
    ],
  },
  {
    code: "pro",
    name: "Pro",
    priceFcfa: 10_000,
    maxRestaurants: 5,
    maxTablesPerRestaurant: 8,
    maxUsersPerRestaurant: 8,
    features: [
      "5 restaurants maximum",
      "8 tables par restaurant",
      "8 utilisateurs par restaurant (propriétaire exclu)",
      "Rapports complets et historiques",
      "Module de livraison",
      "Gestion du stock (module à déployer)",
      "Suggestions IA (module à déployer)",
    ],
    highlight: true,
  },
  {
    code: "business",
    name: "Business",
    priceFcfa: 30_000,
    startingPrice: true,
    maxRestaurants: -1,
    maxTablesPerRestaurant: -1,
    maxUsersPerRestaurant: -1,
    features: [
      "Restaurants, tables et utilisateurs illimités",
      "KDS avancé (module à déployer)",
      "Permissions sur-mesure (module à déployer)",
      "Rapports complets, livraison, stock et suggestions IA",
    ],
  },
];

export function planByCode(code: string) {
  return PLANS.find((p) => p.code === code) ?? PLANS[0];
}

/** Trial period in days, per product spec. */
export const TRIAL_DAYS = 14;

export function addDays(ts: number, days: number): number {
  return ts + days * 24 * 60 * 60 * 1000;
}

/** 4 500 FCFA (narrow no-break space thousands separator). */
export function formatFcfa(amount: number): string {
  if (amount === undefined || amount === null || isNaN(amount)) {
    return "0 FCFA";
  }
  return `${amount.toLocaleString("fr-FR")} FCFA`;
}

export function formatDateTime(ts: number): string {
  return new Date(ts).toLocaleString("fr-FR", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString("fr-FR", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

/* ------------------------- Order / status labels ------------------------ */

export const ORDER_STATUS_LABELS: Record<string, string> = {
  pending: "En attente",
  confirmed: "Confirmée",
  in_kitchen: "En préparation",
  ready: "Prête",
  served: "Servie",
  out_for_delivery: "En livraison",
  delivered: "Livrée",
  cancelled: "Annulée",
};

export const ORDER_TYPE_LABELS: Record<string, string> = {
  dine_in: "Sur place",
  delivery: "Livraison",
  takeout: "À emporter",
};

export const PAYMENT_METHOD_LABELS: Record<string, string> = {
  cash: "Espèces",
  mobile_money: "Mobile Money",
};

export const TABLE_STATUS_LABELS: Record<string, string> = {
  free: "Libre",
  occupied: "Occupée",
  reserved: "Réservée",
};

/** Canonical order progression used for the owner's operations view. */
export const ACTIVE_ORDER_STATUSES = [
  "pending",
  "confirmed",
  "in_kitchen",
  "ready",
  "out_for_delivery",
] as const;

export type ActiveOrderStatus = (typeof ACTIVE_ORDER_STATUSES)[number];

export function isStaffRole(value: string): value is StaffRoleName {
  return ["manager", "kitchen", "cashier", "delivery", "waiter"].includes(
    value,
  );
}

export type StaffRoleName =
  | "manager"
  | "kitchen"
  | "cashier"
  | "delivery"
  | "waiter";

export const STAFF_ROLE_LABELS: Record<StaffRoleName, string> = {
  manager: "Gérant",
  kitchen: "Cuisine",
  cashier: "Caisse",
  delivery: "Livreur",
  waiter: "Serveur",
};
