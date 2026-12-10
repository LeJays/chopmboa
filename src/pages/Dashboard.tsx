import { useAuth } from "@/hooks/use-auth";
import { createRequestId, isTemporaryConnectionError, useAction, useMutation, api } from "@/lib/neon-actions";
import { enqueueOfflineOrder } from "@/lib/offline-orders";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import {
  AlertTriangle, BarChart3, Check, ChefHat, ClipboardList, LayoutDashboard, Loader2, PackageSearch, Pencil, Plus, Printer,
  QrCode, ScrollText, Settings, Sparkles, Store, TrendingUp, Truck, Users, UtensilsCrossed,
  Wallet, Zap, CreditCard, ShoppingBag, Star, Mail, Phone,
  ChevronDown, Ellipsis, LogOut,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import { useNavigate, useSearchParams } from "react-router";
import { toast } from "sonner";
import { PLANS, formatFcfa, formatDateTime, ORDER_TYPE_LABELS, PAYMENT_METHOD_LABELS, TABLE_STATUS_LABELS } from "@/lib/chopmboa";
import { mapRestaurant, mapOrder, mapItem, mapCategory, mapTable, mapAudit, type UIRestaurant, type UIOrder, type UIMenuItem, type UIMenuCategory, type UITable, type UIAuditLog, type UIMember, type UIKpis } from "@/lib/neonMappers";
import { usePollAction } from "@/hooks/use-poll";
import { useStaffContext, ROLE_HOME, type StaffContext } from "@/hooks/use-staff-context";
import logo from "@/assets/logo.svg";
import { CreateRestaurantDialog, CreateItemDialog, EditItemDialog, CreateTableDialog, CreateCategoryDialog, CreateOrderDialog, StaffDialog, EditStaffDialog, STAFF_ROLES, type RestaurantDraft, type StaffDraft, type EditStaffDraft } from "@/components/dashboard/dialogs";
import { KpiCard, EmptyState, RevenueBars, StatusBadge } from "@/components/dashboard/widgets";
import { KitchenView, PosView, WaiterView, DeliveriesView } from "./RoleWorkspaces";
import { DriverMap, type DriverLocation } from "@/components/delivery/DriverMap";
import { InventoryManagement } from "@/components/dashboard/InventoryManagement";

const ROLE_LABELS: Record<string, string> = {
  manager: "Gérant", kitchen: "Cuisine", cashier: "Caisse",
  delivery: "Livreur", waiter: "Serveur",
};

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]!);
}

function printTablePoster({
  restaurant,
  table,
  qrDataUrl,
  fallbackLogo,
}: {
  restaurant: UIRestaurant;
  table: UITable;
  qrDataUrl: string;
  fallbackLogo: string;
}) {
  const printWindow = window.open("", "_blank");
  if (!printWindow) {
    toast.error("Autorisez les fenêtres pop-up pour imprimer l’affiche.");
    return;
  }
  printWindow.opener = null;

  const restaurantLogo = restaurant.logoUrl || fallbackLogo;
  const details = [restaurant.address, restaurant.city, restaurant.phone]
    .filter((value): value is string => Boolean(value?.trim()));
  const description = restaurant.description?.trim();

  printWindow.document.open();
  printWindow.document.write(`<!doctype html>
    <html lang="fr">
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Menu QR — ${escapeHtml(restaurant.name)} — Table ${escapeHtml(table.tableNumber)}</title>
        <style>
          @page { size: A5 portrait; margin: 0; }
          * { box-sizing: border-box; }
          html, body { width: 148mm; height: 210mm; margin: 0; }
          body {
            display: grid;
            place-items: center;
            padding: 10mm;
            color: #17211d;
            background: #f4f3ee;
            font-family: Arial, Helvetica, sans-serif;
            -webkit-print-color-adjust: exact;
            print-color-adjust: exact;
          }
          .poster {
            display: flex;
            width: 100%;
            height: 100%;
            flex-direction: column;
            align-items: center;
            padding: 10mm 8mm;
            border: 0.5mm solid #e4e6df;
            border-radius: 5mm;
            background: #fff;
            text-align: center;
          }
          .logo { width: 22mm; height: 22mm; object-fit: cover; border-radius: 6mm; }
          h1 { margin: 5mm 0 0; font-size: 23pt; line-height: 1.1; }
          .description { max-width: 100%; margin: 3mm 0 0; color: #66716b; font-size: 10pt; line-height: 1.4; }
          .details { margin: 3mm 0 0; color: #66716b; font-size: 9pt; line-height: 1.5; }
          .table { margin: 7mm 0 4mm; color: #8a4b31; font-size: 11pt; font-weight: 700; letter-spacing: 0.16em; text-transform: uppercase; }
          .qr { display: block; width: 82mm; height: 82mm; padding: 3mm; border: 0.4mm solid #e7e8e4; border-radius: 4mm; }
          .callout { margin: 6mm 0 0; font-size: 17pt; font-weight: 700; line-height: 1.2; }
          .hint { margin: 2mm 0 0; color: #66716b; font-size: 10pt; }
          .footer { margin-top: auto; padding-top: 5mm; color: #8b948e; font-size: 8pt; letter-spacing: 0.08em; }
          @media screen {
            body { margin: 12px auto; box-shadow: 0 8px 40px #17211d22; }
          }
        </style>
      </head>
      <body>
        <main class="poster">
          <img class="logo" src="${escapeHtml(restaurantLogo)}" alt="">
          <h1>${escapeHtml(restaurant.name)}</h1>
          ${description ? `<p class="description">${escapeHtml(description)}</p>` : ""}
          ${details.length ? `<p class="details">${details.map(escapeHtml).join(" · ")}</p>` : ""}
          <p class="table">Table ${escapeHtml(table.tableNumber)}</p>
          <img class="qr" src="${escapeHtml(qrDataUrl)}" alt="QR code pour ouvrir le menu">
          <p class="callout">Scannez pour découvrir<br>notre menu</p>
          <p class="hint">Commandez directement depuis votre téléphone.</p>
          <p class="footer">MERCI DE VOTRE VISITE</p>
        </main>
        <script>
          window.addEventListener("load", () => {
            const images = Array.from(document.images);
            Promise.all(images.map((image) => image.decode().catch(() => undefined)))
              .then(() => { window.focus(); window.print(); });
          });
          window.addEventListener("afterprint", () => window.close());
        </script>
      </body>
    </html>`);
  printWindow.document.close();
}

type PlanInfo = {
  planCode: "discovery" | "pro" | "business";
  planName: string;
  priceFcfa: number;
  maxRestaurants: number;
  maxTablesPerRestaurant: number;
  maxUsersPerRestaurant: number;
  status: "trial" | "active" | "expired" | "cancelled";
  inTrial: boolean;
  readOnly: boolean;
  hasDelivery: boolean;
  hasFullReports: boolean;
  hasInventory: boolean;
  hasAiSuggestions: boolean;
  hasAdvancedKds: boolean;
  hasCustomPermissions: boolean;
  trialEndsAt?: number;
  trialDaysLeft?: number;
  currentPeriodEnd?: number;
};

export default function Dashboard() {
  const orderAttempt = useRef<{ signature: string; requestId: string } | null>(null);
  const { user, signOut } = useAuth();
  const { context: staffContext } = useStaffContext();
  const isOwner = staffContext?.role === "owner" || (user as any)?.role === "owner";
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const paramRestaurantId = searchParams.get("restaurantId");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [tab, setTab] = useState("overview");
  const [overviewPeriod, setOverviewPeriod] = useState<7 | 30>(7);
  const [newItemOpen, setNewItemOpen] = useState(false);
  const [editingItem, setEditingItem] = useState<UIMenuItem | null>(null);
  const [newTableOpen, setNewTableOpen] = useState(false);
  const [newRestaurantOpen, setNewRestaurantOpen] = useState(false);
  const [newCategoryOpen, setNewCategoryOpen] = useState(false);
  const [newOrderOpen, setNewOrderOpen] = useState(false);
  const [newStaffOpen, setNewStaffOpen] = useState(false);
  const [editingStaff, setEditingStaff] = useState<UIMember | null>(null);
  const [qrTable, setQrTable] = useState<UITable | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [qrMenuUrl, setQrMenuUrl] = useState<string>("");
  const [confirmSeedOpen, setConfirmSeedOpen] = useState(false);
  const [seedPending, setSeedPending] = useState(false);
  const [supportSubject, setSupportSubject] = useState("");
  const [supportMessage, setSupportMessage] = useState("");
  const supportPoll = usePollAction<{id:string;subject:string;message:string;status:string;created_at:string}[]>(api.support.listMine, {}, 30_000, tab === "support" && isOwner);

  const restaurantsPoll = usePollAction<unknown[]>(
    api.restaurants.listMine,
    {},
    60_000,
    !newRestaurantOpen,
  );
  const canViewRestaurantPlan = isOwner || staffContext?.role === "manager";
  const planScope = selectedId ? { restaurantId: selectedId } : isOwner ? {} : null;
  const planPoll        = usePollAction<PlanInfo>(
    api.plans.effective,
    planScope,
    60_000,
    !newRestaurantOpen && canViewRestaurantPlan,
  );
  // Keep the overview live, but only poll detailed data while its section is open.
  // This avoids keeping every owner dashboard query active in parallel.
  const membersPoll     = usePollAction<unknown[]>(api.restaurants.listMembers, selectedId ? { restaurantId: selectedId } : null, 30_000, tab === "overview" || tab === "staff");
  const kpisPoll        = usePollAction<UIKpis>(api.restaurants.kpis, selectedId ? { restaurantId: selectedId, period: overviewPeriod } : null, 30_000, tab === "overview");
  const ordersPoll      = usePollAction<unknown[]>(api.orders.listRecent, selectedId ? { restaurantId: selectedId, limit: 25 } : null, 15_000, tab === "overview" || tab === "orders");
  const menuPoll        = usePollAction<unknown[]>(api.menu.listItems, selectedId ? { restaurantId: selectedId } : null, 60_000, tab === "menu" || tab === "stock");
  const categoriesPoll  = usePollAction<unknown[]>(api.menu.listCategories, selectedId ? { restaurantId: selectedId } : null, 60_000, tab === "menu");
  const tablesPoll      = usePollAction<unknown[]>(api.tables.list, selectedId ? { restaurantId: selectedId } : null, 60_000, tab === "tables");
  const tableUsagePoll  = usePollAction<{ count: number; max: number; canAdd: boolean }>(api.tables.usage, selectedId ? { restaurantId: selectedId } : null, 60_000, tab === "tables");
  const auditPoll       = usePollAction<unknown[]>(api.audit.listByRestaurant, selectedId ? { restaurantId: selectedId } : null, 60_000, tab === "audit");
  const suggestionsPoll = usePollAction<{suggestions:{type:string;text:string}[];generatedAt:string}>(api.suggestions.owner, selectedId ? {restaurantId:selectedId}:null, 60_000, tab === "suggestions" && Boolean(planPoll.data?.hasAiSuggestions));
  const permissionsPoll = usePollAction<{user_id:string;full_name:string;role:string;permissions:Record<string,boolean>}[]>(api.permissions.list, selectedId ? {restaurantId:selectedId}:null, 30_000, tab === "permissions" && Boolean(planPoll.data?.hasCustomPermissions));
  const driverLocationsPoll = usePollAction<DriverLocation[]>(api.delivery.listDriverLocations, selectedId ? { restaurantId: selectedId } : null, 15_000, tab === "livraison" && Boolean(planPoll.data?.hasDelivery));

  const restaurants: UIRestaurant[]  = (restaurantsPoll.data ?? []).map((r) => mapRestaurant(r as never));
  const planInfo                     = planPoll.data;
  const orders: UIOrder[]            = (ordersPoll.data ?? []).map((o) => mapOrder(o as never));
  const menuItems: UIMenuItem[]      = (menuPoll.data ?? []).map((i) => mapItem(i as never));
  const categories: UIMenuCategory[] = (categoriesPoll.data ?? []).map((c) => mapCategory(c as never));
  const tables: UITable[]            = (tablesPoll.data ?? []).map((t) => mapTable(t as never));
  const auditLogs: UIAuditLog[]      = (auditPoll.data ?? []).map((l) => mapAudit(l as never));
  const members: UIMember[]          = (membersPoll.data ?? []).map((m) => {
    const row = m as { id: string; role: string; full_name: string; email: string | null; phone?: string | null; avatar_url?: string | null; user_id?: string; is_owner: boolean };
    return { id: row.id, role: row.role, fullName: row.full_name, email: row.email, phone: row.phone ?? null, avatarUrl: row.avatar_url ?? null, userId: row.user_id, isOwner: row.is_owner };
  });

  const createRestaurant    = useAction<RestaurantDraft>(api.restaurants.create);
  const savePermissions = useAction<{restaurantId:string;userId:string;permissions:Record<string,boolean>}>(api.permissions.save);
  const createSupportTicket = useAction<{subject:string;message:string},{ok:true}>(api.support.create);
  const createCategoryAction= useAction(api.menu.createCategory);
  const createOrderAction   = useAction<{ restaurantId: string; orderType: "dine_in" | "delivery"; tableId?: string; paymentMethod: "cash" | "mobile_money"; notes?: string; requestId?: string; items: { menuItemId: string; quantity: number }[] }, { orderNumber: string; totalFcfa: number }>(api.orders.create);
  const createStaff         = useAction<{ restaurantId: string; fullName: string; email: string | null; phone: string | null; password: string | null; role: StaffRoleValue; avatarUrl: string | null }, { id: string; role: StaffRoleValue; accountCreated: boolean }>(api.staff.createAndAssign);
  const updateStaff         = useAction(api.staff.update);
  const changeStaffRole     = useAction(api.staff.changeRole);
  const removeStaff         = useAction(api.staff.remove);
  const createItem          = useAction(api.menu.createItem);
  const updateItem          = useAction(api.menu.updateItem);
  const deleteItem          = useAction(api.menu.deleteItem);
  const createTable         = useAction(api.tables.create);
  const removeTable         = useAction(api.tables.remove);
  const setOrderStatus      = useAction(api.orders.setStatus);
  const markPaid            = useAction(api.orders.markPaid);
  const seedDemo            = useAction(api.demoSeed.seedForCurrentUser);
  const ensurePlansAction   = useAction(api.plans.ensure);
  const syncPlan            = useAction(api.plans.sync);

  const firstRestaurantId = restaurants?.[0]?.id ?? null;
  const activeId = selectedId ?? firstRestaurantId;
  const billableStaffCount = members.filter((member) =>
    !member.isOwner && (planInfo?.planCode !== "discovery" || member.role !== "delivery"),
  ).length;

  useEffect(() => {
    if (staffContext?.role && staffContext.role !== "owner" && staffContext.role !== "manager") {
      navigate(ROLE_HOME[staffContext.role] ?? "/dashboard", { replace: true });
    }
  }, [staffContext, navigate]);

  useEffect(() => {
    if (paramRestaurantId && restaurants.some((r) => r.id === paramRestaurantId)) setSelectedId(paramRestaurantId);
    else if (restaurants.length > 0 && !selectedId) setSelectedId(restaurants[0].id);
  }, [restaurants, selectedId, paramRestaurantId]);

  useEffect(() => {
    if (!isOwner) return;
    void (async () => {
      try {
        await ensurePlansAction();
        await syncPlan();
        planPoll.refresh();
      }
      catch (err) { console.warn("Plan bootstrap:", err); }
    })();
  }, [isOwner, user?.id, ensurePlansAction, syncPlan, planPoll.refresh]);

  const refreshAll = () => {
    restaurantsPoll.refresh(); planPoll.refresh(); ordersPoll.refresh();
    menuPoll.refresh(); categoriesPoll.refresh(); tablesPoll.refresh();
    tableUsagePoll.refresh(); auditPoll.refresh(); kpisPoll.refresh(); membersPoll.refresh();
  };

  type StaffRoleValue = (typeof STAFF_ROLES)[number]["value"];

  const handleStaffRole = async (m: UIMember, role: StaffRoleValue) => {
    try { await changeStaffRole({ restaurantId: activeId!, staffId: m.id, role }); toast.success("Rôle mis à jour."); membersPoll.refresh(); auditPoll.refresh(); }
    catch (err) { toast.error(err instanceof Error ? err.message : "Échec."); }
  };
  const handleStaffRemove = async (m: UIMember) => {
    try { await removeStaff({ restaurantId: activeId!, staffId: m.id }); toast.success("Membre retiré."); membersPoll.refresh(); auditPoll.refresh(); }
    catch (err) { toast.error(err instanceof Error ? err.message : "Échec."); }
  };
  const handleSeed = async () => {
    setSeedPending(true);
    try { await seedDemo(); toast.success("Données de démo créées !"); setConfirmSeedOpen(false); refreshAll(); }
    catch (err) { toast.error(err instanceof Error ? err.message : "Échec du seed."); }
    finally { setSeedPending(false); }
  };
  const openQr = (t: UITable) => {
    const url = `${window.location.origin}/t/${t.qrCodeToken}`;
    setQrMenuUrl(url);
    setQrDataUrl(null);
    QRCode.toDataURL(url, {
      width: 900,
      margin: 2,
      errorCorrectionLevel: "H",
      color: { dark: "#17211D", light: "#FFFFFF" },
    }).then(setQrDataUrl).catch(() => {
      setQrDataUrl(null);
      toast.error("Impossible de générer le QR code de cette table.");
    });
    setQrTable(t);
  };
  const handleSignOut = async () => { await signOut(); navigate("/auth?mode=signin"); };
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    try { await fn(); toast.success(ok); refreshAll(); }
    catch (err) { toast.error(err instanceof Error ? err.message : "Erreur."); }
  };

  const fakeContext: StaffContext = {
    userId: user?.id || "", fullName: user?.email || "Propriétaire",
    email: user?.email || null, role: "owner",
    restaurants: (restaurants || []).map(r => ({ id: r.id, name: r.name, isOwner: true })),
    primaryRestaurantId: activeId, primaryRestaurantName: restaurants?.find(r => r.id === activeId)?.name || null,
  };

  /* ── Loading skeleton ─────────────────────────────────────────────── */
  if (!restaurantsPoll.hasLoaded && restaurants.length === 0) {
    return (
      <main className="min-h-screen bg-background px-4 py-10">
        <div className="mx-auto max-w-5xl space-y-5">
          <Skeleton className="h-8 w-48" />
          <div className="grid gap-3 sm:grid-cols-4">
            {Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-24" />)}
          </div>
          <Skeleton className="h-56" />
        </div>
      </main>
    );
  }

  /* ── Empty state (no restaurants) ────────────────────────────────── */
  if (restaurants.length === 0) {
    return (
      <main className="min-h-screen bg-background">
        <header className="border-b border-border/50">
          <div className="mx-auto flex h-14 max-w-5xl items-center justify-between px-4">
            <a href="/dashboard" className="flex items-center gap-2">
              <img src={logo} alt="ChopMboa" className="size-7 rounded-lg" />
              <span className="text-sm font-bold">ChopMboa</span>
            </a>
            <div className="flex items-center gap-2">
              <span className="hidden text-xs text-muted-foreground sm:block">{user?.email}</span>
              <Button variant="ghost" size="sm" onClick={handleSignOut} className="gap-1.5 text-muted-foreground">
                <LogOut className="size-3.5" /> Déconnexion
              </Button>
            </div>
          </div>
        </header>

        <div className="mx-auto flex max-w-md flex-col items-center px-4 py-20 text-center">
          {restaurantsPoll.error && !restaurantsPoll.data && (
            <div role="alert" className="mb-6 w-full rounded-lg border border-destructive/20 bg-destructive/5 p-3 text-left">
              <p className="text-sm font-medium text-destructive">
                Impossible de vérifier vos restaurants pour le moment.
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                Vous pouvez remplir le formulaire. L’enregistrement sera possible dès que la connexion à la base sera rétablie.
              </p>
              <Button
                size="sm"
                variant="outline"
                className="mt-3"
                onClick={() => restaurantsPoll.refresh()}
              >
                Réessayer
              </Button>
            </div>
          )}
          <div className="flex size-12 items-center justify-center rounded-xl bg-muted text-muted-foreground">
            <Store className="size-5" />
          </div>
          <h1 className="mt-5 text-xl font-bold tracking-tight">
            Bienvenue{user?.name ? `, ${user.name}` : ""} !
          </h1>
          <p className="mt-2 text-sm text-muted-foreground">
            {isOwner
              ? "Créez votre premier restaurant ou chargez les données de démo."
              : "Votre compte est configuré. Un établissement vous sera attribué par le propriétaire."}
          </p>
          {isOwner && (
            <div className="mt-6 flex gap-2">
              <Button size="sm" disabled={planInfo?.readOnly} onClick={() => setNewRestaurantOpen(true)}>
                <Plus className="size-3.5" /> Créer un restaurant
              </Button>
              <Button size="sm" variant="outline" disabled={planInfo?.readOnly} onClick={() => setConfirmSeedOpen(true)}>
                <Sparkles className="size-3.5" /> Charger la démo
              </Button>
            </div>
          )}
          {planInfo && (
            <div className="mt-8 w-full rounded-lg border border-border p-4 text-left">
              <p className="text-xs font-medium text-muted-foreground">Abonnement</p>
              <p className="mt-1 text-sm">
                {planInfo.inTrial
                  ? `Essai BUSINESS — ${planInfo.trialDaysLeft}j restants`
                  : `Plan ${planInfo.planName}`}
              </p>
            </div>
          )}
        </div>

        <CreateRestaurantDialog open={newRestaurantOpen} onOpenChange={setNewRestaurantOpen}
          onCreate={async (data) => {
            if (!isOwner) { toast.error("Seul le propriétaire peut créer un restaurant."); return; }
            try {
              await createRestaurant(data);
              toast.success("Restaurant créé !");
              setNewRestaurantOpen(false);
              refreshAll();
            } catch (err) {
              throw err instanceof Error ? err : new Error("Échec de la création du restaurant.");
            }
          }}
        />
        <Dialog open={confirmSeedOpen} onOpenChange={setConfirmSeedOpen}>
          <DialogContent className="max-w-sm">
            <DialogHeader>
              <DialogTitle>Charger la démo ?</DialogTitle>
              <DialogDescription>3 restaurants camerounais avec menus, tables et commandes seront créés.</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" onClick={() => setConfirmSeedOpen(false)}>Annuler</Button>
              <Button onClick={handleSeed} disabled={seedPending}>
                {seedPending && <Loader2 className="mr-2 size-3.5 animate-spin" />} Charger
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </main>
    );
  }

  const activeRestaurant = restaurants.find((r) => r.id === activeId) ?? restaurants[0];
  const navItems = [
    { value: "overview", label: "Aperçu", icon: LayoutDashboard },
    { value: "orders", label: "Commandes", icon: ClipboardList },
    { value: "menu", label: "Menu", icon: UtensilsCrossed },
    { value: "tables", label: "Tables", icon: QrCode },
    { value: "staff", label: `Équipe (${billableStaffCount}${(planInfo?.maxUsersPerRestaurant ?? -1) >= 0 ? `/${planInfo?.maxUsersPerRestaurant}` : ""})`, icon: Users },
    { value: "caisse", label: "Caisse", icon: Wallet },
    { value: "cuisine", label: "Cuisine", icon: ChefHat },
    { value: "serveur", label: "Service", icon: ShoppingBag },
    ...(planInfo?.hasDelivery ? [{ value: "livraison", label: "Livraison", icon: Truck }] : []),
    ...(planInfo?.hasInventory ? [{value:"stock",label:"Stock",icon:Store}] : []),
    ...(planInfo?.hasAiSuggestions ? [{value:"suggestions",label:"Conseils",icon:Sparkles}] : []),
    ...(isOwner && planInfo?.hasCustomPermissions ? [{value:"permissions",label:"Permissions",icon:Settings}] : []),
    { value: "abonnement", label: "Abonnement", icon: CreditCard },
    ...(isOwner ? [{ value: "support", label: "Support", icon: Mail }] : []),
    { value: "audit", label: "Journal", icon: ScrollText },
  ];
  const activeNavItem = navItems.find((item) => item.value === tab) ?? navItems[0];
  const mobilePrimaryItems = navItems.filter((item) =>
    ["overview", "orders", "caisse", "menu"].includes(item.value),
  );
  const mobileMoreItems = navItems.filter((item) => !mobilePrimaryItems.includes(item));
  const roleLabel = isOwner ? "Espace propriétaire" : "Espace manager";

  /* ── Main dashboard ───────────────────────────────────────────────── */
  return (
    <main className="min-h-screen bg-muted/40">
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-64 flex-col border-r bg-card lg:flex">
        <a href="/dashboard" className="flex h-16 items-center gap-3 border-b px-5">
          <img src={logo} alt="ChopMboa" className="size-9 rounded-xl" />
          <div className="min-w-0">
            <p className="truncate text-sm font-bold">ChopMboa</p>
            <p className="text-xs text-muted-foreground">{roleLabel}</p>
          </div>
        </a>

        <div className="border-b p-3">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" className="h-auto w-full justify-between gap-2 px-3 py-2 text-left">
                <span className="flex min-w-0 items-center gap-2">
                  <Store className="size-4 shrink-0 text-primary" />
                  <span className="min-w-0">
                    <span className="block truncate text-xs font-semibold">{activeRestaurant.name}</span>
                    <span className="block truncate text-[10px] text-muted-foreground">Restaurant actif</span>
                  </span>
                </span>
                {restaurants.length > 1 && <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-56">
              <DropdownMenuLabel className="text-xs text-muted-foreground">Mes restaurants</DropdownMenuLabel>
              <DropdownMenuSeparator />
              {restaurants.map((restaurant) => (
                <DropdownMenuItem key={restaurant.id} onClick={() => setSelectedId(restaurant.id)}>
                  <span className="flex-1 truncate">{restaurant.name}</span>
                  {restaurant.id === activeId && <Check className="size-3.5 text-primary" />}
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => navigate(`/settings?restaurantId=${activeId}`)}>
                <Settings className="mr-2 size-3.5 text-muted-foreground" /> Paramètres
              </DropdownMenuItem>
              {isOwner && (
                <>
                  <DropdownMenuItem onClick={() => navigate("/reports")}>
                    <BarChart3 className="mr-2 size-3.5 text-muted-foreground" /> Rapports
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => setNewRestaurantOpen(true)}>
                    <Plus className="mr-2 size-3.5" /> Nouveau restaurant
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pt-5">
          <p className="px-3 pb-2 text-[11px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
            Gestion
          </p>
          <nav className="space-y-1" aria-label="Navigation du restaurant">
            {navItems.map(({ value, label, icon: Icon }) => (
              <button
                key={value}
                type="button"
                onClick={() => setTab(value)}
                aria-current={tab === value ? "page" : undefined}
                className={[
                  "flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left text-sm transition-colors",
                  tab === value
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

        <div className="mt-auto shrink-0 border-t p-4">
          <p className="truncate text-xs font-medium">{staffContext?.fullName ?? user?.name ?? roleLabel}</p>
          <p className="truncate text-[11px] text-muted-foreground" title={staffContext?.email ?? user?.email ?? undefined}>
            {staffContext?.email ?? user?.email}
          </p>
          <Button variant="ghost" size="sm" className="mt-3 w-full justify-start text-muted-foreground" onClick={handleSignOut}>
            <LogOut className="size-4" /> Déconnexion
          </Button>
        </div>
      </aside>

      <div className="min-w-0 lg:pl-64">
        <header className="sticky top-0 z-20 border-b bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/80">
          <div className="flex min-h-16 items-center justify-between gap-4 px-4 sm:px-6">
            <div className="flex min-w-0 items-center gap-3">
              <img src={logo} alt="" className="size-9 shrink-0 rounded-xl lg:hidden" />
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" className="h-auto max-w-[45vw] flex-col items-start gap-0 px-2 text-left lg:hidden">
                    <span className="flex max-w-full items-center gap-1.5 truncate text-xs font-semibold">
                      <Store className="size-3.5 shrink-0 text-primary" />
                      <span className="truncate">{activeRestaurant.name}</span>
                      {restaurants.length > 1 && <ChevronDown className="size-3 shrink-0" />}
                    </span>
                    <span className="truncate pl-5 text-[11px] text-muted-foreground">{activeNavItem.label}</span>
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="w-56">
                  <DropdownMenuLabel className="text-xs text-muted-foreground">Mes restaurants</DropdownMenuLabel>
                  <DropdownMenuSeparator />
                  {restaurants.map((restaurant) => (
                    <DropdownMenuItem key={restaurant.id} onClick={() => setSelectedId(restaurant.id)}>
                      <span className="flex-1 truncate">{restaurant.name}</span>
                      {restaurant.id === activeId && <Check className="size-3.5 text-primary" />}
                    </DropdownMenuItem>
                  ))}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={() => navigate(`/settings?restaurantId=${activeId}`)}>
                    <Settings className="mr-2 size-3.5 text-muted-foreground" /> Paramètres
                  </DropdownMenuItem>
                  {isOwner && (
                    <>
                      <DropdownMenuItem onClick={() => navigate("/reports")}>
                        <BarChart3 className="mr-2 size-3.5 text-muted-foreground" /> Rapports
                      </DropdownMenuItem>
                      <DropdownMenuItem onClick={() => setNewRestaurantOpen(true)}>
                        <Plus className="mr-2 size-3.5" /> Nouveau restaurant
                      </DropdownMenuItem>
                    </>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
              <div className="hidden min-w-0 lg:block">
                <p className="truncate text-xs text-muted-foreground">
                  {activeRestaurant.name} / {activeNavItem.label}
                </p>
                <h1 className="truncate text-base font-semibold sm:text-lg">{activeNavItem.label}</h1>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {planInfo && (
                <Badge variant="secondary" className="hidden sm:inline-flex">
                  {planInfo.inTrial ? `Essai · ${planInfo.trialDaysLeft}j` : planInfo.planName}
                </Badge>
              )}
              <Button size="sm" disabled={planInfo?.readOnly} onClick={() => setNewOrderOpen(true)}>
                <ClipboardList className="size-4" /><span className="hidden sm:inline">Nouvelle commande</span>
              </Button>
              <Button variant="ghost" size="icon" className="lg:hidden" aria-label="Déconnexion" title="Déconnexion" onClick={handleSignOut}>
                <LogOut className="size-4" />
              </Button>
            </div>
          </div>
        </header>

      <div className="mx-auto max-w-[1600px] space-y-6 px-4 py-6 pb-24 sm:px-6 lg:px-8 lg:pb-8">

        {/* Trial banner */}
        {planInfo?.inTrial && (
          <div className="mt-4 flex items-center gap-2.5 rounded-lg border border-border/60 bg-muted/40 px-3.5 py-2.5">
            <Zap className="size-3.5 shrink-0 text-primary" />
            <p className="text-xs text-muted-foreground">
              <span className="font-semibold text-foreground">Essai BUSINESS — {planInfo.trialDaysLeft}j restants.</span>{" "}
              Restaurants et tables illimités jusqu'au {formatDateTime(planInfo.trialEndsAt ?? Date.now())}.
            </p>
          </div>
        )}
        {planInfo?.readOnly && (
          <div className="mt-4 rounded-lg border border-amber-500/30 bg-amber-500/5 px-4 py-3">
            <p className="text-sm font-semibold text-amber-800 dark:text-amber-300">Compte en lecture seule</p>
            <p className="mt-1 text-xs text-muted-foreground">
              {planInfo.status === "expired" && planInfo.trialEndsAt
                ? `Votre essai est terminé depuis le ${formatDateTime(planInfo.trialEndsAt)}.`
                : "Aucun abonnement payé n’est actif."} Les données restent consultables. Contactez l’administration pour activer un abonnement après validation du paiement.
            </p>
          </div>
        )}

        {/* Tabs */}
        <Tabs value={tab} onValueChange={setTab}>
          <TabsList className="hidden">
            {navItems.map(({ value, label }) => <TabsTrigger key={value} value={value}>{label}</TabsTrigger>)}
          </TabsList>

          {/* ── Overview ─────────────────────────────────────────────── */}
          <TabsContent value="overview" className="mt-5 space-y-5">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
              <div>
                <p className="text-sm font-semibold">
                  Bonjour{staffContext?.fullName ? `, ${staffContext.fullName.trim().split(/\s+/)[0]}` : ""}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  Voici le résumé de l’activité de {activeRestaurant.name}.
                </p>
              </div>
              <Badge
                variant="outline"
                className={activeRestaurant.isActive
                  ? "w-fit border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300"
                  : "w-fit border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300"}
              >
                <span className={`mr-1.5 size-1.5 rounded-full ${activeRestaurant.isActive ? "bg-emerald-500" : "bg-amber-500"}`} />
                {activeRestaurant.isActive ? "Ouvert" : "Fermé"}
              </Badge>
            </div>

            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {[
                {
                  label: "Chiffre d’affaires",
                  value: kpisPoll.data ? formatFcfa(kpisPoll.data.revenueTodayFcfa) : "—",
                  detail: `${kpisPoll.data?.ordersToday ?? 0} commandes · ${(() => { const today = kpisPoll.data?.revenueTodayFcfa ?? 0; const yesterday = kpisPoll.data?.revenueYesterdayFcfa ?? 0; return yesterday === 0 ? (today > 0 ? "nouveau vs hier" : "stable vs hier") : `${today >= yesterday ? "+" : ""}${Math.round(((today - yesterday) / yesterday) * 100)}% vs hier`; })()}`,
                  icon: Wallet,
                  iconClass: "bg-primary/10 text-primary",
                },
                {
                  label: "Ticket moyen",
                  value: kpisPoll.data ? formatFcfa(kpisPoll.data.avgTicketFcfa) : "—",
                  detail: "Aujourd’hui",
                  icon: CreditCard,
                  iconClass: "bg-sky-500/10 text-sky-700 dark:text-sky-300",
                },
                {
                  label: "Commandes actives",
                  value: String(kpisPoll.data?.activeOrders ?? 0),
                  detail: `${kpisPoll.data?.ordersToday ?? 0} commandes aujourd’hui · ${(() => { const today = kpisPoll.data?.ordersToday ?? 0; const yesterday = kpisPoll.data?.ordersYesterday ?? 0; return yesterday === 0 ? (today > 0 ? "nouveau vs hier" : "stable vs hier") : `${today >= yesterday ? "+" : ""}${Math.round(((today - yesterday) / yesterday) * 100)}% vs hier`; })()}`,
                  icon: ClipboardList,
                  iconClass: "bg-amber-500/10 text-amber-700 dark:text-amber-300",
                },
                {
                  label: "Tables occupées",
                  value: kpisPoll.data ? `${kpisPoll.data.occupiedTables}/${kpisPoll.data.tableCount}` : "—",
                  detail: `${kpisPoll.data?.menuCount ?? 0} plats au menu`,
                  icon: Store,
                  iconClass: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
                },
              ].map(({ label, value, detail, icon: Icon, iconClass }) => (
                <div key={label} className="rounded-xl border border-border/80 bg-card p-4 shadow-sm shadow-black/[0.02]">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-muted-foreground">{label}</p>
                      <p className="mt-2 truncate text-xl font-bold tracking-tight sm:text-2xl">{value}</p>
                      <p className="mt-1 text-xs text-muted-foreground">{detail}</p>
                    </div>
                    <span className={`flex size-9 shrink-0 items-center justify-center rounded-lg ${iconClass}`}>
                      <Icon className="size-4" />
                    </span>
                  </div>
                </div>
              ))}
            </div>

            {/* Actionable alerts */}
            {(() => {
              const attention = kpisPoll.data?.attention;
              const alertItems = [
                { key: "orders", label: "Commandes à confirmer", count: attention?.pendingOrders ?? 0, icon: AlertTriangle, action: () => setTab("orders"), visible: true },
                { key: "stock", label: "Articles sous le seuil", count: attention?.lowStockItems ?? 0, icon: PackageSearch, action: () => setTab("stock"), visible: Boolean(planInfo?.hasInventory) },
                { key: "delivery", label: "Livraisons à suivre", count: attention?.deliveriesToFollow ?? 0, icon: Truck, action: () => setTab("livraison"), visible: Boolean(planInfo?.hasDelivery) },
              ].filter((item) => item.visible);
              const hasAlerts = alertItems.some((item) => item.count > 0);
              return (
                <section className="rounded-xl border border-border/80 bg-card p-4 shadow-sm shadow-black/[0.02] sm:p-5" aria-label="Points à suivre">
                  <div className="mb-3 flex items-center justify-between gap-3">
                    <div>
                      <p className="text-sm font-semibold">À suivre aujourd’hui</p>
                      <p className="mt-1 text-xs text-muted-foreground">Les éléments qui peuvent demander une action.</p>
                    </div>
                    {hasAlerts && <Badge variant="outline" className="border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300">{alertItems.reduce((sum, item) => sum + item.count, 0)} à suivre</Badge>}
                  </div>
                  {!kpisPoll.data ? <Skeleton className="h-14" /> : hasAlerts ? (
                    <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
                      {alertItems.filter((item) => item.count > 0).map(({ key, label, count, icon: Icon, action }) => (
                        <button key={key} type="button" onClick={action} className="flex items-center gap-3 rounded-lg border border-amber-200/80 bg-amber-50/50 p-3 text-left transition-colors hover:bg-amber-50 dark:border-amber-900/60 dark:bg-amber-950/20 dark:hover:bg-amber-950/40">
                          <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-amber-500/10 text-amber-700 dark:text-amber-300"><Icon className="size-4" /></span>
                          <span className="min-w-0 flex-1"><span className="block text-xs font-medium">{label}</span><span className="mt-0.5 block text-[11px] text-muted-foreground">Ouvrir le module concerné</span></span>
                          <span className="text-lg font-bold tabular-nums">{count}</span>
                        </button>
                      ))}
                    </div>
                  ) : <p className="rounded-lg bg-emerald-500/5 px-3 py-3 text-xs text-emerald-700 dark:text-emerald-300">Rien à signaler pour le moment.</p>}
                </section>
              );
            })()}

            {/* Revenue chart */}
            <div className="rounded-xl border border-border/80 bg-card p-4 shadow-sm shadow-black/[0.02] sm:p-5">
              <div className="mb-2 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <p className="text-sm font-semibold">Évolution du chiffre d’affaires</p>
                  <p className="mt-1 text-xs text-muted-foreground">Ventes et nombre de commandes par jour</p>
                </div>
                <div className="flex w-fit rounded-lg border bg-muted/40 p-1" aria-label="Période du graphique">
                  {([7, 30] as const).map((days) => <Button key={days} size="sm" variant={overviewPeriod === days ? "secondary" : "ghost"} className="h-7 px-3 text-xs" onClick={() => setOverviewPeriod(days)}>{days} jours</Button>)}
                </div>
              </div>
              {kpisPoll.data ? <RevenueBars data={kpisPoll.data.revenueSeries} /> : <Skeleton className="h-40" />}
            </div>

            {/* Stats row */}
            <div className="grid gap-3 md:grid-cols-3">
              {/* Paiements */}
              <div className="rounded-xl border border-border/80 bg-card p-4 shadow-sm shadow-black/[0.02]">
                <p className="mb-3 flex items-center gap-1.5 text-xs font-semibold">
                  <CreditCard className="size-3.5 text-muted-foreground" /> Paiements aujourd'hui
                </p>
                {kpisPoll.data?.paymentMethodBreakdown ? (
                  <div className="space-y-2.5">
                    {[
                      { label: "Espèces",      vol: kpisPoll.data.paymentMethodBreakdown.cashVolume,  cnt: kpisPoll.data.paymentMethodBreakdown.cash },
                      { label: "Mobile Money", vol: kpisPoll.data.paymentMethodBreakdown.momoVolume,  cnt: kpisPoll.data.paymentMethodBreakdown.momo },
                    ].map((p) => (
                      <div key={p.label} className="flex items-center justify-between">
                        <span className="text-xs text-muted-foreground">{p.label}</span>
                        <div className="text-right">
                          <p className="text-xs font-semibold">{formatFcfa(p.vol)}</p>
                          <p className="text-[10px] text-muted-foreground">{p.cnt} cmd</p>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : <Skeleton className="h-14" />}
              </div>

              {/* Canaux */}
              <div className="rounded-xl border border-border/80 bg-card p-4 shadow-sm shadow-black/[0.02]">
                <p className="mb-3 flex items-center gap-1.5 text-xs font-semibold">
                  <ShoppingBag className="size-3.5 text-muted-foreground" /> Canaux
                </p>
                {kpisPoll.data?.orderTypeBreakdown ? (
                  <div className="space-y-2">
                    {[
                      { label: "Sur place",  val: kpisPoll.data.orderTypeBreakdown.dine_in },
                      { label: "Livraison",  val: kpisPoll.data.orderTypeBreakdown.delivery },
                      { label: "À emporter", val: kpisPoll.data.orderTypeBreakdown.takeout },
                    ].map((c) => (
                      <div key={c.label} className="flex items-center justify-between text-xs">
                        <span className="text-muted-foreground">{c.label}</span>
                        <span className="font-semibold">{c.val}</span>
                      </div>
                    ))}
                  </div>
                ) : <Skeleton className="h-14" />}
              </div>

              {/* Top plats */}
              <div className="rounded-xl border border-border/80 bg-card p-4 shadow-sm shadow-black/[0.02]">
                <p className="mb-3 flex items-center gap-1.5 text-xs font-semibold">
                  <Star className="size-3.5 text-muted-foreground" /> Plats populaires · {overviewPeriod} jours
                </p>
                {kpisPoll.data?.topItems ? (
                  kpisPoll.data.topItems.length > 0 ? (
                    <div className="space-y-2">
                      {kpisPoll.data.topItems.map((item, i) => (
                        <div key={item.name} className="flex items-center justify-between text-xs">
                          <span className="truncate text-muted-foreground">{i + 1}. {item.name}</span>
                          <span className="shrink-0 font-semibold">{item.quantity_sold}×</span>
                        </div>
                      ))}
                    </div>
                  ) : <p className="text-xs text-muted-foreground">Aucune vente.</p>
                ) : <Skeleton className="h-14" />}
              </div>
            </div>

            {/* Recent orders + Team */}
            <div className="grid gap-4 lg:grid-cols-2">
              <div className="rounded-xl border border-border/80 bg-card p-4 shadow-sm shadow-black/[0.02]">
                <p className="mb-3 text-sm font-semibold">Dernières commandes</p>
                <div className="space-y-2">
                  {orders.slice(0, 5).map((o) => (
                    <div key={o.id} className="flex items-center justify-between rounded-md border border-border/60 px-3 py-2">
                      <div>
                        <p className="text-xs font-semibold">{o.orderNumber}</p>
                        <p className="text-[10px] text-muted-foreground">{ORDER_TYPE_LABELS[o.orderType]} · {formatDateTime(o.createdAt)}</p>
                      </div>
                      <div className="text-right">
                        <p className="text-xs font-bold">{formatFcfa(o.totalFcfa)}</p>
                        <StatusBadge status={o.status} />
                      </div>
                    </div>
                  ))}
                  {orders.length === 0 && <EmptyState title="Aucune commande" hint="Les commandes apparaissent ici en temps réel." />}
                </div>
              </div>

              <div className="rounded-xl border border-border/80 bg-card p-4 shadow-sm shadow-black/[0.02]">
                <div className="mb-3 flex items-center justify-between">
                  <p className="text-sm font-semibold">Équipe</p>
                  <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => setNewStaffOpen(true)}>
                    <Plus className="size-3" /> Ajouter
                  </Button>
                </div>
                <div className="space-y-2">
                  {members.slice(0, 4).map((m) => (
                    <div key={m.id} className="flex items-center gap-2.5 rounded-md border border-border/60 px-3 py-2">
                      <div className="flex size-7 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-bold text-muted-foreground">
                        {m.avatarUrl ? <img src={m.avatarUrl} alt={m.fullName} className="size-7 rounded-full object-cover" /> : m.fullName?.split(" ").map(n => n[0]).join("").toUpperCase().slice(0, 2)}
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-xs font-semibold">{m.fullName}</p>
                        <p className="text-[10px] text-muted-foreground">{m.isOwner ? "Propriétaire" : (ROLE_LABELS[m.role] ?? m.role)}</p>
                      </div>
                      <Button size="sm" variant="ghost" className="h-6 px-2 text-[10px]" onClick={() => setEditingStaff(m)}>
                        <Pencil className="size-3" />
                      </Button>
                    </div>
                  ))}
                  {members.length === 0 && <EmptyState title="Aucun membre" hint="Ajoutez serveurs, caissiers et cuisiniers." />}
                </div>
              </div>
            </div>
          </TabsContent>

          {planInfo?.hasInventory && selectedId && <TabsContent value="stock" className="mt-5"><InventoryManagement restaurantId={selectedId} menuItems={menuItems.map((item)=>({id:item.id,name:item.name}))} enabled={tab==="stock"}/></TabsContent>}

          {planInfo?.hasAiSuggestions && <TabsContent value="suggestions" className="mt-5 space-y-4"><Card><CardHeader><CardTitle>Conseils de pilotage</CardTitle><CardDescription>Observations calculées à partir des commandes des 30 derniers jours et des seuils de stock.</CardDescription></CardHeader><CardContent className="space-y-3">{(suggestionsPoll.data?.suggestions??[]).map((suggestion,index)=><div key={`${suggestion.type}-${index}`} className="rounded-lg border p-4"><Badge variant="outline">{suggestion.type === "popular"?"Ventes":suggestion.type === "stock"?"Stock":"Activité"}</Badge><p className="mt-2 text-sm">{suggestion.text}</p></div>)}{!suggestionsPoll.data?.suggestions.length&&<p className="py-8 text-sm text-muted-foreground">Pas encore assez de données pour une recommandation.</p>}</CardContent></Card></TabsContent>}

          {planInfo?.hasCustomPermissions && isOwner && <TabsContent value="permissions" className="mt-5"><Card><CardHeader><CardTitle>Permissions de l’équipe</CardTitle><CardDescription>Tu peux accorder ou retirer chaque accès indépendamment du rôle. Les choix sont appliqués côté serveur.</CardDescription></CardHeader><CardContent className="space-y-4">{(permissionsPoll.data??[]).map((member)=><div key={member.user_id} className="rounded-lg border p-4"><p className="mb-1 font-medium">{member.full_name}</p><p className="mb-3 text-xs text-muted-foreground">Rôle : {ROLE_LABELS[member.role]??member.role}</p><div className="grid gap-2 sm:grid-cols-2">{[["orders.create","Créer des commandes"],["menu.manage","Gérer le menu"],["tables.manage","Gérer les tables"],["staff.manage","Gérer l’équipe"],["cashier.collect_payment","Encaisser"],["kitchen.update_order","Faire avancer les commandes"],["kitchen.manage","Gérer les postes cuisine"],["inventory.manage","Gérer le stock"]].map(([permission,label])=>{const roleDefault=member.role==="manager"||(member.role==="cashier"&&permission==="cashier.collect_payment")||(member.role==="kitchen"&&permission==="kitchen.update_order")||(member.role==="waiter"&&permission==="orders.create");return <label key={permission} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={member.permissions?.[permission]??roleDefault} onChange={(e)=>void savePermissions({restaurantId:selectedId!,userId:member.user_id,permissions:{[permission]:e.target.checked}}).then(()=>permissionsPoll.refresh()).catch((error:unknown)=>toast.error(error instanceof Error?error.message:"Mise à jour impossible."))}/>{label}</label>;})}</div></div>)}{!permissionsPoll.data?.length&&<p className="text-sm text-muted-foreground">Ajoute d’abord des membres à l’équipe.</p>}</CardContent></Card></TabsContent>}

          {/* ── Orders ───────────────────────────────────────────────── */}
          <TabsContent value="orders" className="mt-5 space-y-2">
            {orders.map((order) => (
              <div key={order.id} className="flex flex-col gap-3 rounded-lg border border-border bg-card px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <p className="text-sm font-bold">{order.orderNumber}</p>
                    <StatusBadge status={order.status} />
                    <Badge variant={order.paymentStatus === "paid" ? "secondary" : "outline"} className="text-[10px]">
                      {order.paymentStatus === "paid" ? "Payé" : "À encaisser"}
                    </Badge>
                  </div>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {ORDER_TYPE_LABELS[order.orderType]} · {PAYMENT_METHOD_LABELS[order.paymentMethod]} · {formatDateTime(order.createdAt)}
                    {order.customerName ? ` · ${order.customerName}` : ""}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-bold">{formatFcfa(order.totalFcfa)}</span>
                  {order.status === "pending"    && <Button size="sm" className="h-7 text-xs" onClick={() => run(() => setOrderStatus({ orderId: order.id, status: "confirmed" }),   "Confirmée.")}>Confirmer</Button>}
                  {order.status === "confirmed"  && <Button size="sm" className="h-7 text-xs" onClick={() => run(() => setOrderStatus({ orderId: order.id, status: "in_kitchen" }), "En cuisine.")}>En cuisine</Button>}
                  {order.status === "in_kitchen" && <Button size="sm" className="h-7 text-xs" onClick={() => run(() => setOrderStatus({ orderId: order.id, status: "ready" }),      "Prête !")}>Prête</Button>}
                  {order.status === "ready"      && <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => run(() => setOrderStatus({ orderId: order.id, status: "served" }), "Servie.")}>Servie</Button>}
                  {order.paymentStatus === "pending" && <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => run(() => markPaid({ orderId: order.id }), "Encaissé.")}>Encaisser</Button>}
                </div>
              </div>
            ))}
            {orders.length === 0 && <EmptyState title="Aucune commande" hint="Les commandes apparaîtront ici dès la première vente." />}
          </TabsContent>

          {/* ── Menu ─────────────────────────────────────────────────── */}
          <TabsContent value="menu" className="mt-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap gap-1.5">
                {categories.map((c) => (
                  <span key={c.id} className="rounded-md border border-border bg-muted/40 px-2 py-0.5 text-xs">{c.name}</span>
                ))}
                <Button size="sm" variant="ghost" className="h-6 px-2 text-xs text-muted-foreground" onClick={() => setNewCategoryOpen(true)}>
                  <Plus className="size-3" /> Catégorie
                </Button>
              </div>
              <Button size="sm" onClick={() => setNewItemOpen(true)}>
                <Plus className="size-3.5" /> Ajouter un plat
              </Button>
            </div>
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {menuItems.map((item) => (
                <Card key={item.id} className="overflow-hidden border-border/70 transition-shadow hover:shadow-md">
                  <div className="flex items-start gap-3 p-3.5">
                    <div className="flex size-16 shrink-0 items-center justify-center overflow-hidden rounded-xl border bg-muted">
                      {item.imageUrl ? <img src={item.imageUrl} alt={item.name} className="size-full object-cover" /> : <UtensilsCrossed className="size-5 text-muted-foreground/50" />}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0"><h3 className="truncate text-sm font-semibold">{item.name}</h3><p className="mt-0.5 truncate text-xs text-muted-foreground">{categories.find((category) => category.id === item.categoryId)?.name ?? "Sans catégorie"}</p></div>
                        <Badge variant={item.isAvailable ? "secondary" : "outline"} className={item.isAvailable ? "bg-emerald-500/10 text-emerald-700" : "text-muted-foreground"}>{item.isAvailable ? "Disponible" : "Épuisé"}</Badge>
                      </div>
                      <p className="mt-3 text-base font-bold text-primary">{formatFcfa(item.priceFcfa)}</p>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t bg-muted/20 px-3 py-2">
                    <Button size="sm" variant="ghost" className="h-8 px-2.5 text-xs" onClick={() => setEditingItem(item)}><Pencil className="mr-1.5 size-3.5" />Modifier</Button>
                    <div className="flex items-center gap-1"><Button size="sm" variant="outline" className="h-8 px-2.5 text-xs" onClick={() => run(() => updateItem({ itemId: item.id, isAvailable: !item.isAvailable }), item.isAvailable ? "Épuisé." : "Remis en vente.")}>{item.isAvailable ? "Épuiser" : "Remettre"}</Button><Button size="sm" variant="ghost" className="h-8 px-2.5 text-xs text-destructive hover:text-destructive" onClick={() => run(() => deleteItem({ itemId: item.id }), "Retiré.")}>Retirer</Button></div>
                  </div>
                </Card>
              ))}
            </div>
            {menuItems.length === 0 && <div className="rounded-xl border border-dashed py-10"><EmptyState title="Menu vide" hint="Ajoutez vos premiers plats." /></div>}
          </TabsContent>

          {/* ── Tables ───────────────────────────────────────────────── */}
          <TabsContent value="tables" className="mt-5 space-y-4">
            <div className="flex items-center justify-between">
              <p className="text-xs text-muted-foreground">
                {tableUsagePoll.data ? `${tableUsagePoll.data.count} table${tableUsagePoll.data.count !== 1 ? "s" : ""}` : "—"}
              </p>
              <Button size="sm" disabled={planInfo?.readOnly || (tableUsagePoll.data ? !tableUsagePoll.data.canAdd : false)} onClick={() => setNewTableOpen(true)}>
                <Plus className="size-3.5" /> Ajouter
              </Button>
            </div>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {tables.map((t) => (
                <div key={t.id} className="rounded-lg border border-border bg-card p-4">
                  <div className="flex items-center justify-between">
                    <div className="flex size-8 items-center justify-center rounded-md bg-muted text-muted-foreground">
                      <QrCode className="size-4" />
                    </div>
                    <Badge variant={t.status === "occupied" ? "default" : "secondary"} className="text-[10px]">
                      {TABLE_STATUS_LABELS[t.status]}
                    </Badge>
                  </div>
                  <p className="mt-3 text-sm font-semibold">Table {t.tableNumber}</p>
                  <p className="text-xs text-muted-foreground">{t.capacity} places</p>
                  <div className="mt-3 flex gap-1.5">
                    <Button size="sm" variant="outline" className="h-7 flex-1 text-xs" onClick={() => openQr(t)}>
                      <QrCode className="size-3" /> QR
                    </Button>
                    <Button size="sm" variant="ghost" className="h-7 px-2 text-xs text-destructive" onClick={() => run(() => removeTable({ tableId: t.id }), "Table retirée.")}>
                      Retirer
                    </Button>
                  </div>
                </div>
              ))}
            </div>
            {tables.length === 0 && <EmptyState title="Aucune table" hint="Chaque table génère un QR Code unique." />}
          </TabsContent>

          {/* ── Staff ────────────────────────────────────────────────── */}
          <TabsContent value="staff" className="mt-5 space-y-3">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-sm font-semibold">Équipe du restaurant</p>
                <p className="text-xs text-muted-foreground">
                  {billableStaffCount} utilisateur{billableStaffCount !== 1 ? "s" : ""} comptabilisé{billableStaffCount !== 1 ? "s" : ""}, propriétaire exclu
                  {planInfo && planInfo.maxUsersPerRestaurant >= 0 ? ` · limite ${planInfo.maxUsersPerRestaurant}` : ""}
                </p>
              </div>
              <Button size="sm" disabled={planInfo?.readOnly || Boolean(planInfo && planInfo.maxUsersPerRestaurant >= 0 && billableStaffCount >= planInfo.maxUsersPerRestaurant)} onClick={() => setNewStaffOpen(true)}><Plus className="size-3.5" /> Ajouter</Button>
            </div>
            <div className="grid gap-3 sm:grid-cols-2 2xl:grid-cols-3">
            {members.map((m) => (
              <div key={m.id} className="flex min-w-0 items-start gap-3 rounded-xl border border-border/70 bg-card p-4 shadow-sm transition-shadow hover:shadow-md">
                <div className="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-bold text-muted-foreground">
                  {m.avatarUrl ? <img src={m.avatarUrl} alt={m.fullName} className="size-9 rounded-full object-cover" /> : m.fullName?.split(" ").map(n => n[0]).join("").toUpperCase().slice(0, 2)}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <p className="text-sm font-semibold">{m.fullName}</p>
                    <Badge variant={m.isOwner ? "default" : "secondary"} className="text-[10px]">
                      {m.isOwner ? "Propriétaire" : (ROLE_LABELS[m.role] ?? m.role)}
                    </Badge>
                  </div>
                  <div className="mt-0.5 flex flex-wrap gap-x-3 text-xs text-muted-foreground">
                    {m.email && <span className="flex items-center gap-1"><Mail className="size-3" />{m.email}</span>}
                    {m.phone && <span className="flex items-center gap-1"><Phone className="size-3" />{m.phone}</span>}
                  </div>
                </div>
                <div className="flex items-center gap-1">
                  <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => setEditingStaff(m)}><Pencil className="size-3" /></Button>
                  {!m.isOwner && (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button size="sm" variant="ghost" className="h-7 px-2 text-xs text-muted-foreground"><Settings className="size-3" /></Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuLabel className="text-xs">Changer le rôle</DropdownMenuLabel>
                        {STAFF_ROLES.map((r) => (
                          <DropdownMenuItem key={r.value} className="text-xs" onClick={() => void handleStaffRole(m, r.value)}>
                            {m.role === r.value && <Check className="mr-2 size-3 text-primary" />}
                            {r.label}
                          </DropdownMenuItem>
                        ))}
                        <DropdownMenuSeparator />
                        <DropdownMenuItem className="text-xs text-destructive" onClick={() => void handleStaffRemove(m)}>Retirer</DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  )}
                </div>
              </div>
            ))}
            </div>
            {members.length === 0 && <EmptyState title="Aucun membre" hint="Ajoutez serveurs, caissiers et cuisiniers." />}
          </TabsContent>

          {/* ── Workspace tabs ───────────────────────────────────────── */}
          {(["caisse", "cuisine", "serveur", "livraison"] as const)
            .filter((ws) => ws !== "livraison" || planInfo?.hasDelivery)
            .map((ws) => (
            <TabsContent key={ws} value={ws} className="mt-5">
              {activeId ? (
                ws === "caisse"    ? <PosView        restaurantId={activeId} context={staffContext || fakeContext} embedded /> :
                ws === "cuisine"   ? <KitchenView    restaurantId={activeId} context={staffContext || fakeContext} embedded advanced={Boolean(planInfo?.hasAdvancedKds)} /> :
                ws === "serveur"   ? <WaiterView     restaurantId={activeId} context={staffContext || fakeContext} embedded /> :
                (() => {
                  const drivers: DriverLocation[] = driverLocationsPoll.data ?? [];
                  const ar = restaurants.find(r => r.id === activeId);
                  const center: [number, number] = ar?.latitude && ar?.longitude ? [ar.latitude, ar.longitude] : [3.848, 11.502];
                  return (
                    <div className="space-y-4">
                      <div className="rounded-lg border border-border bg-card p-4">
                        <p className="mb-3 text-sm font-semibold">Livreurs en temps réel · <span className="text-muted-foreground font-normal">{drivers.length} actif{drivers.length !== 1 ? "s" : ""}</span></p>
                        <DriverMap drivers={drivers} center={center} height={380} />
                        {drivers.length === 0 && <p className="mt-3 text-center text-xs text-muted-foreground">Aucun livreur actif.</p>}
                      </div>
                      <DeliveriesView restaurantId={activeId} context={staffContext || fakeContext} embedded trackLocation={false} />
                    </div>
                  );
                })()
              ) : <EmptyState title="Aucun restaurant sélectionné" hint="Sélectionnez un restaurant pour accéder à cet espace." />}
            </TabsContent>
          ))}

          {/* ── Subscription ─────────────────────────────────────────── */}
          <TabsContent value="abonnement" className="mt-5 space-y-5">
            <div className="rounded-lg border border-border bg-muted/30 px-4 py-3">
              <p className="text-xs text-muted-foreground">
                <span className="font-semibold text-foreground">Essai BUSINESS :</span> tous les nouveaux comptes démarrent avec 14 jours d'accès BUSINESS.
                Après l'essai, le compte passe en lecture seule jusqu'à l'activation d'un abonnement payé par l'administration.
              </p>
            </div>
            <div className="grid gap-4 lg:grid-cols-3">
              {PLANS.map((plan) => {
                const isCurrent = !planInfo?.readOnly && planInfo?.planCode === plan.code;
                return (
                  <div key={plan.code} className={["rounded-lg border p-5", isCurrent ? "border-primary/40 ring-1 ring-primary/20 bg-card" : "border-border bg-card"].join(" ")}>
                    <p className="text-xs font-semibold uppercase tracking-widest text-muted-foreground">{plan.name}</p>
                    <p className="mt-2 text-2xl font-bold">
                      {plan.startingPrice && !(isCurrent && planInfo?.priceFcfa !== plan.priceFcfa) ? "À partir de " : ""}
                      {(isCurrent ? planInfo?.priceFcfa ?? plan.priceFcfa : plan.priceFcfa).toLocaleString("fr-FR")}
                      <span className="text-xs font-normal text-muted-foreground"> FCFA/mois</span>
                    </p>
                    <ul className="mt-4 space-y-1.5">
                      {plan.features.map((f) => (
                        <li key={f} className="flex items-center gap-2 text-xs text-muted-foreground">
                          <Check className="size-3 shrink-0 text-primary" /> {f}
                        </li>
                      ))}
                    </ul>
                    <Button className="mt-5 w-full" size="sm" variant={isCurrent ? "secondary" : plan.highlight ? "default" : "outline"} disabled>
                      {isCurrent ? (planInfo?.inTrial ? `Essai en cours · ${planInfo.trialDaysLeft} j` : "Plan actif") : "Activation après validation du paiement"}
                    </Button>
                  </div>
                );
              })}
            </div>
          </TabsContent>

          {/* ── Audit ────────────────────────────────────────────────── */}
          <TabsContent value="audit" className="mt-5 space-y-2">
            {auditLogs.map((log) => (
              <div key={log.id} className="flex items-start justify-between gap-4 rounded-xl border border-border/70 bg-card px-4 py-3 shadow-sm">
                <div>
                  <p className="text-xs font-semibold">{log.action}</p>
                  <p className="text-[10px] text-muted-foreground">{log.metadata ?? ""}</p>
                </div>
                <span className="shrink-0 text-[10px] text-muted-foreground">{formatDateTime(log.createdAt)}</span>
              </div>
            ))}
            {auditLogs.length === 0 && <EmptyState title="Journal vide" hint="Chaque action sensible est tracée ici." />}
          </TabsContent>
          {isOwner && <TabsContent value="support" className="mt-5 space-y-4">
            <Card><CardHeader><CardTitle>Contacter le support</CardTitle><CardDescription>Décris ton problème. L’équipe pourra suivre ta demande depuis l’administration.</CardDescription></CardHeader><CardContent className="space-y-3">
              <Input value={supportSubject} onChange={(event)=>setSupportSubject(event.target.value)} maxLength={160} placeholder="Sujet de la demande" aria-label="Sujet de la demande" />
              <Textarea value={supportMessage} onChange={(event)=>setSupportMessage(event.target.value)} maxLength={5000} placeholder="Explique le problème rencontré…" aria-label="Message de support" />
              <Button disabled={!supportSubject.trim() || !supportMessage.trim()} onClick={()=>void createSupportTicket({subject:supportSubject,message:supportMessage}).then(()=>{setSupportSubject("");setSupportMessage("");supportPoll.refresh();toast.success("Demande envoyée au support.");}).catch((error:unknown)=>toast.error(error instanceof Error?error.message:"Envoi impossible."))}>Envoyer la demande</Button>
            </CardContent></Card>
            <Card><CardHeader><CardTitle>Mes demandes</CardTitle></CardHeader><CardContent className="space-y-3">{(supportPoll.data??[]).map(ticket=><div key={ticket.id} className="rounded-lg border p-4"><div className="flex justify-between gap-3"><p className="font-medium">{ticket.subject}</p><Badge variant="outline">{ticket.status === "open" ? "À traiter" : ticket.status === "in_progress" ? "En cours" : "Résolu"}</Badge></div><p className="mt-2 whitespace-pre-wrap text-sm">{ticket.message}</p><p className="mt-2 text-xs text-muted-foreground">{formatDateTime(Date.parse(ticket.created_at))}</p></div>)}{!supportPoll.data?.length&&<p className="text-sm text-muted-foreground">Aucune demande envoyée.</p>}</CardContent></Card>
          </TabsContent>}
        </Tabs>
      </div>
      </div>

      <nav
        className="fixed inset-x-0 bottom-0 z-40 border-t bg-background/95 px-2 pt-2 backdrop-blur lg:hidden"
        style={{ paddingBottom: "max(env(safe-area-inset-bottom), 0.5rem)" }}
        aria-label="Navigation principale"
      >
        <div className="mx-auto grid max-w-lg grid-cols-5 gap-1">
          {mobilePrimaryItems.map(({ value, label, icon: Icon }) => (
            <button
              key={value}
              type="button"
              onClick={() => setTab(value)}
              aria-current={tab === value ? "page" : undefined}
              className={[
                "flex min-w-0 flex-col items-center justify-center gap-1 rounded-lg px-1 py-1.5 text-[10px] font-medium transition-colors",
                tab === value ? "bg-primary/10 text-primary" : "text-muted-foreground hover:bg-muted",
              ].join(" ")}
            >
              <Icon className="size-4" />
              <span className="max-w-full truncate">{label}</span>
            </button>
          ))}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label="Plus de sections"
                aria-current={mobileMoreItems.some((item) => item.value === tab) ? "page" : undefined}
                className={[
                  "flex min-w-0 flex-col items-center justify-center gap-1 rounded-lg px-1 py-1.5 text-[10px] font-medium transition-colors",
                  mobileMoreItems.some((item) => item.value === tab)
                    ? "bg-primary/10 text-primary"
                    : "text-muted-foreground hover:bg-muted",
                ].join(" ")}
              >
                <Ellipsis className="size-4" />
                <span>Plus</span>
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" side="top" className="mb-2 w-56">
              {mobileMoreItems.map(({ value, label, icon: Icon }) => (
                <DropdownMenuItem key={value} onClick={() => setTab(value)}>
                  <Icon className="mr-2 size-4" />
                  <span className="flex-1">{label}</span>
                  {tab === value && <Check className="size-3.5 text-primary" />}
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => navigate(`/settings?restaurantId=${activeId}`)}>
                <Settings className="mr-2 size-4" /> Paramètres
              </DropdownMenuItem>
              {isOwner && (
                <DropdownMenuItem onClick={() => navigate("/reports")}>
                  <BarChart3 className="mr-2 size-4" /> Rapports
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </nav>

      {/* ── Dialogs ───────────────────────────────────────────────────── */}
      <CreateRestaurantDialog open={newRestaurantOpen} onOpenChange={setNewRestaurantOpen}
        onCreate={async (data) => {
          if (!isOwner) { toast.error("Seul le propriétaire peut créer un restaurant."); return; }
          try {
            await createRestaurant(data);
            toast.success("Restaurant créé !");
            setNewRestaurantOpen(false);
            setTab("overview");
            refreshAll();
          } catch (err) {
            throw err instanceof Error ? err : new Error("Échec de la création du restaurant.");
          }
        }}
      />
      <CreateItemDialog open={newItemOpen} onOpenChange={setNewItemOpen} categories={categories}
        onCreate={async (data) => {
          try { await createItem({ restaurantId: activeId!, name: data.name, description: data.description, priceFcfa: data.priceFcfa, categoryId: data.categoryId || undefined, preparationTimeMin: data.preparationTimeMin, imageUrl: data.imageUrl }); toast.success("Plat ajouté !"); setNewItemOpen(false); refreshAll(); }
          catch (err) { toast.error(err instanceof Error ? err.message : "Échec."); }
        }}
      />
      <EditItemDialog open={!!editingItem} onOpenChange={(o) => { if (!o) setEditingItem(null); }} item={editingItem} categories={categories}
        onSave={async (data) => {
          try { await updateItem({ itemId: data.id, name: data.name, description: data.description, priceFcfa: data.priceFcfa, categoryId: data.categoryId || null, imageUrl: data.imageUrl }); toast.success("Plat mis à jour !"); setEditingItem(null); refreshAll(); }
          catch (err) { toast.error(err instanceof Error ? err.message : "Échec."); }
        }}
      />
      <CreateTableDialog open={newTableOpen} onOpenChange={setNewTableOpen}
        onCreate={async (data) => {
          try { await createTable({ ...data, restaurantId: activeId! }); toast.success("Table créée !"); setNewTableOpen(false); refreshAll(); }
          catch (err) { toast.error(err instanceof Error ? err.message : "Échec."); }
        }}
      />
      <CreateCategoryDialog open={newCategoryOpen} onOpenChange={setNewCategoryOpen}
        onCreate={async (name) => {
          try { await createCategoryAction({ restaurantId: activeId!, name }); toast.success("Catégorie créée !"); setNewCategoryOpen(false); refreshAll(); }
          catch (err) { toast.error(err instanceof Error ? err.message : "Échec."); }
        }}
      />
      <StaffDialog open={newStaffOpen} onOpenChange={setNewStaffOpen}
        onCreate={async (data: StaffDraft) => {
          try {
            const res = await createStaff({ restaurantId: activeId!, fullName: data.fullName, email: data.email, phone: data.phone ?? null, password: data.password, role: data.role as StaffRoleValue, avatarUrl: data.avatarUrl ?? null });
            toast.success(res.accountCreated ? `${data.fullName} ajouté — compte créé.` : `${data.fullName} assigné.`);
            setNewStaffOpen(false); membersPoll.refresh(); auditPoll.refresh();
            return null;
          } catch (err) { const msg = err instanceof Error ? err.message : "Échec."; toast.error(msg); return msg; }
        }}
      />
      <EditStaffDialog open={!!editingStaff} onOpenChange={(o) => { if (!o) setEditingStaff(null); }} member={editingStaff}
        onSave={async (data: EditStaffDraft) => {
          try { await updateStaff({ restaurantId: activeId!, staffId: data.staffId, fullName: data.fullName, email: data.email, phone: data.phone ?? null, role: data.role, avatarUrl: data.avatarUrl ?? null, password: data.password }); toast.success(`${data.fullName} mis à jour.`); setEditingStaff(null); membersPoll.refresh(); auditPoll.refresh(); return null; }
          catch (err) { const msg = err instanceof Error ? err.message : "Échec."; toast.error(msg); return msg; }
        }}
      />
      <CreateOrderDialog open={newOrderOpen} onOpenChange={setNewOrderOpen} tables={tables.map((t) => ({ id: t.id, tableNumber: t.tableNumber }))} menuItems={menuItems}
        onCreate={async (data) => {
          const basePayload = { restaurantId: activeId!, orderType: "dine_in" as const, tableId: data.tableId, paymentMethod: data.paymentMethod, notes: data.notes, items: data.items };
          const signature = JSON.stringify(basePayload);
          if (orderAttempt.current?.signature !== signature) orderAttempt.current = { signature, requestId: createRequestId() };
          const requestId = orderAttempt.current.requestId;
          const payload = { ...basePayload, requestId };
          try { const res = await createOrderAction(payload); orderAttempt.current = null; toast.success(`Commande ${res.orderNumber} enregistrée (${formatFcfa(res.totalFcfa)}).`); setNewOrderOpen(false); refreshAll(); }
          catch (err) {
            if (isTemporaryConnectionError(err)) {
              try { await enqueueOfflineOrder({ requestId, action: "orders.create", payload, restaurantId: activeId!, queuedAt: Date.now(), paymentAfterSync: false, status: "queued" }); orderAttempt.current = null; toast.info("Commande gardée sur cet appareil. Elle sera synchronisée dès le retour de la connexion."); setNewOrderOpen(false); return; }
              catch { toast.error("La connexion est coupée et le stockage hors ligne est indisponible. Garde la fenêtre ouverte et réessaie."); return; }
            }
            toast.error(err instanceof Error ? err.message : "Échec.");
          }
        }}
      />

      {/* QR Dialog */}
      <Dialog open={!!qrTable} onOpenChange={(o) => !o && setQrTable(null)}>
        <DialogContent className="max-h-[92vh] max-w-sm overflow-y-auto text-center">
          <DialogHeader>
            <DialogTitle>Affiche de table</DialogTitle>
            <DialogDescription>
              Une affiche personnalisée à imprimer et à placer sur votre table.
            </DialogDescription>
          </DialogHeader>
          <div className="mx-auto w-full max-w-[280px] rounded-xl border border-border bg-[#f4f3ee] p-3">
            <div className="flex min-h-[390px] flex-col items-center rounded-lg border border-[#e4e6df] bg-white px-4 py-5 text-[#17211d] shadow-sm">
              <img
                src={activeRestaurant.logoUrl || logo}
                alt=""
                className="size-12 rounded-xl object-cover"
              />
              <h3 className="mt-3 max-w-full truncate text-lg font-bold">
                {activeRestaurant.name}
              </h3>
              {activeRestaurant.description && (
                <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-[#66716b]">
                  {activeRestaurant.description}
                </p>
              )}
              {(activeRestaurant.address || activeRestaurant.city || activeRestaurant.phone) && (
                <p className="mt-2 text-[10px] leading-relaxed text-[#66716b]">
                  {[activeRestaurant.address, activeRestaurant.city, activeRestaurant.phone]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
              )}
              <p className="mb-2 mt-4 text-[10px] font-semibold uppercase tracking-[0.18em] text-[#8a4b31]">
                Table {qrTable?.tableNumber}
              </p>
              {qrDataUrl
                ? <img src={qrDataUrl} alt={`QR code de la table ${qrTable?.tableNumber}`} className="size-44 rounded-lg border border-[#e7e8e4] p-1" />
                : <Skeleton className="size-44 rounded-lg" />}
              <p className="mt-3 text-sm font-bold">Scannez pour découvrir notre menu</p>
              <p className="mt-1 text-[10px] text-[#66716b]">Commandez depuis votre téléphone.</p>
              <p className="mt-auto pt-3 text-[8px] font-medium tracking-[0.12em] text-[#8b948e]">
                MERCI DE VOTRE VISITE
              </p>
            </div>
          </div>
          <DialogFooter className="justify-center gap-2 sm:justify-center">
            <Button
              variant="outline"
              size="sm"
              onClick={() => window.open(qrMenuUrl, "_blank", "noopener,noreferrer")}
            >
              Aperçu du menu
            </Button>
            <Button
              size="sm"
              disabled={!qrDataUrl || !qrTable}
              onClick={() => {
                if (!qrDataUrl || !qrTable) return;
                printTablePoster({
                  restaurant: activeRestaurant,
                  table: qrTable,
                  qrDataUrl,
                  fallbackLogo: logo,
                });
              }}
            >
              <Printer className="size-3.5" />
              Imprimer l’affiche
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Seed Dialog */}
      <Dialog open={confirmSeedOpen} onOpenChange={setConfirmSeedOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Charger la démo ?</DialogTitle>
            <DialogDescription>3 restaurants camerounais avec menus, tables et commandes seront créés.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmSeedOpen(false)}>Annuler</Button>
            <Button onClick={handleSeed} disabled={seedPending}>
              {seedPending && <Loader2 className="mr-2 size-3.5 animate-spin" />} Charger
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </main>
  );
}
