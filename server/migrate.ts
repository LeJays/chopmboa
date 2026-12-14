import { createApp, type Env } from "./index.ts";

const databaseUrl = process.env.DATABASE_URL;
const jwtSecret = process.env.JWT_SECRET;

if (!databaseUrl || !jwtSecret) {
  console.error("DATABASE_URL and JWT_SECRET are required to run schema migrations.");
  process.exit(1);
}

const env: Env = {
  DATABASE_URL: databaseUrl,
  JWT_SECRET: jwtSecret,
  VAPID_PUBLIC_KEY: process.env.VAPID_PUBLIC_KEY,
  VAPID_PRIVATE_KEY: process.env.VAPID_PRIVATE_KEY,
  VAPID_EMAIL: process.env.VAPID_EMAIL,
  RESEND_API_KEY: process.env.RESEND_API_KEY,
  BREVO_API_KEY: process.env.BREVO_API_KEY,
  EMAIL_FROM: process.env.EMAIL_FROM,
  APP_URL: process.env.APP_URL,
  SUPER_ADMIN_EMAILS: process.env.SUPER_ADMIN_EMAILS,
  SUPER_ADMIN_SETUP_TOKEN: process.env.SUPER_ADMIN_SETUP_TOKEN,
};

try {
  const { ensureSchema } = createApp(env);
  await ensureSchema();
  console.log("Neon schema migration completed successfully.");
} catch (error) {
  console.error("Neon schema migration failed:", error);
  process.exitCode = 1;
}
