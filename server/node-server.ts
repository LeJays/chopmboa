/**
 * ChopMboa — Serveur Node.js standalone (dev local uniquement)
 *
 * Ce fichier est UNIQUEMENT pour le développement local via Node.js.
 * Il n'est PAS importé par Cloudflare Pages Functions.
 *
 * Usage : node --env-file=.env --experimental-strip-types server/node-server.ts
 */

import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import webPush from "web-push";
import { createApp, type Env } from "./index.ts";
import { createGmailSmtpSender } from "./gmail-smtp.ts";
import { createWebPushSender } from "./push.ts";

const databaseUrl = process.env.DATABASE_URL;
const jwtSecret = process.env.JWT_SECRET;

if (!databaseUrl || !jwtSecret) {
  console.error("DATABASE_URL and JWT_SECRET are required in .env");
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
  GMAIL_SMTP_USER: process.env.GMAIL_SMTP_USER,
  GMAIL_SMTP_APP_PASSWORD: process.env.GMAIL_SMTP_APP_PASSWORD,
  APP_URL: process.env.APP_URL,
  SUPER_ADMIN_EMAILS: process.env.SUPER_ADMIN_EMAILS,
  SUPER_ADMIN_SETUP_TOKEN: process.env.SUPER_ADMIN_SETUP_TOKEN,
  ORS_API_KEY: process.env.ORS_API_KEY,
};

// Configure web-push VAPID
const vapidPublicKey = env.VAPID_PUBLIC_KEY?.replace(/^"|"$/g, "");
const vapidPrivateKey = env.VAPID_PRIVATE_KEY?.replace(/^"|"$/g, "");
const vapidEmail = env.VAPID_EMAIL?.replace(/^"|"$/g, "") ?? "mailto:admin@chopmboa.cm";
if (vapidPublicKey && vapidPrivateKey) {
  try {
    webPush.setVapidDetails(vapidEmail, vapidPublicKey, vapidPrivateKey);
    console.log("Web Push VAPID configured.");
  } catch (error) {
    console.error(
      "Invalid VAPID configuration; the server will start with push notifications disabled. Generate a matching key pair and configure VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, and VITE_VAPID_PUBLIC_KEY.",
      error,
    );
  }
} else {
  console.warn(
    vapidPublicKey || vapidPrivateKey
      ? "VAPID configuration is incomplete — set both VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY to enable push notifications."
      : "VAPID keys not set — push notifications disabled.",
  );
}

const { app, ensureSchema } = createApp(env, undefined, {
  sendPush: createWebPushSender(env),
  sendEmail: createGmailSmtpSender(env),
});
void ensureSchema().catch((error) => {
  console.error("Database schema initialization failed. The interface remains available; database actions will report connection errors.", error);
});

// Servir les fichiers statiques du build Vite
app.use("/*", serveStatic({ root: "./dist" }));
app.get("*", serveStatic({ path: "./dist/index.html" }));

const serverPort = Number(process.env.PORT ?? 3000);
serve({ fetch: app.fetch, port: serverPort, hostname: "0.0.0.0" }, (info) => {
  console.log(`ChopMboa API running on http://localhost:${info.port}`);
});
