import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RoleShell } from "@/components/RoleShell";
import type { StaffContext } from "@/hooks/use-staff-context";
import { usePollAction } from "@/hooks/use-poll";
import { api, useAction } from "@/lib/neon-actions";
import { compressDeliveryPhoto, compressDocumentPhoto } from "@/lib/delivery-photo";
import { formatFcfa } from "@/lib/chopmboa";
import {
  downloadReceipt, receiptDataUrl, receiptWhatsAppText, shareReceipt, whatsappShareUrl,
  type ServiceReceiptData,
} from "@/lib/service-receipt";
import {
  AlertTriangle, ArrowRight, BadgeCheck, Bike, CalendarDays, Camera, CheckCircle2, ChevronDown,
  Clock, Download, FileText, Fuel, HandCoins, Loader2, MapPin, PackageCheck, Phone, PiggyBank,
  Plus, ReceiptText, Send, Share2, ShieldCheck, Trash2, TrendingUp, User, Utensils, Wallet, Wrench,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

/* ====================================================================== */
/* ChopMboa — session de service, revenus, profil et rapport livreur      */
/* ====================================================================== */

export interface DriverSessionTotals {
  deliveries: number;
  failed: number;
  feesFcfa: number;
  shareFcfa: number;
  provisionFcfa: number;
  restaurantShareFcfa: number;
  expensesFcfa: number;
  netFcfa: number;
  cashCollectedFcfa: number;
  distanceKm: number;
  averageMinutes: number | null;
}

export interface DriverSessionEvent {
  at: string;
  type: string;
  label: string;
  orderNumber: string;
  customerName: string | null;
  amountFcfa: number;
}

export interface DriverCashHandover {
  id: string;
  amountFcfa: number;
  note: string | null;
  createdAt: string;
  confirmedAt: string | null;
  driverId?: string;
  driverName?: string | null;
  confirmedByName?: string | null;
}

export interface DriverSessionData {
  online: boolean;
  session: (DriverSessionTotals & {
    id: string;
    startedAt: string;
    events: DriverSessionEvent[];
    handovers: DriverCashHandover[];
  }) | null;
  history: (DriverSessionTotals & { id: string; startedAt: string; endedAt: string | null; closingNote: string | null })[];
  colleagues: { id: string; fullName: string }[];
  handovers: DriverCashHandover[];
  cashDueTodayFcfa: number;
}

export interface DriverFinanceData {
  from: string;
  to: string;
  payPercent: number | null;
  provisionPerCourseFcfa: number;
  totals: {
    deliveries: number; feesFcfa: number; shareFcfa: number; provisionFcfa: number;
    restaurantShareFcfa: number; expensesFcfa: number; netFcfa: number;
    cashCollectedFcfa: number; distanceKm: number;
  };
  days: { date: string; deliveries: number; feesFcfa: number; shareFcfa: number; provisionFcfa: number; expensesFcfa: number; netFcfa: number; cashCollectedFcfa: number; distanceKm: number }[];
  expenses: { id: string; category: string; amountFcfa: number; note: string | null; receiptPhoto: string | null; spentAt: string; createdAt: string }[];
}

export interface DriverProfileData {
  user: { fullName: string; email: string | null; phone: string | null; avatarUrl: string | null };
  profile: {
    city: string; districts: string | null; vehicleType: string; vehicleModel: string | null; vehiclePlate: string | null;
    idNumber: string | null; idExpiry: string | null; cniPhoto: string | null;
    licenseNumber: string | null; licenseExpiry: string | null; licensePhoto: string | null;
    insuranceExpiry: string | null; technicalControlExpiry: string | null; vignetteExpiry: string | null;
  } | null;
  isApproved: boolean;
  documentsComplete: boolean;
  missingDocuments: string[];
  approvedAt: string | null;
  approvalNote: string | null;
  memberships: { restaurantId: string; restaurantName: string; role: string; payPercent: number | null; provisionPerCourseFcfa: number }[];
  isDriverAccount: boolean;
}

export interface FinanceReportData {
  from: string;
  to: string;
  drivers: {
    userId: string; fullName: string; phone: string | null; payPercent: number | null; provisionPerCourseFcfa: number;
    deliveries: number; feesFcfa: number; shareFcfa: number; provisionFcfa: number; cashCollectedFcfa: number;
    distanceKm: number; restaurantShareFcfa: number; expensesFcfa: number; netFcfa: number;
  }[];
  totals: {
    deliveries: number; feesFcfa: number; shareFcfa: number; provisionFcfa: number;
    restaurantShareFcfa: number; expensesFcfa: number; netFcfa: number; cashCollectedFcfa: number;
  };
  handovers: DriverCashHandover[];
}

export const EXPENSE_LABELS: Record<string, string> = {
  fuel: "Carburant",
  food: "Nutrition",
  maintenance: "Entretien",
  other: "Autre",
};

function doualaToday(): string {
  return new Date(Date.now() + 60 * 60_000).toISOString().slice(0, 10);
}

function shiftDate(dateStr: string, days: number): string {
  const ts = Date.parse(`${dateStr}T00:00:00Z`) + days * 86_400_000;
  return new Date(ts).toISOString().slice(0, 10);
}

function dayLabel(dateStr: string): string {
  const ts = Date.parse(`${dateStr}T12:00:00Z`);
  if (Number.isNaN(ts)) return dateStr;
  return new Date(ts).toLocaleDateString("fr-FR", { day: "2-digit", month: "short" });
}

function hourLabel(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" }).replace(":", "h");
}

function durationLabel(startedAt: string, endedAt?: string | null): string {
  const ms = Math.max(0, (endedAt ? new Date(endedAt).getTime() : Date.now()) - new Date(startedAt).getTime());
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days > 0) return `${days}j ${hours % 24}h`;
  return `${hours}h${String(minutes % 60).padStart(2, "0")}`;
}

function payLabel(payPercent: number | null): string {
  return payPercent == null ? "100 % des frais (sans pourcentage)" : `${payPercent} % des frais`;
}

const expenseIcons: Record<string, React.ReactNode> = {
  fuel: <Fuel className="size-4" />,
  food: <Utensils className="size-4" />,
  maintenance: <Wrench className="size-4" />,
  other: <ReceiptText className="size-4" />,
};

/* ── Hook session ─────────────────────────────────────────────────────── */

export function useDriverSession(restaurantId: string | null) {
  const poll = usePollAction<DriverSessionData>(
    api.delivery.mySession,
    restaurantId ? { restaurantId } : null,
    15_000,
    Boolean(restaurantId),
  );
  return {
    data: poll.data ?? null,
    loading: poll.loading,
    error: poll.error,
    refresh: poll.refresh,
  };
}

/* ── Bandeau de session (dans l'espace livreur) ───────────────────────── */

export function DriverSessionBanner({
  restaurantId,
  sessionData,
  refresh,
  onOpenFinance,
}: {
  restaurantId: string;
  sessionData: DriverSessionData | null;
  refresh: () => void;
  onOpenFinance?: () => void;
}) {
  const endSessionAction = useAction<{ restaurantId: string; closingNote?: string }, { ok: true; sessionId: string | null }>(api.delivery.endSession);
  const handoverAction = useAction<{ restaurantId: string; toDriverUserId: string }, { moved: number }>(api.delivery.handoverOrders);
  const declareAction = useAction<{ restaurantId: string; amountFcfa: number; note?: string }, { ok: true }>(api.delivery.declareHandover);

  const [, setTick] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => setTick((value) => value + 1), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const [expanded, setExpanded] = useState(false);
  const [ending, setEnding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [endDialog, setEndDialog] = useState(false);
  const [handoverTarget, setHandoverTarget] = useState("");
  const [cashDialog, setCashDialog] = useState(false);
  const [cashAmount, setCashAmount] = useState("");
  const [cashNote, setCashNote] = useState("");

  const session = sessionData?.session ?? null;
  const colleagues = sessionData?.colleagues ?? [];

  const finish = async () => {
    setBusy(true);
    try {
      await endSessionAction({ restaurantId });
      setEndDialog(false);
      setEnding(false);
      toast.success("Session terminée. Ton reçu de service est prêt dans Revenus.");
      refresh();
      onOpenFinance?.();
    } catch (err) {
      const message = err instanceof Error ? err.message : "Impossible de terminer la session.";
      if (/course/i.test(message)) {
        setEndDialog(true);
      } else {
        toast.error(message);
      }
    } finally {
      setBusy(false);
    }
  };

  const handoverAndFinish = async () => {
    if (!handoverTarget) return;
    setBusy(true);
    try {
      const result = await handoverAction({ restaurantId, toDriverUserId: handoverTarget });
      toast.success(`${result.moved} course(s) passée(s) à ton collègue.`);
      await endSessionAction({ restaurantId });
      setEndDialog(false);
      setEnding(false);
      setHandoverTarget("");
      toast.success("Session terminée. Reçu disponible dans Revenus.");
      refresh();
      onOpenFinance?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Passage de main impossible.");
    } finally {
      setBusy(false);
    }
  };

  const submitCash = async () => {
    const amount = Math.round(Number(cashAmount));
    if (!Number.isFinite(amount) || amount <= 0) {
      toast.error("Entre un montant valide en FCFA.");
      return;
    }
    setBusy(true);
    try {
      await declareAction({ restaurantId, amountFcfa: amount, note: cashNote.trim() || undefined });
      toast.success("Remise d’espèces déclarée. Le gérant doit la valider.");
      setCashDialog(false);
      setCashAmount("");
      setCashNote("");
      refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Remise impossible.");
    } finally {
      setBusy(false);
    }
  };

  if (!session) {
    return (
      <div className="rounded-2xl border border-dashed bg-card px-4 py-3.5 text-xs text-muted-foreground">
        <span className="flex items-center gap-2 font-semibold text-foreground">
          <Clock className="size-3.5 text-emerald-600" /> Aucune session ouverte
        </span>
        <p className="mt-1 leading-relaxed">
          Passe en ligne pour démarrer ta session de service. Chrono, courses, gains et espèces sont suivis automatiquement. À la fin, tu reçois un reçu de service à partager sur WhatsApp.
        </p>
      </div>
    );
  }

  const confirmedHanded = session.handovers.filter((h) => h.confirmedAt).reduce((sum, h) => sum + h.amountFcfa, 0);
  const cashInHand = Math.max(0, session.cashCollectedFcfa - confirmedHanded);
  const pendingHanded = session.handovers.filter((h) => !h.confirmedAt).reduce((sum, h) => sum + h.amountFcfa, 0);

  return (
    <section className="overflow-hidden rounded-2xl border border-emerald-300/60 bg-card shadow-sm">
      <div className="bg-gradient-to-r from-emerald-600 via-emerald-700 to-teal-700 px-4 py-3.5 text-white">
        <div className="flex items-center gap-2">
          <span className="flex size-8 items-center justify-center rounded-full bg-white/15">
            <Clock className="size-4" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="flex items-center gap-2 text-sm font-bold">
              Session de service
              <span className="inline-flex items-center gap-1 rounded-full bg-white/15 px-2 py-0.5 text-[10px] font-semibold">
                <span className="relative flex size-1.5">
                  <span className="absolute inline-flex size-full animate-ping rounded-full bg-emerald-200 opacity-80" />
                  <span className="relative inline-flex size-1.5 rounded-full bg-emerald-100" />
                </span>
                {sessionData?.online ? "En cours" : "Hors ligne"}
              </span>
            </p>
            <p className="text-[11px] text-white/80">
              Depuis {hourLabel(session.startedAt)} · {durationLabel(session.startedAt)}
            </p>
          </div>
          <button
            type="button"
            onClick={() => setExpanded((value) => !value)}
            className="rounded-full bg-white/15 px-2.5 py-1 text-[10px] font-bold hover:bg-white/25"
            aria-expanded={expanded}
          >
            {expanded ? "Réduire" : "Détail"}
          </button>
        </div>
        <div className="mt-3 grid grid-cols-4 gap-2">
          {[
            { label: "Livrées", value: String(session.deliveries) },
            { label: "Ma part", value: formatFcfa(session.shareFcfa) },
            { label: "Espèces en main", value: formatFcfa(cashInHand) },
            { label: "Moy. / course", value: session.averageMinutes != null ? `${session.averageMinutes} min` : "—" },
          ].map((tile) => (
            <div key={tile.label} className="rounded-xl bg-white/15 px-2 py-1.5">
              <p className="truncate text-[9px] font-medium uppercase tracking-wide text-white/75">{tile.label}</p>
              <p className="mt-0.5 truncate text-xs font-extrabold tabular-nums">{tile.value}</p>
            </div>
          ))}
        </div>
      </div>

      {pendingHanded > 0 && (
        <p className="border-b border-border/60 bg-amber-50 px-4 py-2 text-[11px] font-medium text-amber-800 dark:bg-amber-950/30 dark:text-amber-300">
          Remise en attente de validation : {formatFcfa(pendingHanded)}
        </p>
      )}

      {expanded && (
        <div className="space-y-3 p-4">
          <div className="grid grid-cols-2 gap-2 text-xs">
            <div className="rounded-xl bg-muted/50 p-2.5">
              <p className="text-[10px] text-muted-foreground">Frais de livraison générés</p>
              <p className="mt-0.5 font-bold tabular-nums">{formatFcfa(session.feesFcfa)}</p>
            </div>
            <div className="rounded-xl bg-muted/50 p-2.5">
              <p className="text-[10px] text-muted-foreground">Part du restaurant</p>
              <p className="mt-0.5 font-bold tabular-nums">{formatFcfa(session.restaurantShareFcfa)}</p>
            </div>
            <div className="rounded-xl bg-muted/50 p-2.5">
              <p className="text-[10px] text-muted-foreground">Provision carnet panne</p>
              <p className="mt-0.5 font-bold tabular-nums">{formatFcfa(session.provisionFcfa)}</p>
            </div>
            <div className="rounded-xl bg-muted/50 p-2.5">
              <p className="text-[10px] text-muted-foreground">Dépenses · Bénéfice net</p>
              <p className="mt-0.5 font-bold tabular-nums">
                −{formatFcfa(session.expensesFcfa)} · <span className="text-emerald-700 dark:text-emerald-400">{formatFcfa(session.netFcfa)}</span>
              </p>
            </div>
          </div>

          {session.events.length > 0 && (
            <div>
              <p className="mb-1.5 flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wide text-muted-foreground">
                <FileText className="size-3.5" /> Journal de la session
              </p>
              <div className="max-h-52 space-y-1 overflow-y-auto pr-1">
                {session.events.slice(0, 20).map((event, index) => (
                  <div key={`${event.at}-${event.type}-${index}`} className="flex items-center gap-2 rounded-lg bg-muted/40 px-2.5 py-1.5 text-[11px]">
                    <span className="w-10 shrink-0 font-semibold tabular-nums text-muted-foreground">{hourLabel(event.at)}</span>
                    <span
                      className={`size-1.5 shrink-0 rounded-full ${
                        event.type === "delivered"
                          ? "bg-emerald-500"
                          : event.type === "failed"
                            ? "bg-red-500"
                            : event.type === "picked"
                              ? "bg-violet-500"
                              : "bg-sky-500"
                      }`}
                    />
                    <span className="min-w-0 flex-1 truncate">
                      <span className="font-semibold">{event.label}</span> · {event.orderNumber}
                      {event.customerName ? ` · ${event.customerName}` : ""}
                    </span>
                    {event.type === "delivered" && event.amountFcfa > 0 && (
                      <span className="shrink-0 font-bold text-emerald-700 dark:text-emerald-400">+{formatFcfa(event.amountFcfa)}</span>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-9 flex-1 text-xs"
              onClick={() => {
                setCashAmount(String(cashInHand || ""));
                setCashNote("");
                setCashDialog(true);
              }}
            >
              <HandCoins className="mr-1.5 size-3.5" /> Remettre des espèces
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-9 flex-1 text-xs text-destructive hover:bg-destructive/5"
              disabled={busy || ending}
              onClick={() => {
                setEnding(true);
                void finish();
              }}
            >
              {ending ? <Loader2 className="mr-1.5 size-3.5 animate-spin" /> : null}
              Terminer ma session
            </Button>
          </div>
        </div>
      )}

      {/* Dialogue fin de session avec courses actives */}
      <Dialog open={endDialog} onOpenChange={(open) => { if (!open && !busy) { setEndDialog(false); setEnding(false); } }}>
        <DialogContent className="rounded-2xl sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Courses en cours</DialogTitle>
            <DialogDescription>
              Il te reste des courses actives. Termine-les, ou passe la main à un autre livreur en ligne avant de fermer ta session.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            {colleagues.length > 0 ? (
              <>
                <div className="space-y-1.5">
                  <Label htmlFor="handover-target" className="text-xs">Passer la main à</Label>
                  <select
                    id="handover-target"
                    value={handoverTarget}
                    onChange={(event) => setHandoverTarget(event.target.value)}
                    className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                  >
                    <option value="">Choisir un livreur en ligne</option>
                    {colleagues.map((colleague) => (
                      <option key={colleague.id} value={colleague.id}>{colleague.fullName}</option>
                    ))}
                  </select>
                  <p className="text-[11px] text-muted-foreground">Les courses restantes lui seront confiées avec leurs adresses et instructions.</p>
                </div>
                <div className="flex gap-2">
                  <Button type="button" variant="outline" className="h-11 flex-1" disabled={busy} onClick={() => { setEndDialog(false); setEnding(false); }}>
                    Continuer mes courses
                  </Button>
                  <Button type="button" className="h-11 flex-1" disabled={busy || !handoverTarget} onClick={() => void handoverAndFinish()}>
                    {busy ? <Loader2 className="mr-1.5 size-4 animate-spin" /> : null}
                    Passer la main
                  </Button>
                </div>
              </>
            ) : (
              <>
                <p className="rounded-xl bg-amber-50 px-3 py-2.5 text-xs text-amber-800 dark:bg-amber-950/30 dark:text-amber-300">
                  Aucun autre livreur n’est en ligne avec une course libre. Termine tes courses puis reviens fermer ta session.
                </p>
                <Button type="button" className="h-11 w-full" onClick={() => { setEndDialog(false); setEnding(false); }}>
                  Continuer mes courses
                </Button>
              </>
            )}
          </div>
        </DialogContent>
      </Dialog>

      {/* Dialogue remise d'espèces */}
      <Dialog open={cashDialog} onOpenChange={(open) => { if (!open && !busy) setCashDialog(false); }}>
        <DialogContent className="rounded-2xl sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Remise d’espèces</DialogTitle>
            <DialogDescription>
              Déclare l’argent que tu remets au gérant. Il devra valider la remise dans son espace.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="cash-amount" className="text-xs">Montant remis (FCFA)</Label>
              <Input
                id="cash-amount"
                inputMode="numeric"
                value={cashAmount}
                onChange={(event) => setCashAmount(event.target.value.replace(/\D/g, ""))}
                placeholder="0"
                className="h-11 text-lg font-bold"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="cash-note" className="text-xs">Note (facultatif)</Label>
              <Input id="cash-note" value={cashNote} onChange={(event) => setCashNote(event.target.value)} placeholder="Ex. remise au gérant ce soir" />
            </div>
            <div className="flex gap-2">
              <Button type="button" variant="outline" className="h-11 flex-1" disabled={busy} onClick={() => setCashDialog(false)}>Annuler</Button>
              <Button type="button" className="h-11 flex-1" disabled={busy} onClick={() => void submitCash()}>
                {busy && <Loader2 className="mr-1.5 size-4 animate-spin" />}
                Déclarer
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </section>
  );
}

/* ── Dialogue reçu de service (image PNG) ─────────────────────────────── */

function ReceiptDialog({ receipt, onClose }: { receipt: ServiceReceiptData | null; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const imageUrl = useMemo(() => {
    if (!receipt) return null;
    try { return receiptDataUrl(receipt); } catch { return null; }
  }, [receipt]);

  if (!receipt) return null;
  const text = receiptWhatsAppText(receipt);

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[92dvh] overflow-y-auto rounded-2xl sm:max-w-sm">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <span className="flex size-8 items-center justify-center rounded-full bg-emerald-500/10 text-emerald-600">
              <ReceiptText className="size-4" />
            </span>
            Reçu de service
          </DialogTitle>
          <DialogDescription>
            {receipt.restaurantName} · {receipt.driverName}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          {imageUrl && (
            <img src={imageUrl} alt="Reçu de service ChopMboa" className="w-full rounded-xl border bg-white shadow-sm" />
          )}
          <div className="grid grid-cols-2 gap-2">
            <Button
              type="button"
              variant="outline"
              className="h-10 text-xs"
              onClick={() => void downloadReceipt(receipt).catch(() => toast.error("Téléchargement impossible."))}
            >
              <Download className="mr-1.5 size-3.5" /> Télécharger
            </Button>
            <Button
              type="button"
              variant="outline"
              className="h-10 text-xs"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  const result = await shareReceipt(receipt);
                  if (result === "downloaded") toast.success("Image téléchargée. Tu peux l’envoyer sur WhatsApp.");
                } catch { /* partage annulé */ } finally { setBusy(false); }
              }}
            >
              {busy ? <Loader2 className="mr-1.5 size-3.5 animate-spin" /> : <Share2 className="mr-1.5 size-3.5" />}
              Partager
            </Button>
          </div>
          <a
            href={whatsappShareUrl(text)}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-lg bg-emerald-600 text-sm font-bold text-white hover:bg-emerald-700"
          >
            <Send className="size-4" /> Envoyer sur WhatsApp
          </a>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/* ── Vue Revenus du livreur ───────────────────────────────────────────── */

export function DriverFinanceView({
  restaurantId,
  context,
  sessionData,
  restaurantName: restaurantNameProp,
}: {
  restaurantId: string;
  context: StaffContext;
  sessionData: DriverSessionData | null;
  restaurantName?: string | null;
}) {
  const today = doualaToday();
  const [preset, setPreset] = useState<"today" | "week" | "month">("month");
  const [from, setFrom] = useState(`${today.slice(0, 8)}01`);
  const [to, setTo] = useState(today);
  useEffect(() => {
    if (preset === "today") { setFrom(today); setTo(today); }
    else if (preset === "week") { setFrom(shiftDate(today, -6)); setTo(today); }
    else { setFrom(`${today.slice(0, 8)}01`); setTo(today); }
  }, [preset, today]);

  const financePoll = usePollAction<DriverFinanceData>(api.delivery.myFinance, { restaurantId, from, to }, 20_000);
  const finance = financePoll.data ?? null;
  const addExpenseAction = useAction<{ restaurantId: string; category: string; amountFcfa: number; note?: string; spentAt?: string; receiptPhoto?: string | null }, { ok: true }>(api.delivery.addExpense);
  const deleteExpenseAction = useAction<{ id: string }, { ok: true }>(api.delivery.deleteExpense);

  const [expenseOpen, setExpenseOpen] = useState(false);
  const [category, setCategory] = useState("fuel");
  const [amount, setAmount] = useState("");
  const [spentAt, setSpentAt] = useState(today);
  const [note, setNote] = useState("");
  const [receiptPhoto, setReceiptPhoto] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [receiptData, setReceiptData] = useState<ServiceReceiptData | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const restaurantName = restaurantNameProp ?? context.primaryRestaurantName ?? "Restaurant";
  const totals = finance?.totals;
  const receiptFromSession = (session: NonNullable<DriverSessionData["session"]> | DriverSessionData["history"][number]): ServiceReceiptData => ({
    restaurantName,
    driverName: context.fullName,
    startedAt: session.startedAt,
    endedAt: "endedAt" in session && session.endedAt ? session.endedAt : new Date().toISOString(),
    deliveries: session.deliveries,
    failed: session.failed,
    feesFcfa: session.feesFcfa,
    shareFcfa: session.shareFcfa,
    provisionFcfa: session.provisionFcfa,
    expensesFcfa: session.expensesFcfa,
    netFcfa: session.netFcfa,
    cashCollectedFcfa: session.cashCollectedFcfa,
    distanceKm: session.distanceKm,
    averageMinutes: session.averageMinutes,
    payPercent: finance?.payPercent ?? null,
  });

  const submitExpense = async () => {
    const value = Math.round(Number(amount));
    if (!Number.isFinite(value) || value <= 0) {
      toast.error("Entre un montant valide en FCFA.");
      return;
    }
    setBusy(true);
    try {
      await addExpenseAction({
        restaurantId, category, amountFcfa: value, spentAt,
        note: note.trim() || undefined, receiptPhoto: receiptPhoto || undefined,
      });
      toast.success("Dépense enregistrée.");
      setExpenseOpen(false);
      setAmount(""); setNote(""); setReceiptPhoto(null); setSpentAt(today);
      financePoll.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Enregistrement impossible.");
    } finally {
      setBusy(false);
    }
  };

  const removeExpense = async (id: string) => {
    try {
      await deleteExpenseAction({ id });
      toast.success("Dépense supprimée.");
      financePoll.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Suppression impossible.");
    }
  };

  const bulletinText = () => {
    if (!finance || !totals) return "";
    return [
      "📊 Bulletin de service ChopMboa",
      `${context.fullName} · ${restaurantName}`,
      `Période : ${from} → ${to}`,
      "",
      `✅ Livraisons : ${totals.deliveries}`,
      `💵 Frais générés : ${formatFcfa(totals.feesFcfa)}`,
      `👤 Ma part (${payLabel(finance.payPercent)}) : ${formatFcfa(totals.shareFcfa)}`,
      `🐷 Provision carnet panne : ${formatFcfa(totals.provisionFcfa)}`,
      `⛽ Dépenses : ${formatFcfa(totals.expensesFcfa)}`,
      `💰 Bénéfice net : ${formatFcfa(totals.netFcfa)}`,
      `🛵 Distance : ${totals.distanceKm} km`,
      "",
      "Généré par ChopMboa",
    ].join("\n");
  };

  const maxDay = Math.max(1, ...(finance?.days ?? []).map((day) => Math.max(day.shareFcfa, day.expensesFcfa)));
  const netPerDelivery = totals && totals.deliveries > 0 ? Math.round(totals.netFcfa / totals.deliveries) : 0;
  const cashDue = sessionData?.cashDueTodayFcfa ?? 0;

  return (
    <div className="space-y-4">
      {/* Rémunération */}
      <section className="rounded-2xl border bg-gradient-to-br from-card to-emerald-50/60 p-4 dark:to-emerald-950/20">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className="text-xs font-semibold text-muted-foreground">Ta rémunération</p>
            <p className="mt-0.5 text-lg font-extrabold text-emerald-700 dark:text-emerald-400">
              {payLabel(finance?.payPercent ?? null)}
            </p>
          </div>
          <Badge variant="secondary" className="gap-1">
            <PiggyBank className="size-3" /> Provision panne : {formatFcfa(finance?.provisionPerCourseFcfa ?? 50)} / course
          </Badge>
        </div>
        <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">
          Ta part est calculée sur les frais de livraison de chaque course livrée, puis arrondie au franc supérieur. Les dépenses de ton véhicule sont déduites pour donner ton bénéfice net. La provision carnet panne est mise de côté à chaque course.
        </p>
      </section>

      {/* Période */}
      <div className="flex flex-wrap items-center gap-2">
        {([
          { key: "today", label: "Aujourd’hui" },
          { key: "week", label: "7 jours" },
          { key: "month", label: "Ce mois" },
        ] as const).map((item) => (
          <button
            key={item.key}
            type="button"
            onClick={() => setPreset(item.key)}
            className={`rounded-full border px-3 py-1.5 text-xs font-semibold transition-colors ${
              preset === item.key ? "border-emerald-500 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/30 dark:text-emerald-300" : "border-border text-muted-foreground hover:text-foreground"
            }`}
          >
            {item.label}
          </button>
        ))}
        <span className="ml-auto flex items-center gap-1 text-[11px] text-muted-foreground">
          <CalendarDays className="size-3.5" /> {dayLabel(from)}{from !== to ? ` → ${dayLabel(to)}` : ""}
        </span>
      </div>

      {/* Cartes principaux */}
      <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
        {[
          { label: "Ma part", value: formatFcfa(totals?.shareFcfa ?? 0), cls: "text-emerald-700 dark:text-emerald-400", icon: <Wallet className="size-3.5" /> },
          { label: "Bénéfice net", value: formatFcfa(totals?.netFcfa ?? 0), cls: "text-primary", icon: <TrendingUp className="size-3.5" /> },
          { label: "Dépenses véhicule", value: formatFcfa(totals?.expensesFcfa ?? 0), cls: "text-amber-700 dark:text-amber-400", icon: <Fuel className="size-3.5" /> },
          { label: "Carnet panne", value: formatFcfa(totals?.provisionFcfa ?? 0), cls: "text-sky-700 dark:text-sky-400", icon: <PiggyBank className="size-3.5" /> },
        ].map((card) => (
          <div key={card.label} className="rounded-2xl border bg-card p-3 shadow-sm">
            <p className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
              {card.icon} {card.label}
            </p>
            <p className={`mt-1 text-base font-extrabold tabular-nums ${card.cls}`}>{card.value}</p>
          </div>
        ))}
      </div>

      {/* Détail */}
      {totals && (
        <section className="rounded-2xl border bg-card p-4">
          <p className="mb-2 text-xs font-bold uppercase tracking-wide text-muted-foreground">Détail de la période</p>
          <div className="grid gap-x-6 gap-y-1.5 text-xs sm:grid-cols-2">
            {[
              ["Frais de livraison générés", formatFcfa(totals.feesFcfa)],
              ["Part du restaurant", formatFcfa(totals.restaurantShareFcfa)],
              ["Courses livrées", String(totals.deliveries)],
              ["Bénéfice net par course", totals.deliveries > 0 ? formatFcfa(netPerDelivery) : "—"],
              ["Espèces encaissées", formatFcfa(totals.cashCollectedFcfa)],
              ["Distance", `${totals.distanceKm} km`],
            ].map(([label, value]) => (
              <div key={label} className="flex justify-between gap-3 border-b border-dashed border-border/60 py-1">
                <span className="text-muted-foreground">{label}</span>
                <span className="font-semibold tabular-nums">{value}</span>
              </div>
            ))}
          </div>
          {cashDue > 0 && (
            <p className="mt-3 flex items-center gap-2 rounded-xl bg-amber-50 px-3 py-2 text-[11px] font-medium text-amber-800 dark:bg-amber-950/30 dark:text-amber-300">
              <HandCoins className="size-4 shrink-0" /> Espèces à remettre aujourd’hui : {formatFcfa(cashDue)}
            </p>
          )}
        </section>
      )}

      {/* Jours */}
      <section className="rounded-2xl border bg-card p-4">
        <div className="mb-2 flex items-center justify-between">
          <p className="text-xs font-bold uppercase tracking-wide text-muted-foreground">Jour par jour</p>
          <span className="text-[11px] text-muted-foreground">Part vs dépenses</span>
        </div>
        {(finance?.days ?? []).length === 0 ? (
          <p className="rounded-xl border border-dashed p-4 text-xs text-muted-foreground">Aucune livraison ni dépense sur cette période.</p>
        ) : (
          <div className="space-y-1.5">
            {[...(finance?.days ?? [])].reverse().slice(0, 31).map((day) => (
              <div key={day.date} className="rounded-xl bg-muted/30 p-2.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold">{dayLabel(day.date)}</span>
                  <span className="font-bold tabular-nums text-emerald-700 dark:text-emerald-400">{formatFcfa(day.netFcfa)}</span>
                </div>
                <div className="mt-1.5 flex items-center gap-2">
                  <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
                    <div className="h-full rounded-full bg-emerald-500" style={{ width: `${Math.min(100, Math.round((day.shareFcfa / maxDay) * 100))}%` }} />
                  </div>
                  <span className="w-24 text-right text-[10px] text-muted-foreground">
                    {day.deliveries} course{day.deliveries > 1 ? "s" : ""}{day.expensesFcfa > 0 ? ` · −${formatFcfa(day.expensesFcfa)}` : ""}
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Dépenses */}
      <section className="rounded-2xl border bg-card p-4">
        <div className="mb-2 flex items-center justify-between gap-2">
          <p className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-muted-foreground">
            <Fuel className="size-3.5" /> Mes dépenses véhicule
          </p>
          <Button type="button" size="sm" variant="outline" className="h-8 text-xs" onClick={() => setExpenseOpen(true)}>
            <Plus className="mr-1 size-3.5" /> Ajouter
          </Button>
        </div>
        {(finance?.expenses ?? []).length === 0 ? (
          <p className="rounded-xl border border-dashed p-4 text-xs text-muted-foreground">
            Aucune dépense enregistrée. Note ton carburant, ta nutrition et l’entretien pour connaître ton vrai bénéfice net.
          </p>
        ) : (
          <div className="space-y-1.5">
            {(finance?.expenses ?? []).map((expense) => (
              <div key={expense.id} className="flex items-center gap-2.5 rounded-xl bg-muted/40 px-3 py-2">
                <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-amber-500/10 text-amber-700 dark:text-amber-400">
                  {expenseIcons[expense.category] ?? expenseIcons.other}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs font-semibold">
                    {EXPENSE_LABELS[expense.category] ?? expense.category}
                    {expense.note ? <span className="font-normal text-muted-foreground"> · {expense.note}</span> : null}
                  </p>
                  <p className="text-[10px] text-muted-foreground">{dayLabel(expense.spentAt)}</p>
                </div>
                <span className="shrink-0 text-xs font-bold tabular-nums">−{formatFcfa(expense.amountFcfa)}</span>
                <button
                  type="button"
                  onClick={() => void removeExpense(expense.id)}
                  aria-label="Supprimer la dépense"
                  className="rounded-md p-1.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                >
                  <Trash2 className="size-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Sessions & reçus */}
      <section className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <p className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-muted-foreground">
            <ReceiptText className="size-3.5" /> Mes sessions de service
          </p>
          <div className="flex items-center gap-1.5">
            {sessionData?.session && (
              <Button type="button" size="sm" className="h-8 text-xs" onClick={() => setReceiptData(receiptFromSession(sessionData.session!))}>
                Reçu en cours
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-8 text-xs"
              disabled={!finance}
              onClick={() => {
                const url = whatsappShareUrl(bulletinText());
                window.open(url, "_blank", "noopener,noreferrer");
              }}
            >
              <Send className="mr-1 size-3.5" /> Bulletin WhatsApp
            </Button>
          </div>
        </div>
        {sessionData?.session && (
          <div className="flex items-center gap-3 rounded-2xl border border-emerald-300/60 bg-emerald-50/60 p-3 dark:border-emerald-900 dark:bg-emerald-950/20">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-emerald-600 text-white">
              <Clock className="size-4" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-xs font-bold">Session en cours · depuis {hourLabel(sessionData.session.startedAt)}</p>
              <p className="text-[11px] text-muted-foreground">
                {sessionData.session.deliveries} livraison{sessionData.session.deliveries > 1 ? "s" : ""} · {formatFcfa(sessionData.session.shareFcfa)} · {formatFcfa(sessionData.session.netFcfa)} net
              </p>
            </div>
            <Button type="button" size="sm" variant="outline" className="h-8 text-xs" onClick={() => setReceiptData(receiptFromSession(sessionData.session!))}>
              <ReceiptText className="mr-1 size-3.5" /> Reçu
            </Button>
          </div>
        )}
        {(sessionData?.history ?? []).length === 0 && !sessionData?.session && (
          <p className="rounded-2xl border border-dashed p-4 text-xs text-muted-foreground">
            Aucune session terminée. Termine une session pour générer ton reçu de service et le partager sur WhatsApp.
          </p>
        )}
        {(sessionData?.history ?? []).map((session) => (
          <button
            key={session.id}
            type="button"
            onClick={() => setReceiptData(receiptFromSession(session))}
            className="flex w-full items-center gap-3 rounded-2xl border bg-card p-3 text-left transition-colors hover:bg-muted/40"
          >
            <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-sky-500/10 text-sky-700 dark:text-sky-400">
              <BadgeCheck className="size-4" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-xs font-bold">
                {dayLabel(session.startedAt.slice(0, 10))} · {hourLabel(session.startedAt)} → {session.endedAt ? hourLabel(session.endedAt) : "—"}
              </p>
              <p className="truncate text-[11px] text-muted-foreground">
                {session.deliveries} livrée{session.deliveries > 1 ? "s" : ""} · {formatFcfa(session.shareFcfa)} · {formatFcfa(session.netFcfa)} net
              </p>
            </div>
            <ArrowRight className="size-4 shrink-0 text-muted-foreground" />
          </button>
        ))}
      </section>

      {/* Dialogue ajout dépense */}
      <Dialog open={expenseOpen} onOpenChange={(open) => { if (!open && !busy) setExpenseOpen(false); }}>
        <DialogContent className="max-h-[92dvh] overflow-y-auto rounded-2xl sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Ajouter une dépense</DialogTitle>
            <DialogDescription>Carburant, nutrition, entretien… pour calculer ton bénéfice net réel.</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-2">
              {Object.entries(EXPENSE_LABELS).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setCategory(key)}
                  className={`flex items-center gap-2 rounded-xl border px-3 py-2.5 text-xs font-semibold transition-colors ${
                    category === key ? "border-emerald-500 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/30 dark:text-emerald-300" : "border-border text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {expenseIcons[key]} {label}
                </button>
              ))}
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="expense-amount" className="text-xs">Montant (FCFA)</Label>
                <Input
                  id="expense-amount"
                  inputMode="numeric"
                  value={amount}
                  onChange={(event) => setAmount(event.target.value.replace(/\D/g, ""))}
                  placeholder="2000"
                  className="h-11 text-lg font-bold"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="expense-date" className="text-xs">Date</Label>
                <Input id="expense-date" type="date" value={spentAt} onChange={(event) => setSpentAt(event.target.value)} className="h-11" />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="expense-note" className="text-xs">Note (facultatif)</Label>
              <Input id="expense-note" value={note} onChange={(event) => setNote(event.target.value)} placeholder="Ex. plein d’essence Akwa" />
            </div>
            <div className="space-y-1.5">
              <span className="text-xs font-semibold">Reçu (facultatif)</span>
              {receiptPhoto ? (
                <div className="relative overflow-hidden rounded-xl border">
                  <img src={receiptPhoto} alt="Reçu de dépense" className="max-h-36 w-full object-cover" />
                  <Button type="button" size="sm" variant="secondary" className="absolute right-2 top-2 h-7" onClick={() => setReceiptPhoto(null)}>Retirer</Button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => fileRef.current?.click()}
                  className="flex w-full items-center justify-center gap-2 rounded-xl border border-dashed p-3 text-xs font-medium text-muted-foreground hover:bg-muted/50"
                >
                  <Camera className="size-4" /> Prendre une photo du reçu
                </button>
              )}
              <input
                ref={fileRef}
                type="file"
                accept="image/*"
                capture="environment"
                className="sr-only"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (!file) return;
                  void compressDeliveryPhoto(file)
                    .then((photo) => setReceiptPhoto(photo))
                    .catch(() => toast.error("Photo illisible."))
                    .finally(() => { event.target.value = ""; });
                }}
              />
            </div>
            <div className="flex gap-2">
              <Button type="button" variant="outline" className="h-11 flex-1" disabled={busy} onClick={() => setExpenseOpen(false)}>Annuler</Button>
              <Button type="button" className="h-11 flex-1" disabled={busy} onClick={() => void submitExpense()}>
                {busy && <Loader2 className="mr-1.5 size-4 animate-spin" />}
                Enregistrer
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <ReceiptDialog receipt={receiptData} onClose={() => setReceiptData(null)} />
    </div>
  );
}

/* ── Profil livreur (éditable par le livreur) ─────────────────────────── */

const DOC_FIELDS: { key: "insuranceExpiry" | "technicalControlExpiry" | "vignetteExpiry"; label: string }[] = [
  { key: "insuranceExpiry", label: "Assurance" },
  { key: "technicalControlExpiry", label: "Visite technique" },
  { key: "vignetteExpiry", label: "Vignette" },
];

function expiryState(dateStr: string | null | undefined): { label: string; cls: string } | null {
  if (!dateStr) return null;
  const days = Math.ceil((Date.parse(`${dateStr}T23:59:59Z`) - Date.now()) / 86_400_000);
  if (days < 0) return { label: `Expiré depuis ${Math.abs(days)} j`, cls: "bg-red-500/10 text-red-600 dark:text-red-400" };
  if (days <= 30) return { label: `Expire dans ${days} j`, cls: "bg-amber-500/10 text-amber-700 dark:text-amber-400" };
  return { label: `Valide (${days} j)`, cls: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400" };
}

export function DriverProfileView({
  context,
}: {
  restaurantId?: string | null;
  context: StaffContext;
}) {
  const poll = usePollAction<DriverProfileData>(api.delivery.myProfile, {}, 60_000);
  const saveAction = useAction<Record<string, unknown>, { ok: true; approvalReset?: boolean }>(api.delivery.updateMyProfile);
  const profileData = poll.data ?? null;

  const [fullName, setFullName] = useState(context.fullName);
  const [phone, setPhone] = useState("");
  const [city, setCity] = useState("");
  const [districts, setDistricts] = useState("");
  const [vehicleType, setVehicleType] = useState("moto");
  const [vehicleModel, setVehicleModel] = useState("");
  const [vehiclePlate, setVehiclePlate] = useState("");
  const [idNumber, setIdNumber] = useState("");
  const [idExpiry, setIdExpiry] = useState("");
  const [cniPhoto, setCniPhoto] = useState<string | null>(null);
  const [licenseNumber, setLicenseNumber] = useState("");
  const [licensePhoto, setLicensePhoto] = useState<string | null>(null);
  const [docs, setDocs] = useState<Record<string, string>>({});
  const [photoBusy, setPhotoBusy] = useState<"cni" | "license" | null>(null);
  const [busy, setBusy] = useState(false);
  const initialized = useRef(false);
  const cniFileRef = useRef<HTMLInputElement | null>(null);
  const licenseFileRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!profileData || initialized.current) return;
    initialized.current = true;
    setFullName(profileData.user.fullName || context.fullName);
    setPhone(profileData.user.phone || "");
    setCity(profileData.profile?.city || "");
    setDistricts(profileData.profile?.districts || "");
    setVehicleType(profileData.profile?.vehicleType || "moto");
    setVehicleModel(profileData.profile?.vehicleModel || "");
    setVehiclePlate(profileData.profile?.vehiclePlate || "");
    setIdNumber(profileData.profile?.idNumber || "");
    setIdExpiry(profileData.profile?.idExpiry || "");
    setCniPhoto(profileData.profile?.cniPhoto || null);
    setLicenseNumber(profileData.profile?.licenseNumber || "");
    setLicensePhoto(profileData.profile?.licensePhoto || null);
    setDocs({
      insuranceExpiry: profileData.profile?.insuranceExpiry || "",
      technicalControlExpiry: profileData.profile?.technicalControlExpiry || "",
      vignetteExpiry: profileData.profile?.vignetteExpiry || "",
    });
  }, [profileData, context.fullName]);

  const pickPhoto = (kind: "cni" | "license", file: File) => {
    setPhotoBusy(kind);
    void compressDocumentPhoto(file)
      .then((photo) => {
        if (kind === "cni") setCniPhoto(photo);
        else setLicensePhoto(photo);
        toast.success(kind === "cni" ? "Photo de la CNI ajoutée." : "Photo du permis ajoutée.");
      })
      .catch(() => toast.error("Photo illisible. Réessaie avec une autre image."))
      .finally(() => setPhotoBusy(null));
  };

  const save = async () => {
    if (fullName.trim().length < 2) { toast.error("Indique ton nom complet."); return; }
    setBusy(true);
    try {
      const result = await saveAction({
        fullName: fullName.trim(),
        phone: phone.trim() || null,
        city: city.trim(),
        districts: districts.trim() || null,
        vehicleType,
        vehicleModel: vehicleModel.trim() || null,
        vehiclePlate: vehiclePlate.trim() || null,
        idNumber: idNumber.trim() || null,
        idExpiry: idExpiry || null,
        cniPhoto: cniPhoto,
        licenseNumber: licenseNumber.trim() || null,
        licenseExpiry: docs.licenseExpiry || null,
        licensePhoto: licensePhoto,
        insuranceExpiry: docs.insuranceExpiry || null,
        technicalControlExpiry: docs.technicalControlExpiry || null,
        vignetteExpiry: docs.vignetteExpiry || null,
      });
      toast.success(result.approvalReset
        ? "Profil enregistré. Tes documents ont changé : ton compte attend une nouvelle validation du super-admin."
        : "Profil livreur enregistré.");
      poll.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Enregistrement impossible.");
    } finally {
      setBusy(false);
    }
  };

  if (!poll.hasLoaded) {
    return (
      <div className="space-y-4">
        <section className="rounded-2xl border bg-card p-6 text-center">
          {poll.error ? (
            <>
              <p className="text-sm font-semibold">Impossible de charger ton profil livreur.</p>
              <p className="mt-1 text-xs text-muted-foreground">Vérifie ta connexion puis réessaie.</p>
              <Button type="button" variant="outline" size="sm" className="mt-3" onClick={() => poll.refresh()}>Réessayer</Button>
            </>
          ) : (
            <p className="flex items-center justify-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" /> Chargement de ton profil livreur…
            </p>
          )}
        </section>
      </div>
    );
  }

  const isApproved = profileData?.isApproved === true;
  const missingDocuments = profileData?.missingDocuments ?? [];
  const docsComplete = profileData?.documentsComplete === true;

  return (
    <div className="space-y-4">
      <section className="rounded-2xl border bg-card p-4">
        <div className="flex items-center gap-3">
          <span className="flex size-12 shrink-0 items-center justify-center rounded-full bg-emerald-600/10 text-base font-extrabold text-emerald-700 dark:text-emerald-400">
            {(fullName || context.fullName).split(" ").filter(Boolean).map((w) => w[0]).join("").slice(0, 2).toUpperCase() || "L"}
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-bold">{fullName || context.fullName}</p>
            <p className="truncate text-xs text-muted-foreground">{profileData?.user.email ?? context.email ?? "—"}</p>
          </div>
          <Badge variant="secondary" className="gap-1"><ShieldCheck className="size-3" /> Profil livreur</Badge>
        </div>
        {isApproved ? (
          <div className="mt-3 flex items-start gap-2 rounded-xl border border-emerald-300/60 bg-emerald-50 px-3 py-2.5 text-xs text-emerald-800 dark:border-emerald-700/50 dark:bg-emerald-950/30 dark:text-emerald-300">
            <BadgeCheck className="mt-0.5 size-4 shrink-0" />
            <p>
              <strong>Compte validé par le super-admin.</strong> Tu peux passer en ligne et prendre des courses.
              {profileData?.approvedAt ? ` Validé le ${new Date(profileData.approvedAt).toLocaleDateString("fr-FR")}.` : ""}
            </p>
          </div>
        ) : docsComplete ? (
          <div className="mt-3 flex items-start gap-2 rounded-xl border border-amber-300/60 bg-amber-50 px-3 py-2.5 text-xs text-amber-800 dark:border-amber-700/50 dark:bg-amber-950/30 dark:text-amber-300">
            <Clock className="mt-0.5 size-4 shrink-0" />
            <p>
              <strong>En attente de validation par le super-admin.</strong> Tes documents sont complets. Tu ne peux pas encore passer en ligne ni prendre de courses.
            </p>
          </div>
        ) : (
          <div className="mt-3 flex items-start gap-2 rounded-xl border border-red-300/60 bg-red-50 px-3 py-2.5 text-xs text-red-800 dark:border-red-700/50 dark:bg-red-950/30 dark:text-red-300">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
            <div>
              <p><strong>Compte non autorisé à faire des courses.</strong> Seul le super-admin peut valider ton compte après réception de ta CNI et de ton permis de conduire.</p>
              {missingDocuments.length > 0 && (
                <p className="mt-1">À compléter : {missingDocuments.join(" · ")}.</p>
              )}
            </div>
          </div>
        )}
        <p className="mt-3 rounded-xl bg-muted/40 px-3 py-2 text-[11px] text-muted-foreground">
          Le gérant ou le propriétaire du restaurant peut modifier ton pourcentage de rémunération. Toi, tu vois toujours le détail dans Revenus.
        </p>
      </section>

      {/* Rémunération par restaurant */}
      <section className="rounded-2xl border bg-card p-4">
        <p className="mb-2 flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-muted-foreground">
          <Wallet className="size-3.5" /> Ma rémunération
        </p>
        {(profileData?.memberships ?? []).length === 0 ? (
          <p className="rounded-xl border border-dashed p-3 text-xs text-muted-foreground">
            Aucun restaurant rattaché pour l’instant. Demande à un restaurant de t’ajouter comme livreur avec ton email.
          </p>
        ) : (
          <div className="space-y-2">
            {(profileData?.memberships ?? []).map((membership) => (
              <div key={membership.restaurantId} className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-muted/40 px-3 py-2.5">
                <div className="min-w-0">
                  <p className="truncate text-xs font-bold">{membership.restaurantName}</p>
                  <p className="text-[11px] text-muted-foreground">
                    {membership.role === "delivery" ? payLabel(membership.payPercent) : "Membre de l’équipe"}
                    {membership.role === "delivery" ? ` · provision ${formatFcfa(membership.provisionPerCourseFcfa)} / course` : ""}
                  </p>
                </div>
                {membership.role === "delivery" && (
                  <Badge className="bg-emerald-600/10 text-emerald-700 hover:bg-emerald-600/10 dark:text-emerald-400">
                    {membership.payPercent == null ? "100 %" : `${membership.payPercent} %`}
                  </Badge>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Documents obligatoires : CNI + permis */}
      <section className="rounded-2xl border bg-card p-4">
        <p className="mb-1 flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-muted-foreground">
          <FileText className="size-3.5" /> Documents obligatoires
        </p>
        <p className="mb-3 text-[11px] text-muted-foreground">
          La CNI et le permis de conduire sont obligatoires. Sans ces documents complets et validés par le super-admin, ton compte ne peut pas prendre de courses.
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          {/* CNI */}
          <div className="space-y-3 rounded-xl border p-3">
            <p className="text-xs font-bold">Carte nationale d’identité (CNI)</p>
            <div className="space-y-1.5">
              <Label htmlFor="profile-id" className="text-xs">Numéro de CNI</Label>
              <Input id="profile-id" value={idNumber} onChange={(event) => setIdNumber(event.target.value)} placeholder="Numéro de la carte d’identité" />
            </div>
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="profile-id-expiry" className="text-xs">Date d’expiration</Label>
                {(() => { const state = expiryState(idExpiry || null); return state && <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${state.cls}`}>{state.label}</span>; })()}
              </div>
              <Input id="profile-id-expiry" type="date" value={idExpiry} onChange={(event) => setIdExpiry(event.target.value)} />
            </div>
            <div className="space-y-1.5">
              <span className="text-xs font-semibold">Photo de la CNI</span>
              {cniPhoto ? (
                <div className="relative overflow-hidden rounded-xl border">
                  <img src={cniPhoto} alt="Photo de la CNI" className="max-h-36 w-full object-cover" />
                  <Button type="button" size="sm" variant="secondary" className="absolute right-2 top-2 h-7" onClick={() => setCniPhoto(null)}>Retirer</Button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={photoBusy === "cni"}
                  onClick={() => cniFileRef.current?.click()}
                  className="flex w-full items-center justify-center gap-2 rounded-xl border border-dashed p-3 text-xs font-medium text-muted-foreground hover:bg-muted/50 disabled:opacity-60"
                >
                  {photoBusy === "cni" ? <Loader2 className="size-4 animate-spin" /> : <Camera className="size-4" />} Prendre une photo de la CNI
                </button>
              )}
              <input
                ref={cniFileRef}
                type="file"
                accept="image/*"
                capture="environment"
                className="sr-only"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) pickPhoto("cni", file);
                  event.target.value = "";
                }}
              />
            </div>
          </div>
          {/* Permis */}
          <div className="space-y-3 rounded-xl border p-3">
            <p className="text-xs font-bold">Permis de conduire</p>
            <div className="space-y-1.5">
              <Label htmlFor="profile-license-number" className="text-xs">Numéro du permis</Label>
              <Input id="profile-license-number" value={licenseNumber} onChange={(event) => setLicenseNumber(event.target.value)} placeholder="Numéro du permis de conduire" />
            </div>
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="doc-licenseExpiry" className="text-xs">Date d’expiration</Label>
                {(() => { const state = expiryState(docs.licenseExpiry || null); return state && <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${state.cls}`}>{state.label}</span>; })()}
              </div>
              <Input id="doc-licenseExpiry" type="date" value={docs.licenseExpiry || ""} onChange={(event) => setDocs((current) => ({ ...current, licenseExpiry: event.target.value }))} />
            </div>
            <div className="space-y-1.5">
              <span className="text-xs font-semibold">Photo du permis</span>
              {licensePhoto ? (
                <div className="relative overflow-hidden rounded-xl border">
                  <img src={licensePhoto} alt="Photo du permis de conduire" className="max-h-36 w-full object-cover" />
                  <Button type="button" size="sm" variant="secondary" className="absolute right-2 top-2 h-7" onClick={() => setLicensePhoto(null)}>Retirer</Button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={photoBusy === "license"}
                  onClick={() => licenseFileRef.current?.click()}
                  className="flex w-full items-center justify-center gap-2 rounded-xl border border-dashed p-3 text-xs font-medium text-muted-foreground hover:bg-muted/50 disabled:opacity-60"
                >
                  {photoBusy === "license" ? <Loader2 className="size-4 animate-spin" /> : <Camera className="size-4" />} Prendre une photo du permis
                </button>
              )}
              <input
                ref={licenseFileRef}
                type="file"
                accept="image/*"
                capture="environment"
                className="sr-only"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) pickPhoto("license", file);
                  event.target.value = "";
                }}
              />
            </div>
          </div>
        </div>
      </section>

      {/* Identité & zone */}
      <section className="rounded-2xl border bg-card p-4">
        <p className="mb-3 flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-muted-foreground">
          <User className="size-3.5" /> Identité & zone
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="profile-fullname" className="text-xs">Nom complet</Label>
            <Input id="profile-fullname" value={fullName} onChange={(event) => setFullName(event.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="profile-phone" className="text-xs">Téléphone</Label>
            <Input id="profile-phone" inputMode="tel" value={phone} onChange={(event) => setPhone(event.target.value)} placeholder="6 99 00 00 00" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="profile-city" className="text-xs">Ville</Label>
            <Input id="profile-city" value={city} onChange={(event) => setCity(event.target.value)} placeholder="Douala, Yaoundé…" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="profile-districts" className="text-xs">Quartiers couverts</Label>
            <Input id="profile-districts" value={districts} onChange={(event) => setDistricts(event.target.value)} placeholder="Akwa, Deido, Bonapriso…" />
          </div>
        </div>
      </section>

      {/* Véhicule */}
      <section className="rounded-2xl border bg-card p-4">
        <p className="mb-3 flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-muted-foreground">
          <Bike className="size-3.5" /> Mon véhicule
        </p>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {[
            { value: "moto", label: "Moto" },
            { value: "voiture", label: "Voiture" },
            { value: "tricycle", label: "Tricycle" },
            { value: "velo", label: "Vélo" },
          ].map((vehicle) => (
            <button
              key={vehicle.value}
              type="button"
              onClick={() => setVehicleType(vehicle.value)}
              className={`rounded-xl border px-3 py-2.5 text-xs font-semibold transition-colors ${
                vehicleType === vehicle.value ? "border-emerald-500 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/30 dark:text-emerald-300" : "border-border text-muted-foreground hover:text-foreground"
              }`}
            >
              {vehicle.label}
            </button>
          ))}
        </div>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="profile-model" className="text-xs">Marque / modèle</Label>
            <Input id="profile-model" value={vehicleModel} onChange={(event) => setVehicleModel(event.target.value)} placeholder="Sanya 125…" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="profile-plate" className="text-xs">Plaque d’immatriculation</Label>
            <Input id="profile-plate" value={vehiclePlate} onChange={(event) => setVehiclePlate(event.target.value)} placeholder="LT 123 AB" />
          </div>
        </div>
      </section>

      {/* Autres documents */}
      <section className="rounded-2xl border bg-card p-4">
        <p className="mb-1 flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-muted-foreground">
          <FileText className="size-3.5" /> Autres documents & échéances
        </p>
        <p className="mb-3 text-[11px] text-muted-foreground">
          Une alerte apparaît 30 jours avant l’expiration. Garde tes papiers à jour pour rouler serein.
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          {DOC_FIELDS.map((field) => {
            const state = expiryState(docs[field.key] || null);
            return (
              <div key={field.key} className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor={`doc-${field.key}`} className="text-xs">{field.label}</Label>
                  {state && <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${state.cls}`}>{state.label}</span>}
                </div>
                <Input
                  id={`doc-${field.key}`}
                  type="date"
                  value={docs[field.key] || ""}
                  onChange={(event) => setDocs((current) => ({ ...current, [field.key]: event.target.value }))}
                />
              </div>
            );
          })}
        </div>
      </section>

      <Button type="button" className="h-12 w-full text-sm font-bold" disabled={busy} onClick={() => void save()}>
        {busy ? <Loader2 className="mr-2 size-4 animate-spin" /> : <CheckCircle2 className="mr-2 size-4" />}
        Enregistrer mon profil
      </Button>
    </div>
  );
}

/* ── Écran d'attente d'un livreur inscrit mais pas encore affilié ─────── */

export function DriverUnlinkedScreen({ context }: { context: StaffContext }) {
  return (
    <RoleShell context={context} title="Profil livreur" icon={<Bike className="size-3.5" />}>
      <div className="mx-auto max-w-2xl space-y-4">
        <section className="rounded-2xl border border-emerald-300/60 bg-gradient-to-br from-emerald-600 to-teal-700 p-5 text-white shadow-sm">
          <span className="inline-flex items-center gap-2 rounded-full bg-white/15 px-3 py-1 text-[11px] font-bold">
            <CheckCircle2 className="size-3.5" /> Compte livreur créé
          </span>
          <h1 className="mt-3 text-xl font-extrabold">Bienvenue {context.fullName.split(" ")[0]} 👋</h1>
          <p className="mt-2 text-sm text-white/85">
            Ton compte est prêt. Il reste une étape : un restaurant doit t’ajouter comme livreur avec ton email <strong className="text-white">{context.email}</strong>.
          </p>
          <ol className="mt-4 space-y-2 text-xs text-white/90">
            {[
              "Demande au gérant du restaurant de t’ajouter comme livreur avec cet email.",
              "Une fois ajouté, reconnecte-toi : tu arrives directement sur ton espace livreur.",
              "Passe en ligne pour démarrer ta session et recevoir des courses.",
            ].map((step, index) => (
              <li key={step} className="flex items-start gap-2.5">
                <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-white/20 text-[10px] font-bold">{index + 1}</span>
                <span>{step}</span>
              </li>
            ))}
          </ol>
        </section>
        <DriverProfileView context={context} />
      </div>
    </RoleShell>
  );
}

/* ── Rapport d'équipe (gérant / propriétaire) ─────────────────────────── */

export function TeamFinancePanel({ restaurantId, context }: { restaurantId: string; context: StaffContext }) {
  const today = doualaToday();
  const [preset, setPreset] = useState<"today" | "week" | "month">("month");
  const [from, setFrom] = useState(`${today.slice(0, 8)}01`);
  const [to, setTo] = useState(today);
  useEffect(() => {
    if (preset === "today") { setFrom(today); setTo(today); }
    else if (preset === "week") { setFrom(shiftDate(today, -6)); setTo(today); }
    else { setFrom(`${today.slice(0, 8)}01`); setTo(today); }
  }, [preset, today]);

  const reportPoll = usePollAction<FinanceReportData>(api.delivery.financeReport, { restaurantId, from, to }, 20_000);
  const report = reportPoll.data ?? null;
  const setPayAction = useAction<{ restaurantId: string; driverUserId: string; payPercent: number | null; provisionPerCourseFcfa?: number }, { ok: true }>(api.delivery.setDriverPay);
  const confirmHandoverAction = useAction<{ restaurantId: string; handoverId: string }, { ok: true }>(api.delivery.confirmHandover);

  const [payTarget, setPayTarget] = useState<{ userId: string; fullName: string; payPercent: string; provision: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const savePay = async () => {
    if (!payTarget) return;
    const raw = payTarget.payPercent.trim();
    const payPercent = raw === "" ? null : Number(raw);
    if (payPercent !== null && (!Number.isFinite(payPercent) || payPercent < 0 || payPercent > 100)) {
      toast.error("Le pourcentage doit être entre 0 et 100 (ou vide pour 100 %).");
      return;
    }
    const provision = Math.max(0, Math.round(Number(payTarget.provision) || 0));
    setBusy(true);
    try {
      await setPayAction({ restaurantId, driverUserId: payTarget.userId, payPercent: payPercent === null ? null : Math.round(payPercent), provisionPerCourseFcfa: provision });
      toast.success(`Rémunération mise à jour : ${payPercent === null ? "100 % des frais" : `${Math.round(payPercent)} % des frais`}.`);
      setPayTarget(null);
      reportPoll.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Enregistrement impossible.");
    } finally {
      setBusy(false);
    }
  };

  const confirmHandover = async (handoverId: string) => {
    try {
      await confirmHandoverAction({ restaurantId, handoverId });
      toast.success("Remise d’espèces validée.");
      reportPoll.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Validation impossible.");
    }
  };

  const totals = report?.totals;
  const reportText = () => {
    if (!report || !totals) return "";
    return [
      "📊 Rapport livraisons ChopMboa",
      `${context.primaryRestaurantName ?? "Restaurant"} · ${from} → ${to}`,
      "",
      `✅ Livraisons : ${totals.deliveries}`,
      `💵 Frais générés : ${formatFcfa(totals.feesFcfa)}`,
      `👤 Part livreurs : ${formatFcfa(totals.shareFcfa)}`,
      `🏪 Part restaurant : ${formatFcfa(totals.restaurantShareFcfa)}`,
      `⛽ Dépenses déclarées : ${formatFcfa(totals.expensesFcfa)}`,
      `💰 Bénéfice net livreurs : ${formatFcfa(totals.netFcfa)}`,
      `🐷 Provision carnet panne : ${formatFcfa(totals.provisionFcfa)}`,
      "",
      ...report.drivers.filter((d) => d.deliveries > 0 || d.expensesFcfa > 0).map((d) =>
        `• ${d.fullName} : ${d.deliveries} livrées · part ${formatFcfa(d.shareFcfa)} (${d.payPercent == null ? "100 %" : `${d.payPercent} %`}) · dépenses ${formatFcfa(d.expensesFcfa)} · net ${formatFcfa(d.netFcfa)}`,
      ),
    ].join("\n");
  };

  return (
    <section id="finance-livraisons" className="mt-6 space-y-4 rounded-2xl border bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="flex items-center gap-2 text-sm font-bold">
            <TrendingUp className="size-4 text-primary" /> Équipe livreurs & finances
          </h2>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            Pourcentage par livreur, part de chacun, dépenses, bénéfice net et validation des espèces.
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          {([
            { key: "today", label: "Jour" },
            { key: "week", label: "7 j" },
            { key: "month", label: "Mois" },
          ] as const).map((item) => (
            <button
              key={item.key}
              type="button"
              onClick={() => setPreset(item.key)}
              className={`rounded-full border px-3 py-1 text-[11px] font-semibold ${
                preset === item.key ? "border-emerald-500 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/30 dark:text-emerald-300" : "border-border text-muted-foreground"
              }`}
            >
              {item.label}
            </button>
          ))}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-8 text-xs"
            disabled={!report}
            onClick={() => window.open(whatsappShareUrl(reportText()), "_blank", "noopener,noreferrer")}
          >
            <Send className="mr-1 size-3.5" /> Partager
          </Button>
        </div>
      </div>

      {totals && (
        <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
          {[
            { label: "Frais générés", value: formatFcfa(totals.feesFcfa) },
            { label: "Part livreurs", value: formatFcfa(totals.shareFcfa) },
            { label: "Part restaurant", value: formatFcfa(totals.restaurantShareFcfa) },
            { label: "Bénéfice net livreurs", value: formatFcfa(totals.netFcfa) },
          ].map((card) => (
            <div key={card.label} className="rounded-xl border bg-muted/20 p-3">
              <p className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{card.label}</p>
              <p className="mt-1 text-sm font-extrabold tabular-nums">{card.value}</p>
            </div>
          ))}
        </div>
      )}

      {/* Livreurs */}
      <div className="space-y-2">
        {(report?.drivers ?? []).length === 0 && (
          <p className="rounded-xl border border-dashed p-4 text-xs text-muted-foreground">
            Aucun livreur affecté à ce restaurant. Ajoutez un livreur depuis l’équipe (rôle Livreur) : il peut maintenant être inscrit via la page d’inscription livreur.
          </p>
        )}
        {(report?.drivers ?? []).map((driver) => (
          <div key={driver.userId} className="rounded-2xl border border-border/70 bg-card p-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-bold text-primary">
                {driver.fullName.split(" ").filter(Boolean).map((w) => w[0]).join("").slice(0, 2).toUpperCase() || "L"}
              </span>
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs font-bold">{driver.fullName}</p>
                <p className="truncate text-[11px] text-muted-foreground">
                  {driver.phone ?? "Téléphone non renseigné"} · {payLabel(driver.payPercent)}
                </p>
              </div>
              <Badge variant="secondary" className="text-[10px]">
                {driver.payPercent == null ? "100 %" : `${driver.payPercent} %`}
              </Badge>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 text-xs"
                onClick={() => setPayTarget({
                  userId: driver.userId,
                  fullName: driver.fullName,
                  payPercent: driver.payPercent == null ? "" : String(driver.payPercent),
                  provision: String(driver.provisionPerCourseFcfa ?? 50),
                })}
              >
                <Wallet className="mr-1 size-3.5" /> Rémunération
              </Button>
            </div>
            <div className="mt-2.5 grid grid-cols-2 gap-x-4 gap-y-1 text-[11px] sm:grid-cols-4">
              {[
                ["Livrées", String(driver.deliveries)],
                ["Frais générés", formatFcfa(driver.feesFcfa)],
                ["Sa part", formatFcfa(driver.shareFcfa)],
                ["Part restaurant", formatFcfa(driver.restaurantShareFcfa)],
                ["Dépenses", formatFcfa(driver.expensesFcfa)],
                ["Bénéfice net", formatFcfa(driver.netFcfa)],
                ["Espèces encaissées", formatFcfa(driver.cashCollectedFcfa)],
                ["Provision panne", formatFcfa(driver.provisionFcfa)],
              ].map(([label, value]) => (
                <div key={label} className="flex justify-between gap-2 border-b border-dashed border-border/50 py-0.5">
                  <span className="text-muted-foreground">{label}</span>
                  <span className="font-semibold tabular-nums">{value}</span>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>

      {/* Remises d'espèces */}
      <div>
        <p className="mb-2 flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-muted-foreground">
          <HandCoins className="size-3.5" /> Remises d’espèces des livreurs
        </p>
        {(report?.handovers ?? []).length === 0 ? (
          <p className="rounded-xl border border-dashed p-3 text-xs text-muted-foreground">Aucune remise déclarée.</p>
        ) : (
          <div className="space-y-1.5">
            {(report?.handovers ?? []).map((handover) => (
              <div key={handover.id} className="flex flex-wrap items-center gap-2 rounded-xl bg-muted/40 px-3 py-2 text-xs">
                <div className="min-w-0 flex-1">
                  <p className="truncate font-semibold">
                    {handover.driverName ?? "Livreur"} · {formatFcfa(handover.amountFcfa)}
                  </p>
                  <p className="truncate text-[10px] text-muted-foreground">
                    {new Date(handover.createdAt).toLocaleString("fr-FR", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}
                    {handover.note ? ` · ${handover.note}` : ""}
                  </p>
                </div>
                {handover.confirmedAt ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[10px] font-bold text-emerald-700 dark:text-emerald-400">
                    <CheckCircle2 className="size-3" /> Validée
                  </span>
                ) : (
                  <Button type="button" size="sm" className="h-8 text-xs" onClick={() => void confirmHandover(handover.id)}>
                    Valider la remise
                  </Button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Dialogue rémunération */}
      <Dialog open={payTarget != null} onOpenChange={(open) => { if (!open && !busy) setPayTarget(null); }}>
        <DialogContent className="rounded-2xl sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Rémunération du livreur</DialogTitle>
            <DialogDescription>
              {payTarget?.fullName} — laisse le pourcentage vide pour 100 % des frais de livraison, ou fixe un pourcentage (0 à 100).
            </DialogDescription>
          </DialogHeader>
          {payTarget && (
            <div className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor="pay-percent" className="text-xs">Pourcentage des frais de livraison</Label>
                <div className="relative">
                  <Input
                    id="pay-percent"
                    inputMode="numeric"
                    value={payTarget.payPercent}
                    onChange={(event) => setPayTarget({ ...payTarget, payPercent: event.target.value.replace(/\D/g, "").slice(0, 3) })}
                    placeholder="Vide = 100 %"
                    className="h-11 pr-9 text-lg font-bold"
                  />
                  <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-sm font-bold text-muted-foreground">%</span>
                </div>
                <p className="text-[11px] text-muted-foreground">
                  Exemple : frais 800 FCFA, 70 % → 560 FCFA pour le livreur, 240 FCFA pour le restaurant. Le reste du pourcentage revient au restaurant.
                </p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="pay-provision" className="text-xs">Provision carnet panne par course (FCFA)</Label>
                <Input
                  id="pay-provision"
                  inputMode="numeric"
                  value={payTarget.provision}
                  onChange={(event) => setPayTarget({ ...payTarget, provision: event.target.value.replace(/\D/g, "").slice(0, 5) })}
                  placeholder="50"
                />
                <p className="text-[11px] text-muted-foreground">Mise de côté sur la part du livreur à chaque course livrée.</p>
              </div>
              <div className="flex gap-2">
                <Button type="button" variant="outline" className="h-11 flex-1" disabled={busy} onClick={() => setPayTarget(null)}>Annuler</Button>
                <Button type="button" className="h-11 flex-1" disabled={busy} onClick={() => void savePay()}>
                  {busy && <Loader2 className="mr-1.5 size-4 animate-spin" />}
                  Enregistrer
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </section>
  );
}
