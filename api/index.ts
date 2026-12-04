import { createApp, type Env } from "../server/index.ts";

let app: ReturnType<typeof createApp>["app"] | undefined;
let schemaReady: Promise<void> | undefined;

export default {
  async fetch(request: Request): Promise<Response> {
    const databaseUrl = process.env.DATABASE_URL;
    const jwtSecret = process.env.JWT_SECRET;
    if (!databaseUrl || !jwtSecret) {
      const missingEnv = [
        !databaseUrl ? "DATABASE_URL" : undefined,
        !jwtSecret ? "JWT_SECRET" : undefined,
      ].filter((name): name is string => name !== undefined);
      return Response.json(
        {
          error: "Configuration serveur manquante.",
          missing: missingEnv,
        },
        { status: 503 },
      );
    }

    try {
      if (!app || !schemaReady) {
        const env: Env = {
          DATABASE_URL: databaseUrl,
          JWT_SECRET: jwtSecret,
          VAPID_PUBLIC_KEY: process.env.VAPID_PUBLIC_KEY,
          VAPID_PRIVATE_KEY: process.env.VAPID_PRIVATE_KEY,
          VAPID_EMAIL: process.env.VAPID_EMAIL,
          RESEND_API_KEY: process.env.RESEND_API_KEY,
          EMAIL_FROM: process.env.EMAIL_FROM,
          APP_URL: process.env.APP_URL,
        };
        const instance = createApp(env);
        app = instance.app;
        schemaReady = instance.ensureSchema();
      }

      await schemaReady;
    } catch (error) {
      app = undefined;
      schemaReady = undefined;
      console.error("[Vercel API] Initialization failed:", error);
      return Response.json(
        { error: "Initialisation de l’API impossible." },
        { status: 500 },
      );
    }

    const requestUrl = new URL(request.url);
    const routePath = requestUrl.searchParams.get("__path");
    if (!routePath?.startsWith("/")) {
      return Response.json({ error: "Chemin API manquant." }, { status: 400 });
    }

    requestUrl.pathname = `/api${routePath}`;
    requestUrl.searchParams.delete("__path");

    const requestInit: RequestInit & { duplex: "half" } = {
      method: request.method,
      headers: request.headers,
      body: request.body,
      redirect: request.redirect,
      signal: request.signal,
      duplex: "half",
    };

    const api = app;
    if (!api) {
      return Response.json(
        { error: "Initialisation de l’API impossible." },
        { status: 500 },
      );
    }

    return api.fetch(
      new Request(requestUrl, requestInit),
    );
  },
};
