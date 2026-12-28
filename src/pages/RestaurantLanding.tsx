import { motion } from "framer-motion";
import {
  ArrowRight,
  BellRing,
  Bike,
  Check,
  QrCode,
  Smartphone,
  TrendingUp,
  UtensilsCrossed,
  Wallet,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { PLANS, formatFcfa } from "@/lib/chopmboa";
import logo from "@/assets/logo.svg";

const fade = {
  initial: { opacity: 0, y: 16 },
  whileInView: { opacity: 1, y: 0 },
  viewport: { once: true, margin: "-60px" },
  transition: { duration: 0.4 },
};

const MODULES = [
  { icon: UtensilsCrossed, label: "Caisse POS",       desc: "Prise de commande tactile, ticket 80 mm." },
  { icon: BellRing,        label: "Kitchen Display",   desc: "File de préparation temps réel, alertes dépassement." },
  { icon: QrCode,          label: "Menu QR Code",      desc: "Le client scanne, commande et suit depuis son téléphone." },
  { icon: Bike,            label: "Livraison",         desc: "GPS livreur en direct, validation à la remise." },
  { icon: Wallet,          label: "Mobile Money",      desc: "MTN MoMo et Orange Money intégrés nativement." },
  { icon: TrendingUp,      label: "Analytics",         desc: "CA du jour, ticket moyen, top plats — 7 jours." },
];

export default function RestaurantLanding() {
  return (
    <div className="min-h-screen bg-background text-foreground">

      {/* ── Nav ───────────────────────────────────────────────────────── */}
      <header className="sticky top-0 z-40 border-b border-border/50 bg-background/90 backdrop-blur-sm">
        <div className="mx-auto flex h-14 max-w-5xl items-center justify-between px-4">
          <a href="/" className="flex items-center gap-2">
            <img src={logo} alt="ChopMboa" className="size-7 rounded-lg" />
            <span className="text-sm font-bold tracking-tight">ChopMboa</span>
          </a>
          <nav className="hidden items-center gap-5 text-sm text-muted-foreground md:flex">
            <a href="#modules" className="hover:text-foreground transition-colors">Modules</a>
            <a href="#tarifs"  className="hover:text-foreground transition-colors">Tarifs</a>
          </nav>
          <div className="flex items-center gap-2">
            <Button asChild variant="ghost" size="sm">
              <a href="/auth?mode=signin&returnTo=%2Fdashboard">Connexion</a>
            </Button>
            <Button asChild size="sm">
              <a href="/auth?mode=signup&returnTo=%2Fdashboard">
                Essai gratuit <ArrowRight className="ml-1 size-3.5" />
              </a>
            </Button>
          </div>
        </div>
      </header>

      {/* ── Hero ──────────────────────────────────────────────────────── */}
      <section className="cm-grid-bg relative">
        <div className="mx-auto max-w-5xl px-4 pb-24 pt-20 text-center">
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5 }}
          >
            <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1 text-xs font-medium text-muted-foreground">
              <UtensilsCrossed className="size-3 text-primary" />
              Système d'exploitation des restaurants camerounais
            </span>

            <h1 className="mx-auto mt-6 max-w-2xl text-5xl font-bold leading-[1.1] tracking-tight sm:text-6xl">
              Gérez. Vendez.{" "}
              <span className="cm-gradient-text">Livrez.</span>
            </h1>

            <p className="mx-auto mt-5 max-w-xl text-base text-muted-foreground">
              Caisse, cuisine, tables, QR codes et livraison dans un seul outil —
              conçu pour le Cameroun, avec MTN MoMo et Orange Money.
            </p>

            <div className="mt-8 flex flex-col items-center justify-center gap-3 sm:flex-row">
              <Button asChild size="lg" className="h-11 px-6">
                <a href="/auth?returnTo=%2Fdashboard">
                  Démarrer gratuitement <ArrowRight className="ml-2 size-4" />
                </a>
              </Button>
              <Button asChild size="lg" variant="outline" className="h-11 px-6">
                <a href="#tarifs">Voir les tarifs</a>
              </Button>
            </div>
            <p className="mt-3 text-xs text-muted-foreground">
              14 jours BUSINESS offerts · Sans carte bancaire
            </p>
          </motion.div>

          {/* Mini dashboard preview */}
          <motion.div
            initial={{ opacity: 0, y: 24 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5, delay: 0.15 }}
            className="mx-auto mt-14 max-w-3xl"
          >
            <div className="overflow-hidden rounded-xl border border-border bg-card shadow-lg shadow-black/5">
              {/* Fausse barre de titre */}
              <div className="flex items-center justify-between border-b border-border bg-muted/40 px-4 py-2">
                <div className="flex gap-1.5">
                  <span className="size-2.5 rounded-full bg-border" />
                  <span className="size-2.5 rounded-full bg-border" />
                  <span className="size-2.5 rounded-full bg-primary/40" />
                </div>
                <span className="text-[11px] text-muted-foreground">ChopMboa — Tableau de bord</span>
                <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-semibold text-primary">EN DIRECT</span>
              </div>
              <div className="grid divide-x divide-border sm:grid-cols-3">
                {[
                  { label: "CA aujourd'hui",   value: "184 500", unit: "FCFA" },
                  { label: "Commandes actives", value: "3",       unit: "en cours" },
                  { label: "Livreurs en route", value: "2",       unit: "Bonapriso · Akwa" },
                ].map((s) => (
                  <div key={s.label} className="px-5 py-4">
                    <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{s.label}</p>
                    <p className="mt-1.5 text-2xl font-bold text-foreground">{s.value}</p>
                    <p className="mt-0.5 text-xs text-muted-foreground">{s.unit}</p>
                  </div>
                ))}
              </div>
            </div>
          </motion.div>
        </div>
      </section>

      {/* ── Modules ───────────────────────────────────────────────────── */}
      <section id="modules" className="border-t border-border/50">
        <div className="mx-auto max-w-5xl px-4 py-20">
          <motion.div {...fade} className="mb-12 text-center">
            <h2 className="text-3xl font-bold tracking-tight">Six modules, un seul outil</h2>
            <p className="mt-2 text-sm text-muted-foreground">
              Une commande passe — la cuisine est alertée, le stock descend, le dashboard grimpe.
            </p>
          </motion.div>

          <div className="grid gap-px border border-border bg-border sm:grid-cols-2 lg:grid-cols-3 rounded-xl overflow-hidden">
            {MODULES.map((m, i) => (
              <motion.div
                key={m.label}
                initial={{ opacity: 0 }}
                whileInView={{ opacity: 1 }}
                viewport={{ once: true }}
                transition={{ duration: 0.3, delay: i * 0.05 }}
                className="flex gap-3 bg-card p-5 hover:bg-muted/30 transition-colors"
              >
                <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary/8 text-primary">
                  <m.icon className="size-4" />
                </div>
                <div>
                  <p className="text-sm font-semibold">{m.label}</p>
                  <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{m.desc}</p>
                </div>
              </motion.div>
            ))}
          </div>
        </div>
      </section>

      {/* ── Comment ça marche ─────────────────────────────────────────── */}
      <section className="border-t border-border/50 bg-muted/30">
        <div className="mx-auto max-w-5xl px-4 py-20">
          <motion.div {...fade} className="mb-12 text-center">
            <h2 className="text-3xl font-bold tracking-tight">Une commande, zéro friction</h2>
          </motion.div>
          <div className="grid gap-8 sm:grid-cols-3">
            {[
              { n: "01", icon: QrCode,      title: "Le client scanne",   desc: "Un QR code par table, généré automatiquement." },
              { n: "02", icon: Smartphone,  title: "Il commande",        desc: "Menu interactif direct depuis son téléphone." },
              { n: "03", icon: BellRing,    title: "La cuisine s'anime", desc: "Le KDS affiche instantanément. Vous suivez tout." },
            ].map((s, i) => (
              <motion.div
                key={s.n}
                {...fade}
                transition={{ duration: 0.4, delay: i * 0.08 }}
                className="flex flex-col gap-3"
              >
                <span className="text-xs font-mono font-bold text-primary">{s.n}</span>
                <s.icon className="size-5 text-foreground" />
                <div>
                  <p className="font-semibold">{s.title}</p>
                  <p className="mt-1 text-sm text-muted-foreground">{s.desc}</p>
                </div>
              </motion.div>
            ))}
          </div>
        </div>
      </section>

      {/* ── Tarifs ────────────────────────────────────────────────────── */}
      <section id="tarifs" className="border-t border-border/50">
        <div className="mx-auto max-w-5xl px-4 py-20">
          <motion.div {...fade} className="mb-12 text-center">
            <h2 className="text-3xl font-bold tracking-tight">Tarifs en FCFA, sans surprise</h2>
            <p className="mt-2 text-sm text-muted-foreground">
              Un essai complet de 14 jours, puis choisissez l’abonnement adapté à votre activité.
            </p>
          </motion.div>

          <div className="grid gap-4 lg:grid-cols-3">
            {PLANS.map((plan, i) => (
              <motion.div
                key={plan.code}
                initial={{ opacity: 0, y: 16 }}
                whileInView={{ opacity: 1, y: 0 }}
                viewport={{ once: true }}
                transition={{ duration: 0.35, delay: i * 0.07 }}
                className={plan.highlight ? "lg:-mt-3" : ""}
              >
                <div
                  className={[
                    "relative flex h-full flex-col rounded-xl border p-6",
                    plan.highlight
                      ? "border-primary/40 bg-card shadow-md shadow-black/5 ring-1 ring-primary/20"
                      : "border-border bg-card",
                  ].join(" ")}
                >
                  {plan.highlight && (
                    <span className="absolute -top-2.5 left-1/2 -translate-x-1/2 rounded-full bg-primary px-3 py-0.5 text-[10px] font-bold uppercase tracking-wide text-primary-foreground">
                      Populaire
                    </span>
                  )}

                  <div>
                    <p className="text-xs font-semibold uppercase tracking-widest text-muted-foreground">
                      {plan.name}
                    </p>
                    <div className="mt-3 flex items-baseline gap-1">
                      <span className="text-3xl font-bold">
                        {plan.startingPrice ? "À partir de " : ""}
                        {plan.priceFcfa.toLocaleString("fr-FR")}
                      </span>
                      <span className="text-sm text-muted-foreground">FCFA/mois</span>
                    </div>
                    <p className="mt-2 text-xs text-primary">14 jours BUSINESS inclus</p>
                  </div>

                  <ul className="mt-5 flex-1 space-y-2">
                    {plan.features.map((f) => (
                      <li key={f} className="flex items-start gap-2 text-sm">
                        <Check className="mt-0.5 size-3.5 shrink-0 text-primary" />
                        <span className="text-muted-foreground">{f}</span>
                      </li>
                    ))}
                  </ul>

                  <Button
                    asChild
                    className="mt-6 w-full"
                    variant={plan.highlight ? "default" : "outline"}
                    size="sm"
                  >
                    <a href={`/auth?returnTo=%2Fdashboard%3Fplan%3D${plan.code}`}>
                      Démarrer l’essai de 14 jours
                    </a>
                  </Button>
                </div>
              </motion.div>
            ))}
          </div>

          <p className="mt-8 text-center text-xs text-muted-foreground">
            Aucun plan gratuit · L’essai BUSINESS de 14 jours est sans engagement · L’abonnement est activé après validation du paiement
          </p>
        </div>
      </section>

      {/* ── CTA ───────────────────────────────────────────────────────── */}
      <section className="border-t border-border/50">
        <div className="mx-auto max-w-5xl px-4 py-20">
          <motion.div
            {...fade}
            className="cm-cta-bg rounded-2xl border border-border px-8 py-16 text-center"
          >
            <h2 className="text-3xl font-bold tracking-tight">
              Votre restaurant mérite son système d'exploitation
            </h2>
            <p className="mx-auto mt-3 max-w-md text-sm text-muted-foreground">
              De la caisse à la livraison — tout dans un outil conçu pour le Cameroun.
            </p>
            <div className="mt-8 flex flex-col items-center justify-center gap-3 sm:flex-row">
              <Button asChild size="lg" className="h-11 px-6">
                <a href="/auth?returnTo=%2Fdashboard">
                  Créer mon compte <ArrowRight className="ml-2 size-4" />
                </a>
              </Button>
              <Button asChild size="lg" variant="outline" className="h-11 px-6">
                <a href="/auth?returnTo=%2Fdashboard&demo=1">Voir la démo</a>
              </Button>
            </div>
          </motion.div>
        </div>
      </section>

      {/* ── Footer ────────────────────────────────────────────────────── */}
      <footer className="border-t border-border/50 py-8">
        <div className="mx-auto flex max-w-5xl items-center justify-between px-4">
          <div className="flex items-center gap-2">
            <img src={logo} alt="ChopMboa" className="size-6 rounded-md" />
            <span className="text-sm font-semibold">ChopMboa</span>
          </div>
          <p className="text-xs text-muted-foreground">© 2026 · Yaoundé — Douala, Cameroun</p>
        </div>
      </footer>
    </div>
  );
}
