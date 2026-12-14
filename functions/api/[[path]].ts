/**
 * Cloudflare Pages Functions — catch-all handler for /api/*
 *
 * Cloudflare Pages route toutes les requêtes dont le chemin commence
 * par /api/ vers ce fichier (convention [[path]].ts = wildcard).
 *
 * Les variables d'environnement (DATABASE_URL, JWT_SECRET, etc.) sont
 * injectées par Cloudflare via context.env — à configurer dans le
 * dashboard Cloudflare Pages > Settings > Environment variables.
 */

import { createApp, type Env } from "../../server/index";
import { createWebCryptoPushSender } from "../../server/web-push-webcrypto";

export const onRequest: PagesFunction<Env> = async (context) => {
  const { app } = createApp(context.env, undefined, {
    sendPush: createWebCryptoPushSender(context.env),
    waitUntil: (promise) => context.waitUntil(promise),
  });
  return app.fetch(context.request, context.env, context as unknown as ExecutionContext);
};
