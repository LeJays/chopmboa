import { Link } from "react-router";
import { ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button";

export default function NotFound() {
  return (
    <main className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="w-full max-w-sm text-center">
        <p className="text-sm font-semibold text-primary">Erreur 404</p>
        <h1 className="mt-3 text-3xl font-bold tracking-tight">Page introuvable</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Cette page n'existe pas ou a été déplacée.
        </p>
        <Button asChild className="mt-6" variant="outline">
          <Link to="/">
            <ArrowLeft className="mr-2 size-4" />
            Retour à l'accueil
          </Link>
        </Button>
      </div>
    </main>
  );
}
