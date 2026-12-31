import { useState } from "react";
import { Link, useNavigate } from "react-router";
import logo from "@/assets/logo.svg";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { apiClient } from "@/lib/api-client";
import {
  ArrowLeft, Bike, CheckCircle2, ChevronRight, Lock, MapPin, Phone, ShieldCheck, User, Wallet,
} from "lucide-react";
import { toast } from "sonner";

/* ====================================================================== */
/* ChopMboa — inscription publique d'un livreur                            */
/* Le compte créé est un compte livreur. Un restaurant doit ensuite       */
/* l'ajouter comme livreur avec cet email pour recevoir des courses.      */
/* ====================================================================== */

const VEHICLES = [
  { value: "moto", label: "Moto" },
  { value: "voiture", label: "Voiture" },
  { value: "tricycle", label: "Tricycle" },
  { value: "velo", label: "Vélo" },
];

export default function DriverSignup() {
  const navigate = useNavigate();
  const [fullName, setFullName] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [city, setCity] = useState("Douala");
  const [districts, setDistricts] = useState("");
  const [vehicleType, setVehicleType] = useState("moto");
  const [vehicleModel, setVehicleModel] = useState("");
  const [vehiclePlate, setVehiclePlate] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    if (fullName.trim().length < 2) return setError("Indique ton nom complet.");
    if (phone.replace(/\D/g, "").length < 9) return setError("Entre un numéro de téléphone valide (9 chiffres minimum).");
    if (!email.includes("@")) return setError("Entre une adresse email valide.");
    if (password.length < 8) return setError("Le mot de passe doit contenir au moins 8 caractères.");
    if (password !== confirmPassword) return setError("Les deux mots de passe ne sont pas identiques.");
    if (!city.trim()) return setError("Indique ta ville.");
    setPending(true);
    try {
      await apiClient.driverSignup({
        fullName: fullName.trim(),
        email: email.trim(),
        phone: phone.trim(),
        password,
        city: city.trim(),
        districts: districts.trim() || undefined,
        vehicleType,
        vehicleModel: vehicleModel.trim() || undefined,
        vehiclePlate: vehiclePlate.trim() || undefined,
      });
      setDone(true);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Impossible de créer le compte livreur.";
      setError(message);
      toast.error(message);
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="min-h-screen bg-background">
      <header className="sticky top-0 z-20 border-b border-border/60 bg-background/95 backdrop-blur">
        <div className="mx-auto flex h-14 w-full max-w-5xl items-center gap-3 px-4">
          <Link to="/" className="flex items-center gap-2">
            <img src={logo} alt="ChopMboa" className="size-8 rounded-lg" />
            <span className="text-sm font-bold">ChopMboa</span>
          </Link>
          <Link
            to="/auth?mode=signin"
            className="ml-auto inline-flex items-center gap-1 text-xs font-semibold text-muted-foreground hover:text-foreground"
          >
            Déjà livreur ? Se connecter <ChevronRight className="size-3.5" />
          </Link>
        </div>
      </header>

      <main className="mx-auto grid w-full max-w-5xl gap-8 px-4 py-8 lg:grid-cols-[1fr_1.15fr] lg:items-start">
        {/* Argumentaire */}
        <section className="overflow-hidden rounded-3xl bg-gradient-to-br from-emerald-600 via-emerald-700 to-teal-800 p-6 text-white shadow-xl sm:p-8">
          <span className="inline-flex items-center gap-2 rounded-full bg-white/15 px-3 py-1 text-[11px] font-bold">
            <Bike className="size-3.5" /> Espace livreur ChopMboa
          </span>
          <h1 className="mt-4 text-2xl font-extrabold leading-tight sm:text-3xl">
            Livre. Gagne.{" "}
            <span className="text-emerald-200">Suis ton argent.</span>
          </h1>
          <p className="mt-3 text-sm leading-relaxed text-white/80">
            Crée ton compte livreur en 2 minutes. Un restaurant de ta ville t’ajoute ensuite avec ton email et tu commences à recevoir des courses.
          </p>
          <ul className="mt-6 space-y-3 text-sm">
            {[
              { icon: <Wallet className="size-4" />, text: "Ta part des frais de livraison, calculée au FCFA près" },
              { icon: <MapPin className="size-4" />, text: "Carte, itinéraire et alertes de course en direct" },
              { icon: <CheckCircle2 className="size-4" />, text: "Code client à 4 chiffres et photo de preuve" },
              { icon: <ShieldCheck className="size-4" />, text: "Carnet panne : une provision à chaque course" },
              { icon: <Bike className="size-4" />, text: "Reçu de service à partager sur WhatsApp" },
            ].map((item) => (
              <li key={item.text} className="flex items-start gap-3 text-white/90">
                <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-white/15">{item.icon}</span>
                <span>{item.text}</span>
              </li>
            ))}
          </ul>
          <div className="mt-7 rounded-2xl bg-white/10 p-4 text-xs leading-relaxed text-white/80">
            <strong className="text-white">Sans pourcentage ?</strong> Tu gardes 100 % des frais de livraison. Ton restaurant peut aussi fixer un pourcentage dans ton profil.
          </div>
        </section>

        {/* Formulaire */}
        <section className="rounded-3xl border bg-card p-5 shadow-sm sm:p-7">
          {done ? (
            <div className="flex flex-col items-center gap-4 py-8 text-center">
              <span className="flex size-16 items-center justify-center rounded-full bg-emerald-500/10 text-emerald-600">
                <CheckCircle2 className="size-9" />
              </span>
              <div>
                <h2 className="text-xl font-bold">Ton compte livreur est prêt</h2>
                <p className="mx-auto mt-2 max-w-sm text-sm text-muted-foreground">
                  Connecte-toi avec <strong className="text-foreground">{email.trim()}</strong>. Ensuite, demande au restaurant de t’ajouter comme livreur avec cet email : tu pourras passer en ligne et recevoir des courses.
                </p>
              </div>
              <div className="flex w-full max-w-xs flex-col gap-2">
                <Button className="h-11" onClick={() => navigate("/auth?mode=signin")}>
                  Se connecter à mon espace livreur
                </Button>
                <Button variant="outline" className="h-11" onClick={() => navigate("/")}>
                  Retour à l’accueil
                </Button>
              </div>
            </div>
          ) : (
            <form onSubmit={submit} className="space-y-6">
              <div>
                <h2 className="text-xl font-bold">Créer mon compte livreur</h2>
                <p className="mt-1 text-xs text-muted-foreground">Tous les champs marqués * sont obligatoires.</p>
              </div>

              <div className="space-y-3">
                <p className="flex items-center gap-2 text-xs font-bold uppercase tracking-wide text-muted-foreground">
                  <User className="size-3.5 text-emerald-600" /> Identité
                </p>
                <div className="space-y-1.5">
                  <Label htmlFor="driver-name" className="text-xs">Nom complet *</Label>
                  <Input id="driver-name" autoComplete="name" value={fullName} onChange={(e) => setFullName(e.target.value)} placeholder="Ex. Jean Kamga" required />
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="driver-phone" className="text-xs">Téléphone *</Label>
                    <div className="relative">
                      <Phone className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                      <Input id="driver-phone" autoComplete="tel" inputMode="tel" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="6 99 00 00 00" className="pl-9" required />
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="driver-email" className="text-xs">Email *</Label>
                    <Input id="driver-email" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="toi@email.com" required />
                  </div>
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="driver-password" className="text-xs">Mot de passe * (8 caractères min.)</Label>
                    <div className="relative">
                      <Lock className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                      <Input id="driver-password" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} className="pl-9" required />
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="driver-password2" className="text-xs">Confirmer le mot de passe *</Label>
                    <Input id="driver-password2" type="password" autoComplete="new-password" value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} required />
                  </div>
                </div>
              </div>

              <div className="space-y-3">
                <p className="flex items-center gap-2 text-xs font-bold uppercase tracking-wide text-muted-foreground">
                  <MapPin className="size-3.5 text-emerald-600" /> Zone de livraison
                </p>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="driver-city" className="text-xs">Ville *</Label>
                    <Input id="driver-city" value={city} onChange={(e) => setCity(e.target.value)} placeholder="Douala, Yaoundé…" required />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="driver-districts" className="text-xs">Quartiers couverts</Label>
                    <Input id="driver-districts" value={districts} onChange={(e) => setDistricts(e.target.value)} placeholder="Akwa, Bonapriso, Deido…" />
                  </div>
                </div>
              </div>

              <div className="space-y-3">
                <p className="flex items-center gap-2 text-xs font-bold uppercase tracking-wide text-muted-foreground">
                  <Bike className="size-3.5 text-emerald-600" /> Véhicule
                </p>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  {VEHICLES.map((vehicle) => (
                    <button
                      key={vehicle.value}
                      type="button"
                      onClick={() => setVehicleType(vehicle.value)}
                      className={`rounded-xl border px-3 py-2.5 text-xs font-semibold transition-colors ${
                        vehicleType === vehicle.value
                          ? "border-emerald-500 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/30 dark:text-emerald-300"
                          : "border-border text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {vehicle.label}
                    </button>
                  ))}
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="driver-model" className="text-xs">Marque / modèle</Label>
                    <Input id="driver-model" value={vehicleModel} onChange={(e) => setVehicleModel(e.target.value)} placeholder="Sanya 125, Boxer…" />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="driver-plate" className="text-xs">Plaque d’immatriculation</Label>
                    <Input id="driver-plate" value={vehiclePlate} onChange={(e) => setVehiclePlate(e.target.value)} placeholder="LT 123 AB" />
                  </div>
                </div>
              </div>

              {error && (
                <p role="alert" className="rounded-xl bg-destructive/10 px-3 py-2.5 text-xs font-semibold text-destructive">
                  {error}
                </p>
              )}

              <Button type="submit" className="h-12 w-full bg-emerald-600 text-sm font-bold text-white hover:bg-emerald-700" disabled={pending}>
                {pending ? "Création du compte…" : "Créer mon compte livreur"}
              </Button>
              <button
                type="button"
                onClick={() => navigate("/")}
                className="flex w-full items-center justify-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
              >
                <ArrowLeft className="size-3.5" /> Retour à l’accueil
              </button>
            </form>
          )}
        </section>
      </main>
    </div>
  );
}
