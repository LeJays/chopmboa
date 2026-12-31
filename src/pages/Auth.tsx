import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { InputOTP, InputOTPGroup, InputOTPSlot } from "@/components/ui/input-otp";
import { Label } from "@/components/ui/label";
import { useAuth } from "@/hooks/use-auth";
import { apiClient } from "@/lib/api-client";
import logo from "@/assets/logo.svg";
import {
  ArrowRight,
  ArrowLeft,
  Eye,
  EyeOff,
  Loader2,
  Lock,
  MailCheck,
} from "lucide-react";
import { Suspense, useCallback, useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router";

interface AuthProps {
  redirectAfterAuth?: string;
}

function resolveRedirectAfterAuth(returnTo: string | null, fallback = "/dashboard") {
  if (returnTo?.startsWith("/") && !returnTo.startsWith("//")) return returnTo;
  return fallback;
}

type AuthMode = "signup" | "signin" | "forgot" | "otp" | "new-password" | "verify";

function passwordErrorMessage(message: string, mode: AuthMode) {
  const m = message.toLowerCase();
  if (m.includes("account already exists"))
    return "Un compte existe déjà avec cet email.";
  if (m.includes("invalid credentials") || m.includes("account not found"))
    return mode === "signin"
      ? "Email ou mot de passe incorrect."
      : "Impossible de créer le compte.";
  if (m.includes("password"))
    return "Mot de passe invalide : 8 caractères minimum.";
  return message;
}

function Auth({ redirectAfterAuth }: AuthProps = {}) {
  const { isLoading: authLoading, isAuthenticated, user, signIn, signOut } = useAuth();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const redirect = resolveRedirectAfterAuth(searchParams.get("returnTo"), redirectAfterAuth);
  const resetToken = searchParams.get("token") ?? "";
  const initialMode = searchParams.get("mode");
  const [mode, setMode] = useState<AuthMode>(
    initialMode === "signup" || initialMode === "forgot" || initialMode === "verify"
      ? initialMode
      : "signin",
  );

  const [email, setEmail]                     = useState("");
  const [fullName, setFullName]               = useState("");
  const [otp, setOtp]                         = useState("");
  const [passwordResetToken, setPasswordResetToken] = useState("");
  const [password, setPassword]               = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword]       = useState(false);
  const [isLoading, setIsLoading]             = useState(false);
  const [error, setError]                     = useState<string | null>(null);
  const [success, setSuccess]                 = useState<string | null>(null);
  const [verificationStatus, setVerificationStatus] = useState<"idle" | "checking" | "verified" | "invalid" | "sent" | "delivery_failed">("idle");
  useEffect(() => {
    const p = searchParams.get("mode");
    if ((p === "new-password" && !passwordResetToken) || (p === "otp" && !email)) {
      setMode("forgot");
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev);
        next.set("mode", "forgot");
        return next;
      }, { replace: true });
      return;
    }
    if (p === "signup" || p === "signin" || p === "forgot" || p === "otp" || p === "new-password" || p === "verify") setMode(p);
  }, [searchParams, setSearchParams]);

  const verificationToken = mode === "verify" ? resetToken : "";

  useEffect(() => {
    if (!verificationToken) return;
    let active = true;
    setVerificationStatus("checking");
    void apiClient.verifyEmail(verificationToken)
      .then(() => { if (active) setVerificationStatus("verified"); })
      .catch(() => { if (active) setVerificationStatus("invalid"); });
    return () => { active = false; };
  }, [verificationToken]);

  const goToRoleHome = useCallback(
    async (explicitReturnTo: string | null) => {
      navigate(explicitReturnTo ?? (user?.isSuperAdmin ? "/admin" : redirect));
    },
    [navigate, redirect, user?.isSuperAdmin],
  );

  const validate = (): string | null => {
    if (mode === "signup" && fullName.trim().length < 2)
      return "Indiquez votre nom complet.";
    if (!email.trim() || !email.includes("@"))
      return "Entrez une adresse email valide.";
    if (mode === "otp" && !/^\d{6}$/.test(otp))
      return "Entrez le code à 6 chiffres reçu par email.";
    if ((mode === "signup" || mode === "signin" || mode === "new-password") && password.length < 8)
      return "Le mot de passe doit contenir au moins 8 caractères.";
    if ((mode === "signup" || mode === "new-password") && password !== confirmPassword)
      return "Les deux mots de passe ne correspondent pas.";
    return null;
  };

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError(null);
    const err = validate();
    if (err) { setError(err); return; }
    setIsLoading(true);
    try {
      if (mode === "forgot") {
        await apiClient.requestPasswordReset(email.trim());
        setOtp("");
        setPasswordResetToken("");
        setPassword("");
        setConfirmPassword("");
        setMode("otp");
        setSearchParams((prev) => {
          const next = new URLSearchParams(prev);
          next.set("mode", "otp");
          return next;
        }, { replace: true });
        setSuccess("Si un compte correspond à cette adresse, un code à 6 chiffres vient d'être envoyé. Vérifiez aussi vos courriers indésirables.");
        return;
      }
      if (mode === "otp") {
        const result = await apiClient.verifyPasswordResetCode(email.trim(), otp);
        setOtp("");
        setPasswordResetToken(result.resetToken);
        setPassword("");
        setConfirmPassword("");
        setSuccess("Code vérifié. Choisissez maintenant votre nouveau mot de passe.");
        setMode("new-password");
        setSearchParams((prev) => {
          const next = new URLSearchParams(prev);
          next.set("mode", "new-password");
          return next;
        }, { replace: true });
        return;
      }
      if (mode === "new-password") {
        await apiClient.resetPassword(email.trim(), passwordResetToken, password);
        setOtp("");
        setPasswordResetToken("");
        setPassword("");
        setConfirmPassword("");
        setError(null);
        setSuccess("Votre mot de passe a été modifié. Vous pouvez maintenant vous connecter.");
        setMode("signin");
        setSearchParams((prev) => {
          const next = new URLSearchParams(prev);
          next.set("mode", "signin");
          next.delete("token");
          return next;
        }, { replace: true });
        return;
      }
      if (mode === "verify") {
        await apiClient.requestEmailVerification(email.trim());
        setVerificationStatus("sent");
        setSuccess("Si cette adresse correspond à un compte en attente, un nouveau lien de confirmation vient d’être envoyé.");
        return;
      }
      if (mode === "signup") {
        const result = await apiClient.signUp(fullName.trim(), email.trim(), password);
        setPassword("");
        setConfirmPassword("");
        setVerificationStatus(result.emailSent ? "sent" : "delivery_failed");
        setSuccess(result.emailSent
          ? "Un lien de confirmation vient d’être envoyé. Consultez votre boîte de réception et vos courriers indésirables."
          : "Votre compte est en attente, mais l’email n’a pas pu être envoyé. Vérifiez la configuration email puis demandez un nouveau lien.");
        setMode("verify");
        setSearchParams((prev) => {
          const next = new URLSearchParams(prev);
          next.set("mode", "verify");
          next.delete("token");
          return next;
        }, { replace: true });
        return;
      }
      await signIn("password", {
        email: email.trim(),
        password,
        flow: "signIn",
      });
      setPassword(""); setConfirmPassword("");
      const { user: signedInUser } = await apiClient.me();
      if (signedInUser?.isSuperAdmin) {
        navigate(searchParams.get("returnTo") ?? "/admin");
      } else {
        await goToRoleHome(searchParams.get("returnTo"));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (mode === "signin" && msg.toLowerCase().includes("confirmez votre adresse email")) {
        setPassword("");
        setError(null);
        setSuccess("Confirmez votre adresse email pour vous connecter. Vous pouvez demander un nouveau lien ici.");
        setVerificationStatus("idle");
        setMode("verify");
        setSearchParams((prev) => {
          const next = new URLSearchParams(prev);
          next.set("mode", "verify");
          next.delete("token");
          return next;
        }, { replace: true });
        return;
      }
      setError(passwordErrorMessage(msg, mode));
    } finally {
      setIsLoading(false);
    }
  };

  const switchMode = (value: "signup" | "signin") => {
    setMode(value); setError(null); setSuccess(null); setPassword(""); setConfirmPassword(""); setVerificationStatus("idle");
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set("mode", value);
      next.delete("token");
      return next;
    }, { replace: true });
  };

  const openRecoveryMode = (value: "forgot") => {
    setMode(value);
    setError(null);
    setSuccess(null);
    setOtp("");
    setPasswordResetToken("");
    setPassword("");
    setConfirmPassword("");
    setVerificationStatus("idle");
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set("mode", value);
      next.delete("token");
      return next;
    }, { replace: true });
  };

  const handleResendCode = async () => {
    setError(null);
    setIsLoading(true);
    try {
      await apiClient.requestPasswordReset(email.trim());
      setOtp("");
      setPasswordResetToken("");
      setSuccess("Un nouveau code à 6 chiffres vient d'être envoyé.");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(passwordErrorMessage(msg, mode));
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="flex min-h-screen bg-background">

      {/* ── Brand panel ──────────────────────────────────────────────── */}
      <aside className="cm-brand-panel relative hidden w-[42%] flex-col justify-between p-10 lg:flex">
        <a href="/" className="flex items-center gap-2.5">
          <img src={logo} alt="ChopMboa" className="size-8 rounded-lg" />
          <span className="text-sm font-bold text-white/90">ChopMboa</span>
        </a>

        <div>
          <h2 className="text-2xl font-bold leading-snug tracking-tight text-white">
            Gérez. Vendez.{" "}
            <span className="cm-gradient-text">Livrez.</span>
          </h2>
          <p className="mt-3 max-w-xs text-sm leading-relaxed text-white/55">
            Caisse, cuisine, QR codes, Mobile Money et livraison dans un seul outil
            conçu pour le Cameroun.
          </p>

          <ul className="mt-8 space-y-3">
            {[
              "Multi-restaurants selon votre plan",
              "Menu QR Code par table, temps réel",
              "MTN MoMo, Orange Money, espèces",
              "Livraison suivie GPS de bout en bout",
            ].map((f) => (
              <li key={f} className="flex items-center gap-2.5 text-sm text-white/70">
                <span className="size-1.5 rounded-full bg-primary/80 shrink-0" />
                {f}
              </li>
            ))}
          </ul>
        </div>

        <div className="rounded-lg border border-white/8 bg-white/5 px-4 py-3">
          <p className="text-xs text-white/50">
            <span className="font-semibold text-white/80">14 jours BUSINESS offerts</span>
            {" "}dès l'inscription — sans carte bancaire.
          </p>
        </div>
      </aside>

      {/* ── Form side ────────────────────────────────────────────────── */}
      <main className="flex flex-1 flex-col">
        {/* Top bar */}
        <div className="flex items-center justify-between px-6 py-4">
          <a href="/" className="flex items-center gap-2 lg:hidden">
            <img src={logo} alt="ChopMboa" className="size-7 rounded-lg" />
            <span className="text-sm font-bold">ChopMboa</span>
          </a>
          <Button asChild variant="ghost" size="sm" className="ml-auto text-muted-foreground">
            <a href="/">← Retour</a>
          </Button>
        </div>

        {/* Centered form */}
        <div className="flex flex-1 items-center justify-center px-6 pb-12">
          <div className="w-full max-w-sm">

            {/* Header */}
            <div className="mb-6">
              <img
                src={logo}
                alt="ChopMboa"
                className="mb-5 size-10 cursor-pointer rounded-xl"
                onClick={() => navigate("/")}
              />
              <h1 className="text-xl font-bold tracking-tight">
                {mode === "signup" ? "Créer un compte"
                  : mode === "forgot" ? "Mot de passe oublié ?"
                  : mode === "otp" ? "Entrez le code reçu"
                  : mode === "new-password" ? "Choisissez un nouveau mot de passe"
                  : mode === "verify" ? "Confirmez votre adresse email"
                  : "Bon retour"}
              </h1>
              <p className="mt-1 text-sm text-muted-foreground">
                {mode === "signup"
                  ? "14 jours BUSINESS inclus automatiquement."
                  : mode === "forgot"
                    ? "Indiquez votre adresse email pour recevoir un code à 6 chiffres."
                    : mode === "otp"
                      ? `Saisissez le code envoyé à ${email}. Il est valable 10 minutes.`
                      : mode === "new-password"
                        ? "Le code est vérifié. Définissez un nouveau mot de passe pour votre compte."
                    : mode === "verify"
                      ? verificationStatus === "checking" ? "Vérification de votre adresse en cours…"
                        : verificationStatus === "verified" ? "Votre adresse est confirmée. Vous pouvez vous connecter."
                        : verificationStatus === "invalid" ? "Le lien est invalide ou a expiré. Vous pouvez en demander un nouveau."
                        : "Consultez votre boîte email pour confirmer votre compte."
                  : "Connectez-vous pour accéder à vos restaurants."}
              </p>
            </div>

            {/* Mode toggle */}
            {(mode === "signup" || mode === "signin") && <div className="mb-6 flex rounded-lg border border-border bg-muted/50 p-0.5 text-sm">
              {(["signup", "signin"] as const).map((v) => (
                <button
                  key={v}
                  type="button"
                  onClick={() => switchMode(v)}
                  className={[
                    "flex-1 rounded-md px-3 py-1.5 font-medium transition-all",
                    mode === v
                      ? "bg-background text-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground",
                  ].join(" ")}
                >
                  {v === "signup" ? "Inscription" : "Connexion"}
                </button>
              ))}
            </div>}

            {/* Espace livreur */}
            {(mode === "signup" || mode === "signin") && (
              <div className="mb-5 flex items-center justify-between gap-2 rounded-lg border border-emerald-200 bg-emerald-50/70 px-3 py-2.5 text-xs dark:border-emerald-900 dark:bg-emerald-950/20">
                <span className="text-muted-foreground">Tu livres avec ta moto ?</span>
                <a href="/livreur/inscription" className="font-bold text-emerald-700 underline underline-offset-2 dark:text-emerald-400">
                  Créer un compte livreur
                </a>
              </div>
            )}

            {/* Session active */}
            {isAuthenticated && user && (
              <div className="mb-5 rounded-lg border border-border bg-muted/40 p-3">
                <p className="text-xs font-medium text-muted-foreground">Session active</p>
                <p className="mt-0.5 truncate text-sm font-semibold">{user.name || user.email}</p>
                <div className="mt-2 flex gap-2">
                  <Button size="sm" className="h-7 text-xs" onClick={() => goToRoleHome(searchParams.get("returnTo"))}>
                    Accéder
                  </Button>
                  <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => signOut()}>
                    Déconnexion
                  </Button>
                </div>
              </div>
            )}

            {/* Form */}
            {mode === "verify" && verificationToken && verificationStatus !== "invalid" ? (
              <div className="space-y-4">
                <p className="rounded-md border border-border bg-muted/40 px-3 py-3 text-sm text-muted-foreground">
                  {verificationStatus === "checking"
                    ? "Nous confirmons votre adresse email…"
                    : "Votre adresse email est confirmée. Votre compte est activé."}
                </p>
                {verificationStatus === "verified" && (
                  <Button type="button" className="w-full" onClick={() => switchMode("signin")}>
                    Aller à la connexion
                  </Button>
                )}
              </div>
            ) : <form onSubmit={handleSubmit} className="space-y-4">
              {mode === "signup" && (
                <div className="space-y-1.5">
                  <Label htmlFor="fullName" className="text-xs">Nom complet</Label>
                  <Input
                    id="fullName"
                    placeholder="Marie Ngo Bassa"
                    autoComplete="name"
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    disabled={isLoading}
                    required
                  />
                </div>
              )}

              {mode !== "otp" && mode !== "new-password" && <div className="space-y-1.5">
                <Label htmlFor="email" className="text-xs">Email</Label>
                <Input
                  id="email"
                  type="email"
                  placeholder="vous@restaurant.cm"
                  autoComplete="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  disabled={isLoading}
                  required
                />
              </div>}

              {mode === "otp" && (
                <div className="space-y-1.5">
                  <Label htmlFor="otp" className="text-xs">Code à 6 chiffres</Label>
                  <InputOTP
                    id="otp"
                    maxLength={6}
                    value={otp}
                    onChange={(value) => setOtp(value.replace(/\D/g, ""))}
                    disabled={isLoading}
                    containerClassName="w-full justify-between"
                  >
                    <InputOTPGroup className="w-full justify-between gap-1">
                      {[0, 1, 2, 3, 4, 5].map((index) => (
                        <InputOTPSlot key={index} index={index} className="h-10 w-10" />
                      ))}
                    </InputOTPGroup>
                  </InputOTP>
                  <button
                    type="button"
                    disabled={isLoading}
                    onClick={handleResendCode}
                    className="text-xs font-medium text-muted-foreground hover:text-foreground disabled:opacity-50"
                  >
                    Renvoyer un code
                  </button>
                  <button
                    type="button"
                    disabled={isLoading}
                    onClick={() => openRecoveryMode("forgot")}
                    className="ml-4 text-xs font-medium text-muted-foreground hover:text-foreground disabled:opacity-50"
                  >
                    Modifier l’adresse email
                  </button>
                </div>
              )}

              {(mode === "signup" || mode === "signin" || mode === "new-password") && <div className="space-y-1.5">
                <Label htmlFor="password" className="text-xs">{mode === "new-password" ? "Nouveau mot de passe" : "Mot de passe"}</Label>
                <div className="relative">
                  <Lock className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    id="password"
                    type={showPassword ? "text" : "password"}
                    placeholder="8 caractères minimum"
                    autoComplete={mode === "signin" ? "current-password" : "new-password"}
                    className="pl-8 pr-9"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    disabled={isLoading}
                    required
                    minLength={8}
                  />
                  <button
                    type="button"
                    tabIndex={-1}
                    onClick={() => setShowPassword((v) => !v)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  >
                    {showPassword ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                  </button>
                </div>
              </div>}

              {(mode === "signup" || mode === "new-password") && (
                <div className="space-y-1.5">
                  <Label htmlFor="confirmPassword" className="text-xs">Confirmer le mot de passe</Label>
                  <Input
                    id="confirmPassword"
                    type={showPassword ? "text" : "password"}
                    placeholder="Ressaisissez votre mot de passe"
                    autoComplete="new-password"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    disabled={isLoading}
                    required
                    minLength={8}
                  />
                </div>
              )}

              {error && (
                <p className="rounded-md bg-destructive/8 px-3 py-2 text-xs text-destructive">
                  {error}
                </p>
              )}
              {success && (
                <div className="flex items-start gap-2 rounded-md border border-border bg-muted/40 px-3 py-2.5 text-xs text-muted-foreground">
                  <MailCheck className="mt-0.5 size-4 shrink-0 text-primary" />
                  <p>{success}</p>
                </div>
              )}

              <Button type="submit" className="w-full" disabled={isLoading}>
                {isLoading ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <>
                    {mode === "signup" ? "Créer mon compte"
                      : mode === "signin" ? "Se connecter"
                      : mode === "forgot" ? "Envoyer le code"
                      : mode === "otp" ? "Vérifier le code"
                      : mode === "new-password" ? "Modifier le mot de passe"
                      : mode === "verify" ? "Renvoyer le lien de confirmation"
                      : "Modifier le mot de passe"}
                    <ArrowRight className="ml-2 size-4" />
                  </>
                )}
              </Button>
            </form>}

            {/* Switch link */}
            {mode === "signin" && (
              <div className="mt-4 space-y-2 text-center text-xs font-medium text-muted-foreground">
                <button type="button" className="block w-full hover:text-foreground" onClick={() => openRecoveryMode("forgot")}>
                  Mot de passe oublié ?
                </button>
              </div>
            )}
            {(mode === "forgot" || mode === "otp" || mode === "new-password" || mode === "verify") ? (
              <p className="mt-5 text-center text-xs text-muted-foreground">
                <button type="button" className="inline-flex items-center gap-1 font-semibold text-foreground hover:underline" onClick={() => switchMode("signin")}>
                  <ArrowLeft className="size-3" /> {mode === "verify" ? "Retour à la connexion" : "Retour à la connexion"}
                </button>
              </p>
            ) : <p className="mt-5 text-center text-xs text-muted-foreground">
              {mode === "signup" ? (
                <>
                  Déjà un compte ?{" "}
                  <button type="button" className="font-semibold text-foreground hover:underline" onClick={() => switchMode("signin")}>
                    Se connecter
                  </button>
                </>
              ) : (
                <>
                  Pas encore de compte ?{" "}
                  <button type="button" className="font-semibold text-foreground hover:underline" onClick={() => switchMode("signup")}>
                    S'inscrire
                  </button>
                </>
              )}
            </p>}
          </div>
        </div>
      </main>
    </div>
  );
}

export default function AuthPage(props: AuthProps) {
  return (
    <Suspense fallback={null}>
      <Auth {...props} />
    </Suspense>
  );
}
