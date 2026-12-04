import { createApp, type Env } from "../server/index.ts";

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required Vercel environment variable: ${name}`);
  }
  return value;
}

const env: Env = {
  DATABASE_URL: requiredEnv("DATABASE_URL"),
  JWT_SECRET: requiredEnv("JWT_SECRET"),
  VAPID_PUBLIC_KEY: process.env.VAPID_PUBLIC_KEY,
  VAPID_PRIVATE_KEY: process.env.VAPID_PRIVATE_KEY,
  VAPID_EMAIL: process.env.VAPID_EMAIL,
  RESEND_API_KEY: process.env.RESEND_API_KEY,
  EMAIL_FROM: process.env.EMAIL_FROM,
  APP_URL: process.env.APP_URL,
};

const { app, ensureSchema } = createApp(env);
const schemaReady = ensureSchema();

export default {
  async fetch(request: Request): Promise<Response> {
    await schemaReady;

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

    return app.fetch(
      new Request(requestUrl, requestInit),
    );
  },
};
