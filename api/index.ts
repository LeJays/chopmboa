import { handle } from "@hono/node-server/vercel";
import { createRequire } from "node:module";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createApp, type DatabaseQueryExecutor, type Env } from "../server/index.js";
import { createWebPushSender } from "../server/push.js";

let app: ReturnType<typeof createApp>["app"] | undefined;

type PgPool = {
  query: (text: string, values?: unknown[]) => Promise<{ rows: unknown[] }>;
  on: (event: "error", listener: (error: Error) => void) => void;
};

type VercelGlobals = typeof globalThis & { __chopmboaPgPool?: PgPool };

function getDatabasePool(connectionString: string): PgPool {
  const runtime = globalThis as VercelGlobals;
  if (!runtime.__chopmboaPgPool) {
    // Vercel peut compiler cette fonction en CommonJS : `import.meta.url` est
    // alors vide et `createRequire(undefined)` lève une erreur. On retombe donc
    // sur le dossier courant (/var/task), où se trouve node_modules.
    const moduleUrl = (import.meta as { url?: string }).url;
    const requireBase = moduleUrl && moduleUrl.startsWith("file:") ? moduleUrl : `${process.cwd()}/`;
    const { Pool } = createRequire(requireBase)("pg") as {
      Pool: new (options: Record<string, unknown>) => PgPool;
    };
    const pool = new Pool({
      connectionString,
      max: 5,
      idleTimeoutMillis: 5_000,
      connectionTimeoutMillis: 10_000,
      keepAlive: true,
      allowExitOnIdle: true,
    });
    pool.on("error", (error) => console.error("[Vercel PostgreSQL pool] Idle connection error:", error));
    runtime.__chopmboaPgPool = pool;
  }
  return runtime.__chopmboaPgPool;
}

export default async function vercelHandler(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL?.replace(/^"|"$/g, "");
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

  if (!app) {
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
      ORS_API_KEY: process.env.ORS_API_KEY,
    };
    let queryExecutor: DatabaseQueryExecutor | undefined;
    try {
      const pool = getDatabasePool(databaseUrl);
      queryExecutor = async (query, params) => {
        const result = await pool.query(query, params);
        return result.rows;
      };
    } catch (error) {
      // Le client `pg` n'a pas pu être chargé : on utilise le driver HTTP Neon.
      console.error("PostgreSQL pool unavailable, falling back to the Neon HTTP driver:", error);
    }
    app = createApp(env, queryExecutor, { sendPush: createWebPushSender(env) }).app;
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

  await handle(app)(request, response);
}
