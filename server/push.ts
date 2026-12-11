/**
 * ChopMboa — envoi Web Push côté Node.js (Vercel, serveur local).
 * Cloudflare Workers n'importe pas ce fichier : le runtime y reste sans push.
 */
import webPush from "web-push";
import type { Env, PushSender } from "./index.ts";

export function createWebPushSender(env: Env): PushSender | undefined {
  const publicKey = env.VAPID_PUBLIC_KEY?.replace(/^"|"$/g, "");
  const privateKey = env.VAPID_PRIVATE_KEY?.replace(/^"|"$/g, "");
  const email = env.VAPID_EMAIL?.replace(/^"|"$/g, "") ?? "mailto:admin@chopmboa.cm";
  if (!publicKey || !privateKey) return undefined;
  try {
    webPush.setVapidDetails(email, publicKey, privateKey);
  } catch (error) {
    console.error("Invalid VAPID configuration; push notifications stay disabled.", error);
    return undefined;
  }
  return async (subscription, payload) => {
    await webPush.sendNotification(
      { endpoint: subscription.endpoint, keys: { p256dh: subscription.p256dh, auth: subscription.auth } },
      payload,
    );
  };
}
