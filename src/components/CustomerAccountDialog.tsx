import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { InputOTP, InputOTPGroup, InputOTPSlot } from "@/components/ui/input-otp";
import { Label } from "@/components/ui/label";
import {
  apiClient,
  type CustomerOrderSummary,
  type CustomerSession,
} from "@/lib/api-client";
import { formatFcfa } from "@/lib/chopmboa";
import { ArrowLeft, Loader2, MailCheck, PackageCheck, User } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";

const ORDER_STATUS_LABELS: Record<string, string> = {
  pending: "Reçue par le restaurant",
  confirmed: "Confirmée",
  in_kitchen: "En préparation",
  ready: "Prête",
  out_for_delivery: "En livraison",
  delivered: "Livrée",
  served: "Retirée",
  cancelled: "Annulée",
};

function looksLikeEmail(value: string) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

function phoneDigits(value: string) {
  return value.replace(/\D/g, "");
}

export interface CustomerAccountDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode: "signup" | "login";
  prefill?: { fullName?: string; phone?: string; orderId?: string };
  onAuthenticated: (customer: CustomerSession) => void;
}

export function CustomerAccountDialog({
  open,
  onOpenChange,
  mode,
  prefill,
  onAuthenticated,
}: CustomerAccountDialogProps) {
  const [step, setStep] = useState<"form" | "otp">("form");
  const [fullName, setFullName] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [remember, setRemember] = useState(true);
  const [loginMethod, setLoginMethod] = useState<"email" | "phone">("email");
  const [loginEmail, setLoginEmail] = useState("");
  const [loginName, setLoginName] = useState("");
  const [loginPhone, setLoginPhone] = useState("");
  const [otp, setOtp] = useState("");
  const [otpEmail, setOtpEmail] = useState("");
  const [otpName, setOtpName] = useState<string | undefined>(undefined);
  const [otpPhone, setOtpPhone] = useState<string | undefined>(undefined);
  const [otpMessage, setOtpMessage] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setStep("form");
    setFullName(prefill?.fullName ?? "");
    setPhone(prefill?.phone ?? "");
    setEmail("");
    setRemember(true);
    setLoginMethod("email");
    setLoginEmail("");
    setLoginName("");
    setLoginPhone("");
    setOtp("");
    setOtpEmail("");
    setOtpName(undefined);
    setOtpPhone(undefined);
    setOtpMessage("");
    setError(null);
    setPending(false);
  }, [open, mode, prefill?.fullName, prefill?.phone, prefill?.orderId]);

  const requestSignup = async () => {
    const result = await apiClient.customerSignupRequest({
      fullName: fullName.trim(),
      phone: phone.trim(),
      email: email.trim(),
      orderId: prefill?.orderId,
      remember,
    });
    setOtpEmail(email.trim().toLowerCase());
    setOtpName(undefined);
    setOtpPhone(undefined);
    setOtpMessage(result.message);
    setOtp("");
  };

  const requestLogin = async () => {
    if (loginMethod === "email") {
      const result = await apiClient.customerLoginRequest({
        email: loginEmail.trim(),
        remember,
      });
      setOtpEmail(loginEmail.trim().toLowerCase());
      setOtpName(undefined);
      setOtpPhone(undefined);
      setOtpMessage(result.message);
    } else {
      const result = await apiClient.customerLoginRequest({
        fullName: loginName.trim(),
        phone: loginPhone.trim(),
        remember,
      });
      setOtpEmail("");
      setOtpName(loginName.trim());
      setOtpPhone(loginPhone.trim());
      setOtpMessage(result.message);
    }
    setOtp("");
  };

  const handleFormSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    if (mode === "signup") {
      if (fullName.trim().length < 2) return setError("Indiquez votre nom complet.");
      if (phoneDigits(phone).length < 8) return setError("Entrez un numéro de téléphone valide.");
      if (!looksLikeEmail(email)) return setError("Entrez une adresse email valide.");
    } else if (loginMethod === "email") {
      if (!looksLikeEmail(loginEmail)) return setError("Entrez une adresse email valide.");
    } else if (loginName.trim().length < 2 || phoneDigits(loginPhone).length < 8) {
      return setError("Indiquez votre nom complet et votre numéro de téléphone.");
    }
    setPending(true);
    try {
      if (mode === "signup") await requestSignup();
      else await requestLogin();
      setStep("otp");
    } catch (err) {
      setError(err instanceof Error ? err.message : "La demande a échoué.");
    } finally {
      setPending(false);
    }
  };

  const handleResend = async () => {
    setError(null);
    setPending(true);
    try {
      if (mode === "signup") await requestSignup();
      else await requestLogin();
      toast.success("Un nouveau code à 6 chiffres vient d’être envoyé.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "La demande a échoué.");
    } finally {
      setPending(false);
    }
  };

  const handleVerify = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    if (!/^\d{6}$/.test(otp)) return setError("Entrez le code à 6 chiffres reçu par email.");
    setPending(true);
    try {
      const result = await apiClient.customerVerify({
        email: otpEmail || undefined,
        fullName: otpEmail ? undefined : otpName,
        phone: otpEmail ? undefined : otpPhone,
        code: otp,
      });
      toast.success(`Bienvenue ${result.customer.name.split(" ")[0] || ""} !`);
      onAuthenticated(result.customer);
      onOpenChange(false);
    } catch (err) {
      setOtp("");
      setError(err instanceof Error ? err.message : "Code incorrect ou expiré.");
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(value) => !pending && onOpenChange(value)}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {step === "otp"
              ? "Entrez le code reçu"
              : mode === "signup"
                ? "Créer mon compte"
                : "Se connecter"}
          </DialogTitle>
          <DialogDescription>
            {step === "otp"
              ? "Sans mot de passe : le code reçu par email suffit."
              : mode === "signup"
                ? "Un code à 6 chiffres sera envoyé à votre email. Aucun mot de passe à retenir."
                : "Pas de mot de passe : un code à 6 chiffres sera envoyé à l’email du compte."}
          </DialogDescription>
        </DialogHeader>

        {step === "form" ? (
          <form onSubmit={handleFormSubmit} className="space-y-4">
            {mode === "signup" ? (
              <>
                {prefill?.orderId && (
                  <p className="rounded-lg border border-primary/20 bg-primary/5 px-3 py-2 text-xs text-muted-foreground">
                    Votre commande sera rattachée à votre compte.
                  </p>
                )}
                <div className="space-y-1.5">
                  <Label htmlFor="customer-fullname" className="text-xs">Nom complet</Label>
                  <Input
                    id="customer-fullname"
                    autoComplete="name"
                    value={fullName}
                    onChange={(event) => setFullName(event.target.value)}
                    placeholder="Nom complet"
                    disabled={pending}
                    required
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="customer-phone" className="text-xs">Téléphone</Label>
                  <Input
                    id="customer-phone"
                    autoComplete="tel"
                    inputMode="tel"
                    value={phone}
                    onChange={(event) => setPhone(event.target.value)}
                    placeholder="+237 6…"
                    disabled={pending}
                    required
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="customer-email" className="text-xs">Email</Label>
                  <Input
                    id="customer-email"
                    type="email"
                    autoComplete="email"
                    value={email}
                    onChange={(event) => setEmail(event.target.value)}
                    placeholder="vous@exemple.com"
                    disabled={pending}
                    required
                  />
                  <p className="text-[11px] text-muted-foreground">
                    Le code de vérification part à cette adresse.
                  </p>
                </div>
              </>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-2 rounded-xl bg-muted/50 p-1">
                  {(["email", "phone"] as const).map((value) => (
                    <button
                      key={value}
                      type="button"
                      onClick={() => setLoginMethod(value)}
                      className={`rounded-lg px-3 py-2 text-sm font-semibold ${loginMethod === value ? "bg-background shadow-sm" : "text-muted-foreground"}`}
                    >
                      {value === "email" ? "Par email" : "Nom + téléphone"}
                    </button>
                  ))}
                </div>
                {loginMethod === "email" ? (
                  <div className="space-y-1.5">
                    <Label htmlFor="customer-login-email" className="text-xs">Email</Label>
                    <Input
                      id="customer-login-email"
                      type="email"
                      autoComplete="email"
                      value={loginEmail}
                      onChange={(event) => setLoginEmail(event.target.value)}
                      placeholder="vous@exemple.com"
                      disabled={pending}
                      required
                    />
                  </div>
                ) : (
                  <>
                    <div className="space-y-1.5">
                      <Label htmlFor="customer-login-name" className="text-xs">Nom complet</Label>
                      <Input
                        id="customer-login-name"
                        autoComplete="name"
                        value={loginName}
                        onChange={(event) => setLoginName(event.target.value)}
                        placeholder="Le nom utilisé à la commande"
                        disabled={pending}
                        required
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="customer-login-phone" className="text-xs">Téléphone</Label>
                      <Input
                        id="customer-login-phone"
                        autoComplete="tel"
                        inputMode="tel"
                        value={loginPhone}
                        onChange={(event) => setLoginPhone(event.target.value)}
                        placeholder="+237 6…"
                        disabled={pending}
                        required
                      />
                    </div>
                  </>
                )}
              </>
            )}

            <label htmlFor="customer-remember" className="flex cursor-pointer items-start gap-2.5 rounded-lg border p-3">
              <Checkbox
                id="customer-remember"
                checked={remember}
                onCheckedChange={(value) => setRemember(value === true)}
                disabled={pending}
              />
              <span className="text-sm">
                <span className="block font-medium">Rester connecté</span>
                <span className="block text-xs text-muted-foreground">
                  Pendant 30 jours sur cet appareil.
                </span>
              </span>
            </label>

            {error && (
              <p className="rounded-md bg-destructive/8 px-3 py-2 text-xs text-destructive">{error}</p>
            )}

            <Button type="submit" className="w-full" disabled={pending}>
              {pending ? <Loader2 className="size-4 animate-spin" /> : (
                <>
                  <MailCheck className="mr-2 size-4" />
                  {mode === "signup" ? "Recevoir le code" : "Recevoir le code de connexion"}
                </>
              )}
            </Button>
          </form>
        ) : (
          <form onSubmit={handleVerify} className="space-y-4">
            <div className="flex items-start gap-2 rounded-md border border-border bg-muted/40 px-3 py-2.5 text-xs text-muted-foreground">
              <MailCheck className="mt-0.5 size-4 shrink-0 text-primary" />
              <p>{otpMessage}</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="customer-otp" className="text-xs">Code à 6 chiffres</Label>
              <InputOTP
                id="customer-otp"
                maxLength={6}
                value={otp}
                onChange={(value) => setOtp(value.replace(/\D/g, ""))}
                disabled={pending}
                containerClassName="w-full justify-between"
              >
                <InputOTPGroup className="w-full justify-between gap-1">
                  {[0, 1, 2, 3, 4, 5].map((index) => (
                    <InputOTPSlot key={index} index={index} className="h-10 w-10" />
                  ))}
                </InputOTPGroup>
              </InputOTP>
              <p className="text-[11px] text-muted-foreground">Le code est valable 10 minutes.</p>
            </div>

            {error && (
              <p className="rounded-md bg-destructive/8 px-3 py-2 text-xs text-destructive">{error}</p>
            )}

            <Button type="submit" className="w-full" disabled={pending}>
              {pending ? <Loader2 className="size-4 animate-spin" /> : "Vérifier le code"}
            </Button>
            <div className="flex items-center justify-between text-xs">
              <button
                type="button"
                disabled={pending}
                onClick={() => { setStep("form"); setError(null); setOtp(""); }}
                className="inline-flex items-center gap-1 font-medium text-muted-foreground hover:text-foreground disabled:opacity-50"
              >
                <ArrowLeft className="size-3" /> Modifier mes informations
              </button>
              <button
                type="button"
                disabled={pending}
                onClick={() => void handleResend()}
                className="font-medium text-muted-foreground hover:text-foreground disabled:opacity-50"
              >
                Renvoyer un code
              </button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function CustomerOrdersDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [orders, setOrders] = useState<CustomerOrderSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let active = true;
    setOrders(null);
    setError(null);
    void apiClient.customerOrders()
      .then((rows) => { if (active) setOrders(rows); })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : "Impossible de charger vos commandes.");
      });
    return () => { active = false; };
  }, [open]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <PackageCheck className="size-5 text-primary" /> Mes commandes
          </DialogTitle>
          <DialogDescription>Vos commandes passées avec votre compte ChopMboa.</DialogDescription>
        </DialogHeader>
        {error ? (
          <p className="rounded-md bg-destructive/8 px-3 py-2 text-xs text-destructive">{error}</p>
        ) : orders === null ? (
          <div className="flex items-center justify-center py-10 text-muted-foreground">
            <Loader2 className="size-5 animate-spin" />
          </div>
        ) : orders.length === 0 ? (
          <div className="rounded-xl border border-dashed py-10 text-center text-sm text-muted-foreground">
            <User className="mx-auto mb-2 size-6 opacity-50" />
            Aucune commande pour le moment.
          </div>
        ) : (
          <div className="space-y-2.5">
            {orders.map((order) => (
              <div key={order.id} className="rounded-xl border bg-card p-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-semibold">{order.restaurant_name}</p>
                    <p className="text-xs text-muted-foreground">
                      {order.order_number} ·{" "}
                      {new Date(order.created_at).toLocaleDateString("fr-FR", {
                        day: "2-digit",
                        month: "short",
                        year: "numeric",
                      })}
                    </p>
                  </div>
                  <span className={`shrink-0 rounded-full px-2.5 py-1 text-[11px] font-semibold ${order.status === "cancelled" ? "bg-destructive/10 text-destructive" : "bg-primary/10 text-primary"}`}>
                    {ORDER_STATUS_LABELS[order.status] ?? "En attente"}
                  </span>
                </div>
                <div className="mt-2 flex items-center justify-between text-sm">
                  <span className="text-muted-foreground">
                    {order.order_type === "delivery" ? "Livraison" : "Retrait"}
                  </span>
                  <strong>{formatFcfa(Number(order.total_fcfa))}</strong>
                </div>
              </div>
            ))}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
