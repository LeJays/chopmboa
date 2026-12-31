import { useAuth } from "@/hooks/use-auth";
import { useAction, api } from "@/lib/neon-actions";
import { usePollAction } from "@/hooks/use-poll";
import { apiClient, type SessionUser } from "@/lib/api-client";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle,
} from "@/components/ui/sheet";
import {
  ArrowLeft, BadgeDollarSign, Bike, Building2, CheckCircle2, CircleAlert, Clock3, FileText, LayoutDashboard,
  Loader2, LogOut, MapPin, MapPinned, RefreshCw, ScrollText, ShieldCheck, Store, Users,
  TrendingUp, LifeBuoy, Activity, XCircle,
} from "lucide-react";
import {
  Area, AreaChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip as RechartsTooltip,
  XAxis, YAxis,
} from "recharts";
import { CoverageMap } from "@/components/delivery/CoverageMap";
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { toast } from "sonner";

type AdminOverview = {
  accounts: { total: number; active: number; admin_created: number };
  restaurants: { total: number; active: number; located: number };
  usage: { active_today: number; active_30_days: number; actions_30_days: number };
  subscriptions: { total: number; trial: number; expired: number };
};

type AdminPlan = {
  id: string;
  code: string;
  name: string;
  price_fcfa: number;
  max_restaurants: number | null;
  max_tables_per_restaurant: number | null;
  max_users_per_restaurant: number | null;
  features: string[] | string | null;
};

type AdminAccount = {
  id: string;
  full_name: string;
  email: string;
  is_active: boolean;
  created_by_admin: boolean;
  created_at: string;
  restaurant_count: number;
  actions_30_days: number;
  last_active_at: string | null;
  plan_id: string | null;
  plan_code: string | null;
  plan_name: string | null;
  effective_price_fcfa: number | null;
  custom_price_fcfa: number | null;
  effective_max_restaurants: number | null;
  effective_max_tables: number | null;
  effective_max_users: number | null;
  current_period_end: string | null;
  billing_months: number | null;
  billing_total_fcfa: string | null;
  plan_features: string[] | string | null;
  effective_features: string[] | string | null;
  custom_features: string[] | string | null;
  subscription_status: string | null;
  trial_ends_at: string | null;
  override_max_restaurants: number | null;
  override_max_tables: number | null;
  override_max_users: number | null;
  override_expires_at: string | null;
  override_reason: string | null;
};

const subscriptionFeatures = [
  { code: "qr_orders", label: "Commande par QR code", category: "Fonctionnalités principales" },
  { code: "service", label: "Service en salle", category: "Fonctionnalités principales" },
  { code: "cash_payment", label: "Paiement en espèces", category: "Fonctionnalités principales" },
  { code: "mobile_money", label: "Paiement Mobile Money", category: "Fonctionnalités principales" },
  { code: "basic_reports", label: "Rapports des 3 derniers jours", category: "Rapports" },
  { code: "full_reports", label: "Rapports complets et historiques", category: "Rapports" },
  { code: "delivery", label: "Module de livraison", category: "Modules" },
  { code: "inventory", label: "Gestion du stock (à déployer)", category: "Modules" },
  { code: "ai_suggestions", label: "Suggestions IA (à déployer)", category: "Modules" },
  { code: "advanced_kds", label: "KDS avancé (à déployer)", category: "Modules" },
  { code: "custom_permissions", label: "Permissions sur-mesure (à déployer)", category: "Modules" },
] as const;

function parseFeatureList(value: string[] | string | null | undefined): string[] {
  if (Array.isArray(value)) return value.filter((feature) => typeof feature === "string");
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((feature): feature is string => typeof feature === "string") : [];
  } catch {
    throw new Error("Les fonctionnalités de l’abonnement sont illisibles.");
  }
}

type AdminRestaurant = {
  id: string;
  name: string;
  address: string | null;
  phone: string | null;
  latitude: number | null;
  longitude: number | null;
  is_active: boolean;
  created_at: string;
  owner_id: string;
  owner_name: string | null;
  owner_email: string | null;
  actions_30_days: number;
  last_active_at: string | null;
};

type AuditEntry = {
  id: string;
  action: string;
  target_type: string;
  target_id: string | null;
  details: Record<string, unknown> | string;
  created_at: string;
  admin_name: string;
  admin_email: string;
};
type SupportTicket = { id:string; subject:string; message:string; status:"open"|"in_progress"|"resolved"; priority:string; created_at:string; updated_at:string; owner_id:string; owner_name:string; owner_email:string; replies:{message:string;created_at:string;author_name:string}[] };
type RuntimeStatus = { database:string; checkedAt:string; events:{id:string;severity:string;category:string;message:string;created_at:string}[] };
type AuditPage = {rows:AuditEntry[];total:number;page:number;pageSize:number};
type AccountHistory = {payments:{id:string;kind:string;created_at:string;summary:string;plan_name:string;voided_at:string|null;void_reason:string|null;reference:string|null;actor:string}[];subscriptions:{id:string;created_at:string;summary:string;details:unknown;actor:string}[];actions:{id:string;created_at:string;summary:string;details:unknown;actor:string}[]};

type AdminSubscriptionPayment = {
  id: string;
  owner_id: string;
  owner_name: string;
  owner_email: string;
  plan_name: string;
  amount_fcfa: string;
  payment_method: "cash" | "mobile_money" | "bank_transfer" | "other";
  reference: string | null;
  note: string | null;
  paid_at: string;
  created_at: string;
  recorded_by_name: string;
  voided_at?: string | null;
  void_reason?: string | null;
};

type AdminFinancialOverview = {
  period: "month" | "30days" | "year" | "all";
  collected: { total_fcfa: string; payment_count: number };
  byPlan: {
    plan_name: string;
    collected_fcfa: string;
    payment_count: number;
    forecast_fcfa: string;
    active_count: number;
  }[];
  payments: AdminSubscriptionPayment[];
  activeSubscriptions: {
    owner_id: string;
    owner_name: string;
    owner_email: string;
    plan_name: string;
    monthly_price_fcfa: string;
    billing_months: number;
    forecast_fcfa: string;
    current_period_end: string | null;
  }[];
};

type AdminDashboardData = {
  period: "7days" | "30days" | "12months";
  metrics: {
    new_accounts: number;
    previous_accounts: number;
    new_restaurants: number;
    previous_restaurants: number;
    active_subscriptions: number;
    trial_subscriptions: number;
    expiring_soon: number;
    expired_subscriptions: number;
    cancelled_subscriptions: number;
    suspended_accounts: number;
    monthly_recurring_fcfa: string;
    current_period_forecast_fcfa: string;
    collected_fcfa: string;
    payment_count: number;
  };
  byPlan: {
    plan_name: string;
    active_count: number;
    trial_count: number;
    monthly_recurring_fcfa: string;
  }[];
  trends: {
    bucket: string;
    new_accounts: number;
    subscription_changes: number;
    collected_fcfa: string;
  }[];
  alerts: {
    owner_id: string;
    owner_name: string;
    owner_email: string;
    plan_name: string | null;
    type: "suspended" | "trial_ending" | "subscription_ending" | "expired";
    due_at: string | null;
  }[];
  recentPayments: AdminSubscriptionPayment[];
};

function formatFcfa(value: string | number | null | undefined) {
  const amount = Number(value ?? 0);
  return Number.isFinite(amount) ? `${amount.toLocaleString("fr-FR")} FCFA` : "—";
}

function formatTrendDate(value: string, period: AdminDashboardData["period"]) {
  const date = new Date(`${value.slice(0, 10)}T12:00:00`);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString("fr-FR", period === "12months"
    ? { month: "short", year: "2-digit" }
    : { day: "2-digit", month: "short" });
}

function paymentMethodLabel(method: AdminSubscriptionPayment["payment_method"]) {
  switch (method) {
    case "cash": return "Espèces";
    case "mobile_money": return "Mobile Money";
    case "bank_transfer": return "Virement";
    case "other": return "Autre";
  }
}

function localDateInputValue(date = new Date()) {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 10);
}

function formatDate(value: string | null | undefined) {
  if (!value) return "Jamais";
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? "—"
    : date.toLocaleString("fr-FR", { dateStyle: "medium", timeStyle: "short" });
}

function formatRemaining(value: string | null | undefined) {
  if (!value) return "Échéance inconnue";
  const timestamp = new Date(value).getTime();
  if (Number.isNaN(timestamp)) return "Échéance inconnue";
  const difference = timestamp - Date.now();
  if (difference <= 0) return "Expiré";
  const days = Math.floor(difference / 86_400_000);
  const hours = Math.floor((difference % 86_400_000) / 3_600_000);
  if (days === 0) return `Moins d’un jour (${hours} h restantes)`;
  return `${days} jour${days === 1 ? "" : "s"}${hours ? ` et ${hours} h` : ""} restants`;
}

function formatLimit(value: number | null | undefined) {
  if (value == null || value < 0) return "Illimité";
  return value.toLocaleString("fr-FR");
}

function subscriptionStatusLabel(status: string | null | undefined) {
  switch (status) {
    case "trial": return "Essai";
    case "active": return "Actif";
    case "expired": return "Expiré";
    case "cancelled": return "Annulé";
    default: return "Sans abonnement";
  }
}

function askReason(action: string) {
  const reason = window.prompt(`Motif obligatoire — ${action}`);
  return reason?.trim() || null;
}

export default function SuperAdminPage() {
  const { user, isLoading: authLoading, signOut } = useAuth();
  const [setupStatus, setSetupStatus] = useState<{
    configured: boolean;
    available: boolean;
    completed: boolean;
    missingSuperAdminEmails: boolean;
    missingSetupToken: boolean;
  } | null>(null);
  const [setupLoading, setSetupLoading] = useState(true);
  const [setupError, setSetupError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void apiClient.superAdminSetupStatus()
      .then((status) => {
        if (active) setSetupStatus(status);
      })
      .catch((error: unknown) => {
        if (active) {
          setSetupError(error instanceof Error ? error.message : "Impossible de vérifier l’initialisation.");
        }
      })
      .finally(() => {
        if (active) setSetupLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  if (authLoading || setupLoading) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-background">
        <Loader2 className="size-6 animate-spin text-muted-foreground" />
      </main>
    );
  }

  if (setupError) {
    return (
      <AdminSetupNotice
        title="Impossible de vérifier l’initialisation"
        message={setupError}
        action={<Button variant="outline" onClick={() => window.location.reload()}>Réessayer</Button>}
      />
    );
  }

  if (setupStatus?.available) {
    return <SuperAdminBootstrapForm />;
  }

  if (user?.isSuperAdmin) {
    return <SuperAdminDashboard user={user} signOut={signOut} />;
  }

  if (user) {
    return (
      <AdminSetupNotice
        title="Ce compte n’est pas autorisé comme super-admin"
        message={`Session ouverte avec ${user.email ?? "un compte sans adresse e-mail autorisée"}. Vérifiez que cette adresse figure exactement dans SUPER_ADMIN_EMAILS sur Vercel, que la variable s’applique à Production et que le dernier déploiement a été effectué. Déconnectez-vous ensuite et reconnectez-vous avec le compte autorisé.`}
        action={
          <Button
            variant="outline"
            onClick={() => {
              void (async () => {
                try {
                  await signOut();
                  window.location.assign("/auth?mode=signin&returnTo=%2Fadmin");
                } catch (error) {
                  toast.error(error instanceof Error ? error.message : "La déconnexion a échoué.");
                }
              })();
            }}
          >
            <LogOut className="size-4" /> Changer de compte
          </Button>
        }
      />
    );
  }

  if (!setupStatus?.configured) {
    if (setupStatus?.missingSuperAdminEmails) {
      return (
        <AdminSetupNotice
          title="Adresse super-admin absente"
          message="Dans Vercel, ajoutez la variable SUPER_ADMIN_EMAILS avec l’adresse e-mail que vous voulez utiliser, sélectionnez Production, puis effectuez un nouveau déploiement."
        />
      );
    }

    if (setupStatus?.missingSetupToken) {
      return (
        <AdminSetupNotice
          title="Code d’initialisation absent"
          message="Dans Vercel, ajoutez SUPER_ADMIN_SETUP_TOKEN avec un secret aléatoire d’au moins 32 caractères, sélectionnez Production, puis redéployez. Ne mettez pas ce token dans le code ni dans le dépôt."
        />
      );
    }

    return (
      <AdminSetupNotice
        title="Configuration requise"
        message="Configurez les variables SUPER_ADMIN_EMAILS et SUPER_ADMIN_SETUP_TOKEN sur le serveur, puis redéployez."
      />
    );
  }

  if (setupStatus.completed) {
    return (
      <AdminSetupNotice
        title="Le compte super-admin existe déjà"
        message="Connectez-vous avec le compte super-admin existant pour ouvrir le tableau de bord."
        action={
          <Button asChild>
            <Link to="/auth?mode=signin&returnTo=%2Fadmin">Se connecter</Link>
          </Button>
        }
      />
    );
  }

  return (
    <AdminSetupNotice
      title="Initialisation non disponible"
      message="SUPER_ADMIN_SETUP_TOKEN doit être défini avec un code secret d’au moins 32 caractères. Après l’initialisation du compte, vous pourrez supprimer cette variable."
    />
  );
}

function AdminSetupNotice({
  title,
  message,
  action,
}: {
  title: string;
  message: string;
  action?: React.ReactNode;
}) {
  return (
    <main className="flex min-h-screen items-center justify-center bg-background p-6">
      <Card className="w-full max-w-lg">
        <CardHeader>
          <ShieldCheck className="size-8 text-primary" />
          <CardTitle>{title}</CardTitle>
          <CardDescription>{message}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap gap-2">
          {action}
          <Button asChild variant="outline"><Link to="/"><ArrowLeft /> Retour à l’accueil</Link></Button>
        </CardContent>
      </Card>
    </main>
  );
}

function SuperAdminBootstrapForm() {
  const [fullName, setFullName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [setupToken, setSetupToken] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    if (password !== confirmPassword) {
      setError("Les deux mots de passe ne correspondent pas.");
      return;
    }

    setSubmitting(true);
    try {
      await apiClient.bootstrapSuperAdmin({
        fullName: fullName.trim(),
        email: email.trim(),
        password,
        setupToken,
      });
      window.location.assign("/admin");
    } catch (submitError) {
      setError(
        submitError instanceof Error
          ? submitError.message
          : "La création du compte super-admin a échoué.",
      );
      setSubmitting(false);
    }
  };

  return (
    <main className="flex min-h-screen items-center justify-center bg-background p-6">
      <Card className="w-full max-w-md">
        <CardHeader>
          <div className="flex size-11 items-center justify-center rounded-xl bg-primary/10 text-primary">
            <ShieldCheck className="size-5" />
          </div>
          <CardTitle>Créer le compte super-admin</CardTitle>
          <CardDescription>
            Première configuration de ChopMboa. Utilisez l’adresse autorisée dans
            SUPER_ADMIN_EMAILS et choisissez un mot de passe unique d’au moins 12 caractères.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="admin-full-name">Nom complet</Label>
              <Input
                id="admin-full-name"
                autoComplete="name"
                value={fullName}
                onChange={(event) => setFullName(event.target.value)}
                minLength={2}
                required
                disabled={submitting}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="admin-email">Adresse e-mail autorisée</Label>
              <Input
                id="admin-email"
                type="email"
                autoComplete="email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                required
                disabled={submitting}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="admin-password">Mot de passe</Label>
              <Input
                id="admin-password"
                type="password"
                autoComplete="new-password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                minLength={12}
                required
                disabled={submitting}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="admin-password-confirm">Confirmer le mot de passe</Label>
              <Input
                id="admin-password-confirm"
                type="password"
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
                minLength={12}
                required
                disabled={submitting}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="admin-setup-token">Code privé d’initialisation</Label>
              <Input
                id="admin-setup-token"
                type="password"
                autoComplete="off"
                value={setupToken}
                onChange={(event) => setSetupToken(event.target.value)}
                minLength={32}
                required
                disabled={submitting}
              />
            </div>
            {error && (
              <p role="alert" className="rounded-md bg-destructive/8 px-3 py-2 text-sm text-destructive">
                {error}
              </p>
            )}
            <Button className="w-full" type="submit" disabled={submitting}>
              {submitting && <Loader2 className="size-4 animate-spin" />}
              Créer mon compte et ouvrir l’administration
            </Button>
          </form>
        </CardContent>
      </Card>
    </main>
  );
}

type AdminDriver = {
  id: string;
  fullName: string;
  email: string | null;
  phone: string | null;
  isActive: boolean;
  createdAt: string;
  city: string | null;
  districts: string | null;
  vehicleType: string | null;
  vehicleModel: string | null;
  vehiclePlate: string | null;
  idNumber: string | null;
  idExpiry: string | null;
  cniPhoto: string | null;
  licenseNumber: string | null;
  licenseExpiry: string | null;
  licensePhoto: string | null;
  insuranceExpiry: string | null;
  technicalControlExpiry: string | null;
  vignetteExpiry: string | null;
  isApproved: boolean;
  documentsComplete: boolean;
  missingDocuments: string[];
  approvedAt: string | null;
  approvedByName: string | null;
  approvalNote: string | null;
  hasProfile: boolean;
  memberships: { restaurantId: string; restaurantName: string; role: string }[];
  deliveriesCount: number;
};

function SuperAdminDashboard({
  user,
  signOut,
}: {
  user: SessionUser | null;
  signOut: () => Promise<void>;
}) {
  const [createOpen, setCreateOpen] = useState(false);
  const [paymentOpen, setPaymentOpen] = useState(false);
  const [paymentOwnerId, setPaymentOwnerId] = useState("");
  const [paymentAmount, setPaymentAmount] = useState("");
  const [paymentMethod, setPaymentMethod] = useState<AdminSubscriptionPayment["payment_method"]>("mobile_money");
  const [paymentDate, setPaymentDate] = useState(localDateInputValue());
  const [paymentReference, setPaymentReference] = useState("");
  const [paymentNote, setPaymentNote] = useState("");
  const [paymentConfirmed, setPaymentConfirmed] = useState(false);
  const [revenuePeriod, setRevenuePeriod] = useState<AdminFinancialOverview["period"]>("month");
  const [dashboardPeriod, setDashboardPeriod] = useState<AdminDashboardData["period"]>("30days");
  const [activeTab, setActiveTab] = useState("dashboard");
  const [selectedAccount, setSelectedAccount] = useState<AdminAccount | null>(null);
  const [detailPlanId, setDetailPlanId] = useState("");
  const [detailStatus, setDetailStatus] = useState<"trial" | "active" | "expired" | "cancelled">("active");
  const [detailFeatures, setDetailFeatures] = useState<string[]>([]);
  const [detailMonths, setDetailMonths] = useState("1");
  const [busy, setBusy] = useState(false);
  const [accountSearch, setAccountSearch] = useState("");
  const [accountPlanFilter, setAccountPlanFilter] = useState("all");
  const [accountStatusFilter, setAccountStatusFilter] = useState("all");
  const [accountPage, setAccountPage] = useState(1);
  const [restaurantSearch, setRestaurantSearch] = useState("");
  const [supportReplies, setSupportReplies] = useState<Record<string,string>>({});
  const [auditActionFilter, setAuditActionFilter] = useState("");
  const [auditAdminFilter, setAuditAdminFilter] = useState("");
  const [auditFrom, setAuditFrom] = useState("");
  const [auditTo, setAuditTo] = useState("");
  const [auditPage, setAuditPage] = useState(1);
  const [ownerName, setOwnerName] = useState("");
  const [ownerEmail, setOwnerEmail] = useState("");
  const [restaurantName, setRestaurantName] = useState("");
  const [restaurantCity, setRestaurantCity] = useState("");
  const [restaurantAddress, setRestaurantAddress] = useState("");
  const [restaurantPhone, setRestaurantPhone] = useState("");
  const [overrideRestaurants, setOverrideRestaurants] = useState("");
  const [overrideTables, setOverrideTables] = useState("");
  const [overrideUsers, setOverrideUsers] = useState("");
  const [overridePrice, setOverridePrice] = useState("");

  const overviewPoll = usePollAction<AdminOverview>(api.superAdmin.overview, {});
  const accountsPoll = usePollAction<AdminAccount[]>(api.superAdmin.listAccounts, {});
  const driversPoll = usePollAction<AdminDriver[]>(api.superAdmin.listDrivers, {}, 30_000, activeTab === "drivers");
  const setDriverApproval = useAction<{ driverUserId: string; approved: boolean; reason?: string }, { ok: true }>(api.superAdmin.setDriverApproval);
  const [driverDialog, setDriverDialog] = useState<{ driver: AdminDriver; approve: boolean } | null>(null);
  const [driverNote, setDriverNote] = useState("");
  const [driverBusy, setDriverBusy] = useState(false);
  const restaurantsPoll = usePollAction<AdminRestaurant[]>(api.superAdmin.listRestaurants, {});
  const plansPoll = usePollAction<AdminPlan[]>(api.superAdmin.listPlans, {});
  const auditPoll = usePollAction<AuditPage>(api.superAdmin.listAudit, {page:auditPage,pageSize:25,action:auditActionFilter,admin:auditAdminFilter,from:auditFrom,to:auditTo});
  const accountHistoryPoll = usePollAction<AccountHistory>(api.superAdmin.accountHistory, selectedAccount ? {ownerId:selectedAccount.id} : null, 30_000, Boolean(selectedAccount));
  const supportPoll = usePollAction<SupportTicket[]>(api.superAdmin.supportList, {}, 30_000, activeTab === "support");
  const runtimePoll = usePollAction<RuntimeStatus>(api.superAdmin.runtimeStatus, {}, 30_000, activeTab === "technical");
  const updateTicket = useAction<{ticketId:string;status:string;reply?:string},{ok:true}>(api.superAdmin.supportUpdate);
  const voidPayment = useAction<{paymentId:string;reason:string},{ok:true}>(api.superAdmin.voidPayment);
  const financialPoll = usePollAction<AdminFinancialOverview>(
    api.superAdmin.financialOverview,
    { period: revenuePeriod },
    15_000,
    activeTab === "revenue",
  );
  const dashboardPoll = usePollAction<AdminDashboardData>(
    api.superAdmin.dashboardOverview,
    { period: dashboardPeriod },
    30_000,
    activeTab === "dashboard",
  );

  const createOwner = useAction<{
    fullName: string;
    email: string;
    restaurantName?: string;
    city?: string;
    address?: string;
    phone?: string;
  }, { ok: true; ownerId: string; restaurantId: string | null; mustResetPassword: true }>(
    api.superAdmin.createOwner,
  );
  const updateAccountStatus = useAction<{
    userId: string;
    active: boolean;
    reason: string;
  }, { ok: true }>(api.superAdmin.updateAccountStatus);
  const updateRestaurantStatus = useAction<{
    restaurantId: string;
    active: boolean;
    reason: string;
  }, { ok: true }>(api.superAdmin.updateRestaurantStatus);
  const updateSubscription = useAction<{
    ownerId: string;
    planId: string;
    status: "trial" | "active" | "expired" | "cancelled";
    durationMonths?: number;
    customPriceFcfa?: number | null;
    maxRestaurants?: number | null;
    maxTablesPerRestaurant?: number | null;
    maxUsersPerRestaurant?: number | null;
    features?: string[];
    reason: string;
  }, { ok: true }>(api.superAdmin.updateSubscription);
  const recordSubscriptionPayment = useAction<{
    ownerId: string;
    amountFcfa: number;
    paymentMethod: AdminSubscriptionPayment["payment_method"];
    reference: string | null;
    note: string | null;
    paidAt: string;
    confirmed: true;
  }, { ok: true; paymentId: string }>(api.superAdmin.recordSubscriptionPayment);
  const assignRestaurantOwner = useAction<{
    restaurantId: string;
    ownerId: string;
    reason: string;
  }, { ok: true }>(api.superAdmin.assignRestaurantOwner);

  const accounts = accountsPoll.data ?? [];
  const restaurants = restaurantsPoll.data ?? [];
  const plans = plansPoll.data ?? [];
  const overview = overviewPoll.data;
  const financialOverview = financialPoll.data;
  const dashboard = dashboardPoll.data;
  const detailAccount = selectedAccount
    ? accounts.find((account) => account.id === selectedAccount.id) ?? selectedAccount
    : null;
  const detailRestaurants = detailAccount
    ? restaurants.filter((restaurant) => restaurant.owner_id === detailAccount.id)
    : [];
  const currentPlan = plans.find((plan) => plan.id === detailAccount?.plan_id);
  const currentLimits = [
    ["Restaurants", detailAccount?.effective_max_restaurants ?? currentPlan?.max_restaurants],
    ["Tables par restaurant", detailAccount?.effective_max_tables ?? currentPlan?.max_tables_per_restaurant],
    ["Utilisateurs par restaurant", detailAccount?.effective_max_users ?? currentPlan?.max_users_per_restaurant],
  ] as const;
  const detailPlan = plans.find((plan) => plan.id === detailPlanId);
  const detailMonthlyPrice = overridePrice.trim()
    ? Number(overridePrice)
    : Number(detailPlan?.price_fcfa ?? detailAccount?.effective_price_fcfa ?? 0);
  const detailTotal = detailMonthlyPrice * Number(detailMonths);
  const locatedRestaurants = useMemo(
    () => restaurants.filter((restaurant) =>
      restaurant.latitude !== null &&
      restaurant.longitude !== null &&
      Number.isFinite(Number(restaurant.latitude)) &&
      Number.isFinite(Number(restaurant.longitude)),
    ),
    [restaurants],
  );
  const filteredAccounts = accounts.filter((account) =>
    `${account.full_name} ${account.email}`.toLowerCase().includes(accountSearch.toLowerCase()) &&
    (accountPlanFilter === "all" || (account.plan_code ?? "none") === accountPlanFilter) &&
    (accountStatusFilter === "all" || (accountStatusFilter === "suspended" ? !account.is_active : accountStatusFilter === "active" ? account.is_active : (account.subscription_status ?? "none") === accountStatusFilter)),
  );
  const accountPageSize = 20;
  const pagedAccounts = filteredAccounts.slice((accountPage - 1) * accountPageSize, accountPage * accountPageSize);
  const filteredRestaurants = restaurants.filter((restaurant) =>
    `${restaurant.name} ${restaurant.owner_name ?? ""} ${restaurant.owner_email ?? ""} ${restaurant.address ?? ""}`
      .toLowerCase()
      .includes(restaurantSearch.toLowerCase()),
  );

  const submitDriverApproval = async () => {
    if (!driverDialog) return;
    setDriverBusy(true);
    try {
      await setDriverApproval({
        driverUserId: driverDialog.driver.id,
        approved: driverDialog.approve,
        reason: driverNote.trim() || undefined,
      });
      toast.success(driverDialog.approve ? "Compte livreur validé. Le livreur peut passer en ligne." : "Autorisation retirée : le livreur ne peut plus prendre de courses.");
      setDriverDialog(null);
      setDriverNote("");
      driversPoll.refresh();
      auditPoll.refresh();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Action impossible.");
    } finally {
      setDriverBusy(false);
    }
  };

  const refreshAll = () => {
    overviewPoll.refresh();
    accountsPoll.refresh();
    driversPoll.refresh();
    restaurantsPoll.refresh();
    plansPoll.refresh();
    auditPoll.refresh();
    accountHistoryPoll.refresh();
    financialPoll.refresh();
    dashboardPoll.refresh();
  };

  const runAdminAction = async (action: () => Promise<unknown>, successMessage: string) => {
    setBusy(true);
    try {
      await action();
      toast.success(successMessage);
      refreshAll();
      return true;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "L’action administrative a échoué.");
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleCreateOwner = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const fullName = ownerName.trim();
    const email = ownerEmail.trim().toLowerCase();
    if (!fullName || !email) return;
    const created = await runAdminAction(
      () => createOwner({
        fullName,
        email,
        restaurantName: restaurantName.trim() || undefined,
        city: restaurantCity.trim() || undefined,
        address: restaurantAddress.trim() || undefined,
        phone: restaurantPhone.trim() || undefined,
      }),
      "Compte propriétaire créé. Il devra utiliser « Mot de passe oublié » pour définir son accès.",
    );
    if (!created) return;
    setCreateOpen(false);
    setOwnerName("");
    setOwnerEmail("");
    setRestaurantName("");
    setRestaurantCity("");
    setRestaurantAddress("");
    setRestaurantPhone("");
  };

  const handleRecordPayment = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const amountFcfa = Number(paymentAmount);
    if (
      !paymentOwnerId ||
      !Number.isSafeInteger(amountFcfa) ||
      amountFcfa <= 0 ||
      amountFcfa > 1_000_000_000 ||
      !paymentDate ||
      !paymentConfirmed
    ) {
      toast.error("Choisissez un client, un montant valide et confirmez la réception du paiement.");
      return;
    }
    const paidAt = new Date(`${paymentDate}T12:00:00`);
    if (Number.isNaN(paidAt.getTime())) {
      toast.error("La date de réception du paiement est invalide.");
      return;
    }
    const saved = await runAdminAction(
      () => recordSubscriptionPayment({
        ownerId: paymentOwnerId,
        amountFcfa,
        paymentMethod,
        reference: paymentReference.trim() || null,
        note: paymentNote.trim() || null,
        paidAt: paidAt.toISOString(),
        confirmed: true,
      }),
      "Paiement reçu enregistré.",
    );
    if (saved) {
      setPaymentOpen(false);
      setPaymentOwnerId("");
      setPaymentAmount("");
      setPaymentMethod("mobile_money");
      setPaymentDate(localDateInputValue());
      setPaymentReference("");
      setPaymentNote("");
      setPaymentConfirmed(false);
    }
  };

  const openAccountDetails = (account: AdminAccount) => {
    setSelectedAccount(account);
    setDetailPlanId(account.plan_id ?? plans[0]?.id ?? "");
    setDetailFeatures(parseFeatureList(account.effective_features ?? account.plan_features));
    setDetailMonths("1");
    const hasActiveOverride = !account.override_expires_at ||
      new Date(account.override_expires_at).getTime() > Date.now();
    setOverrideRestaurants(
      !hasActiveOverride || account.override_max_restaurants == null ? "" : String(account.override_max_restaurants),
    );
    setOverrideTables(
      !hasActiveOverride || account.override_max_tables == null ? "" : String(account.override_max_tables),
    );
    setOverrideUsers(
      !hasActiveOverride || account.override_max_users == null ? "" : String(account.override_max_users),
    );
    setOverridePrice(
      account.custom_price_fcfa != null &&
        hasActiveOverride
        ? String(account.custom_price_fcfa)
        : "",
    );
    setDetailStatus(
      account.subscription_status === "trial" ||
        account.subscription_status === "expired" ||
        account.subscription_status === "cancelled"
        ? account.subscription_status
        : "active",
    );
  };

  const applyDetailSubscription = async () => {
    if (!selectedAccount || !detailPlanId) {
      toast.error("Choisissez un plan avant d’enregistrer.");
      return;
    }
    const parseLimit = (value: string) => {
      if (!value.trim()) return null;
      const parsed = Number(value);
      return Number.isInteger(parsed) && parsed >= -1 && parsed <= 10000 ? parsed : Number.NaN;
    };
    const maxRestaurants = parseLimit(overrideRestaurants);
    const maxTablesPerRestaurant = parseLimit(overrideTables);
    const maxUsersPerRestaurant = parseLimit(overrideUsers);
    if (
      Number.isNaN(maxRestaurants) || Number.isNaN(maxTablesPerRestaurant) ||
      Number.isNaN(maxUsersPerRestaurant) ||
      !Number.isInteger(Number(detailMonths)) || Number(detailMonths) < 1 || Number(detailMonths) > 120 ||
      !Number.isSafeInteger(detailMonthlyPrice) || detailMonthlyPrice < 0 || detailMonthlyPrice > 1_000_000_000
    ) {
      toast.error("Vérifiez le prix, la durée et les limites saisis.");
      return;
    }
    const reason = askReason(`modifier l’abonnement de ${selectedAccount.full_name}`);
    if (!reason) return;
    await runAdminAction(
      () => updateSubscription({
        ownerId: selectedAccount.id,
        planId: detailPlanId,
        status: detailStatus,
        durationMonths: Number(detailMonths),
        customPriceFcfa: overridePrice.trim() ? detailMonthlyPrice : null,
        maxRestaurants,
        maxTablesPerRestaurant,
        maxUsersPerRestaurant,
        features: detailFeatures,
        reason,
      }),
      "Abonnement mis à jour.",
    );
  };

  const exportPaymentsCsv = () => {
    const rows = financialOverview?.payments ?? [];
    const csv = [["Date","Client","Email","Plan","Montant FCFA","Moyen","Référence","Note","Saisi par"], ...rows.map((p)=>[p.paid_at,p.owner_name,p.owner_email,p.plan_name,p.amount_fcfa,p.payment_method,p.reference??"",p.note??"",p.recorded_by_name])]
      .map((row)=>row.map((cell)=>`"${String(cell).replace(/"/g,'""')}"`).join(",")).join("\r\n");
    const url = URL.createObjectURL(new Blob(["\uFEFF",csv],{type:"text/csv;charset=utf-8"}));
    const link=document.createElement("a"); link.href=url; link.download="paiements-saas.csv"; link.click(); URL.revokeObjectURL(url);
  };

  if (!user?.isSuperAdmin) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-background p-6">
        <Card className="w-full max-w-md">
          <CardHeader>
            <ShieldCheck className="size-8 text-destructive" />
            <CardTitle>Accès super-admin refusé</CardTitle>
            <CardDescription>
              Cette zone est réservée aux adresses configurées dans SUPER_ADMIN_EMAILS.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button asChild variant="outline"><Link to="/"><ArrowLeft /> Retour à l’accueil</Link></Button>
          </CardContent>
        </Card>
      </main>
    );
  }

  const pollError = overviewPoll.error || accountsPoll.error || restaurantsPoll.error || plansPoll.error;
  const navItems = [
    { value: "dashboard", label: "Tableau de bord", icon: LayoutDashboard },
    { value: "accounts", label: "Propriétaires", icon: Users },
    { value: "drivers", label: "Livreurs", icon: Bike },
    { value: "revenue", label: "Revenus abonnements", icon: BadgeDollarSign },
    { value: "restaurants", label: "Restaurants", icon: Store },
    { value: "map", label: "Carte", icon: MapPinned },
    { value: "audit", label: "Journal d’audit", icon: ScrollText },
    { value: "support", label: "Support", icon: LifeBuoy },
    { value: "technical", label: "Supervision", icon: Activity },
  ];

  return (
    <main className="min-h-screen bg-muted/40">
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-64 flex-col border-r bg-card lg:flex">
        <Link to="/" className="flex h-16 items-center gap-3 border-b px-5">
          <div className="flex size-9 items-center justify-center rounded-xl bg-primary text-primary-foreground">
            <ShieldCheck className="size-5" />
          </div>
          <div className="min-w-0">
            <p className="truncate text-sm font-bold">ChopMboa</p>
            <p className="text-xs text-muted-foreground">Administration SaaS</p>
          </div>
        </Link>
        <div className="px-3 pt-6">
          <p className="px-3 pb-2 text-[11px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
            Gestion
          </p>
          <nav className="space-y-1" aria-label="Navigation administration">
            {navItems.map(({ value, label, icon: Icon }) => (
              <button
                key={value}
                type="button"
                onClick={() => setActiveTab(value)}
                aria-current={activeTab === value ? "page" : undefined}
                className={[
                  "flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left text-sm transition-colors",
                  activeTab === value
                    ? "bg-primary/10 font-medium text-primary"
                    : "text-muted-foreground hover:bg-muted hover:text-foreground",
                ].join(" ")}
              >
                <Icon className="size-4 shrink-0" />
                <span>{label}</span>
              </button>
            ))}
          </nav>
        </div>
        <div className="mt-auto border-t p-4">
          <p className="truncate text-xs text-muted-foreground" title={user.email ?? undefined}>{user.email}</p>
          <Button variant="ghost" size="sm" className="mt-3 w-full justify-start" onClick={() => void signOut()}>
            <LogOut className="size-4" /> Déconnexion
          </Button>
        </div>
      </aside>

      <div className="min-w-0 lg:pl-64">
        <header className="sticky top-0 z-20 border-b bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/80">
          <div className="flex min-h-16 items-center justify-between gap-4 px-4 sm:px-6">
            <div className="flex min-w-0 items-center gap-3">
              <div className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary lg:hidden">
                <ShieldCheck className="size-5" />
              </div>
              <div className="min-w-0">
                <p className="text-xs text-muted-foreground">Administration / {navItems.find((item) => item.value === activeTab)?.label}</p>
                <h1 className="truncate text-base font-semibold sm:text-lg">
                  {activeTab === "dashboard" ? "Tableau de bord"
                    : activeTab === "accounts" ? "Gestion des propriétaires"
                    : activeTab === "drivers" ? "Validation des livreurs"
                    : activeTab === "revenue" ? "Abonnements & revenus"
                      : activeTab === "restaurants" ? "Restaurants"
                        : activeTab === "map" ? "Carte des restaurants" : activeTab === "support" ? "Support clients" : activeTab === "technical" ? "Supervision technique" : "Journal d’audit"}
                </h1>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Button variant="outline" size="sm" onClick={refreshAll} disabled={busy}>
                <RefreshCw className="size-4" /><span className="hidden sm:inline">Actualiser</span>
              </Button>
              {(activeTab === "accounts" || activeTab === "dashboard") && (
                <Button size="sm" onClick={() => setCreateOpen(true)}>
                  <Users className="size-4" /><span className="hidden sm:inline">Créer un propriétaire</span>
                </Button>
              )}
              {(activeTab === "revenue" || activeTab === "dashboard") && (
                <Button size="sm" onClick={() => setPaymentOpen(true)} disabled={!accounts.length}>
                  <BadgeDollarSign className="size-4" /><span className="hidden sm:inline">Enregistrer un paiement</span>
                </Button>
              )}
              <Button
                variant="ghost"
                size="icon"
                className="lg:hidden"
                aria-label="Déconnexion"
                title="Déconnexion"
                onClick={() => void signOut()}
              >
                <LogOut className="size-4" />
              </Button>
            </div>
          </div>
          <div className="border-t px-3 py-2 lg:hidden">
            <nav className="flex gap-1 overflow-x-auto" aria-label="Navigation administration">
              {navItems.map(({ value, label, icon: Icon }) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => setActiveTab(value)}
                  aria-current={activeTab === value ? "page" : undefined}
                  className={[
                    "flex shrink-0 items-center gap-2 rounded-md px-3 py-2 text-xs font-medium",
                    activeTab === value ? "bg-primary/10 text-primary" : "text-muted-foreground hover:bg-muted",
                  ].join(" ")}
                >
                  <Icon className="size-3.5" />{label}
                </button>
              ))}
            </nav>
          </div>
        </header>

        <div className="mx-auto max-w-[1600px] space-y-6 px-4 py-6 sm:px-6 lg:px-8">
        {pollError && (
          <div role="alert" className="flex items-start gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm">
            <CircleAlert className="mt-0.5 size-4 shrink-0 text-destructive" />
            <div>
              <p className="font-medium">Certaines données d’administration n’ont pas pu être chargées.</p>
              <p className="mt-1 text-muted-foreground">{pollError.message}</p>
            </div>
          </div>
        )}

        <Tabs value={activeTab} onValueChange={setActiveTab} className="space-y-4">

          <TabsContent value="dashboard" className="space-y-5">
            <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-end">
              <div>
                <p className="text-sm text-muted-foreground">Vue générale de votre activité SaaS</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  Les revenus encaissés sont les paiements confirmés manuellement. Aucun chiffre d’affaires des restaurants n’est affiché ici.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <Label htmlFor="dashboard-period" className="whitespace-nowrap">Période</Label>
                <select
                  id="dashboard-period"
                  className="h-9 rounded-md border border-input bg-background px-2 text-sm"
                  value={dashboardPeriod}
                  onChange={(event) => setDashboardPeriod(event.target.value as AdminDashboardData["period"])}
                >
                  <option value="7days">7 derniers jours</option>
                  <option value="30days">30 derniers jours</option>
                  <option value="12months">12 derniers mois</option>
                </select>
              </div>
            </div>

            {dashboardPoll.error && (
              <div role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm">
                Impossible de charger les indicateurs du tableau de bord : {dashboardPoll.error.message}
              </div>
            )}

            {(dashboardPoll.loading && !dashboard) || (overviewPoll.loading && !overview) ? (
              <div className="flex min-h-48 items-center justify-center text-sm text-muted-foreground">
                <Loader2 className="mr-2 size-4 animate-spin" /> Chargement du tableau de bord…
              </div>
            ) : dashboard && overview ? (
              <>
                <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
                  <MetricCard
                    title="Propriétaires"
                    value={`${overview.accounts.active} / ${overview.accounts.total}`}
                    detail={`${overview.accounts.admin_created} créés par l’administration`}
                    icon={<Users />}
                  />
                  <MetricCard
                    title="Nouveaux propriétaires"
                    value={dashboard.metrics.new_accounts}
                    detail={`${dashboard.metrics.previous_accounts} sur la période précédente`}
                    icon={<TrendingUp />}
                  />
                  <MetricCard
                    title="Abonnements actifs"
                    value={dashboard.metrics.active_subscriptions}
                    detail={`${dashboard.metrics.trial_subscriptions} essais BUSINESS en cours`}
                    icon={<Building2 />}
                  />
                  <MetricCard
                    title="Revenu mensuel récurrent estimé"
                    value={formatFcfa(dashboard.metrics.monthly_recurring_fcfa)}
                    detail="Calculé sur les abonnements actifs, hors essais"
                    icon={<BadgeDollarSign />}
                  />
                  <MetricCard
                    title="Encaissé sur la période"
                    value={formatFcfa(dashboard.metrics.collected_fcfa)}
                    detail={`${dashboard.metrics.payment_count} paiement(s) confirmé(s)`}
                    icon={<BadgeDollarSign />}
                  />
                  <MetricCard
                    title="Restaurants"
                    value={`${overview.restaurants.active} / ${overview.restaurants.total}`}
                    detail={`${dashboard.metrics.new_restaurants} nouveau(x) · ${dashboard.metrics.previous_restaurants} sur la période précédente`}
                    icon={<Store />}
                  />
                  <MetricCard
                    title="Échéances dans les 7 jours"
                    value={dashboard.metrics.expiring_soon}
                    detail={`${dashboard.metrics.expired_subscriptions} expiré(s) · ${dashboard.metrics.cancelled_subscriptions} annulé(s)`}
                    icon={<Clock3 />}
                  />
                  <MetricCard
                    title="Activité · 30 jours"
                    value={overview.usage.active_30_days}
                    detail={`${overview.usage.actions_30_days} actions agrégées · ${overview.usage.active_today} aujourd’hui`}
                    icon={<RefreshCw />}
                  />
                </div>

                <div className="grid gap-4 xl:grid-cols-2">
                  <Card>
                    <CardHeader>
                      <CardTitle>Évolution de la plateforme</CardTitle>
                      <CardDescription>
                        Nouveaux propriétaires et modifications d’abonnement enregistrées par l’administration.
                      </CardDescription>
                    </CardHeader>
                    <CardContent>
                      <div className="h-72 w-full">
                        <ResponsiveContainer width="100%" height="100%">
                          <AreaChart data={dashboard.trends} margin={{ top: 8, right: 8, left: -18, bottom: 0 }}>
                            <defs>
                              <linearGradient id="adminAccountsFill" x1="0" y1="0" x2="0" y2="1">
                                <stop offset="5%" stopColor="var(--primary)" stopOpacity={0.28} />
                                <stop offset="95%" stopColor="var(--primary)" stopOpacity={0} />
                              </linearGradient>
                              <linearGradient id="adminSubscriptionsFill" x1="0" y1="0" x2="0" y2="1">
                                <stop offset="5%" stopColor="var(--chart-3)" stopOpacity={0.2} />
                                <stop offset="95%" stopColor="var(--chart-3)" stopOpacity={0} />
                              </linearGradient>
                            </defs>
                            <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
                            <XAxis
                              dataKey="bucket"
                              tickFormatter={(value: string) => formatTrendDate(value, dashboardPeriod)}
                              tick={{ fontSize: 11, fill: "var(--muted-foreground)" }}
                              minTickGap={20}
                            />
                            <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: "var(--muted-foreground)" }} />
                            <RechartsTooltip
                              labelFormatter={(value) => formatTrendDate(String(value), dashboardPeriod)}
                              contentStyle={{ background: "var(--popover)", borderColor: "var(--border)", borderRadius: 8 }}
                            />
                            <Area
                              type="monotone"
                              dataKey="new_accounts"
                              name="Nouveaux propriétaires"
                              stroke="var(--primary)"
                              fill="url(#adminAccountsFill)"
                              strokeWidth={2}
                            />
                            <Area
                              type="monotone"
                              dataKey="subscription_changes"
                              name="Changements d’abonnement"
                              stroke="var(--chart-3)"
                              fill="url(#adminSubscriptionsFill)"
                              strokeWidth={2}
                            />
                            <Legend />
                          </AreaChart>
                        </ResponsiveContainer>
                      </div>
                    </CardContent>
                  </Card>

                  <Card>
                    <CardHeader>
                      <CardTitle>Encaissements SaaS</CardTitle>
                      <CardDescription>
                        Paiements d’abonnement confirmés et enregistrés par l’équipe, en FCFA.
                      </CardDescription>
                    </CardHeader>
                    <CardContent>
                      <div className="h-72 w-full">
                        <ResponsiveContainer width="100%" height="100%">
                          <AreaChart data={dashboard.trends} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                            <defs>
                              <linearGradient id="adminRevenueFill" x1="0" y1="0" x2="0" y2="1">
                                <stop offset="5%" stopColor="var(--primary)" stopOpacity={0.3} />
                                <stop offset="95%" stopColor="var(--primary)" stopOpacity={0} />
                              </linearGradient>
                            </defs>
                            <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
                            <XAxis
                              dataKey="bucket"
                              tickFormatter={(value: string) => formatTrendDate(value, dashboardPeriod)}
                              tick={{ fontSize: 11, fill: "var(--muted-foreground)" }}
                              minTickGap={20}
                            />
                            <YAxis
                              tickFormatter={(value: number) => value >= 1_000_000
                                ? `${(value / 1_000_000).toFixed(1)}M`
                                : value >= 1_000 ? `${Math.round(value / 1_000)}k` : String(value)}
                              tick={{ fontSize: 11, fill: "var(--muted-foreground)" }}
                            />
                            <RechartsTooltip
                              labelFormatter={(value) => formatTrendDate(String(value), dashboardPeriod)}
                              formatter={(value) => [formatFcfa(Number(value)), "Encaissé"]}
                              contentStyle={{ background: "var(--popover)", borderColor: "var(--border)", borderRadius: 8 }}
                            />
                            <Area
                              type="monotone"
                              dataKey="collected_fcfa"
                              name="Encaissé"
                              stroke="var(--primary)"
                              fill="url(#adminRevenueFill)"
                              strokeWidth={2}
                            />
                            <Legend />
                          </AreaChart>
                        </ResponsiveContainer>
                      </div>
                    </CardContent>
                  </Card>
                </div>

                <div className="grid gap-4 xl:grid-cols-2">
                  <Card>
                    <CardHeader>
                      <CardTitle>Abonnements par plan</CardTitle>
                      <CardDescription>
                        Répartition actuelle, revenus mensuels récurrents estimés ; essais séparés des abonnements payants.
                      </CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-3">
                      {dashboard.byPlan.map((plan) => (
                        <div key={plan.plan_name} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3">
                          <div>
                            <p className="font-medium">{plan.plan_name}</p>
                            <p className="text-xs text-muted-foreground">
                              {plan.active_count} actif(s) · {plan.trial_count} essai(s)
                            </p>
                          </div>
                          <p className="text-sm font-semibold">{formatFcfa(plan.monthly_recurring_fcfa)} / mois</p>
                        </div>
                      ))}
                      {!dashboard.byPlan.length && (
                        <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">
                          Aucun abonnement attribué.
                        </p>
                      )}
                      <div className="rounded-lg bg-primary/5 p-3">
                        <p className="text-xs text-muted-foreground">Prévisionnel des cycles actifs (non encaissé)</p>
                        <p className="mt-1 font-semibold">{formatFcfa(dashboard.metrics.current_period_forecast_fcfa)}</p>
                      </div>
                    </CardContent>
                  </Card>

                  <Card>
                    <CardHeader>
                      <CardTitle>À surveiller</CardTitle>
                      <CardDescription>
                        Comptes suspendus, abonnements expirés et échéances prochaines.
                      </CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-2">
                      {dashboard.alerts.slice(0, 7).map((alert) => {
                        const account = accounts.find((item) => item.id === alert.owner_id);
                        const label = alert.type === "suspended" ? "Compte suspendu"
                          : alert.type === "trial_ending" ? "Essai bientôt terminé"
                            : alert.type === "subscription_ending" ? "Abonnement bientôt expiré"
                              : "Abonnement expiré";
                        return (
                          <button
                            key={`${alert.owner_id}-${alert.type}`}
                            type="button"
                            className="flex w-full items-center justify-between gap-3 rounded-lg border p-3 text-left transition-colors hover:bg-muted/60"
                            onClick={() => account && openAccountDetails(account)}
                          >
                            <span className="min-w-0">
                              <span className="block truncate text-sm font-medium">{alert.owner_name}</span>
                              <span className="block truncate text-xs text-muted-foreground">
                                {label}{alert.plan_name ? ` · ${alert.plan_name}` : ""}
                              </span>
                            </span>
                            <span className="shrink-0 text-right text-xs text-muted-foreground">
                              {alert.due_at ? formatDate(alert.due_at) : "Voir le compte"}
                            </span>
                          </button>
                        );
                      })}
                      {!dashboard.alerts.length && (
                        <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">
                          Aucun compte ou abonnement ne nécessite d’attention.
                        </p>
                      )}
                      {dashboard.metrics.suspended_accounts > 0 && (
                        <p className="text-xs text-muted-foreground">
                          {dashboard.metrics.suspended_accounts} compte(s) suspendu(s) au total.
                        </p>
                      )}
                    </CardContent>
                  </Card>
                </div>

                <div className="grid gap-4 xl:grid-cols-2">
                  <Card>
                    <CardHeader className="flex flex-row items-start justify-between gap-3">
                      <div>
                        <CardTitle>Paiements récents</CardTitle>
                        <CardDescription>Derniers paiements d’abonnement confirmés.</CardDescription>
                      </div>
                      <Button variant="outline" size="sm" onClick={() => setActiveTab("revenue")}>
                        Voir les revenus
                      </Button>
                    </CardHeader>
                    <CardContent className="space-y-2">
                      {dashboard.recentPayments.map((payment) => (
                        <div key={payment.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3">
                          <div className="min-w-0">
                            <p className="truncate text-sm font-medium">{payment.owner_name}</p>
                            <p className="text-xs text-muted-foreground">
                              {payment.plan_name} · {paymentMethodLabel(payment.payment_method)} · {formatDate(payment.paid_at)}
                            </p>
                          </div>
                          <p className="shrink-0 text-sm font-semibold">{formatFcfa(payment.amount_fcfa)}</p>
                        </div>
                      ))}
                      {!dashboard.recentPayments.length && (
                        <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">
                          Aucun paiement enregistré pour le moment.
                        </p>
                      )}
                    </CardContent>
                  </Card>

                  <Card>
                    <CardHeader className="flex flex-row items-start justify-between gap-3">
                      <div>
                        <CardTitle>Activité administrative récente</CardTitle>
                        <CardDescription>Derniers changements de comptes, plans et paramètres.</CardDescription>
                      </div>
                      <Button variant="outline" size="sm" onClick={() => setActiveTab("audit")}>
                        Journal complet
                      </Button>
                    </CardHeader>
                    <CardContent className="space-y-2">
                      {(auditPoll.data?.rows ?? []).slice(0, 6).map((entry) => (
                        <div key={entry.id} className="flex items-start justify-between gap-3 rounded-lg border p-3">
                          <div className="min-w-0">
                            <p className="truncate text-sm font-medium">{entry.action.replace(/_/g, " ")}</p>
                            <p className="truncate text-xs text-muted-foreground">
                              {entry.admin_name} · {entry.target_type} · {entry.target_id ?? "—"}
                            </p>
                          </div>
                          <span className="shrink-0 text-right text-xs text-muted-foreground">{formatDate(entry.created_at)}</span>
                        </div>
                      ))}
                      {!(Array.isArray(auditPoll.data) ? auditPoll.data : auditPoll.data?.rows ?? []).length && (
                        <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">
                          Aucun événement administratif enregistré.
                        </p>
                      )}
                    </CardContent>
                  </Card>
                </div>
              </>
            ) : !dashboardPoll.error ? (
              <div className="rounded-lg border border-dashed p-8 text-center text-sm text-muted-foreground">
                Les données du tableau de bord ne sont pas disponibles.
              </div>
            ) : null}
          </TabsContent>

          <TabsContent value="accounts">
            <Card>
              <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <CardTitle>Comptes propriétaires</CardTitle>
                  <CardDescription>Origine du compte, abonnement, activité et limites SaaS.</CardDescription>
                </div>
                <Input
                  className="sm:max-w-xs"
                  placeholder="Rechercher un nom ou un email"
                  value={accountSearch}
                  onChange={(event) => setAccountSearch(event.target.value)}
                />
                <select className="h-9 rounded-md border bg-background px-2 text-sm" value={accountPlanFilter} onChange={(event)=>{setAccountPlanFilter(event.target.value);setAccountPage(1);}}><option value="all">Tous les plans</option><option value="none">Sans plan</option>{plans.map((plan)=><option key={plan.id} value={plan.code}>{plan.name}</option>)}</select>
                <select className="h-9 rounded-md border bg-background px-2 text-sm" value={accountStatusFilter} onChange={(event)=>{setAccountStatusFilter(event.target.value);setAccountPage(1);}}><option value="all">Tous les statuts</option><option value="active">Compte actif</option><option value="suspended">Compte suspendu</option><option value="trial">Essai</option><option value="expired">Expiré</option><option value="cancelled">Annulé</option><option value="none">Sans abonnement</option></select>
              </CardHeader>
              <CardContent>
                <div className="grid gap-4 md:grid-cols-2 2xl:grid-cols-3">
                  {pagedAccounts.map((account) => (
                    <article key={account.id} className="group rounded-xl border bg-background p-4 shadow-sm transition-shadow hover:shadow-md">
                      <div className="flex items-start justify-between gap-3">
                        <button type="button" className="min-w-0 text-left" onClick={() => openAccountDetails(account)}>
                          <span className="block truncate font-semibold group-hover:text-primary">{account.full_name}</span>
                          <span className="mt-0.5 block truncate text-sm text-muted-foreground">{account.email}</span>
                        </button>
                        <span className={`shrink-0 rounded-full px-2.5 py-1 text-xs font-medium ${account.is_active ? "bg-emerald-500/10 text-emerald-700" : "bg-destructive/10 text-destructive"}`}>
                          {account.is_active ? "Actif" : "Suspendu"}
                        </span>
                      </div>
                      <div className="mt-4 flex items-center justify-between border-y py-3">
                        <div><p className="text-xs text-muted-foreground">Abonnement</p><p className="mt-0.5 font-medium">{account.plan_name ?? "Sans plan"}</p></div>
                        <span className="rounded-md bg-muted px-2 py-1 text-xs">{subscriptionStatusLabel(account.subscription_status)}</span>
                      </div>
                      <div className="grid grid-cols-2 gap-3 py-3 text-sm">
                        <div><p className="text-xs text-muted-foreground">Restaurants</p><p className="font-medium">{account.restaurant_count}</p></div>
                        <div><p className="text-xs text-muted-foreground">Activité · 30 j</p><p className="font-medium">{account.actions_30_days} actions</p></div>
                        <div><p className="text-xs text-muted-foreground">Dernière activité</p><p className="font-medium">{formatDate(account.last_active_at)}</p></div>
                        <div><p className="text-xs text-muted-foreground">Origine</p><p className="font-medium">{account.created_by_admin ? "Administration" : "Inscription"}</p></div>
                      </div>
                      <div className="flex gap-2 pt-2">
                        <Button className="flex-1" variant="outline" onClick={() => openAccountDetails(account)}>Gérer le compte</Button>
                        <Button variant={account.is_active ? "destructive" : "default"} disabled={busy} onClick={() => {
                          const reason = askReason(`${account.is_active ? "suspendre" : "réactiver"} ${account.full_name}`);
                          if (!reason) return;
                          void runAdminAction(() => updateAccountStatus({ userId: account.id, active: !account.is_active, reason }), account.is_active ? "Compte suspendu." : "Compte réactivé.");
                        }}>{account.is_active ? "Suspendre" : "Réactiver"}</Button>
                      </div>
                    </article>
                  ))}
                </div>
                {!filteredAccounts.length && <p className="py-12 text-center text-sm text-muted-foreground">Aucun propriétaire trouvé.</p>}
                <div className="mt-4 flex items-center justify-between text-sm"><span>{filteredAccounts.length} compte(s) · page {accountPage} / {Math.max(1,Math.ceil(filteredAccounts.length/accountPageSize))}</span><div className="flex gap-2"><Button variant="outline" size="sm" disabled={accountPage===1} onClick={()=>setAccountPage((page)=>page-1)}>Précédent</Button><Button variant="outline" size="sm" disabled={accountPage>=Math.ceil(filteredAccounts.length/accountPageSize)} onClick={()=>setAccountPage((page)=>page+1)}>Suivant</Button></div></div>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="revenue" className="space-y-4">
            {financialPoll.error && (
              <div role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm">
                Impossible de charger le suivi des abonnements : {financialPoll.error.message}
              </div>
            )}
            <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-end">
              <div>
                <h2 className="text-lg font-semibold">Revenus des abonnements</h2>
                <p className="text-sm text-muted-foreground">
                  L’encaissé correspond uniquement aux paiements reçus et enregistrés ici. Le prévisionnel n’est pas une preuve de paiement.
                </p>
              </div>
              <div className="flex flex-wrap items-end gap-2">
                <Button variant="outline" size="sm" onClick={exportPaymentsCsv} disabled={!financialOverview?.payments.length}>Exporter CSV</Button>
                <div className="space-y-1">
                  <Label htmlFor="revenue-period">Période des paiements</Label>
                  <select
                    id="revenue-period"
                    className="h-9 rounded-md border border-input bg-background px-2 text-sm"
                    value={revenuePeriod}
                    onChange={(event) => setRevenuePeriod(event.target.value as AdminFinancialOverview["period"])}
                  >
                    <option value="month">Mois en cours</option>
                    <option value="30days">30 derniers jours</option>
                    <option value="year">Année en cours</option>
                    <option value="all">Depuis le début</option>
                  </select>
                </div>
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <MetricCard
                title="Total encaissé"
                value={financialOverview ? formatFcfa(financialOverview.collected.total_fcfa) : "—"}
                detail={`${financialOverview?.collected.payment_count ?? 0} paiement(s) confirmé(s) sur la période`}
                icon={<Building2 />}
              />
              <MetricCard
                title="Prévisionnel des abonnements actifs"
                value={financialOverview ? formatFcfa(
                  financialOverview?.activeSubscriptions.reduce(
                    (total, subscription) => total + Number(subscription.forecast_fcfa),
                    0,
                  ) ?? 0,
                ) : "—"}
                detail={`${financialOverview?.activeSubscriptions.length ?? 0} période(s) active(s) · hors essais · montant prévu, non encaissé`}
                icon={<Clock3 />}
              />
            </div>

            <Card>
              <CardHeader>
                <CardTitle>Répartition par plan</CardTitle>
                <CardDescription>
                  Encaissé filtré selon la période sélectionnée ; prévisionnel calculé sur les abonnements actifs.
                </CardDescription>
              </CardHeader>
              <CardContent className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Plan</TableHead>
                      <TableHead>Encaissé</TableHead>
                      <TableHead>Paiements</TableHead>
                      <TableHead>Prévisionnel actif</TableHead>
                      <TableHead>Abonnements actifs</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {(financialOverview?.byPlan ?? []).map((row) => (
                      <TableRow key={row.plan_name}>
                        <TableCell className="font-medium">{row.plan_name}</TableCell>
                        <TableCell>{formatFcfa(row.collected_fcfa)}</TableCell>
                        <TableCell>{row.payment_count}</TableCell>
                        <TableCell>{formatFcfa(row.forecast_fcfa)}</TableCell>
                        <TableCell>{row.active_count}</TableCell>
                      </TableRow>
                    ))}
                    {!financialPoll.loading && !(financialOverview?.byPlan ?? []).length && (
                      <TableRow><TableCell colSpan={5} className="h-20 text-center text-muted-foreground">Aucun revenu ou abonnement actif pour cette période.</TableCell></TableRow>
                    )}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>Prévisionnel par client</CardTitle>
                <CardDescription>
                  Montants du cycle actuellement actif. Les périodes expirées et les essais sont exclus.
                </CardDescription>
              </CardHeader>
              <CardContent className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Client</TableHead>
                      <TableHead>Plan</TableHead>
                      <TableHead>Prix mensuel</TableHead>
                      <TableHead>Durée</TableHead>
                      <TableHead>Montant prévu</TableHead>
                      <TableHead>Échéance</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {(financialOverview?.activeSubscriptions ?? []).map((subscription) => (
                      <TableRow key={subscription.owner_id}>
                        <TableCell>
                          <p className="font-medium">{subscription.owner_name}</p>
                          <p className="text-xs text-muted-foreground">{subscription.owner_email}</p>
                        </TableCell>
                        <TableCell>{subscription.plan_name}</TableCell>
                        <TableCell>{formatFcfa(subscription.monthly_price_fcfa)} / mois</TableCell>
                        <TableCell>{subscription.billing_months} mois</TableCell>
                        <TableCell className="font-medium">{formatFcfa(subscription.forecast_fcfa)}</TableCell>
                        <TableCell>{formatDate(subscription.current_period_end)}</TableCell>
                      </TableRow>
                    ))}
                    {!financialPoll.loading && !(financialOverview?.activeSubscriptions ?? []).length && (
                      <TableRow><TableCell colSpan={6} className="h-20 text-center text-muted-foreground">Aucun abonnement actif à prévoir.</TableCell></TableRow>
                    )}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>Historique des paiements reçus</CardTitle>
                <CardDescription>
                  Jusqu’aux 500 derniers paiements confirmés pour la période choisie.
                </CardDescription>
              </CardHeader>
              <CardContent className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Date reçue</TableHead>
                      <TableHead>Client</TableHead>
                      <TableHead>Plan au paiement</TableHead>
                      <TableHead>Montant</TableHead>
                      <TableHead>Moyen</TableHead>
                      <TableHead>Référence / note</TableHead>
                      <TableHead>Enregistré par</TableHead>
                      <TableHead>Correction</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {(financialOverview?.payments ?? []).map((payment) => (
                      <TableRow key={payment.id}>
                        <TableCell className="whitespace-nowrap">{formatDate(payment.paid_at)}</TableCell>
                        <TableCell>
                          <p className="font-medium">{payment.owner_name}</p>
                          <p className="text-xs text-muted-foreground">{payment.owner_email}</p>
                        </TableCell>
                        <TableCell>{payment.plan_name}</TableCell>
                        <TableCell className="font-medium">{formatFcfa(payment.amount_fcfa)}</TableCell>
                        <TableCell>{paymentMethodLabel(payment.payment_method)}</TableCell>
                        <TableCell>
                          <p>{payment.reference || "—"}</p>
                          {payment.note && <p className="max-w-56 whitespace-normal text-xs text-muted-foreground">{payment.note}</p>}
                        </TableCell>
                        <TableCell>{payment.recorded_by_name}</TableCell>
                        <TableCell>{payment.voided_at ? <span className="text-destructive">Annulé · {payment.void_reason}</span> : <Button size="sm" variant="outline" onClick={()=>{const reason=askReason("annuler/corriger ce paiement");if(!reason)return;void runAdminAction(()=>voidPayment({paymentId:payment.id,reason}),"Paiement marqué comme annulé.");}}>Corriger</Button>}</TableCell>
                      </TableRow>
                    ))}
                    {!financialPoll.loading && !(financialOverview?.payments ?? []).length && (
                      <TableRow><TableCell colSpan={8} className="h-20 text-center text-muted-foreground">Aucun paiement enregistré pour cette période.</TableCell></TableRow>
                    )}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="restaurants">
            <Card>
              <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <CardTitle>Restaurants de la plateforme</CardTitle>
                  <CardDescription>Informations de gestion uniquement — aucune donnée de commande ou de menu.</CardDescription>
                </div>
                <Input
                  className="sm:max-w-xs"
                  placeholder="Rechercher un restaurant, propriétaire ou ville"
                  value={restaurantSearch}
                  onChange={(event) => setRestaurantSearch(event.target.value)}
                />
              </CardHeader>
              <CardContent className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Restaurant</TableHead>
                      <TableHead>Propriétaire</TableHead>
                      <TableHead>Zone / GPS</TableHead>
                      <TableHead>Utilisation 30 j</TableHead>
                      <TableHead>Statut</TableHead>
                      <TableHead>Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filteredRestaurants.map((restaurant) => (
                      <TableRow key={restaurant.id}>
                        <TableCell>
                          <p className="font-medium">{restaurant.name}</p>
                          <p className="text-xs text-muted-foreground">Créé le {formatDate(restaurant.created_at)}</p>
                        </TableCell>
                        <TableCell>
                          <p>{restaurant.owner_name ?? "Propriétaire absent"}</p>
                          <p className="text-xs text-muted-foreground">{restaurant.owner_email}</p>
                        </TableCell>
                        <TableCell>
                          <p>{restaurant.address ?? "Zone non renseignée"}</p>
                          {restaurant.latitude != null && restaurant.longitude != null && (
                            <p className="text-xs text-muted-foreground">{restaurant.latitude}, {restaurant.longitude}</p>
                          )}
                        </TableCell>
                        <TableCell>
                          {restaurant.actions_30_days} actions
                          <p className="text-xs text-muted-foreground">{formatDate(restaurant.last_active_at)}</p>
                        </TableCell>
                        <TableCell>
                          <span className={restaurant.is_active ? "text-emerald-700" : "text-destructive"}>
                            {restaurant.is_active ? "Actif" : "Désactivé"}
                          </span>
                        </TableCell>
                        <TableCell>
                          <div className="flex min-w-56 flex-col gap-2">
                            <select
                              className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                              value={restaurant.owner_id}
                              aria-label={`Propriétaire de ${restaurant.name}`}
                              onChange={(event) => {
                                if (event.target.value === restaurant.owner_id) return;
                                const reason = askReason(`réassocier ${restaurant.name}`);
                                if (!reason) {
                                  event.target.value = restaurant.owner_id;
                                  return;
                                }
                                void runAdminAction(
                                  () => assignRestaurantOwner({ restaurantId: restaurant.id, ownerId: event.target.value, reason }),
                                  "Restaurant réassocié.",
                                );
                              }}
                            >
                              {accounts.filter((account) => account.is_active).map((account) => (
                                <option key={account.id} value={account.id}>{account.full_name} · {account.email}</option>
                              ))}
                            </select>
                            <Button
                              size="sm"
                              variant={restaurant.is_active ? "destructive" : "default"}
                              disabled={busy}
                              onClick={() => {
                                const reason = askReason(`${restaurant.is_active ? "désactiver" : "réactiver"} ${restaurant.name}`);
                                if (!reason) return;
                                void runAdminAction(
                                  () => updateRestaurantStatus({ restaurantId: restaurant.id, active: !restaurant.is_active, reason }),
                                  restaurant.is_active ? "Restaurant désactivé." : "Restaurant réactivé.",
                                );
                              }}
                            >
                              {restaurant.is_active ? "Désactiver" : "Réactiver"}
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    ))}
                    {!filteredRestaurants.length && <TableRow><TableCell colSpan={6} className="h-24 text-center text-muted-foreground">Aucun restaurant trouvé.</TableCell></TableRow>}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="map">
            <Card>
              <CardHeader>
                <CardTitle>Couverture géographique</CardTitle>
                <CardDescription>
                  {locatedRestaurants.length} restaurant(s) avec GPS, affichés depuis les coordonnées enregistrées dans leurs paramètres.
                </CardDescription>
              </CardHeader>
              <CardContent>
                {locatedRestaurants.length ? (
                  <div className="h-[65vh] min-h-96 overflow-hidden rounded-xl border">
                    <CoverageMap
                      points={locatedRestaurants.map((restaurant) => ({
                        id: restaurant.id,
                        lat: Number(restaurant.latitude),
                        lng: Number(restaurant.longitude),
                        title: restaurant.name,
                        lines: [restaurant.owner_name ?? "", restaurant.address ?? "Zone non renseignée"],
                        active: restaurant.is_active,
                      }))}
                    />
                  </div>
                ) : (
                  <div className="flex min-h-60 flex-col items-center justify-center rounded-xl border border-dashed text-center">
                    <MapPin className="size-8 text-muted-foreground" />
                    <p className="mt-3 font-medium">Aucune coordonnée GPS disponible</p>
                    <p className="mt-1 text-sm text-muted-foreground">Les restaurants apparaîtront ici lorsqu’ils auront renseigné leur position.</p>
                  </div>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="drivers" className="space-y-4">
            <Card>
              <CardHeader>
                <CardTitle>Validation des livreurs</CardTitle>
                <CardDescription>
                  Vérifie la CNI et le permis de conduire avant de valider un compte. Seul le super-admin peut autoriser un livreur à prendre des courses. Sans validation, le livreur ne peut ni passer en ligne ni prendre une course.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                {driversPoll.error && (
                  <div role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
                    Impossible de charger les livreurs : {driversPoll.error.message}
                  </div>
                )}
                {driversPoll.loading && !driversPoll.hasLoaded ? (
                  <p className="flex items-center gap-2 py-8 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" /> Chargement des livreurs…</p>
                ) : (driversPoll.data ?? []).length === 0 ? (
                  <p className="py-8 text-center text-sm text-muted-foreground">Aucun livreur inscrit pour l’instant.</p>
                ) : (driversPoll.data ?? []).map((driver) => (
                  <div key={driver.id} className="rounded-xl border p-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="font-semibold">{driver.fullName}</p>
                        <p className="text-xs text-muted-foreground">{driver.email ?? "—"} · {driver.phone ?? "Téléphone non renseigné"}</p>
                        <p className="mt-1 text-xs text-muted-foreground">
                          {driver.memberships.length > 0 ? driver.memberships.map((m) => `${m.restaurantName} (${m.role === "delivery" ? "livreur" : m.role})`).join(" · ") : "Aucun restaurant rattaché"}
                          {" · "}{driver.deliveriesCount} livraison(s)
                          {driver.city ? ` · ${driver.city}` : ""}
                          {driver.vehicleType ? ` · ${driver.vehicleType}${driver.vehiclePlate ? ` ${driver.vehiclePlate}` : ""}` : ""}
                        </p>
                      </div>
                      {driver.isApproved ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2.5 py-1 text-[11px] font-bold text-emerald-700 dark:text-emerald-400">
                          <CheckCircle2 className="size-3.5" /> Compte validé
                        </span>
                      ) : driver.documentsComplete ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/10 px-2.5 py-1 text-[11px] font-bold text-amber-700 dark:text-amber-400">
                          <Clock3 className="size-3.5" /> En attente de validation
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded-full bg-red-500/10 px-2.5 py-1 text-[11px] font-bold text-red-700 dark:text-red-400">
                          <CircleAlert className="size-3.5" /> Non autorisé
                        </span>
                      )}
                    </div>

                    {driver.isApproved && (
                      <p className="mt-2 text-xs text-emerald-700 dark:text-emerald-400">
                        Validé{driver.approvedAt ? ` le ${formatDate(driver.approvedAt)}` : ""}{driver.approvedByName ? ` par ${driver.approvedByName}` : ""}.
                      </p>
                    )}
                    {!driver.isApproved && !driver.documentsComplete && driver.missingDocuments.length > 0 && (
                      <p className="mt-2 rounded-lg bg-red-500/5 px-3 py-2 text-xs text-red-700 dark:text-red-400">
                        Documents manquants ou invalides : {driver.missingDocuments.join(" · ")}
                      </p>
                    )}
                    {driver.approvalNote && (
                      <p className="mt-2 text-xs text-muted-foreground">Note : {driver.approvalNote}</p>
                    )}

                    <div className="mt-3 grid gap-3 sm:grid-cols-2">
                      <div className="rounded-lg bg-muted/40 p-3">
                        <p className="flex items-center gap-1.5 text-xs font-bold"><FileText className="size-3.5" /> CNI</p>
                        <p className="mt-1 text-xs">Numéro : <strong>{driver.idNumber || "Non renseigné"}</strong></p>
                        <p className="text-xs">Expiration : <strong>{driver.idExpiry ? formatDate(driver.idExpiry) : "Non renseignée"}</strong></p>
                        {driver.cniPhoto ? (
                          <a href={driver.cniPhoto} target="_blank" rel="noreferrer" className="mt-2 block w-fit">
                            <img src={driver.cniPhoto} alt={`CNI de ${driver.fullName}`} className="h-28 w-44 rounded-md border object-cover" />
                          </a>
                        ) : (
                          <p className="mt-2 text-xs text-muted-foreground">Photo manquante</p>
                        )}
                      </div>
                      <div className="rounded-lg bg-muted/40 p-3">
                        <p className="flex items-center gap-1.5 text-xs font-bold"><FileText className="size-3.5" /> Permis de conduire</p>
                        <p className="mt-1 text-xs">Numéro : <strong>{driver.licenseNumber || "Non renseigné"}</strong></p>
                        <p className="text-xs">Expiration : <strong>{driver.licenseExpiry ? formatDate(driver.licenseExpiry) : "Non renseignée"}</strong></p>
                        {driver.licensePhoto ? (
                          <a href={driver.licensePhoto} target="_blank" rel="noreferrer" className="mt-2 block w-fit">
                            <img src={driver.licensePhoto} alt={`Permis de ${driver.fullName}`} className="h-28 w-44 rounded-md border object-cover" />
                          </a>
                        ) : (
                          <p className="mt-2 text-xs text-muted-foreground">Photo manquante</p>
                        )}
                      </div>
                    </div>

                    <div className="mt-3 flex flex-wrap justify-end gap-2">
                      {driver.isApproved ? (
                        <Button size="sm" variant="outline" onClick={() => { setDriverDialog({ driver, approve: false }); setDriverNote(""); }}>
                          <XCircle className="size-4" /> Retirer l’autorisation
                        </Button>
                      ) : (
                        <Button size="sm" disabled={!driver.documentsComplete} onClick={() => { setDriverDialog({ driver, approve: true }); setDriverNote(""); }}>
                          <CheckCircle2 className="size-4" /> Valider le compte
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
              </CardContent>
            </Card>
          </TabsContent>
          <TabsContent value="support" className="space-y-4">
            <Card><CardHeader><CardTitle>Demandes de support</CardTitle><CardDescription>Tickets reçus des propriétaires. Les changements de statut sont journalisés dans l’audit administratif.</CardDescription></CardHeader><CardContent className="space-y-3">
              {(supportPoll.data ?? []).map((ticket) => <div key={ticket.id} className="rounded-lg border p-4"><div className="flex flex-wrap items-start justify-between gap-3"><div><p className="font-semibold">{ticket.subject}</p><p className="text-sm text-muted-foreground">{ticket.owner_name} · {ticket.owner_email} · {formatDate(ticket.created_at)}</p></div><select className="h-9 rounded-md border bg-background px-2 text-sm" value={ticket.status} onChange={(event) => { void updateTicket({ticketId:ticket.id,status:event.target.value}).then(()=>{toast.success("Ticket mis à jour."); supportPoll.refresh(); auditPoll.refresh();}).catch((error:unknown)=>toast.error(error instanceof Error?error.message:"Échec de mise à jour")); }}><option value="open">À traiter</option><option value="in_progress">En cours</option><option value="resolved">Résolu</option></select></div><p className="mt-3 whitespace-pre-wrap text-sm">{ticket.message}</p>{ticket.replies?.map((reply,index)=><div key={`${ticket.id}-${index}`} className="mt-3 rounded-md bg-muted p-3"><p className="text-xs font-medium">{reply.author_name} · {formatDate(reply.created_at)}</p><p className="mt-1 whitespace-pre-wrap text-sm">{reply.message}</p></div>)}<div className="mt-3 space-y-2"><Textarea value={supportReplies[ticket.id]??""} onChange={(event)=>setSupportReplies((current)=>({...current,[ticket.id]:event.target.value}))} maxLength={5000} placeholder="Répondre au client…"/><Button size="sm" disabled={!supportReplies[ticket.id]?.trim()} onClick={()=>void updateTicket({ticketId:ticket.id,status:ticket.status,reply:supportReplies[ticket.id]}).then(()=>{setSupportReplies((current)=>({...current,[ticket.id]:""}));toast.success("Réponse envoyée.");supportPoll.refresh();auditPoll.refresh();}).catch((error:unknown)=>toast.error(error instanceof Error?error.message:"Envoi impossible"))}>Envoyer la réponse</Button></div></div>)}
              {!supportPoll.loading && !(supportPoll.data ?? []).length && <p className="py-10 text-center text-sm text-muted-foreground">Aucun ticket de support.</p>}
            </CardContent></Card>
          </TabsContent>
          <TabsContent value="technical" className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2"><MetricCard title="API" value="Opérationnelle" detail={`Vérifiée ${formatDate(runtimePoll.data?.checkedAt)}`} icon={<Activity/>}/><MetricCard title="Base de données" value={runtimePoll.data?.database === "ok" ? "Connectée" : runtimePoll.loading ? "Vérification…" : "Indisponible"} detail="Contrôle de connexion direct" icon={<Building2/>}/></div>
            <Card><CardHeader><CardTitle>Événements techniques récents</CardTitle><CardDescription>Exceptions API et incidents de notifications capturés par le serveur.</CardDescription></CardHeader><CardContent>{(runtimePoll.data?.events ?? []).length ? runtimePoll.data?.events.map((event)=><div key={event.id} className="border-b py-3"><p className="font-medium">{event.category} · {event.severity}</p><p className="text-sm">{event.message}</p><p className="text-xs text-muted-foreground">{formatDate(event.created_at)}</p></div>) : <p className="py-8 text-center text-sm text-muted-foreground">Aucun événement enregistré.</p>}</CardContent></Card>
          </TabsContent>
          <TabsContent value="audit">
            <Card>
              <CardHeader>
                <CardTitle>Journal d’audit administratif</CardTitle>
                <CardDescription>{auditPoll.data?.total ?? 0} actions au total · filtrables par période, action et administrateur.</CardDescription>
              </CardHeader>
              <div className="flex flex-wrap gap-2 px-6 pb-4"><Input className="sm:max-w-48" placeholder="Action" value={auditActionFilter} onChange={(event)=>{setAuditActionFilter(event.target.value);setAuditPage(1);}}/><Input className="sm:max-w-56" placeholder="Administrateur" value={auditAdminFilter} onChange={(event)=>{setAuditAdminFilter(event.target.value);setAuditPage(1);}}/><Input aria-label="Depuis le" type="date" value={auditFrom} onChange={(event)=>{setAuditFrom(event.target.value);setAuditPage(1);}}/><Input aria-label="Jusqu’au" type="date" value={auditTo} onChange={(event)=>{setAuditTo(event.target.value);setAuditPage(1);}}/></div>
              <CardContent className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Date</TableHead>
                      <TableHead>Action</TableHead>
                      <TableHead>Cible</TableHead>
                      <TableHead>Administrateur</TableHead>
                      <TableHead>Détails / motif</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {(auditPoll.data?.rows ?? []).map((entry) => (
                      <TableRow key={entry.id}>
                        <TableCell className="whitespace-nowrap">{formatDate(entry.created_at)}</TableCell>
                        <TableCell className="font-medium">{entry.action}</TableCell>
                        <TableCell>{entry.target_type} · {entry.target_id ?? "—"}</TableCell>
                        <TableCell>{entry.admin_name}<p className="text-xs text-muted-foreground">{entry.admin_email}</p></TableCell>
                        <TableCell className="max-w-sm whitespace-normal text-xs">
                          {typeof entry.details === "string" ? entry.details : JSON.stringify(entry.details)}
                        </TableCell>
                      </TableRow>
                    ))}
                    {!(Array.isArray(auditPoll.data) ? auditPoll.data : auditPoll.data?.rows ?? []).length && <TableRow><TableCell colSpan={5} className="h-24 text-center text-muted-foreground">Aucune action administrative enregistrée.</TableCell></TableRow>}
                  </TableBody>
                </Table>
                <div className="mt-4 flex items-center justify-between text-sm"><span>Page {auditPage} sur {Math.max(1,Math.ceil((auditPoll.data?.total??0)/25))}</span><div className="flex gap-2"><Button size="sm" variant="outline" disabled={auditPage<=1} onClick={()=>setAuditPage((page)=>page-1)}>Précédent</Button><Button size="sm" variant="outline" disabled={auditPage*25 >= (auditPoll.data?.total??0)} onClick={()=>setAuditPage((page)=>page+1)}>Suivant</Button></div></div>
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
        </div>
      </div>

      <Dialog
        open={Boolean(driverDialog)}
        onOpenChange={(open) => {
          if (!open) { setDriverDialog(null); setDriverNote(""); }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{driverDialog?.approve ? "Valider le compte livreur" : "Retirer l’autorisation"}</DialogTitle>
            <DialogDescription>
              {driverDialog?.driver.fullName} · {driverDialog?.driver.email ?? "—"}
            </DialogDescription>
          </DialogHeader>
          {driverDialog?.approve ? (
            <p className="text-xs text-muted-foreground">
              Vérifie la CNI et le permis de conduire avant de valider. Le livreur pourra ensuite passer en ligne et prendre des courses.
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">
              Le livreur sera immédiatement mis hors ligne et ne pourra plus prendre de courses tant qu’il n’est pas revalidé.
            </p>
          )}
          <div className="space-y-1.5">
            <Label htmlFor="driver-approval-note">Note (facultatif)</Label>
            <Textarea
              id="driver-approval-note"
              value={driverNote}
              onChange={(event) => setDriverNote(event.target.value)}
              maxLength={500}
              placeholder={driverDialog?.approve ? "Documents vérifiés…" : "Motif du retrait…"}
            />
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="outline" disabled={driverBusy} onClick={() => { setDriverDialog(null); setDriverNote(""); }}>Annuler</Button>
            <Button
              variant={driverDialog?.approve ? "default" : "destructive"}
              disabled={driverBusy}
              onClick={() => void submitDriverApproval()}
            >
              {driverBusy && <Loader2 className="mr-2 size-4 animate-spin" />}
              {driverDialog?.approve ? "Valider le compte" : "Retirer l’autorisation"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog
        open={paymentOpen}
        onOpenChange={(open) => {
          setPaymentOpen(open);
          if (!open) setPaymentConfirmed(false);
        }}
      >
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Enregistrer un paiement reçu</DialogTitle>
            <DialogDescription>
              Seuls les paiements confirmés ici seront ajoutés aux revenus encaissés. Cette action ne déclenche aucun paiement automatique.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleRecordPayment} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="payment-owner">Client</Label>
              <select
                id="payment-owner"
                required
                className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm"
                value={paymentOwnerId}
                onChange={(event) => setPaymentOwnerId(event.target.value)}
              >
                <option value="" disabled>Choisir un propriétaire</option>
                {accounts.map((account) => (
                  <option key={account.id} value={account.id}>
                    {account.full_name} · {account.email}
                  </option>
                ))}
              </select>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="payment-amount">Montant reçu (FCFA)</Label>
                <Input
                  id="payment-amount"
                  type="number"
                  min={1}
                  max={1_000_000_000}
                  step={1}
                  required
                  value={paymentAmount}
                  onChange={(event) => setPaymentAmount(event.target.value)}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="payment-date">Date de réception</Label>
                <Input
                  id="payment-date"
                  type="date"
                  required
                  value={paymentDate}
                  onChange={(event) => setPaymentDate(event.target.value)}
                />
              </div>
              <div className="space-y-2 sm:col-span-2">
                <Label htmlFor="payment-method">Moyen de paiement</Label>
                <select
                  id="payment-method"
                  className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm"
                  value={paymentMethod}
                  onChange={(event) => setPaymentMethod(event.target.value as AdminSubscriptionPayment["payment_method"])}
                >
                  <option value="mobile_money">Mobile Money</option>
                  <option value="cash">Espèces</option>
                  <option value="bank_transfer">Virement bancaire</option>
                  <option value="other">Autre</option>
                </select>
              </div>
              <div className="space-y-2 sm:col-span-2">
                <Label htmlFor="payment-reference">Référence de transaction (facultative)</Label>
                <Input
                  id="payment-reference"
                  maxLength={200}
                  value={paymentReference}
                  onChange={(event) => setPaymentReference(event.target.value)}
                  placeholder="Ex. numéro de transaction ou reçu"
                />
              </div>
              <div className="space-y-2 sm:col-span-2">
                <Label htmlFor="payment-note">Note (facultative)</Label>
                <Input
                  id="payment-note"
                  maxLength={1000}
                  value={paymentNote}
                  onChange={(event) => setPaymentNote(event.target.value)}
                />
              </div>
            </div>
            <label className="flex items-start gap-2 rounded-md border p-3 text-sm">
              <input
                type="checkbox"
                className="mt-1 accent-primary"
                checked={paymentConfirmed}
                onChange={(event) => setPaymentConfirmed(event.target.checked)}
              />
              <span>Je confirme que ce montant a bien été reçu pour l’abonnement.</span>
            </label>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setPaymentOpen(false)}>Annuler</Button>
              <Button type="submit" disabled={busy || !paymentConfirmed || !paymentOwnerId}>
                {busy && <Loader2 className="size-4 animate-spin" />}
                Confirmer le paiement reçu
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Sheet open={!!selectedAccount} onOpenChange={(open) => !open && setSelectedAccount(null)}>
        <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-2xl">
          {detailAccount && (
            <>
              <SheetHeader className="border-b px-6 pb-4">
                <SheetTitle>{detailAccount.full_name}</SheetTitle>
                <SheetDescription>{detailAccount.email}</SheetDescription>
              </SheetHeader>
              <div className="space-y-6 overflow-y-auto px-6 pb-8">
                <section className="space-y-3">
                  <h3 className="text-sm font-semibold">Compte</h3>
                  <div className="grid grid-cols-2 gap-3 text-sm">
                    <div>
                      <p className="text-xs text-muted-foreground">État du compte</p>
                      <p className={detailAccount.is_active ? "font-medium text-emerald-700" : "font-medium text-destructive"}>
                        {detailAccount.is_active ? "Actif" : "Suspendu"}
                      </p>
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground">Création</p>
                      <p className="font-medium">{detailAccount.created_by_admin ? "Par l’administration" : "Par le propriétaire"}</p>
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground">Inscrit le</p>
                      <p className="font-medium">{formatDate(detailAccount.created_at)}</p>
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground">Dernière activité</p>
                      <p className="font-medium">{formatDate(detailAccount.last_active_at)}</p>
                    </div>
                  </div>
                </section>

                <section className="space-y-3 rounded-lg border p-4">
                  <div className="flex items-center gap-2">
                    <Clock3 className="size-4 text-primary" />
                    <h3 className="text-sm font-semibold">Abonnement</h3>
                  </div>
                  <div className="grid grid-cols-2 gap-3 text-sm">
                    <div>
                      <p className="text-xs text-muted-foreground">Plan</p>
                      <p className="font-medium">{detailAccount.plan_name ?? "Aucun plan attribué"}</p>
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground">Statut</p>
                      <p className="font-medium">{subscriptionStatusLabel(detailAccount.subscription_status)}</p>
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground">Tarif appliqué</p>
                      <p className="font-medium">
                        {detailAccount.effective_price_fcfa == null
                          ? "—"
                          : `${Number(detailAccount.effective_price_fcfa).toLocaleString("fr-FR")} FCFA/mois`}
                      </p>
                      {detailAccount.custom_price_fcfa != null && (
                        <p className="text-xs text-muted-foreground">
                          Tarif personnalisé{detailAccount.override_expires_at && new Date(detailAccount.override_expires_at).getTime() <= Date.now() ? " (expiré)" : ""}
                        </p>
                      )}
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground">Montant enregistré</p>
                      <p className="font-medium">
                        {detailAccount.billing_total_fcfa == null
                          ? "—"
                          : `${Number(detailAccount.billing_total_fcfa).toLocaleString("fr-FR")} FCFA`}
                      </p>
                      {detailAccount.billing_total_fcfa != null && (
                        <p className="text-xs text-muted-foreground">
                          Pour {detailAccount.billing_months ?? 1} mois
                        </p>
                      )}
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground">
                        {detailAccount.subscription_status === "trial" ? "Fin de l’essai" : "Fin de période"}
                      </p>
                      <p className="font-medium">
                        {formatDate(detailAccount.subscription_status === "trial"
                          ? detailAccount.trial_ends_at
                          : detailAccount.current_period_end)}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 rounded-md bg-muted/50 px-3 py-2 text-sm">
                    <Clock3 className="size-4 shrink-0 text-muted-foreground" />
                    <span>
                      {detailAccount.subscription_status === "trial"
                        ? "Essai : "
                        : detailAccount.subscription_status === "active"
                          ? "Abonnement : "
                          : "État : "}
                      {formatRemaining(detailAccount.subscription_status === "trial"
                        ? detailAccount.trial_ends_at
                        : detailAccount.current_period_end)}
                    </span>
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="detail-plan">Plan</Label>
                      <select
                        id="detail-plan"
                        className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm"
                        value={detailPlanId}
                        onChange={(event) => {
                          const planId = event.target.value;
                          setDetailPlanId(planId);
                          const nextPlan = plans.find((plan) => plan.id === planId);
                          setDetailFeatures(parseFeatureList(nextPlan?.features));
                        }}
                      >
                        <option value="" disabled>Choisir un plan</option>
                        {plans.map((plan) => (
                          <option key={plan.id} value={plan.id}>
                            {plan.name} · {Number(plan.price_fcfa).toLocaleString("fr-FR")} FCFA/mois
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="detail-status">Statut</Label>
                      <select
                        id="detail-status"
                        className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm"
                        value={detailStatus}
                        onChange={(event) => setDetailStatus(event.target.value as typeof detailStatus)}
                      >
                        <option value="trial">Essai</option>
                        <option value="active">Actif</option>
                        <option value="expired">Expiré</option>
                        <option value="cancelled">Annulé</option>
                      </select>
                    </div>
                  </div>
                  <div className="grid gap-3 sm:grid-cols-3">
                    <div className="space-y-1.5">
                      <Label htmlFor="detail-price">Prix mensuel personnalisé (FCFA)</Label>
                      <Input
                        id="detail-price"
                        type="number"
                        min={0}
                        max={1_000_000_000}
                        step={1}
                        value={overridePrice}
                        onChange={(event) => setOverridePrice(event.target.value)}
                        placeholder={`${Number(detailPlan?.price_fcfa ?? 0).toLocaleString("fr-FR")} · tarif du plan`}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="detail-months">Durée (mois)</Label>
                      <Input
                        id="detail-months"
                        type="number"
                        min={1}
                        max={120}
                        step={1}
                        value={detailMonths}
                        onChange={(event) => setDetailMonths(event.target.value)}
                      />
                    </div>
                    <div className="rounded-md border bg-muted/40 px-3 py-2">
                      <p className="text-xs text-muted-foreground">Total de la période active</p>
                      <p className="mt-1 text-sm font-semibold">
                        {detailStatus === "active" && Number.isSafeInteger(detailTotal)
                          ? `${detailTotal.toLocaleString("fr-FR")} FCFA`
                          : detailStatus === "trial" ? "Essai de 14 jours" : "Non facturé"}
                      </p>
                      {detailStatus === "active" && (
                        <p className="text-xs text-muted-foreground">
                          {detailMonthlyPrice.toLocaleString("fr-FR")} × {detailMonths || 0} mois
                        </p>
                      )}
                    </div>
                  </div>
                  <div className="space-y-2 rounded-md border bg-muted/30 p-3">
                    <div>
                      <h3 className="text-sm font-semibold">Limites du plan actuellement appliqué</h3>
                      <p className="text-xs text-muted-foreground">
                        Ces valeurs viennent du plan attribué au client et de ses limites personnalisées actives.
                      </p>
                    </div>
                    <div className="grid grid-cols-3 gap-2">
                      {currentLimits.map(([label, value]) => (
                        <div key={label} className="rounded-md bg-background p-2">
                          <p className="text-xs text-muted-foreground">{label}</p>
                          <p className="mt-1 text-sm font-semibold">{formatLimit(value)}</p>
                        </div>
                      ))}
                    </div>
                  </div>
                  <div className="space-y-2">
                    <div>
                      <h3 className="text-sm font-semibold">Modifier les limites pour ce client</h3>
                      <p className="text-xs text-muted-foreground">
                        Champ vide = limite du plan · -1 = illimité · le propriétaire n’est pas inclus dans le quota utilisateurs.
                      </p>
                    </div>
                    <div className="grid gap-3 sm:grid-cols-3">
                      <div className="space-y-1.5">
                        <Label htmlFor="override-restaurants">Restaurants</Label>
                        <Input id="override-restaurants" type="number" min={-1} max={10000} value={overrideRestaurants} onChange={(event) => setOverrideRestaurants(event.target.value)} placeholder={String(detailPlan?.max_restaurants ?? "Illimité")} />
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor="override-tables">Tables par restaurant</Label>
                        <Input id="override-tables" type="number" min={-1} max={10000} value={overrideTables} onChange={(event) => setOverrideTables(event.target.value)} placeholder={String(detailPlan?.max_tables_per_restaurant ?? "Illimité")} />
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor="override-users">Utilisateurs par restaurant</Label>
                        <Input id="override-users" type="number" min={-1} max={10000} value={overrideUsers} onChange={(event) => setOverrideUsers(event.target.value)} placeholder={String(detailPlan?.max_users_per_restaurant ?? "Illimité")} />
                      </div>
                    </div>
                  </div>
                  <div className="space-y-2">
                    <div>
                      <h3 className="text-sm font-semibold">Fonctionnalités et permissions</h3>
                      <p className="text-xs text-muted-foreground">
                        Les options personnalisées sont appliquées jusqu’à l’échéance. Les modules indiqués « à déployer » ne sont pas encore disponibles dans l’application.
                      </p>
                    </div>
                    <div className="grid gap-3 sm:grid-cols-2">
                      {["Fonctionnalités principales", "Rapports", "Modules"].map((category) => (
                        <fieldset key={category} className="space-y-2 rounded-md border p-3">
                          <legend className="px-1 text-xs font-medium text-muted-foreground">{category}</legend>
                          {subscriptionFeatures.filter((feature) => feature.category === category).map((feature) => (
                            <label key={feature.code} className="flex cursor-pointer items-start gap-2 text-sm">
                              <input
                                type="checkbox"
                                className="mt-1 accent-primary"
                                checked={detailFeatures.includes(feature.code)}
                                onChange={(event) => setDetailFeatures((current) =>
                                  event.target.checked
                                    ? [...current, feature.code]
                                    : current.filter((code) => code !== feature.code),
                                )}
                              />
                              <span>{feature.label}</span>
                            </label>
                          ))}
                        </fieldset>
                      ))}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-3">
                    <p className="max-w-sm text-xs text-muted-foreground">
                      La configuration revient automatiquement au plan de base à l’échéance. Réactiver ensuite le compte ne réapplique pas ces options.
                    </p>
                    <Button disabled={busy || !detailPlanId} onClick={() => void applyDetailSubscription()}>
                      {busy && <Loader2 className="size-4 animate-spin" />}
                      Enregistrer l’abonnement
                    </Button>
                  </div>
                  {detailAccount.override_reason && (
                    <p className="text-xs text-muted-foreground">
                      Motif de personnalisation : {detailAccount.override_reason}
                      {detailAccount.override_expires_at && ` · expire le ${formatDate(detailAccount.override_expires_at)}`}
                    </p>
                  )}
                </section>

                <section className="space-y-3">
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <Store className="size-4 text-muted-foreground" />
                      <h3 className="text-sm font-semibold">Restaurants associés ({detailRestaurants.length})</h3>
                    </div>
                    <span className="text-xs text-muted-foreground">
                      {detailAccount.restaurant_count} / {formatLimit(detailAccount.effective_max_restaurants)}
                    </span>
                  </div>
                  {detailRestaurants.length ? (
                    <ul className="space-y-2">
                      {detailRestaurants.map((restaurant) => (
                        <li key={restaurant.id} className="rounded-lg border p-3">
                          <div className="flex items-start justify-between gap-3">
                            <div>
                              <p className="text-sm font-medium">{restaurant.name}</p>
                              <p className="mt-0.5 text-xs text-muted-foreground">{restaurant.address || "Adresse non renseignée"}</p>
                            </div>
                            <span className={restaurant.is_active ? "text-xs text-emerald-700" : "text-xs text-destructive"}>
                              {restaurant.is_active ? "Actif" : "Désactivé"}
                            </span>
                          </div>
                          <p className="mt-2 text-xs text-muted-foreground">
                            {restaurant.actions_30_days} actions sur 30 jours · dernière activité {formatDate(restaurant.last_active_at)}
                          </p>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">
                      Aucun restaurant associé.
                    </p>
                  )}
                </section>

                <section className="space-y-3 border-t pt-4">
                  <h3 className="text-sm font-semibold">Activité agrégée</h3>
                  <p className="text-sm text-muted-foreground">
                    {detailAccount.actions_30_days} actions enregistrées sur 30 jours. Cette fiche n’expose pas les commandes, menus, clients ni chiffres de vente.
                  </p>
                  <Button
                    size="sm"
                    variant={detailAccount.is_active ? "destructive" : "default"}
                    disabled={busy}
                    onClick={() => {
                      const reason = askReason(`${detailAccount.is_active ? "suspendre" : "réactiver"} ${detailAccount.full_name}`);
                      if (!reason) return;
                      void runAdminAction(
                        () => updateAccountStatus({ userId: detailAccount.id, active: !detailAccount.is_active, reason }),
                        detailAccount.is_active ? "Compte suspendu." : "Compte réactivé.",
                      );
                    }}
                  >
                    {detailAccount.is_active ? "Suspendre le compte" : "Réactiver le compte"}
                  </Button>
                </section>
                <section className="space-y-3 border-t pt-4">
                  <h3 className="text-sm font-semibold">Historique du client</h3>
                  {accountHistoryPoll.loading && <p className="text-sm text-muted-foreground">Chargement de l’historique…</p>}
                  {[...(accountHistoryPoll.data?.subscriptions??[]),...(accountHistoryPoll.data?.payments??[]),...(accountHistoryPoll.data?.actions??[])].sort((a,b)=>new Date(b.created_at).getTime()-new Date(a.created_at).getTime()).map((entry,index)=><div key={`${entry.id}-${index}`} className="rounded-md border p-3"><div className="flex justify-between gap-2"><span className="font-medium">{"kind" in entry && entry.kind === "payment" ? `Paiement · ${entry.summary} FCFA · ${entry.plan_name}` : entry.summary}</span><span className="text-xs text-muted-foreground">{formatDate(entry.created_at)}</span></div><p className="mt-1 text-xs text-muted-foreground">Par {entry.actor}{"voided_at" in entry && entry.voided_at ? ` · Annulé: ${entry.void_reason}` : ""}{"reference" in entry && entry.reference ? ` · Réf. ${entry.reference}` : ""}</p></div>)}
                  {!accountHistoryPoll.loading && !(accountHistoryPoll.data?.actions??[]).length && !(accountHistoryPoll.data?.payments??[]).length && !(accountHistoryPoll.data?.subscriptions??[]).length && <p className="text-sm text-muted-foreground">Aucun historique disponible.</p>}
                </section>
              </div>
            </>
          )}
        </SheetContent>
      </Sheet>

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Créer un compte propriétaire</DialogTitle>
            <DialogDescription>
              Le compte est marqué comme créé par l’administration. Le propriétaire définira son propre mot de passe via « Mot de passe oublié ».
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreateOwner} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="admin-owner-name">Nom complet</Label>
              <Input id="admin-owner-name" required minLength={2} value={ownerName} onChange={(event) => setOwnerName(event.target.value)} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="admin-owner-email">Email</Label>
              <Input id="admin-owner-email" type="email" required value={ownerEmail} onChange={(event) => setOwnerEmail(event.target.value)} />
            </div>
            <div className="border-t pt-4">
              <p className="mb-3 text-sm font-medium">Restaurant (facultatif)</p>
              <div className="space-y-3">
                <div className="space-y-2">
                  <Label htmlFor="admin-restaurant-name">Nom du restaurant</Label>
                  <Input id="admin-restaurant-name" value={restaurantName} onChange={(event) => setRestaurantName(event.target.value)} />
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-2">
                    <Label htmlFor="admin-restaurant-city">Ville</Label>
                    <Input id="admin-restaurant-city" value={restaurantCity} onChange={(event) => setRestaurantCity(event.target.value)} />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="admin-restaurant-phone">Téléphone</Label>
                    <Input id="admin-restaurant-phone" value={restaurantPhone} onChange={(event) => setRestaurantPhone(event.target.value)} />
                  </div>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="admin-restaurant-address">Adresse</Label>
                  <Input id="admin-restaurant-address" value={restaurantAddress} onChange={(event) => setRestaurantAddress(event.target.value)} />
                </div>
              </div>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setCreateOpen(false)}>Annuler</Button>
              <Button type="submit" disabled={busy || !ownerName.trim() || !ownerEmail.trim()}>
                {busy && <Loader2 className="size-4 animate-spin" />} Créer le compte
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

    </main>
  );
}

function MetricCard({
  title,
  value,
  detail,
  icon,
}: {
  title: string;
  value: string | number;
  detail: string;
  icon: React.ReactNode;
}) {
  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-3 pb-2">
        <div>
          <CardDescription>{title}</CardDescription>
          <CardTitle className="mt-2 text-2xl">{value}</CardTitle>
        </div>
        <div className="rounded-lg bg-muted p-2 text-muted-foreground [&_svg]:size-4">{icon}</div>
      </CardHeader>
      <CardContent>
        <p className="text-xs text-muted-foreground">{detail}</p>
      </CardContent>
    </Card>
  );
}
