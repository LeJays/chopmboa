import { handle } from "@hono/node-server/vercel";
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
const handler = handle(app);

export default async function vercelHandler(
  request: Parameters<typeof handler>[0],
  response: Parameters<typeof handler>[1],
): Promise<void> {
  await schemaReady;
  await handler(request, response);
}
