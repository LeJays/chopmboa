import { handle } from "@hono/node-server/vercel";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createApp, type Env } from "../server/index.js";

let app: ReturnType<typeof createApp>["app"] | undefined;
let schemaReady: Promise<void> | undefined;

export default async function vercelHandler(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  const jwtSecret = process.env.JWT_SECRET;
  if (!databaseUrl || !jwtSecret) {
    const missingEnv = [
      !databaseUrl ? "DATABASE_URL" : undefined,
      !jwtSecret ? "JWT_SECRET" : undefined,
    ].filter((name): name is string => name !== undefined);
    response.statusCode = 503;
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    response.end(JSON.stringify({
      error: "Configuration serveur manquante.",
      missing: missingEnv,
    }));
    return;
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
        SUPER_ADMIN_EMAILS: process.env.SUPER_ADMIN_EMAILS,
        SUPER_ADMIN_SETUP_TOKEN: process.env.SUPER_ADMIN_SETUP_TOKEN,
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
    response.statusCode = 500;
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    response.end(JSON.stringify({ error: "Initialisation de l'API impossible." }));
    return;
  }

  const incomingUrl = new URL(
    request.url ?? "/",
    `https://${request.headers.host ?? "localhost"}`,
  );
  const routePath = incomingUrl.searchParams.get("__path");
  if (routePath !== null) {
    if (!routePath.startsWith("/")) {
      response.statusCode = 400;
      response.end("Chemin API invalide.");
      return;
    }
    incomingUrl.pathname = `/api${routePath}`;
    incomingUrl.searchParams.delete("__path");
    request.url = `${incomingUrl.pathname}${incomingUrl.search}`;
  }

  const api = app;
  if (!api) {
    response.statusCode = 500;
    response.end("Initialisation de l'API impossible.");
    return;
  }

  await handle(api)(request, response);
}
