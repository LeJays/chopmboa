import { useAuth } from "@/hooks/use-auth";
import { useAction, api } from "@/lib/neon-actions";
import { usePollAction } from "@/hooks/use-poll";
import { apiClient, type SessionUser } from "@/lib/api-client";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  ArrowLeft, Building2, CircleAlert, Loader2, LogOut, MapPin, RefreshCw,
  ShieldCheck, Store, Users,
} from "lucide-react";
import { CircleMarker, MapContainer, Popup, TileLayer, useMap } from "react-leaflet";
import "leaflet/dist/leaflet.css";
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
  subscription_status: string | null;
  trial_ends_at: string | null;
  override_max_restaurants: number | null;
  override_max_tables: number | null;
  override_max_users: number | null;
  override_expires_at: string | null;
  override_reason: string | null;
};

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

function FitRestaurantMarkers({ restaurants }: { restaurants: AdminRestaurant[] }) {
  const map = useMap();
  useEffect(() => {
    const located = restaurants.filter(
      (restaurant) =>
        Number.isFinite(Number(restaurant.latitude)) &&
        Number.isFinite(Number(restaurant.longitude)),
    );
    if (!located.length) return;
    map.fitBounds(
      located.map((restaurant) => [
        Number(restaurant.latitude),
        Number(restaurant.longitude),
      ]),
      { padding: [36, 36], maxZoom: 12 },
    );
  }, [map, restaurants]);
  return null;
}

function formatDate(value: string | null | undefined) {
  if (!value) return "Jamais";
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? "—"
    : date.toLocaleString("fr-FR", { dateStyle: "medium", timeStyle: "short" });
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

function SuperAdminDashboard({
  user,
  signOut,
}: {
  user: SessionUser | null;
  signOut: () => Promise<void>;
}) {
  const [createOpen, setCreateOpen] = useState(false);
  const [overrideAccount, setOverrideAccount] = useState<AdminAccount | null>(null);
  const [busy, setBusy] = useState(false);
  const [accountSearch, setAccountSearch] = useState("");
  const [restaurantSearch, setRestaurantSearch] = useState("");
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
  const [overrideExpiry, setOverrideExpiry] = useState("");
  const [overrideReason, setOverrideReason] = useState("");

  const overviewPoll = usePollAction<AdminOverview>(api.superAdmin.overview, {});
  const accountsPoll = usePollAction<AdminAccount[]>(api.superAdmin.listAccounts, {});
  const restaurantsPoll = usePollAction<AdminRestaurant[]>(api.superAdmin.listRestaurants, {});
  const plansPoll = usePollAction<AdminPlan[]>(api.superAdmin.listPlans, {});
  const auditPoll = usePollAction<AuditEntry[]>(api.superAdmin.listAudit, {});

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
    reason: string;
  }, { ok: true }>(api.superAdmin.updateSubscription);
  const updateEntitlements = useAction<{
    ownerId: string;
    maxRestaurants: number | null;
    maxTablesPerRestaurant: number | null;
    maxUsersPerRestaurant: number | null;
    customPriceFcfa: number | null;
    expiresAt: string | null;
    reason: string;
  }, { ok: true }>(api.superAdmin.updateEntitlements);
  const assignRestaurantOwner = useAction<{
    restaurantId: string;
    ownerId: string;
    reason: string;
  }, { ok: true }>(api.superAdmin.assignRestaurantOwner);

  const accounts = accountsPoll.data ?? [];
  const restaurants = restaurantsPoll.data ?? [];
  const plans = plansPoll.data ?? [];
  const overview = overviewPoll.data;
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
    `${account.full_name} ${account.email}`.toLowerCase().includes(accountSearch.toLowerCase()),
  );
  const filteredRestaurants = restaurants.filter((restaurant) =>
    `${restaurant.name} ${restaurant.owner_name ?? ""} ${restaurant.owner_email ?? ""} ${restaurant.address ?? ""}`
      .toLowerCase()
      .includes(restaurantSearch.toLowerCase()),
  );

  const refreshAll = () => {
    overviewPoll.refresh();
    accountsPoll.refresh();
    restaurantsPoll.refresh();
    plansPoll.refresh();
    auditPoll.refresh();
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

  const handleOverride = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!overrideAccount || !overrideReason.trim()) return;
    const parseLimit = (value: string) => {
      if (!value.trim()) return null;
      const parsed = Number(value);
      return Number.isInteger(parsed) && parsed >= -1 && parsed <= 10000
        ? parsed
        : Number.NaN;
    };
    const maxRestaurants = parseLimit(overrideRestaurants);
    const maxTablesPerRestaurant = parseLimit(overrideTables);
    const maxUsersPerRestaurant = parseLimit(overrideUsers);
    const customPriceFcfa = overridePrice.trim() ? Number(overridePrice) : null;
    if (Number.isNaN(maxRestaurants) || Number.isNaN(maxTablesPerRestaurant) || Number.isNaN(maxUsersPerRestaurant)) {
      toast.error("Les limites doivent être des entiers entre -1 et 10 000.");
      return;
    }
    if (
      customPriceFcfa !== null &&
      (!Number.isSafeInteger(customPriceFcfa) || customPriceFcfa < 0 || customPriceFcfa > 1_000_000_000)
    ) {
      toast.error("Le prix personnalisé doit être un montant entier entre 0 et 1 000 000 000 FCFA.");
      return;
    }
    const saved = await runAdminAction(
      () => updateEntitlements({
        ownerId: overrideAccount.id,
        maxRestaurants,
        maxTablesPerRestaurant,
        maxUsersPerRestaurant,
        customPriceFcfa,
        expiresAt: overrideExpiry ? new Date(overrideExpiry).toISOString() : null,
        reason: overrideReason.trim(),
      }),
      "Abonnement personnalisé enregistré.",
    );
    if (saved) setOverrideAccount(null);
  };

  const openOverride = (account: AdminAccount) => {
    setOverrideAccount(account);
    setOverrideRestaurants(
      account.override_max_restaurants == null ? "" : String(account.override_max_restaurants),
    );
    setOverrideTables(
      account.override_max_tables == null ? "" : String(account.override_max_tables),
    );
    setOverrideUsers(
      account.override_max_users == null ? "" : String(account.override_max_users),
    );
    setOverridePrice(
      account.custom_price_fcfa == null ? "" : String(account.custom_price_fcfa),
    );
    setOverrideExpiry(
      account.override_expires_at
        ? new Date(account.override_expires_at).toISOString().slice(0, 10)
        : "",
    );
    setOverrideReason("");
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

  const loading = !overviewPoll.hasLoaded && !overviewPoll.error;
  const pollError = overviewPoll.error || accountsPoll.error || restaurantsPoll.error || plansPoll.error;

  return (
    <main className="min-h-screen bg-background">
      <header className="border-b border-border/70 bg-card/80">
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-4 px-4 py-4 sm:px-6">
          <div className="flex items-center gap-3">
            <div className="flex size-10 items-center justify-center rounded-xl bg-primary/10 text-primary">
              <ShieldCheck className="size-5" />
            </div>
            <div>
              <p className="text-sm font-semibold">ChopMboa · Administration SaaS</p>
              <p className="text-xs text-muted-foreground">{user.email}</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={refreshAll} disabled={busy}>
              <RefreshCw className="size-4" /> Actualiser
            </Button>
            <Button variant="ghost" size="sm" onClick={() => void signOut()}>
              <LogOut className="size-4" /> Déconnexion
            </Button>
          </div>
        </div>
      </header>

      <div className="mx-auto max-w-7xl space-y-6 px-4 py-8 sm:px-6">
        <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
          <div>
            <p className="text-xs font-medium uppercase tracking-[0.16em] text-primary">Pilotage plateforme</p>
            <h1 className="mt-2 text-2xl font-bold tracking-tight">Vue d’ensemble</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              Gestion SaaS et activité agrégée, sans accès aux commandes ni aux menus.
            </p>
          </div>
          <Button onClick={() => setCreateOpen(true)}>
            <Users className="size-4" /> Créer un propriétaire
          </Button>
        </div>

        {pollError && (
          <div role="alert" className="flex items-start gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm">
            <CircleAlert className="mt-0.5 size-4 shrink-0 text-destructive" />
            <div>
              <p className="font-medium">Certaines données d’administration n’ont pas pu être chargées.</p>
              <p className="mt-1 text-muted-foreground">{pollError.message}</p>
            </div>
          </div>
        )}

        {loading ? (
          <div className="flex min-h-48 items-center justify-center text-sm text-muted-foreground">
            <Loader2 className="mr-2 size-4 animate-spin" /> Chargement des indicateurs…
          </div>
        ) : overview ? (
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <MetricCard title="Propriétaires actifs" value={`${overview.accounts.active} / ${overview.accounts.total}`} detail={`${overview.accounts.admin_created} créés par l’administration`} icon={<Users />} />
            <MetricCard title="Restaurants" value={`${overview.restaurants.active} / ${overview.restaurants.total}`} detail={`${overview.restaurants.located} avec coordonnées GPS`} icon={<Store />} />
            <MetricCard title="Utilisation · 30 jours" value={overview.usage.active_30_days} detail={`${overview.usage.actions_30_days} actions agrégées · ${overview.usage.active_today} aujourd’hui`} icon={<RefreshCw />} />
            <MetricCard title="Abonnements" value={overview.subscriptions.total} detail={`${overview.subscriptions.trial} essais · ${overview.subscriptions.expired} expirés`} icon={<Building2 />} />
          </div>
        ) : null}

        <Tabs defaultValue="accounts" className="space-y-4">
          <TabsList className="h-auto w-full justify-start overflow-x-auto sm:w-auto">
            <TabsTrigger value="accounts">Propriétaires</TabsTrigger>
            <TabsTrigger value="restaurants">Restaurants</TabsTrigger>
            <TabsTrigger value="map">Carte</TabsTrigger>
            <TabsTrigger value="audit">Journal d’audit</TabsTrigger>
          </TabsList>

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
              </CardHeader>
              <CardContent className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Propriétaire</TableHead>
                      <TableHead>Origine</TableHead>
                      <TableHead>Restaurants</TableHead>
                      <TableHead>Plan / statut</TableHead>
                      <TableHead>Usage 30 j</TableHead>
                      <TableHead>Dernière activité</TableHead>
                      <TableHead>Compte</TableHead>
                      <TableHead>Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filteredAccounts.map((account) => (
                      <TableRow key={account.id}>
                        <TableCell>
                          <p className="font-medium">{account.full_name}</p>
                          <p className="text-xs text-muted-foreground">{account.email}</p>
                        </TableCell>
                        <TableCell>{account.created_by_admin ? "Admin" : "Inscription"}</TableCell>
                        <TableCell>{account.restaurant_count}</TableCell>
                        <TableCell>
                          <p className="font-medium">{account.plan_name ?? "Aucun plan actif"}</p>
                          {account.effective_price_fcfa != null && (
                            <p className="text-xs text-muted-foreground">
                              {Number(account.effective_price_fcfa).toLocaleString("fr-FR")} FCFA/mois
                              {account.custom_price_fcfa != null &&
                                account.override_expires_at != null &&
                                new Date(account.override_expires_at).getTime() <= Date.now()
                                ? " · prix personnalisé expiré"
                                : account.custom_price_fcfa != null ? " · prix personnalisé" : ""}
                            </p>
                          )}
                          <p className="text-xs text-muted-foreground">{account.subscription_status ?? "sans abonnement"}</p>
                        </TableCell>
                        <TableCell>{account.actions_30_days}</TableCell>
                        <TableCell>{formatDate(account.last_active_at)}</TableCell>
                        <TableCell>
                          <span className={account.is_active ? "text-emerald-700" : "text-destructive"}>
                            {account.is_active ? "Actif" : "Suspendu"}
                          </span>
                        </TableCell>
                        <TableCell>
                          <div className="flex min-w-48 flex-col gap-2">
                            <select
                              className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                              value={account.plan_id ?? ""}
                              aria-label={`Plan de ${account.full_name}`}
                              onChange={(event) => {
                                const plan = plans.find((item) => item.id === event.target.value);
                                if (!plan) return;
                                const reason = askReason(`changer le plan de ${account.full_name}`);
                                if (!reason) {
                                  event.target.value = account.plan_id ?? "";
                                  return;
                                }
                                void runAdminAction(
                                  () => updateSubscription({
                                    ownerId: account.id,
                                    planId: plan.id,
                                    status: account.subscription_status === "trial" ? "trial" : "active",
                                    reason,
                                  }),
                                  "Abonnement mis à jour.",
                                );
                              }}
                            >
                              <option value="" disabled>Choisir un plan</option>
                              {plans.map((plan) => <option key={plan.id} value={plan.id}>
                                {plan.name} · {Number(plan.price_fcfa).toLocaleString("fr-FR")} FCFA/mois
                              </option>)}
                            </select>
                            <select
                              className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                              value={account.subscription_status ?? "active"}
                              aria-label={`Statut d’abonnement de ${account.full_name}`}
                              onChange={(event) => {
                                const plan = plans.find((item) => item.id === account.plan_id);
                                if (!plan) {
                                  toast.error("Choisissez d’abord un plan.");
                                  return;
                                }
                                const reason = askReason(`modifier le statut d’abonnement de ${account.full_name}`);
                                if (!reason) return;
                                void runAdminAction(
                                  () => updateSubscription({
                                    ownerId: account.id,
                                    planId: plan.id,
                                    status: event.target.value as "trial" | "active" | "expired" | "cancelled",
                                    reason,
                                  }),
                                  "Statut d’abonnement mis à jour.",
                                );
                              }}
                            >
                              <option value="trial">Essai</option>
                              <option value="active">Actif</option>
                              <option value="expired">Expiré</option>
                              <option value="cancelled">Annulé</option>
                            </select>
                            <div className="flex gap-1">
                              <Button size="sm" variant="outline" onClick={() => openOverride(account)}>Personnaliser</Button>
                              <Button
                                size="sm"
                                variant={account.is_active ? "destructive" : "default"}
                                disabled={busy}
                                onClick={() => {
                                  const reason = askReason(`${account.is_active ? "suspendre" : "réactiver"} ${account.full_name}`);
                                  if (!reason) return;
                                  void runAdminAction(
                                    () => updateAccountStatus({ userId: account.id, active: !account.is_active, reason }),
                                    account.is_active ? "Compte suspendu." : "Compte réactivé.",
                                  );
                                }}
                              >
                                {account.is_active ? "Suspendre" : "Réactiver"}
                              </Button>
                            </div>
                          </div>
                        </TableCell>
                      </TableRow>
                    ))}
                    {!filteredAccounts.length && <TableRow><TableCell colSpan={8} className="h-24 text-center text-muted-foreground">Aucun propriétaire trouvé.</TableCell></TableRow>}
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
                    <MapContainer center={[3.848, 11.502]} zoom={6} className="h-full w-full">
                      <TileLayer
                        attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
                        url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
                      />
                      <FitRestaurantMarkers restaurants={locatedRestaurants} />
                      {locatedRestaurants.map((restaurant) => (
                        <CircleMarker
                          key={restaurant.id}
                          center={[Number(restaurant.latitude), Number(restaurant.longitude)]}
                          radius={8}
                          pathOptions={{
                            color: restaurant.is_active ? "#166534" : "#b91c1c",
                            fillColor: restaurant.is_active ? "#22c55e" : "#ef4444",
                            fillOpacity: 0.85,
                          }}
                        >
                          <Popup>
                            <strong>{restaurant.name}</strong><br />
                            {restaurant.owner_name}<br />
                            {restaurant.address ?? "Zone non renseignée"}
                          </Popup>
                        </CircleMarker>
                      ))}
                    </MapContainer>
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

          <TabsContent value="audit">
            <Card>
              <CardHeader>
                <CardTitle>Journal d’audit administratif</CardTitle>
                <CardDescription>Les 100 dernières actions sensibles et leur motif associé.</CardDescription>
              </CardHeader>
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
                    {(auditPoll.data ?? []).map((entry) => (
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
                    {!auditPoll.data?.length && <TableRow><TableCell colSpan={5} className="h-24 text-center text-muted-foreground">Aucune action administrative enregistrée.</TableCell></TableRow>}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
      </div>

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

      <Dialog open={!!overrideAccount} onOpenChange={(open) => !open && setOverrideAccount(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Abonnement personnalisé</DialogTitle>
            <DialogDescription>
              {overrideAccount?.full_name} · laissez un champ vide pour conserver le tarif ou la limite du plan. Le propriétaire est exclu du quota utilisateurs.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleOverride} className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="override-restaurants">Nombre de restaurants</Label>
                <Input id="override-restaurants" type="number" min={-1} max={10000} value={overrideRestaurants} onChange={(event) => setOverrideRestaurants(event.target.value)} placeholder="Hériter du plan" />
              </div>
              <div className="space-y-2">
                <Label htmlFor="override-tables">Tables par restaurant</Label>
                <Input id="override-tables" type="number" min={-1} max={10000} value={overrideTables} onChange={(event) => setOverrideTables(event.target.value)} placeholder="Hériter du plan" />
              </div>
              <div className="space-y-2">
                <Label htmlFor="override-users">Utilisateurs par restaurant</Label>
                <Input id="override-users" type="number" min={-1} max={10000} value={overrideUsers} onChange={(event) => setOverrideUsers(event.target.value)} placeholder="Hériter du plan" />
              </div>
              <div className="space-y-2">
                <Label htmlFor="override-price">Prix mensuel personnalisé (FCFA)</Label>
                <Input id="override-price" type="number" min={0} max={1000000000} step={1} value={overridePrice} onChange={(event) => setOverridePrice(event.target.value)} placeholder="Hériter du tarif du plan" />
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="override-expiry">Expiration (facultative)</Label>
              <Input id="override-expiry" type="date" value={overrideExpiry} onChange={(event) => setOverrideExpiry(event.target.value)} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="override-reason">Motif de la dérogation</Label>
              <Input id="override-reason" required minLength={3} value={overrideReason} onChange={(event) => setOverrideReason(event.target.value)} />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setOverrideAccount(null)}>Annuler</Button>
              <Button type="submit" disabled={busy || !overrideReason.trim()}>
                {busy && <Loader2 className="size-4 animate-spin" />} Enregistrer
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
