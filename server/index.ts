/**
 * ChopMboa — Hono API server
 *
 * Compatible avec :
 *  - Cloudflare Pages Functions (runtime Workers, Web Crypto API)
 *  - Node.js standalone (dev local via tsx/node --experimental-strip-types)
 *
 * Dépendances runtime :
 *  - hono                        : framework HTTP
 *  - @neondatabase/serverless    : driver PostgreSQL compatible CF Workers
 *  - web-push                    : notifications push (Node.js uniquement)
 */

import { Hono } from "hono";
import { cors } from "hono/cors";
import { getCookie } from "hono/cookie";
import { neon } from "@neondatabase/serverless";

/* ======================================================================
   Types d'environnement Cloudflare
   ====================================================================== */
export interface Env {
  DATABASE_URL: string;
  JWT_SECRET: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_EMAIL?: string;
  RESEND_API_KEY?: string;
  BREVO_API_KEY?: string;
  EMAIL_FROM?: string;
  GMAIL_SMTP_USER?: string;
  GMAIL_SMTP_APP_PASSWORD?: string;
  APP_URL?: string;
  SUPER_ADMIN_EMAILS?: string;
  SUPER_ADMIN_SETUP_TOKEN?: string;
  ORS_API_KEY?: string;
}

/* ======================================================================
   Factory : crée l'app Hono avec les variables d'environnement injectées
   On utilise une factory pour que chaque requête CF Workers reçoive ses
   propres bindings (DATABASE_URL, JWT_SECRET, etc.)
   ====================================================================== */
export type DatabaseQueryExecutor = (query: string, params?: unknown[]) => Promise<unknown[]>;
export type OutgoingEmail = { to: string; subject: string; text: string; html: string };
export type EmailSender = (message: OutgoingEmail) => Promise<void>;

export type PushSubscriptionRecord = { id?: string; endpoint: string; p256dh: string; auth: string };
export type PushSender = (subscription: PushSubscriptionRecord, payload: string) => Promise<void>;

export function createApp(
  env: Env,
  queryExecutor?: DatabaseQueryExecutor,
  runtime?: { sendPush?: PushSender; waitUntil?: (promise: Promise<unknown>) => void; sendEmail?: EmailSender },
) {
  const app = new Hono();

  const databaseUrl = env.DATABASE_URL?.replace(/^"|"$/g, "");
  const jwtSecret = env.JWT_SECRET?.replace(/^"|"$/g, "");
  const superAdminEmails = new Set(
    (env.SUPER_ADMIN_EMAILS ?? "")
      .split(/[;,]/)
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean),
  );
  const superAdminSetupToken = env.SUPER_ADMIN_SETUP_TOKEN?.trim() ?? "";

  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  if (!jwtSecret) throw new Error("JWT_SECRET is required");

  // Connexion Neon (compatible CF Workers via fetch)
  const neonSql = neon(databaseUrl);
  const executeQuery: DatabaseQueryExecutor = queryExecutor ?? (async (query, params) =>
    await neonSql.query(query, params) as unknown as unknown[]
  );
  const isTransientDatabaseError = (error: unknown) => {
    let current: unknown = error;
    for (let depth = 0; current && depth < 5; depth++) {
      if (typeof current !== "object") return false;
      const candidate = current as {
        code?: unknown;
        message?: unknown;
        cause?: unknown;
        sourceError?: unknown;
      };
      if (
        candidate.code === "UND_ERR_CONNECT_TIMEOUT" ||
        candidate.code === "ETIMEDOUT" ||
        candidate.code === "ECONNRESET" ||
        candidate.code === "EAI_AGAIN"
      ) return true;
      if (
        typeof candidate.message === "string" &&
        /fetch failed|connect timeout/i.test(candidate.message)
      ) return true;
      current = candidate.cause ?? candidate.sourceError;
    }
    return false;
  };
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  /* Cache mémoire court : évite de redemander deux fois la même donnée sur un
     réseau lent. Vidé dès qu'une écriture a lieu, donc jamais périmé longtemps. */
  const shortCache = new Map<string, { at: number; value: unknown }>();
  const SHORT_CACHE_TTL_MS = 30_000;
  const SHORT_CACHE_MAX = 200;
  const clearShortCache = () => { if (shortCache.size > 0) shortCache.clear(); };
  const readThroughCache = async <T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> => {
    const hit = shortCache.get(key);
    if (hit && Date.now() - hit.at <= ttlMs) return hit.value as T;
    const value = await load();
    if (shortCache.size >= SHORT_CACHE_MAX) shortCache.clear();
    shortCache.set(key, { at: Date.now(), value });
    return value;
  };

  const sql = async <T = any>(query: string, params?: unknown[]): Promise<T> => {
    const isReadOnlySelect = /^\s*SELECT\b/i.test(query);
    if (!isReadOnlySelect) clearShortCache();
    const maxAttempts = isReadOnlySelect ? 3 : 1;
    for (let attempt = 1; ; attempt++) {
      try {
        const rows = await executeQuery(query, params);
        return rows as T;
      } catch (error) {
        if (attempt >= maxAttempts || !isTransientDatabaseError(error)) throw error;
        const delayMs = 250 * 2 ** (attempt - 1) + Math.floor(Math.random() * 100);
        console.warn(`Temporary Neon connection failure; retrying read in ${delayMs}ms (attempt ${attempt + 1}/${maxAttempts}).`);
        await wait(delayMs);
      }
    }
  };

  // « Nom <adresse@exemple.com> » ou « adresse@exemple.com ».
  function parseEmailFrom(value: string): { name?: string; email: string } {
    const match = /^\s*(.*?)\s*<([^>]+)>\s*$/.exec(value);
    if (!match) return { email: value.trim() };
    const name = match[1].replace(/^"|"$/g, "").trim();
    const email = match[2].trim();
    return name ? { name, email } : { email };
  }

  // Brevo (HTTP) ou Resend (HTTP) : un expéditeur vérifié et une clé suffisent.
  const hasBuiltInEmailTransport = () =>
    Boolean((env.BREVO_API_KEY?.trim() || env.RESEND_API_KEY?.trim()) && env.EMAIL_FROM?.trim());

  // Le lien d'un e-mail doit ouvrir le site public, jamais localhost.
  // APP_URL est prioritaire, sauf s'il vaut localhost : dans ce cas on prend
  // l'origine de la requête (serveur local ou déploiement Vercel/Cloudflare).
  function resolvePublicOrigin(requestUrl: string): { origin: string } | { error: string } {
    const configured = env.APP_URL?.trim();
    const configuredIsLocal =
      !configured || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/i.test(configured);
    let origin: string;
    try {
      origin = configuredIsLocal ? new URL(requestUrl).origin : new URL(configured as string).origin;
    } catch {
      return { error: "APP_URL n’est pas une URL valide." };
    }
    const parsed = new URL(origin);
    if (parsed.protocol !== "https:" && !/^(localhost|127\.0\.0\.1)$/i.test(parsed.hostname)) {
      return { error: "APP_URL doit utiliser HTTPS." };
    }
    return { origin: parsed.origin };
  }

  async function deliverEmail(message: OutgoingEmail): Promise<void> {
    if (runtime?.sendEmail) {
      await runtime.sendEmail(message);
      return;
    }
    const emailFrom = env.EMAIL_FROM?.trim();
    const brevoApiKey = env.BREVO_API_KEY?.trim();
    if (brevoApiKey && emailFrom) {
      const sender = parseEmailFrom(emailFrom);
      const response = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: {
          "api-key": brevoApiKey,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          sender: sender.name ? { name: sender.name, email: sender.email } : { email: sender.email },
          to: [{ email: message.to }],
          subject: message.subject,
          htmlContent: message.html,
          textContent: message.text,
        }),
      });
      if (!response.ok) {
        const details = await response.text();
        throw new Error(`Brevo a refusé l’e-mail (${response.status}): ${details}`);
      }
      return;
    }
    const resendApiKey = env.RESEND_API_KEY?.trim();
    if (!resendApiKey || !emailFrom) throw new Error("Aucun fournisseur d’e-mail n’est configuré.");
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${resendApiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: emailFrom, ...message, to: [message.to] }),
    });
    if (!response.ok) {
      const details = await response.text();
      throw new Error(`Resend a refusé l’e-mail (${response.status}): ${details}`);
    }
  }

  /* ── Message d’invitation / d’affiliation d’un membre ─────────────── */

  const escapeHtml = (value: string) =>
    value.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch] as string));

  const staffRoleLabelsServer: Record<string, string> = {
    manager: "Gérant", kitchen: "Cuisine", cashier: "Caisse", delivery: "Livreur", waiter: "Serveur",
  };

  // Numéro au format international pour un lien wa.me (Cameroun par défaut).
  function toWhatsAppPhone(phone: string): string {
    let digits = phone.replace(/\D/g, "");
    if (digits.startsWith("00")) digits = digits.slice(2);
    if (/^0\d{8}$/.test(digits)) digits = `237${digits.slice(1)}`;
    else if (/^6\d{8}$/.test(digits)) digits = `237${digits}`;
    return digits;
  }

  function buildStaffInviteMessage(params: {
    fullName: string;
    email: string;
    restaurantName: string;
    restaurantPhone: string | null;
    role: string;
    isExistingDelivery: boolean;
    temporaryPassword: string | null;
    loginUrl: string | null;
  }): { subject: string; html: string; text: string } {
    const roleLabel = staffRoleLabelsServer[params.role] ?? params.role;
    const safe = {
      name: escapeHtml(params.fullName),
      email: escapeHtml(params.email),
      restaurant: escapeHtml(params.restaurantName),
      phone: params.restaurantPhone ? escapeHtml(params.restaurantPhone) : "",
      role: escapeHtml(roleLabel),
      url: params.loginUrl ? escapeHtml(params.loginUrl) : "",
      tempPassword: params.temporaryPassword ? escapeHtml(params.temporaryPassword) : "",
    };
    const title = params.isExistingDelivery
      ? "Nouveau restaurant dans votre espace livreur"
      : `Bienvenue dans l’équipe ${params.restaurantName} !`;
    const intro = params.isExistingDelivery
      ? `Bonjour ${params.fullName}, vous êtes maintenant livreur affilié au restaurant ${params.restaurantName} sur ChopMboa.`
      : `Bonjour ${params.fullName}, vous avez été ajouté(e) à l’équipe du restaurant ${params.restaurantName} sur ChopMboa en tant que ${roleLabel.toLowerCase()}.`;
    const accountHtml = params.isExistingDelivery
      ? `<p style="margin:0 0 12px;color:#3b3b36;font-size:14px;line-height:1.6;">Votre compte ChopMboa reste le même : connectez-vous avec votre email <strong>${safe.email}</strong> et votre mot de passe habituel. Tous les restaurants auxquels vous êtes affilié apparaissent dans votre espace <strong>Livraisons</strong>.</p>`
      : params.temporaryPassword
        ? `<p style="margin:0 0 12px;color:#3b3b36;font-size:14px;line-height:1.6;">Votre compte a été créé. Connectez-vous avec l’email <strong>${safe.email}</strong> et le mot de passe temporaire <strong>${safe.tempPassword}</strong>. Changez-le après votre première connexion.</p>`
        : `<p style="margin:0 0 12px;color:#3b3b36;font-size:14px;line-height:1.6;">Votre compte a été créé. Connectez-vous avec l’email <strong>${safe.email}</strong> et le mot de passe fourni par le restaurant.</p>`;
    const subject = params.isExistingDelivery
      ? `Vous avez un nouveau restaurant sur ChopMboa`
      : `Bienvenue chez ${params.restaurantName} — votre compte ChopMboa est prêt`;
    const html = `<!DOCTYPE html>
<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ChopMboa</title></head>
<body style="margin:0;padding:0;background-color:#f4f3ee;font-family:Arial,Helvetica,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4f3ee;padding:24px 12px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background-color:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #eee6d8;">
        <tr><td style="background-color:#ff6b00;background-image:linear-gradient(135deg,#ffc20e 0%,#ff6b00 100%);padding:22px 28px;">
          <div style="font-size:22px;font-weight:bold;color:#17211d;letter-spacing:-0.3px;">ChopMboa</div>
          <div style="font-size:12px;color:#17211d;margin-top:2px;">${safe.restaurant}</div>
        </td></tr>
        <tr><td style="padding:28px;">
          <h1 style="margin:0 0 14px;font-size:20px;color:#17211d;">${escapeHtml(title)}</h1>
          <p style="margin:0 0 12px;color:#3b3b36;font-size:14px;line-height:1.6;">${escapeHtml(intro)}</p>
          <div style="margin:0 0 16px;display:inline-block;background-color:#fff7ed;border:1px solid #fed7aa;border-radius:999px;padding:5px 14px;color:#c2410c;font-size:12px;font-weight:bold;">Rôle : ${safe.role}</div>
          ${accountHtml}
          ${safe.url ? `<div style="margin:22px 0;"><a href="${safe.url}" style="display:inline-block;background-color:#ff6b00;color:#ffffff;text-decoration:none;font-weight:bold;font-size:14px;padding:12px 22px;border-radius:10px;">Me connecter à ChopMboa</a></div>` : ""}
          ${safe.phone ? `<p style="margin:0 0 8px;color:#3b3b36;font-size:13px;line-height:1.6;">Une question ? Contactez le restaurant au <strong>${safe.phone}</strong>.</p>` : ""}
          <p style="margin:16px 0 0;color:#8a8a80;font-size:12px;line-height:1.5;">Cet email vous a été envoyé par ${safe.restaurant} via ChopMboa.${safe.url ? `<br>Si le bouton ne fonctionne pas, copiez ce lien : <span style="color:#ff6b00;word-break:break-all;">${safe.url}</span>` : ""}</p>
        </td></tr>
        <tr><td style="background-color:#17211d;padding:14px 28px;color:#f4f3ee;font-size:11px;text-align:center;">© ChopMboa — gérez votre restaurant, simplement.</td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;
    const textLines = [
      intro,
      `Rôle : ${roleLabel}`,
      params.isExistingDelivery
        ? `Votre compte ChopMboa reste le même : connectez-vous avec ${params.email} et votre mot de passe habituel.`
        : params.temporaryPassword
          ? `Votre compte a été créé. Email : ${params.email}. Mot de passe temporaire : ${params.temporaryPassword}.`
          : `Votre compte a été créé. Email : ${params.email}. Utilisez le mot de passe fourni par le restaurant.`,
      params.loginUrl ? `Se connecter : ${params.loginUrl}` : "",
      params.restaurantPhone ? `Contact restaurant : ${params.restaurantPhone}` : "",
      "— ChopMboa",
    ].filter(Boolean);
    return { subject, html, text: textLines.join("\n") };
  }

  /* ====================================================================
     Web Push — désactivé sur Cloudflare Workers (web-push nécessite Node.js)
     ==================================================================== */

  /* ====================================================================
     Crypto helpers — Web Crypto API (disponible CF Workers + Node ≥ 20)
     ==================================================================== */

  async function hashPassword(password: string): Promise<string> {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const saltHex = Array.from(salt).map(b => b.toString(16).padStart(2, "0")).join("");
    const keyMaterial = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(password),
      { name: "PBKDF2" },
      false,
      ["deriveBits"]
    );
    const derived = await crypto.subtle.deriveBits(
      { name: "PBKDF2", salt, iterations: 100_000, hash: "SHA-256" },
      keyMaterial,
      256
    );
    const derivedHex = Array.from(new Uint8Array(derived)).map(b => b.toString(16).padStart(2, "0")).join("");
    return `${saltHex}:${derivedHex}`;
  }

  async function comparePassword(password: string, stored: string): Promise<boolean> {
    const [saltHex, storedHash] = stored.split(":");
    if (!saltHex || !storedHash) return false;
    const salt = new Uint8Array(saltHex.match(/.{2}/g)!.map(h => parseInt(h, 16)));
    const keyMaterial = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(password),
      { name: "PBKDF2" },
      false,
      ["deriveBits"]
    );
    const derived = await crypto.subtle.deriveBits(
      { name: "PBKDF2", salt, iterations: 100_000, hash: "SHA-256" },
      keyMaterial,
      256
    );
    const derivedHex = Array.from(new Uint8Array(derived)).map(b => b.toString(16).padStart(2, "0")).join("");
    // Comparaison en temps constant (longueurs égales garanties ici)
    if (derivedHex.length !== storedHash.length) return false;
    let diff = 0;
    for (let i = 0; i < derivedHex.length; i++) {
      diff |= derivedHex.charCodeAt(i) ^ storedHash.charCodeAt(i);
    }
    return diff === 0;
  }

  function secureStringEqual(left: string, right: string): boolean {
    const encoder = new TextEncoder();
    const leftBytes = encoder.encode(left);
    const rightBytes = encoder.encode(right);
    let diff = leftBytes.length ^ rightBytes.length;
    const maxLength = Math.max(leftBytes.length, rightBytes.length);
    for (let i = 0; i < maxLength; i++) {
      diff |= (leftBytes[i] ?? 0) ^ (rightBytes[i] ?? 0);
    }
    return diff === 0;
  }

  /* ====================================================================
     JWT custom — Web Crypto API HMAC-SHA256
     ==================================================================== */
  type TokenPayload = { sub: string; exp: number; scope?: "customer" };

  function encodeBase64Url(value: object): string {
    return btoa(JSON.stringify(value))
      .replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
  }

  async function getHmacKey(): Promise<CryptoKey> {
    return crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(jwtSecret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"]
    );
  }

  async function signToken(payload: TokenPayload): Promise<string> {
    const header = encodeBase64Url({ alg: "HS256", typ: "JWT" });
    const body = encodeBase64Url(payload);
    const key = await getHmacKey();
    const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${header}.${body}`));
    const sigB64 = btoa(String.fromCharCode(...new Uint8Array(sig)))
      .replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
    return `${header}.${body}.${sigB64}`;
  }

  async function verifyToken(token: string | undefined): Promise<TokenPayload | null> {
    if (!token) return null;
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [header, body, sig] = parts;
    const key = await getHmacKey();
    const sigBytes = Uint8Array.from(atob(sig.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
    const valid = await crypto.subtle.verify("HMAC", key, sigBytes, new TextEncoder().encode(`${header}.${body}`));
    if (!valid) return null;
    try {
      const payload = JSON.parse(atob(body.replace(/-/g, "+").replace(/_/g, "/"))) as TokenPayload;
      return payload.exp > Math.floor(Date.now() / 1000) ? payload : null;
    } catch {
      return null;
    }
  }

  function issueSessionHeader(token: string): string {
    const maxAge = 60 * 60 * 24 * 7;
    return `chopmboa_session=${token}; Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=None; Secure`;
  }

  /* ── Espace client (marketplace) ──────────────────────────────────────
     Comptes clients sans mot de passe : code OTP à 6 chiffres par email,
     session longue (30 jours) si « Rester connecté », sinon session courte.
     Le cookie et le jeton sont séparés de la session pro. ──────────────── */
  const CUSTOMER_COOKIE = "chopmboa_customer";
  const CUSTOMER_SESSION_LONG_DAYS = 30;
  const CUSTOMER_SESSION_SHORT_HOURS = 24;

  function issueCustomerSessionHeader(token: string, remember: boolean): string {
    const base = `${CUSTOMER_COOKIE}=${token}; Path=/; HttpOnly; SameSite=None; Secure`;
    return remember ? `${base}; Max-Age=${60 * 60 * 24 * CUSTOMER_SESSION_LONG_DAYS}` : base;
  }

  const normalizeEmail = (value: string | null | undefined) => (value ?? "").trim().toLowerCase();
  const isValidEmail = (value: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
  const isUuid = (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

  // Numéro réduit aux chiffres, sans 00/237 ni 0 initial (format Cameroun).
  function normalizePhoneDigits(raw: string | null | undefined): string {
    let digits = (raw ?? "").replace(/\D/g, "");
    if (digits.startsWith("00")) digits = digits.slice(2);
    if (digits.startsWith("237")) digits = digits.slice(3);
    if (digits.length === 10 && digits.startsWith("0")) digits = digits.slice(1);
    return digits;
  }

  function normalizeName(value: string | null | undefined): string {
    return (value ?? "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim();
  }

  async function findCustomerAccountByPhoneAndName(
    phone: string,
    name: string,
  ): Promise<{ id: string; full_name: string; email: string | null; phone: string | null } | null> {
    const digits = normalizePhoneDigits(phone);
    if (digits.length < 8) return null;
    const rows = await sql<{ id: string; full_name: string; email: string | null; phone: string | null }[]>(
      `SELECT id, full_name, email, phone FROM users
       WHERE is_active = true AND deleted_at IS NULL AND phone IS NOT NULL
         AND right(regexp_replace(phone, '[^0-9]', '', 'g'), 9) = $1`,
      [digits.slice(-9)],
    );
    const wanted = normalizeName(name);
    return rows.find((row) => normalizeName(row.full_name) === wanted) ?? null;
  }

  // Commande invité (sans compte) dont le téléphone correspond à celui du client.
  async function resolveGuestOrderForCustomer(orderId: string | null | undefined, phone: string): Promise<string | null> {
    if (!orderId || !isUuid(orderId)) return null;
    const digits = normalizePhoneDigits(phone);
    if (digits.length < 8) return null;
    const rows = await sql<{ id: string }[]>(
      `SELECT id FROM orders
       WHERE id = $1::uuid AND table_id IS NULL AND customer_id IS NULL
         AND right(regexp_replace(COALESCE(customer_phone, ''), '[^0-9]', '', 'g'), 9) = $2
       LIMIT 1`,
      [orderId, digits.slice(-9)],
    );
    return rows[0]?.id ?? null;
  }

  type CustomerCodeRow = {
    token_hash: string;
    email: string;
    purpose: string;
    full_name: string | null;
    phone: string | null;
    order_id: string | null;
    remember: boolean;
    attempts: number;
  };

  async function sendCustomerCodeEmail(email: string, code: string): Promise<void> {
    await deliverEmail({
      to: email,
      subject: "Votre code ChopMboa",
      text: `Votre code ChopMboa est : ${code}\n\nIl est valable 10 minutes. Saisissez-le sur ChopMboa pour continuer. Si vous n'êtes pas à l'origine de cette demande, ignorez cet email.`,
      html: `<p>Votre code ChopMboa :</p><p style="font-size:28px;font-weight:700;letter-spacing:6px;margin:16px 0;">${code}</p><p>Il est valable 10 minutes. Saisissez-le sur ChopMboa pour continuer.</p><p>Si vous n'êtes pas à l'origine de cette demande, ignorez cet email.</p>`,
    });
  }

  async function issueCustomerLoginCode(params: {
    email: string;
    purpose: "signup" | "login";
    fullName?: string | null;
    phone?: string | null;
    orderId?: string | null;
    remember: boolean;
  }): Promise<{ ok: true } | { error: string }> {
    const email = normalizeEmail(params.email);
    const recent = await sql<{ count: number }[]>(
      `SELECT COUNT(*)::int AS count FROM customer_login_codes
       WHERE lower(email) = $1 AND created_at > NOW() - INTERVAL '15 minutes'`,
      [email],
    );
    if ((recent[0]?.count ?? 0) >= 3) return { ok: true };
    const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, "0");
    const codeHash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${email}:${code}`));
    const codeHashHex = Array.from(new Uint8Array(codeHash), (byte) => byte.toString(16).padStart(2, "0")).join("");
    // Un seul code actif par email.
    await sql(`UPDATE customer_login_codes SET used_at = NOW() WHERE lower(email) = $1 AND used_at IS NULL`, [email]);
    await sql(
      `INSERT INTO customer_login_codes (token_hash, email, purpose, full_name, phone, order_id, remember, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6::uuid, $7, NOW() + INTERVAL '10 minutes')`,
      [codeHashHex, email, params.purpose, params.fullName?.trim() || null, params.phone?.trim() || null, params.orderId || null, params.remember],
    );
    try {
      await sendCustomerCodeEmail(email, code);
    } catch (error) {
      console.error("Customer login code email delivery failed:", error);
      await sql(`UPDATE customer_login_codes SET used_at = NOW() WHERE token_hash = $1 AND used_at IS NULL`, [codeHashHex]);
      return { error: "Impossible d’envoyer le code par email. Réessayez plus tard." };
    }
    return { ok: true };
  }

  const customerSessionFromCookie = async (cookieToken: string | undefined) => {
    const token = await verifyToken(cookieToken);
    return token?.scope === "customer" ? token : null;
  };

  /* ====================================================================
     Push notification helper (sender injected by the runtime adapter)
     ==================================================================== */

  async function sendOrderStatusPush(
    orderId: string, status: string, restaurantId: string,
    waiterId: string | null, customerName: string | null,
  ): Promise<void> {
    void waiterId;
    const rows = await sql<{ order_type: string; total_fcfa: number; delivery_driver_id: string | null; order_number: string }[]>(
      `SELECT order_type, total_fcfa, delivery_driver_id,
              'CMD-' || UPPER(SUBSTRING(id::text,1,4)) AS order_number
       FROM orders WHERE id = $1::uuid LIMIT 1`,
      [orderId],
    ).catch(() => [] as { order_type: string; total_fcfa: number; delivery_driver_id: string | null; order_number: string }[]);
    const order = rows[0];
    if (!order) return;

    if (!runtime?.sendPush) {
      if (status === "ready") {
        await sql(`INSERT INTO saas_runtime_events (severity, category, message) VALUES ('warning','notification_unavailable',$1)`,
          [`Push indisponible dans ce runtime · commande ${orderId} · restaurant ${restaurantId} · statut ${status}`])
          .catch((error) => console.warn("Could not record notification incident", error));
      }
      return;
    }
    const sendPush = runtime.sendPush;

    const pushTo = async (subscription: { id?: string; endpoint: string; p256dh: string; auth: string }, payload: string) => {
      try {
        await sendPush(subscription, payload);
      } catch (error) {
        const statusCode = (error as { statusCode?: number })?.statusCode;
        if (statusCode === 404 || statusCode === 410) {
          await sql(`DELETE FROM push_subscriptions WHERE endpoint = $1`, [subscription.endpoint]).catch(() => undefined);
        } else {
          console.warn("Push delivery failed", error);
        }
      }
    };

    // 1. Livreur : nouvelle course prête à récupérer.
    if (status === "ready" && order.order_type === "delivery") {
      const subscriptions = await sql<{ id: string; endpoint: string; p256dh: string; auth: string }[]>(
        `SELECT ps.id, ps.endpoint, ps.p256dh, ps.auth
         FROM push_subscriptions ps
         JOIN restaurant_staff rs ON rs.restaurant_id = ps.restaurant_id AND rs.user_id = ps.user_id
              AND rs.role = 'delivery' AND rs.deleted_at IS NULL
         WHERE ps.restaurant_id = $1::uuid
           AND ($2::uuid IS NULL OR ps.user_id = $2::uuid)`,
        [restaurantId, order.delivery_driver_id],
      ).catch(() => [] as { id: string; endpoint: string; p256dh: string; auth: string }[]);
      const payload = JSON.stringify({
        title: "Nouvelle course prête",
        body: `${order.order_number} · ${Number(order.total_fcfa).toLocaleString("fr-FR")} FCFA${customerName ? ` · ${customerName}` : ""}`,
        url: "/deliveries",
        tag: `order-${orderId}`,
      });
      for (const subscription of subscriptions) await pushTo(subscription, payload);
    }

    // 2. Client : avancement de sa commande (abonnement créé depuis la page de suivi).
    const customerMessages: Record<string, { title: string; body: string }> = {
      pending: { title: "Commande reçue", body: "Le restaurant a reçu ta commande." },
      confirmed: { title: "Commande confirmée", body: "Le restaurant a confirmé ta commande." },
      in_kitchen: { title: "En préparation", body: "Le restaurant prépare ta commande." },
      ready: { title: "Commande prête", body: order.order_type === "delivery" ? "Le livreur va la récupérer au restaurant." : "Tu peux venir la retirer au restaurant." },
      out_for_delivery: { title: "Livreur en route", body: "Ton livreur est en route. Suis-le en direct." },
      delivered: { title: "Commande livrée", body: "Bon appétit !" },
      served: { title: "Commande retirée", body: "Bon appétit !" },
      cancelled: { title: "Commande annulée", body: "La commande a été annulée." },
    };
    const message = customerMessages[status];
    if (!message) return;
    try {
      const subscriptions = await sql<{ endpoint: string; p256dh: string; auth: string }[]>(
        `SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE order_id = $1::uuid`,
        [orderId],
      );
      if (!subscriptions.length) return;
      const payload = JSON.stringify({
        title: `${order.order_number} · ${message.title}`,
        body: message.body,
        url: `/suivi/${orderId}`,
        tag: `tracking-${orderId}`,
      });
      for (const subscription of subscriptions) await pushTo(subscription, payload);
      if (["delivered", "served", "cancelled"].includes(status)) {
        await sql(`DELETE FROM push_subscriptions WHERE order_id = $1::uuid`, [orderId]).catch(() => undefined);
      }
    } catch (error) {
      console.warn("Customer status push failed", error);
    }
  }

  function scheduleOrderStatusPush(...args: Parameters<typeof sendOrderStatusPush>): void {
    const pending = sendOrderStatusPush(...args);
    if (runtime?.waitUntil) runtime.waitUntil(pending);
    else void pending;
  }

  /* ── OpenRouteService (optionnel) : géocodage + itinéraire ── */
  type LatLng = [number, number]; // [lat, lng]
  type OrsRoute = { distanceM: number; durationS: number; points: LatLng[] };

  const orsCache = new Map<string, { at: number; value: unknown }>();
  function orsCacheGet<T>(key: string, ttlMs: number): T | undefined {
    const hit = orsCache.get(key);
    if (!hit) return undefined;
    if (Date.now() - hit.at > ttlMs) { orsCache.delete(key); return undefined; }
    return hit.value as T;
  }
  function orsCacheSet(key: string, value: unknown): void {
    if (orsCache.size > 300) orsCache.clear();
    orsCache.set(key, { at: Date.now(), value });
  }

  /** Adresse texte → coordonnées (Pelias/HeeiGIT). */
  async function geocodeAddress(address: string): Promise<{ lat: number; lng: number; label: string } | null> {
    const apiKey = env.ORS_API_KEY?.trim();
    if (!apiKey) return null;
    const cacheKey = `geo:${address.trim().toLowerCase()}`;
    const cached = orsCacheGet<{ lat: number; lng: number; label: string } | null>(cacheKey, 24 * 60 * 60_000);
    if (cached !== undefined) return cached;
    try {
      const response = await fetch(
        `https://api.heigit.org/pelias/v1/search?api_key=${encodeURIComponent(apiKey)}&text=${encodeURIComponent(address)}&size=1`,
        { signal: AbortSignal.timeout(8_000) },
      );
      if (!response.ok) { console.warn("ORS geocoding failed", response.status); return null; }
      const geo = await response.json() as { features?: { geometry?: { coordinates?: number[] }; properties?: { label?: string } }[] };
      const feature = geo.features?.[0];
      const coords = feature?.geometry?.coordinates;
      if (!coords || coords.length < 2) return null;
      const value = { lat: Number(coords[1]), lng: Number(coords[0]), label: String(feature?.properties?.label ?? address) };
      orsCacheSet(cacheKey, value);
      return value;
    } catch (error) { console.warn("ORS geocoding error", error); return null; }
  }

  /** Itinéraire voiture entre deux points, avec tracé pour la carte. */
  async function fetchRoute(from: { lat: number; lng: number }, to: { lat: number; lng: number }): Promise<OrsRoute | null> {
    const apiKey = env.ORS_API_KEY?.trim();
    if (!apiKey) return null;
    const cacheKey = `route:${from.lat.toFixed(3)},${from.lng.toFixed(3)}:${to.lat.toFixed(3)},${to.lng.toFixed(3)}`;
    const cached = orsCacheGet<OrsRoute | null>(cacheKey, 5 * 60_000);
    if (cached !== undefined) return cached;
    try {
      const response = await fetch(
        `https://api.heigit.org/openrouteservice/v2/directions/driving-car?api_key=${encodeURIComponent(apiKey)}&start=${from.lng},${from.lat}&end=${to.lng},${to.lat}`,
        { signal: AbortSignal.timeout(8_000) },
      );
      if (!response.ok) { console.warn("ORS directions failed", response.status); return null; }
      const route = await response.json() as {
        features?: {
          geometry?: { coordinates?: number[][] };
          properties?: { summary?: { distance?: number; duration?: number } };
        }[];
      };
      const feature = route.features?.[0];
      const summary = feature?.properties?.summary;
      if (!summary || summary.distance == null || summary.duration == null) return null;
      const points: LatLng[] = (feature?.geometry?.coordinates ?? [])
        .filter((c) => Array.isArray(c) && c.length >= 2)
        .map((c) => [Number(c[1]), Number(c[0])] as LatLng);
      const value = { distanceM: Math.round(summary.distance), durationS: Math.round(summary.duration), points };
      orsCacheSet(cacheKey, value);
      return value;
    } catch (error) { console.warn("ORS directions error", error); return null; }
  }

  /** Itinéraire approximatif restaurant → adresse client (OpenRouteService, optionnel). */
  async function estimateDeliveryRoute(orderId: string): Promise<void> {
    if (!env.ORS_API_KEY?.trim()) return;
    const rows = await sql<{ delivery_address: string | null; lat: number | null; lng: number | null }[]>(
      `SELECT o.delivery_address, r.latitude AS lat, r.longitude AS lng
       FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.id = $1::uuid LIMIT 1`,
      [orderId],
    );
    const order = rows[0];
    if (!order?.delivery_address?.trim() || order.lat == null || order.lng == null) return;
    const destination = await geocodeAddress(order.delivery_address);
    if (!destination) return;
    const route = await fetchRoute({ lat: Number(order.lat), lng: Number(order.lng) }, destination);
    if (!route) return;
    await sql(
      `UPDATE orders SET route_distance_m = $2, route_duration_s = $3 WHERE id = $1::uuid`,
      [orderId, route.distanceM, route.durationS],
    );
  }

  /* ── Tarif de livraison par distance + paie livreur ── */
  type DeliveryTariff = {
    baseFeeFcfa: number;
    baseKm: number;
    perKmFcfa: number;
    nightSurchargeFcfa: number;
    roundStepFcfa: number;
  };

  /** Arrondit au multiple supérieur (jamais de virgule dans les montants FCFA). */
  function roundUpToStep(amount: number, step: number): number {
    const safeStep = Math.max(5, Math.round(step || 25));
    if (amount <= 0) return 0;
    return Math.ceil(amount / safeStep) * safeStep;
  }

  /** Frais de livraison : base jusqu'à baseKm, puis + perKm par km commencé, + majoration nuit. */
  function computeDeliveryCharge(input: { tariff: DeliveryTariff; distanceKm: number | null; at?: Date }): {
    feeBaseFcfa: number; surchargeFcfa: number; totalFcfa: number;
  } {
    const { tariff } = input;
    const baseFee = Math.max(0, Math.round(tariff.baseFeeFcfa || 0));
    if (baseFee <= 0) return { feeBaseFcfa: 0, surchargeFcfa: 0, totalFcfa: 0 };
    const step = tariff.roundStepFcfa || 25;
    const baseKm = tariff.baseKm > 0 ? tariff.baseKm : 2.5;
    const perKm = Math.max(0, Math.round(tariff.perKmFcfa || 0));
    const distance = input.distanceKm != null && Number.isFinite(input.distanceKm)
      ? Math.max(0, input.distanceKm)
      : 0;
    const extraKm = distance > baseKm ? Math.ceil(Math.round((distance - baseKm) * 100) / 100) : 0;
    const feeBaseFcfa = roundUpToStep(baseFee + extraKm * perKm, step);
    // Heure locale du Cameroun (UTC+1 toute l'année).
    const doualaHour = new Date((input.at ?? new Date()).getTime() + 60 * 60_000).getUTCHours();
    const night = (tariff.nightSurchargeFcfa || 0) > 0 && (doualaHour >= 21 || doualaHour < 6)
      ? roundUpToStep(tariff.nightSurchargeFcfa, 5)
      : 0;
    return { feeBaseFcfa, surchargeFcfa: night, totalFcfa: feeBaseFcfa + night };
  }

  function haversineKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
    const toRad = (deg: number) => (deg * Math.PI) / 180;
    const dLat = toRad(b.lat - a.lat);
    const dLng = toRad(b.lng - a.lng);
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 6371 * 2 * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
  }

  /** Distance routière restaurant → adresse client. ORS si disponible, sinon Nominatim + OSRM publics. */
  async function resolveDeliveryDistanceKm(
    from: { lat: number; lng: number },
    address: string,
  ): Promise<number | null> {
    let destination: { lat: number; lng: number } | null = await geocodeAddress(address);
    if (!destination) {
      try {
        const res = await fetch(
          `https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(address)}`,
          { headers: { "User-Agent": "ChopMboa/1.0 (livraison)", "Accept-Language": "fr" }, signal: AbortSignal.timeout(8_000) },
        );
        if (res.ok) {
          const list = await res.json() as { lat?: string; lon?: string }[];
          if (list[0]?.lat && list[0]?.lon) destination = { lat: Number(list[0].lat), lng: Number(list[0].lon) };
        }
      } catch { /* géocodage public indisponible */ }
    }
    if (!destination) return null;
    const route = await fetchRoute(from, destination);
    if (route) return Math.round((route.distanceM / 1000) * 100) / 100;
    try {
      const res = await fetch(
        `https://router.project-osrm.org/route/v1/driving/${from.lng},${from.lat};${destination.lng},${destination.lat}?overview=false`,
        { signal: AbortSignal.timeout(8_000) },
      );
      if (res.ok) {
        const data = await res.json() as { routes?: { distance?: number }[] };
        const meters = data.routes?.[0]?.distance;
        if (meters != null) return Math.round((meters / 1000) * 100) / 100;
      }
    } catch { /* OSRM public indisponible */ }
    // Dernier recours : distance à vol d'oiseau × 1,3 (estimation route).
    return Math.round(haversineKm(from, destination) * 1.3 * 100) / 100;
  }

  const requireDeliverySupervisor = async (restaurantId: string, userId: string) => {
    const rows = await sql<{ owner_id: string; role: string | null }[]>(
      `SELECT r.owner_id, rs.role::text AS role FROM restaurants r
       LEFT JOIN restaurant_staff rs ON rs.restaurant_id = r.id AND rs.user_id = $2::uuid AND rs.deleted_at IS NULL
       WHERE r.id = $1::uuid AND r.deleted_at IS NULL AND r.is_active = true LIMIT 1`,
      [restaurantId, userId],
    );
    return Boolean(rows[0] && (rows[0].owner_id === userId || rows[0].role === "manager"));
  };

  const requireDeliveryStaff = async (restaurantId: string, userId: string) => {
    const rows = await sql<{ id: string }[]>(
      `SELECT rs.id FROM restaurant_staff rs JOIN restaurants r ON r.id = rs.restaurant_id
       WHERE rs.restaurant_id = $1::uuid AND rs.user_id = $2::uuid AND rs.role = 'delivery'
         AND rs.deleted_at IS NULL AND r.deleted_at IS NULL AND r.is_active = true LIMIT 1`,
      [restaurantId, userId],
    );
    return rows.length > 0;
  };

  /* ── Vérification des documents livreur (CNI + permis) ── */
  type DriverDocumentFields = {
    id_number: string | null; id_expiry: string | null; cni_photo: string | null;
    license_number: string | null; license_expiry: string | null; license_photo: string | null;
  };
  const evaluateDriverDocuments = (profile: DriverDocumentFields | null): { documentsComplete: boolean; missingDocuments: string[] } => {
    if (!profile) {
      return {
        documentsComplete: false,
        missingDocuments: [
          "Numéro de CNI", "Date d’expiration de la CNI", "Photo de la CNI",
          "Numéro du permis de conduire", "Date d’expiration du permis", "Photo du permis de conduire",
        ],
      };
    }
    const missing: string[] = [];
    const today = doualaDate();
    if (!profile.id_number?.trim()) missing.push("Numéro de CNI");
    if (!profile.id_expiry) missing.push("Date d’expiration de la CNI");
    else if (profile.id_expiry < today) missing.push("CNI expirée");
    if (!profile.cni_photo) missing.push("Photo de la CNI");
    if (!profile.license_number?.trim()) missing.push("Numéro du permis de conduire");
    if (!profile.license_expiry) missing.push("Date d’expiration du permis");
    else if (profile.license_expiry < today) missing.push("Permis de conduire expiré");
    if (!profile.license_photo) missing.push("Photo du permis de conduire");
    return { documentsComplete: missing.length === 0, missingDocuments: missing };
  };
  const getDriverVerification = async (userId: string) => {
    const rows = await sql<(DriverDocumentFields & { is_approved: boolean; approved_at: string | null; approval_note: string | null })[]>(
      `SELECT id_number, id_expiry::text AS id_expiry, cni_photo, license_number, license_expiry::text AS license_expiry, license_photo,
              COALESCE(is_approved, false) AS is_approved, approved_at, approval_note
       FROM driver_profiles WHERE user_id = $1::uuid LIMIT 1`,
      [userId],
    );
    const row = rows[0] ?? null;
    const docs = evaluateDriverDocuments(row);
    return {
      exists: Boolean(row), ...docs,
      isApproved: Boolean(row?.is_approved) && docs.documentsComplete,
      approvedAt: row?.approved_at ?? null,
      approvalNote: row?.approval_note ?? null,
    };
  };
  /** Message qui bloque la mise en ligne / la prise de course, ou null si le livreur est autorisé. */
  const driverAuthorizationError = (verification: { documentsComplete: boolean; missingDocuments: string[]; isApproved: boolean }) => {
    if (!verification.documentsComplete) {
      const missing = verification.missingDocuments;
      return `Compte non autorisé : complète d’abord tes documents obligatoires dans ton profil (${missing.slice(0, 3).join(", ")}${missing.length > 3 ? "…" : ""}).`;
    }
    if (!verification.isApproved) return "Ton compte livreur attend la validation du super-admin. Tu pourras passer en ligne après validation de ta CNI et de ton permis.";
    return null;
  };

  /** Date du jour au Cameroun (UTC+1), au format AAAA-MM-JJ. */
  function doualaDate(offsetDays = 0): string {
    return new Date(Date.now() + 60 * 60_000 + offsetDays * 86_400_000).toISOString().slice(0, 10);
  }

  function parseFinanceRange(fromRaw?: string, toRaw?: string): { from: string; to: string } | { error: string } {
    const isDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value));
    const today = doualaDate();
    const from = fromRaw && isDate(fromRaw) ? fromRaw : `${today.slice(0, 8)}01`;
    const to = toRaw && isDate(toRaw) ? toRaw : today;
    if (from > to) return { error: "La date de début doit précéder la date de fin." };
    const span = (Date.parse(to) - Date.parse(from)) / 86_400_000;
    if (span > 366) return { error: "Période trop longue (366 jours maximum)." };
    return { from, to };
  }

  /** Totaux financiers d'un livreur sur une fenêtre de temps (session, journée, mois). */
  async function computeDriverPeriodTotals(
    restaurantId: string,
    driverId: string,
    fromIso: string,
    toIso: string,
  ) {
    const agg = await sql<{
      deliveries: number; fees: number | string; share: number | string; provision: number | string;
      cash: number | string; distance_m: number | string; avg_minutes: number | string | null;
    }[]>(
      `SELECT COUNT(*)::int AS deliveries,
              COALESCE(SUM(COALESCE(delivery_fee_fcfa,0)+COALESCE(delivery_surcharge_fcfa,0)),0)::bigint AS fees,
              COALESCE(SUM(COALESCE(driver_earning_fcfa,0)),0)::bigint AS share,
              COALESCE(SUM(COALESCE(driver_provision_fcfa,0)),0)::bigint AS provision,
              COALESCE(SUM(CASE WHEN payment_method = 'cash' THEN total_fcfa ELSE 0 END),0)::bigint AS cash,
              COALESCE(SUM(COALESCE(route_distance_m,0)),0)::bigint AS distance_m,
              AVG(EXTRACT(EPOCH FROM (COALESCE(delivered_at, updated_at) - COALESCE(dispatched_at, pickup_started_at, created_at))) / 60.0) AS avg_minutes
       FROM orders
       WHERE restaurant_id = $1::uuid AND order_type = 'delivery' AND status = 'delivered'
         AND delivery_driver_id = $2::uuid
         AND COALESCE(delivered_at, updated_at) >= $3::timestamptz
         AND COALESCE(delivered_at, updated_at) <= $4::timestamptz`,
      [restaurantId, driverId, fromIso, toIso],
    );
    const row = agg[0];
    const failedRows = await sql<{ n: number }[]>(
      `SELECT COUNT(*)::int AS n FROM orders
       WHERE restaurant_id = $1::uuid AND order_type = 'delivery' AND status = 'cancelled'
         AND delivery_driver_id = $2::uuid AND updated_at >= $3::timestamptz AND updated_at <= $4::timestamptz`,
      [restaurantId, driverId, fromIso, toIso],
    ).catch(() => [{ n: 0 }]);
    const expenseRows = await sql<{ total: number | string }[]>(
      `SELECT COALESCE(SUM(amount_fcfa),0)::bigint AS total FROM driver_expenses
       WHERE restaurant_id = $1::uuid AND user_id = $2::uuid AND created_at >= $3::timestamptz AND created_at <= $4::timestamptz`,
      [restaurantId, driverId, fromIso, toIso],
    ).catch(() => [{ total: 0 }]);
    const feesFcfa = Number(row?.fees ?? 0);
    const shareFcfa = Number(row?.share ?? 0);
    const provisionFcfa = Number(row?.provision ?? 0);
    const expensesFcfa = Number(expenseRows[0]?.total ?? 0);
    const avg = row?.avg_minutes == null ? null : Math.max(0, Math.round(Number(row.avg_minutes)));
    return {
      deliveries: Number(row?.deliveries ?? 0),
      failed: Number(failedRows[0]?.n ?? 0),
      feesFcfa,
      shareFcfa,
      provisionFcfa,
      restaurantShareFcfa: feesFcfa - shareFcfa,
      expensesFcfa,
      netFcfa: shareFcfa - expensesFcfa,
      cashCollectedFcfa: Number(row?.cash ?? 0),
      distanceKm: Math.round((Number(row?.distance_m ?? 0) / 1000) * 10) / 10,
      averageMinutes: avg,
    };
  }

  /* ====================================================================
     Schema migration (appelée une fois au démarrage en mode Node.js)
     En mode CF Workers, chaque requête est stateless — pas de migration.
     ==================================================================== */
  async function ensureSchema() {
    for (let attempt = 1; ; attempt++) {
      try {
        await migrateSchema();
        return;
      } catch (error) {
        if (attempt >= 4 || !isTransientDatabaseError(error)) throw error;
        const delayMs = 400 * 2 ** (attempt - 1) + Math.floor(Math.random() * 150);
        console.warn(`Temporary connection failure during schema setup; retrying in ${delayMs}ms (${attempt + 1}/4).`);
        await wait(delayMs);
      }
    }
  }

  async function migrateSchema() {
    const alterations = [
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS created_by_admin BOOLEAN NOT NULL DEFAULT false`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT true`,
      `ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS image_url TEXT`,
      `ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS logo_url TEXT`,
      `ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION`,
      `ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION`,
      `ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS landmark TEXT`,
      `ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS momo_active BOOLEAN DEFAULT false`,
      `ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS momo_number TEXT`,
      `ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS momo_name TEXT`,
      `ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS om_active BOOLEAN DEFAULT false`,
      `ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS om_number TEXT`,
      `ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS om_name TEXT`,
      `ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS cash_active BOOLEAN DEFAULT true`,
      `ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS payment_instructions TEXT`,
      `ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS accepting_orders BOOLEAN NOT NULL DEFAULT true`,
      `ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS delivery_enabled BOOLEAN NOT NULL DEFAULT true`,
      `ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS pickup_enabled BOOLEAN NOT NULL DEFAULT true`,
      `ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS delivery_fee_fcfa INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS delivery_eta_min INTEGER NOT NULL DEFAULT 45`,
      `ALTER TABLE orders ADD COLUMN IF NOT EXISTS waiter_id UUID`,
      `ALTER TABLE orders ADD COLUMN IF NOT EXISTS waiter_name TEXT`,
      `ALTER TABLE orders ADD COLUMN IF NOT EXISTS waiter_avatar TEXT`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_url TEXT`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT`,
      `ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_address TEXT`,
      `ALTER TABLE orders ADD COLUMN IF NOT EXISTS client_request_id UUID`,
      `ALTER TYPE order_type ADD VALUE IF NOT EXISTS 'takeout'`,
      `CREATE TABLE IF NOT EXISTS marketplace_reviews (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        order_id UUID NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
        restaurant_id UUID NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
        customer_name TEXT NOT NULL,
        rating SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
        comment TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      `CREATE INDEX IF NOT EXISTS marketplace_reviews_restaurant_created_idx ON marketplace_reviews(restaurant_id, created_at DESC)`,
      `ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS max_users_per_restaurant INTEGER`,
      `ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS features JSONB NOT NULL DEFAULT '[]'::jsonb`,
      `ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT true`,
      `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS current_period_end TIMESTAMPTZ`,
      `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS current_period_start TIMESTAMPTZ`,
      `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS billing_months INTEGER NOT NULL DEFAULT 1`,
      `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS billing_total_fcfa BIGINT`,
    ];
    for (const stmt of alterations) {
      try { await sql(stmt); } catch (err) {
        if (isTransientDatabaseError(err)) throw err;
        console.warn(`Schema migration warning: ${err}`);
      }
    }
    await sql(`CREATE UNIQUE INDEX IF NOT EXISTS orders_restaurant_client_request_uidx ON orders(restaurant_id, client_request_id) WHERE client_request_id IS NOT NULL`);
    // Autorise aussi les commandes « Retrait » (takeout) sans table.
    try {
      await sql(`DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'orders'::regclass AND conname = 'chk_dine_in_has_table') THEN
          ALTER TABLE orders DROP CONSTRAINT chk_dine_in_has_table;
          ALTER TABLE orders ADD CONSTRAINT chk_orders_type_table
            CHECK ((order_type = 'dine_in' AND table_id IS NOT NULL) OR (order_type <> 'dine_in' AND table_id IS NULL));
        END IF;
      END $$`);
    } catch (err) {
      if (isTransientDatabaseError(err)) throw err;
      console.warn("orders type/table constraint:", err);
    }
    await sql(`CREATE TABLE IF NOT EXISTS saas_usage_daily (
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      activity_date DATE NOT NULL DEFAULT CURRENT_DATE,
      action_count INTEGER NOT NULL DEFAULT 0,
      last_active_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, activity_date)
    )`);
    await sql(`CREATE TABLE IF NOT EXISTS saas_restaurant_usage_daily (
      restaurant_id UUID NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
      activity_date DATE NOT NULL DEFAULT CURRENT_DATE,
      action_count INTEGER NOT NULL DEFAULT 0,
      last_active_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (restaurant_id, activity_date)
    )`);
    await sql(`CREATE TABLE IF NOT EXISTS saas_admin_audit_log (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      admin_user_id UUID NOT NULL REFERENCES users(id),
      action TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_id TEXT,
      details JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await sql(`CREATE INDEX IF NOT EXISTS saas_admin_audit_log_created_idx
      ON saas_admin_audit_log (created_at DESC)`);
    await sql(`CREATE TABLE IF NOT EXISTS saas_subscription_overrides (
      owner_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      max_restaurants INTEGER,
      max_tables_per_restaurant INTEGER,
      max_users_per_restaurant INTEGER,
      custom_price_fcfa INTEGER,
      custom_features JSONB,
      expires_at TIMESTAMPTZ,
      reason TEXT NOT NULL,
      updated_by UUID NOT NULL REFERENCES users(id),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await sql(`ALTER TABLE saas_subscription_overrides
      ADD COLUMN IF NOT EXISTS max_users_per_restaurant INTEGER,
      ADD COLUMN IF NOT EXISTS custom_price_fcfa INTEGER,
      ADD COLUMN IF NOT EXISTS custom_features JSONB`);
    await sql(`CREATE TABLE IF NOT EXISTS saas_subscription_payments (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      owner_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      subscription_id UUID REFERENCES subscriptions(id) ON DELETE SET NULL,
      plan_name TEXT NOT NULL,
      amount_fcfa BIGINT NOT NULL CHECK (amount_fcfa > 0),
      payment_method TEXT NOT NULL
        CHECK (payment_method IN ('cash', 'mobile_money', 'bank_transfer', 'other')),
      reference TEXT,
      note TEXT,
      paid_at TIMESTAMPTZ NOT NULL,
      recorded_by UUID NOT NULL REFERENCES users(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await sql(`CREATE INDEX IF NOT EXISTS saas_subscription_payments_paid_at_idx
      ON saas_subscription_payments (paid_at DESC)`);
    await sql(`CREATE INDEX IF NOT EXISTS saas_subscription_payments_owner_paid_at_idx
      ON saas_subscription_payments (owner_id, paid_at DESC)`);
    await sql(`CREATE TABLE IF NOT EXISTS saas_support_tickets (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      subject TEXT NOT NULL,
      message TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','resolved')),
      priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await sql(`CREATE TABLE IF NOT EXISTS saas_support_replies (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      ticket_id UUID NOT NULL REFERENCES saas_support_tickets(id) ON DELETE CASCADE,
      author_id UUID NOT NULL REFERENCES users(id),
      message TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await sql(`CREATE TABLE IF NOT EXISTS saas_runtime_events (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      severity TEXT NOT NULL,
      category TEXT NOT NULL,
      message TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await sql(`CREATE TABLE IF NOT EXISTS inventory_items (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(), restaurant_id UUID NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
      name TEXT NOT NULL, unit TEXT NOT NULL, quantity NUMERIC(14,3) NOT NULL DEFAULT 0,
      min_quantity NUMERIC(14,3) NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(restaurant_id, name)
    )`);
    await sql(`CREATE TABLE IF NOT EXISTS inventory_movements (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(), item_id UUID NOT NULL REFERENCES inventory_items(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES users(id), quantity_delta NUMERIC(14,3) NOT NULL,
      reason TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await sql(`ALTER TABLE inventory_items ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT true, ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES users(id)`);
    await sql(`ALTER TABLE inventory_movements ADD COLUMN IF NOT EXISTS movement_type TEXT NOT NULL DEFAULT 'adjustment', ADD COLUMN IF NOT EXISTS service_day_id UUID, ADD COLUMN IF NOT EXISTS balance_after NUMERIC(14,3)`);
    await sql(`ALTER TABLE inventory_movements ADD COLUMN IF NOT EXISTS source_order_id UUID REFERENCES orders(id) ON DELETE SET NULL`);
    await sql(`CREATE TABLE IF NOT EXISTS inventory_service_days (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(), restaurant_id UUID NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
      service_date DATE NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('live','summary','mixed')),
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed')),
      opened_by UUID NOT NULL REFERENCES users(id), closed_by UUID REFERENCES users(id),
      opening_note TEXT, closing_note TEXT, opened_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), closed_at TIMESTAMPTZ,
      UNIQUE(restaurant_id,service_date)
    )`);
    await sql(`CREATE TABLE IF NOT EXISTS inventory_service_day_items (
      service_day_id UUID NOT NULL REFERENCES inventory_service_days(id) ON DELETE CASCADE,
      inventory_item_id UUID NOT NULL REFERENCES inventory_items(id) ON DELETE RESTRICT,
      opening_quantity NUMERIC(14,3) NOT NULL, closing_quantity NUMERIC(14,3),
      logged_usage_quantity NUMERIC(14,3) NOT NULL DEFAULT 0,
      reported_usage_quantity NUMERIC(14,3), variance_quantity NUMERIC(14,3),
      PRIMARY KEY(service_day_id,inventory_item_id)
    )`);
    await sql(`DO $$ BEGIN ALTER TABLE inventory_movements ADD CONSTRAINT inventory_movements_service_day_fk FOREIGN KEY(service_day_id) REFERENCES inventory_service_days(id) ON DELETE SET NULL; EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
    await sql(`CREATE INDEX IF NOT EXISTS inventory_movements_item_created_idx ON inventory_movements(item_id,created_at DESC)`);
    await sql(`CREATE INDEX IF NOT EXISTS inventory_movements_service_day_idx ON inventory_movements(service_day_id,created_at)`);
    await sql(`CREATE UNIQUE INDEX IF NOT EXISTS inventory_movements_order_recipe_once_idx ON inventory_movements(source_order_id,item_id) WHERE source_order_id IS NOT NULL AND movement_type='recipe_consumption'`);
    await sql(`CREATE INDEX IF NOT EXISTS inventory_service_days_restaurant_date_idx ON inventory_service_days(restaurant_id,service_date DESC)`);
    await sql(`CREATE TABLE IF NOT EXISTS menu_recipes (
      menu_item_id UUID NOT NULL REFERENCES menu_items(id) ON DELETE CASCADE,
      inventory_item_id UUID NOT NULL REFERENCES inventory_items(id) ON DELETE CASCADE,
      quantity NUMERIC(14,3) NOT NULL CHECK (quantity > 0), PRIMARY KEY(menu_item_id, inventory_item_id)
    )`);
    await sql(`CREATE TABLE IF NOT EXISTS restaurant_staff_permissions (
      restaurant_id UUID NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      permission TEXT NOT NULL, allowed BOOLEAN NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY(restaurant_id,user_id,permission)
    )`);
    await sql(`CREATE TABLE IF NOT EXISTS kitchen_stations (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(), restaurant_id UUID NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
      name TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE(restaurant_id,name)
    )`);
    await sql(`CREATE TABLE IF NOT EXISTS menu_item_kitchen_stations (
      menu_item_id UUID PRIMARY KEY REFERENCES menu_items(id) ON DELETE CASCADE,
      station_id UUID REFERENCES kitchen_stations(id) ON DELETE SET NULL
    )`);
    await sql(`CREATE TABLE IF NOT EXISTS order_item_kitchen_status (
      order_item_id UUID PRIMARY KEY REFERENCES order_items(id) ON DELETE CASCADE,
      station_id UUID REFERENCES kitchen_stations(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','in_progress','ready')),
      started_at TIMESTAMPTZ, ready_at TIMESTAMPTZ
    )`);
    await sql(`ALTER TABLE saas_subscription_payments ADD COLUMN IF NOT EXISTS voided_at TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS void_reason TEXT, ADD COLUMN IF NOT EXISTS corrected_by UUID REFERENCES users(id)`);
    await sql(`INSERT INTO subscription_plans
      (code, name, price_fcfa, max_restaurants, max_tables_per_restaurant,
       max_users_per_restaurant, features, is_active)
      VALUES
        ('discovery', 'Découverte', 5000, 2, 6, 6,
         '["qr_orders","service","cash_payment","mobile_money","basic_reports"]'::jsonb, true),
        ('pro', 'Pro', 10000, 5, 8, 8,
         '["qr_orders","service","cash_payment","mobile_money","full_reports","inventory","delivery","ai_suggestions"]'::jsonb, true),
        ('business', 'Business', 30000, NULL, NULL, NULL,
         '["qr_orders","service","cash_payment","mobile_money","full_reports","inventory","delivery","ai_suggestions","advanced_kds","custom_permissions"]'::jsonb, true)
      ON CONFLICT (code) DO UPDATE SET
        name = EXCLUDED.name,
        price_fcfa = EXCLUDED.price_fcfa,
        max_restaurants = EXCLUDED.max_restaurants,
        max_tables_per_restaurant = EXCLUDED.max_tables_per_restaurant,
        max_users_per_restaurant = EXCLUDED.max_users_per_restaurant,
        features = EXCLUDED.features,
        is_active = true`);
    await sql(`UPDATE subscription_plans SET is_active = false WHERE code = 'free'`);
    await sql(`UPDATE subscriptions AS s
      SET plan_id = discovery.id, status = 'expired', trial_ends_at = NULL,
          current_period_end = NULL
      FROM subscription_plans AS old_plan, subscription_plans AS discovery
      WHERE s.plan_id = old_plan.id AND old_plan.code = 'free'
        AND discovery.code = 'discovery'`);
    try {
      await sql(`CREATE TABLE IF NOT EXISTS driver_locations (
        user_id UUID PRIMARY KEY REFERENCES users(id),
        restaurant_id UUID NOT NULL REFERENCES restaurants(id),
        lat DOUBLE PRECISION NOT NULL, lng DOUBLE PRECISION NOT NULL,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )`);
    } catch (err) { if (isTransientDatabaseError(err)) throw err; console.warn("driver_locations:", err); }
    try {
      await sql(`CREATE TABLE IF NOT EXISTS driver_availability (
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        restaurant_id UUID NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
        is_online BOOLEAN NOT NULL DEFAULT false,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (user_id, restaurant_id)
      )`);
    } catch (err) { if (isTransientDatabaseError(err)) throw err; console.warn("driver_availability:", err); }
    try {
      await sql(`CREATE TABLE IF NOT EXISTS driver_location_points (
        id BIGSERIAL PRIMARY KEY,
        driver_id UUID NOT NULL REFERENCES users(id),
        restaurant_id UUID NOT NULL REFERENCES restaurants(id),
        order_id UUID REFERENCES orders(id) ON DELETE SET NULL,
        lat DOUBLE PRECISION NOT NULL, lng DOUBLE PRECISION NOT NULL,
        recorded_at TIMESTAMPTZ DEFAULT NOW()
      )`);
      await sql(`CREATE INDEX IF NOT EXISTS driver_location_points_order_idx
        ON driver_location_points (order_id, recorded_at)`);
      await sql(`DELETE FROM driver_location_points WHERE recorded_at < NOW() - INTERVAL '7 days'`);
    } catch (err) { if (isTransientDatabaseError(err)) throw err; console.warn("driver_location_points:", err); }
    try {
      await sql(`CREATE TABLE IF NOT EXISTS push_subscriptions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id),
        restaurant_id UUID REFERENCES restaurants(id),
        endpoint TEXT NOT NULL UNIQUE, p256dh TEXT NOT NULL, auth TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )`);
      // Un client invité n'a pas de compte : l'abonnement est lié à la commande suivie.
      await sql(`ALTER TABLE push_subscriptions ALTER COLUMN user_id DROP NOT NULL`);
      await sql(`ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS order_id UUID REFERENCES orders(id) ON DELETE CASCADE`);
      await sql(`CREATE INDEX IF NOT EXISTS push_subscriptions_order_idx ON push_subscriptions (order_id)`);
    } catch (err) { if (isTransientDatabaseError(err)) throw err; console.warn("push_subscriptions:", err); }
    try {
      await sql(`CREATE TABLE IF NOT EXISTS password_reset_tokens (
        token_hash TEXT PRIMARY KEY,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at TIMESTAMPTZ NOT NULL,
        used_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      await sql(`ALTER TABLE password_reset_tokens ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0`);
      await sql(`ALTER TABLE password_reset_tokens ADD COLUMN IF NOT EXISTS verified_token_hash TEXT`);
      await sql(`CREATE INDEX IF NOT EXISTS password_reset_tokens_user_created_idx
        ON password_reset_tokens (user_id, created_at DESC)`);
    } catch (err) { if (isTransientDatabaseError(err)) throw err; console.warn("password_reset_tokens:", err); }
    try {
      await sql(`CREATE TABLE IF NOT EXISTS customer_login_codes (
        token_hash TEXT PRIMARY KEY,
        email TEXT NOT NULL,
        purpose TEXT NOT NULL CHECK (purpose IN ('signup','login')),
        full_name TEXT,
        phone TEXT,
        order_id UUID REFERENCES orders(id) ON DELETE SET NULL,
        remember BOOLEAN NOT NULL DEFAULT true,
        attempts INTEGER NOT NULL DEFAULT 0,
        expires_at TIMESTAMPTZ NOT NULL,
        used_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      await sql(`CREATE INDEX IF NOT EXISTS customer_login_codes_email_created_idx
        ON customer_login_codes (lower(email), created_at DESC)`);
    } catch (err) { if (isTransientDatabaseError(err)) throw err; console.warn("customer_login_codes:", err); }
    try {
      await sql(`CREATE TABLE IF NOT EXISTS email_verification_tokens (
        token_hash TEXT PRIMARY KEY,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at TIMESTAMPTZ NOT NULL,
        used_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      await sql(`CREATE INDEX IF NOT EXISTS email_verification_tokens_user_created_idx
        ON email_verification_tokens (user_id, created_at DESC)`);
    } catch (err) { if (isTransientDatabaseError(err)) throw err; console.warn("email_verification_tokens:", err); }
    // delivery extras
    try {
      await sql(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_phone TEXT`);
      await sql(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_note TEXT`);
      await sql(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS dispatched_at TIMESTAMPTZ`);
      await sql(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS pickup_started_at TIMESTAMPTZ`);
      await sql(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ`);
      await sql(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_driver_id UUID REFERENCES users(id) ON DELETE SET NULL`);
      await sql(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_driver_name TEXT`);
      await sql(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS route_distance_m INTEGER`);
      await sql(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS route_duration_s INTEGER`);
      await sql(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_code TEXT`);
      await sql(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_proof_photo TEXT`);
      await sql(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_proof_at TIMESTAMPTZ`);
    } catch (err) { if (isTransientDatabaseError(err)) throw err; console.warn("delivery extras migration:", err); }
    // Livraisons : tarif par distance, paie du livreur, dépenses, sessions, profil livreur.
    try {
      await sql(`ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS delivery_base_km NUMERIC(4,1) NOT NULL DEFAULT 2.5`);
      await sql(`ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS delivery_per_km_fcfa INTEGER NOT NULL DEFAULT 150`);
      await sql(`ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS delivery_night_surcharge_fcfa INTEGER NOT NULL DEFAULT 0`);
      await sql(`ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS delivery_round_step_fcfa INTEGER NOT NULL DEFAULT 25`);
      await sql(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_distance_km NUMERIC(6,2)`);
      await sql(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_fee_fcfa INTEGER NOT NULL DEFAULT 0`);
      await sql(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_surcharge_fcfa INTEGER NOT NULL DEFAULT 0`);
      await sql(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS driver_earning_fcfa INTEGER`);
      await sql(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS driver_pay_percent INTEGER`);
      await sql(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS driver_provision_fcfa INTEGER`);
      await sql(`CREATE TABLE IF NOT EXISTS driver_profiles (
        user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        city TEXT NOT NULL DEFAULT '',
        districts TEXT,
        vehicle_type TEXT NOT NULL DEFAULT 'moto',
        vehicle_model TEXT,
        vehicle_plate TEXT,
        id_number TEXT,
        license_expiry DATE,
        insurance_expiry DATE,
        technical_control_expiry DATE,
        vignette_expiry DATE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      await sql(`ALTER TABLE driver_profiles ADD COLUMN IF NOT EXISTS id_expiry DATE`);
      await sql(`ALTER TABLE driver_profiles ADD COLUMN IF NOT EXISTS license_number TEXT`);
      await sql(`ALTER TABLE driver_profiles ADD COLUMN IF NOT EXISTS cni_photo TEXT`);
      await sql(`ALTER TABLE driver_profiles ADD COLUMN IF NOT EXISTS license_photo TEXT`);
      await sql(`ALTER TABLE driver_profiles ADD COLUMN IF NOT EXISTS is_approved BOOLEAN NOT NULL DEFAULT FALSE`);
      await sql(`ALTER TABLE driver_profiles ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ`);
      await sql(`ALTER TABLE driver_profiles ADD COLUMN IF NOT EXISTS approved_by UUID REFERENCES users(id) ON DELETE SET NULL`);
      await sql(`ALTER TABLE driver_profiles ADD COLUMN IF NOT EXISTS approval_note TEXT`);
      await sql(`CREATE TABLE IF NOT EXISTS driver_pay_settings (
        restaurant_id UUID NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        pay_percent INTEGER CHECK (pay_percent IS NULL OR (pay_percent >= 0 AND pay_percent <= 100)),
        provision_per_course_fcfa INTEGER NOT NULL DEFAULT 50,
        updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (restaurant_id, user_id)
      )`);
      await sql(`CREATE TABLE IF NOT EXISTS driver_expenses (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        restaurant_id UUID NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        category TEXT NOT NULL CHECK (category IN ('fuel','food','maintenance','other')),
        amount_fcfa INTEGER NOT NULL CHECK (amount_fcfa > 0),
        note TEXT,
        receipt_photo TEXT,
        spent_at DATE NOT NULL DEFAULT (NOW() AT TIME ZONE 'Africa/Douala')::date,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      await sql(`CREATE INDEX IF NOT EXISTS driver_expenses_restaurant_user_date_idx ON driver_expenses (restaurant_id, user_id, spent_at DESC)`);
      await sql(`CREATE TABLE IF NOT EXISTS driver_sessions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        restaurant_id UUID NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
        driver_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        ended_at TIMESTAMPTZ,
        status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
        closing_note TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      await sql(`CREATE UNIQUE INDEX IF NOT EXISTS driver_sessions_one_open_idx ON driver_sessions (restaurant_id, driver_id) WHERE status = 'open'`);
      await sql(`CREATE INDEX IF NOT EXISTS driver_sessions_driver_started_idx ON driver_sessions (driver_id, started_at DESC)`);
      await sql(`CREATE TABLE IF NOT EXISTS driver_cash_handovers (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        restaurant_id UUID NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
        driver_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        session_id UUID REFERENCES driver_sessions(id) ON DELETE SET NULL,
        amount_fcfa INTEGER NOT NULL CHECK (amount_fcfa > 0),
        note TEXT,
        created_by UUID NOT NULL REFERENCES users(id),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        confirmed_at TIMESTAMPTZ,
        confirmed_by UUID REFERENCES users(id) ON DELETE SET NULL
      )`);
      await sql(`CREATE INDEX IF NOT EXISTS driver_cash_handovers_restaurant_created_idx ON driver_cash_handovers (restaurant_id, created_at DESC)`);
    } catch (err) { if (isTransientDatabaseError(err)) throw err; console.warn("delivery finance migration:", err); }
    console.log("Database schema migration complete.");
  }

  /* ====================================================================
     Middleware CORS — autorise le front Cloudflare Pages (même domaine)
     et localhost pour le dev
     ==================================================================== */
  app.use("/api/*", cors({
    origin: (origin) => origin || "*",
    credentials: true,
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization"],
  }));

  const isAllowlistedAdmin = async (userId: string) => {
    if (superAdminEmails.size === 0) return false;
    const users = await sql<{ email: string | null }[]>(
      `SELECT email FROM users WHERE id = $1::uuid LIMIT 1`,
      [userId],
    );
    return Boolean(users[0]?.email && superAdminEmails.has(users[0].email.toLowerCase()));
  };

  const isSuperAdmin = async (userId: string) => {
    if (!await isAllowlistedAdmin(userId)) return false;
    const users = await sql<{ is_active: boolean }[]>(
      `SELECT is_active FROM users WHERE id = $1::uuid LIMIT 1`,
      [userId],
    );
    return users[0]?.is_active === true;
  };

  const recordSaasUsage = async (userId: string, restaurantId?: string) => {
    try {
      await sql(
        `INSERT INTO saas_usage_daily (user_id, activity_date, action_count, last_active_at)
         VALUES ($1::uuid, CURRENT_DATE, 1, NOW())
         ON CONFLICT (user_id, activity_date)
         DO UPDATE SET action_count = saas_usage_daily.action_count + 1,
                       last_active_at = NOW()`,
        [userId],
      );
      if (restaurantId) {
        await sql(
          `INSERT INTO saas_restaurant_usage_daily
             (restaurant_id, activity_date, action_count, last_active_at)
           VALUES ($1::uuid, CURRENT_DATE, 1, NOW())
           ON CONFLICT (restaurant_id, activity_date)
           DO UPDATE SET action_count = saas_restaurant_usage_daily.action_count + 1,
                         last_active_at = NOW()`,
          [restaurantId],
        );
      }
    } catch (error) {
      console.error("Could not record aggregated SaaS usage:", error);
    }
  };

  const enforceRestaurantAccess = async (
    userId: string,
    restaurantId: string,
    isOwner: boolean,
  ) => {
    const restaurants = await sql<{ owner_id: string; is_active: boolean }[]>(
      `SELECT owner_id, is_active FROM restaurants
       WHERE id = $1::uuid AND deleted_at IS NULL LIMIT 1`,
      [restaurantId],
    );
    const restaurant = restaurants[0];
    if (!restaurant || !restaurant.is_active) return false;
    if (restaurant.owner_id === userId && isOwner) return true;
    const memberships = await sql<{ id: string }[]>(
      `SELECT id FROM restaurant_staff
       WHERE restaurant_id = $1::uuid AND user_id = $2::uuid AND deleted_at IS NULL LIMIT 1`,
      [restaurantId, userId],
    );
    return memberships.length > 0;
  };

  type OwnerPlan = {
    code: string;
    name: string;
    max_restaurants: number | null;
    max_tables_per_restaurant: number | null;
    max_users_per_restaurant: number | null;
    price_fcfa: number | null;
    features: string[] | string | null;
    status: string;
    trial_ends_at: string | null;
    current_period_end: string | null;
  };

  const loadOwnerPlan = async (ownerId: string): Promise<OwnerPlan | null> => {
    const plans = await sql<OwnerPlan[]>(
      `SELECT p.code, p.name,
        CASE WHEN o.owner_id IS NOT NULL AND (o.expires_at IS NULL OR o.expires_at > NOW())
                  AND o.max_restaurants IS NOT NULL
             THEN o.max_restaurants ELSE p.max_restaurants END AS max_restaurants,
        CASE WHEN o.owner_id IS NOT NULL AND (o.expires_at IS NULL OR o.expires_at > NOW())
                  AND o.max_tables_per_restaurant IS NOT NULL
             THEN o.max_tables_per_restaurant ELSE p.max_tables_per_restaurant END AS max_tables_per_restaurant,
        CASE WHEN o.owner_id IS NOT NULL AND (o.expires_at IS NULL OR o.expires_at > NOW())
                  AND o.max_users_per_restaurant IS NOT NULL
             THEN o.max_users_per_restaurant ELSE p.max_users_per_restaurant END AS max_users_per_restaurant,
        CASE WHEN o.custom_price_fcfa IS NOT NULL
                  AND (o.expires_at IS NULL OR o.expires_at > NOW())
        THEN o.custom_price_fcfa ELSE p.price_fcfa END AS price_fcfa,
        CASE WHEN o.custom_features IS NOT NULL
                   AND (o.expires_at IS NULL OR o.expires_at > NOW())
             THEN o.custom_features ELSE p.features END AS features,
        s.status, s.trial_ends_at, s.current_period_end
       FROM subscriptions s
       JOIN subscription_plans p ON p.id = s.plan_id
       LEFT JOIN saas_subscription_overrides o ON o.owner_id = s.owner_id
       WHERE s.owner_id = $1::uuid AND p.is_active = true
       ORDER BY s.created_at DESC LIMIT 1`,
      [ownerId],
    );
    return plans[0] ?? null;
  };

  // Le plan d'un propriétaire change rarement : on le garde 30 s.
  const getOwnerPlan = (ownerId: string): Promise<OwnerPlan | null> =>
    readThroughCache(`plan:${ownerId}`, SHORT_CACHE_TTL_MS, () => loadOwnerPlan(ownerId));

  // Le propriétaire d'un restaurant ne change jamais : on le garde 30 s.
  const getRestaurantOwnerId = (restaurantId: string): Promise<string | null> =>
    readThroughCache(`owner:${restaurantId}`, SHORT_CACHE_TTL_MS, async () => {
      const owners = await sql<{ owner_id: string }[]>(
        `SELECT owner_id FROM restaurants WHERE id = $1::uuid AND deleted_at IS NULL LIMIT 1`,
        [restaurantId],
      );
      return owners[0]?.owner_id ?? null;
    });

  /* ── Lectures réutilisées par l'écran propriétaire ─────────────────── */
  // Elles servent aux actions unitaires et à l'appel groupé
  // `dashboard.ownerBootstrap`, pour ne pas écrire deux fois le même SQL.
  const listMyRestaurants = (userId: string) =>
    sql(`
        SELECT r.id, r.name, r.description, r.address, r.phone, r.is_active, r.created_at,
                -- Un logo en base64 peut peser des centaines de Ko. On ne l'envoie
                -- pas dans les listes (rechargées souvent) : la page Réglages
                -- demande le logo complet avec restaurants.getSettings.
                CASE WHEN length(r.logo_url) <= 4000 THEN r.logo_url ELSE NULL END AS logo_url,
                r.latitude, r.longitude, r.landmark,
                r.momo_active, r.momo_number, r.momo_name,
                r.om_active, r.om_number, r.om_name,
                r.cash_active, r.payment_instructions,
                r.accepting_orders, r.delivery_enabled, r.pickup_enabled,
                r.delivery_fee_fcfa, r.delivery_eta_min,
                r.delivery_base_km, r.delivery_per_km_fcfa, r.delivery_night_surcharge_fcfa, r.delivery_round_step_fcfa,
                (r.owner_id = $1::uuid) as is_owner
         FROM restaurants r
         WHERE (r.owner_id = $1::uuid OR r.id IN (
           SELECT restaurant_id FROM restaurant_staff WHERE user_id = $1::uuid AND deleted_at IS NULL
         )) AND r.deleted_at IS NULL AND r.is_active = true
         ORDER BY r.created_at DESC`,
      [userId]
    );

  const listRestaurantMembers = (restaurantId: string) =>
    sql(
        `SELECT 'owner-' || r.owner_id as id, 'owner' as role, u.full_name, u.email, u.phone, u.avatar_url, u.id::text as user_id, true as is_owner
         FROM restaurants r JOIN users u ON r.owner_id = u.id WHERE r.id = $1::uuid
         UNION ALL
         SELECT rs.id::text, rs.role::text, u.full_name, u.email, u.phone, u.avatar_url, u.id::text, false
         FROM restaurant_staff rs JOIN users u ON rs.user_id = u.id JOIN restaurants r ON rs.restaurant_id = r.id
         WHERE rs.restaurant_id = $1::uuid AND rs.deleted_at IS NULL AND rs.user_id != r.owner_id`,
        [restaurantId]
    );

  // Le plan d'un propriétaire, mis en forme pour l'écran.
  const buildEffectivePlan = async (planOwnerId: string) => {
    const plan = await getOwnerPlan(planOwnerId);
    if (!plan) {
      return {
        planCode: "discovery", planName: "Découverte",
        maxRestaurants: 2, maxTablesPerRestaurant: 6, maxUsersPerRestaurant: 6,
        status: "expired", inTrial: false, trialDaysLeft: 0, readOnly: true,
        hasDelivery: false, hasFullReports: false, hasInventory:false, hasAiSuggestions:false, hasAdvancedKds:false, hasCustomPermissions:false,
      };
    }
    const now = Date.now();
    const trialEndsAt = plan.trial_ends_at ? new Date(plan.trial_ends_at) : null;
    const inTrial = plan.status === "trial" && trialEndsAt != null && trialEndsAt.getTime() > now;
    const active = isPlanActive(plan);
    const status = active ? plan.status : plan.status === "cancelled" ? "cancelled" : "expired";
    const trialDaysLeft = inTrial && trialEndsAt
      ? Math.ceil((trialEndsAt.getTime() - now) / (1000 * 60 * 60 * 24))
      : 0;
    return {
      planCode: plan.code,
      planName: plan.name,
      priceFcfa: plan.price_fcfa ?? 0,
      maxRestaurants: plan.max_restaurants ?? -1,
      maxTablesPerRestaurant: plan.max_tables_per_restaurant ?? -1,
      maxUsersPerRestaurant: plan.max_users_per_restaurant ?? -1,
      status, inTrial, trialEndsAt: trialEndsAt?.getTime(), trialDaysLeft,
      readOnly: !active,
      features: planFeatures(plan),
      hasDelivery: hasPlanFeature(plan, "delivery"),
      hasFullReports: hasPlanFeature(plan, "full_reports"),
      hasInventory: hasPlanFeature(plan, "inventory"),
      hasAiSuggestions: hasPlanFeature(plan, "ai_suggestions"),
      hasAdvancedKds: hasPlanFeature(plan, "advanced_kds"),
      hasCustomPermissions: hasPlanFeature(plan, "custom_permissions"),
      currentPeriodEnd: plan.current_period_end ? new Date(plan.current_period_end).getTime() : undefined,
    };
  };

  const planFeatures = (plan: OwnerPlan | null): string[] => {
    if (!plan?.features) return [];
    if (Array.isArray(plan.features)) return plan.features.filter((feature) => typeof feature === "string");
    try {
      const parsed: unknown = JSON.parse(plan.features);
      return Array.isArray(parsed) ? parsed.filter((feature): feature is string => typeof feature === "string") : [];
    } catch (error) {
      console.error("Could not parse subscription feature entitlements:", error);
      return [];
    }
  };

  const hasPlanFeature = (plan: OwnerPlan | null, feature: string) => planFeatures(plan).includes(feature);

  const isPlanActive = (plan: OwnerPlan | null): boolean => {
    if (!plan) return false;
    const now = Date.now();
    if (plan.status === "trial") {
      return Boolean(plan.trial_ends_at && new Date(plan.trial_ends_at).getTime() > now);
    }
    if (plan.status === "active") {
      return !plan.current_period_end || new Date(plan.current_period_end).getTime() > now;
    }
    return false;
  };

  const getMaxTablesForRestaurant = async (restaurantId: string) => {
    const owners = await sql<{ owner_id: string }[]>(
      `SELECT owner_id FROM restaurants WHERE id = $1::uuid AND deleted_at IS NULL`,
      [restaurantId],
    );
    const plan = owners[0] ? await getOwnerPlan(owners[0].owner_id) : null;
    return plan ? plan.max_tables_per_restaurant ?? -1 : 0;
  };

  const getStaffRoleQuotaError = async (
    restaurantId: string,
    userId: string,
    ownerPlan: OwnerPlan,
    previousRole: string,
    nextRole: string,
  ) => {
    if (ownerPlan.code !== "discovery" || previousRole !== "delivery" || nextRole === "delivery") {
      return null;
    }
    const usage = await sql<{ count: number }[]>(
      `SELECT COUNT(DISTINCT user_id)::int AS count FROM restaurant_staff
       WHERE restaurant_id = $1::uuid AND deleted_at IS NULL
         AND user_id <> $2::uuid
         AND user_id <> (SELECT owner_id FROM restaurants WHERE id = $1::uuid)
         AND role <> 'delivery'::staff_role`,
      [restaurantId, userId],
    );
    const maxUsers = ownerPlan.max_users_per_restaurant ?? -1;
    return maxUsers >= 0 && usage[0].count >= maxUsers
      ? `La limite de votre abonnement est de ${maxUsers} utilisateur(s) par restaurant, propriétaire exclu.`
      : null;
  };

  app.use("/api/actions/*", async (c, next) => {
    const sessionToken = await verifyToken(getCookie(c, "chopmboa_session"));
    // Un jeton client (espace marketplace) ne donne aucun accès aux actions pro.
    const payload = sessionToken?.scope === "customer" ? null : sessionToken;
    const isAdminAction = c.req.path.startsWith("/api/actions/superAdmin.");
    if (payload) {
      const activeUsers = await sql<{ id: string }[]>(
        `SELECT id FROM users WHERE id = $1::uuid AND is_active = true LIMIT 1`,
        [payload.sub],
      );
      if (!activeUsers.length) {
        return c.json({ error: "Ce compte est désactivé." }, 401);
      }
    }
    const superAdmin = payload ? await isSuperAdmin(payload.sub) : false;
    if (superAdmin && !isAdminAction) {
      return c.json(
        { error: "Le compte super-admin ne peut pas accéder aux données opérationnelles des restaurants." },
        403,
      );
    }
    let usageRestaurantId: string | undefined;
    if (payload && !superAdmin && !isAdminAction && c.req.header("content-type")?.includes("application/json")) {
      const body = await c.req.raw.clone().json() as { restaurantId?: string };
      if (body.restaurantId) {
        usageRestaurantId = body.restaurantId;
        const access = await enforceRestaurantAccess(payload.sub, body.restaurantId, true);
        if (!access) {
          return c.json({ error: "Accès à ce restaurant refusé ou établissement désactivé." }, 403);
        }
      }
    }
    if (payload && !superAdmin && !isAdminAction && c.req.method === "POST") {
      await recordSaasUsage(payload.sub, usageRestaurantId);
    }
    if (payload && !superAdmin) {
      const route = c.req.path.split("/api/actions/")[1] ?? "";
      const permissions: Record<string,string> = {
        "orders.markPaid":"cashier.collect_payment", "orders.setStatus":"kitchen.update_order",
        "orders.create":"orders.create",
        "menu.createItem":"menu.manage", "menu.updateItem":"menu.manage", "menu.deleteItem":"menu.manage",
        "menu.createCategory":"menu.manage", "tables.create":"tables.manage", "tables.remove":"tables.manage",
        "staff.createAndAssign":"staff.manage", "staff.update":"staff.manage", "staff.remove":"staff.manage",
        "inventory.create":"inventory.manage", "inventory.updateItem":"inventory.manage", "inventory.adjust":"inventory.manage",
        "inventory.move":"inventory.manage", "inventory.openDay":"inventory.manage", "inventory.closeDay":"inventory.manage", "inventory.setRecipe":"inventory.manage",
        "kitchen.updateItem":"kitchen.update_order",
        "kitchen.createStation":"kitchen.manage", "kitchen.routeMenuItem":"kitchen.manage",
      };
      const permission = permissions[route];
      let permissionRestaurantId = usageRestaurantId;
      if (permission && !permissionRestaurantId) {
        const body = await c.req.raw.clone().json() as {orderId?:string;itemId?:string;id?:string;tableId?:string;staffId?:string;restaurantId?:string};
        permissionRestaurantId = body.restaurantId;
        if (!permissionRestaurantId && (route === "orders.markPaid" || route === "orders.setStatus") && body.orderId) permissionRestaurantId = (await sql<{restaurant_id:string}[]>(`SELECT restaurant_id FROM orders WHERE id=$1::uuid`,[body.orderId]))[0]?.restaurant_id;
        if (!permissionRestaurantId && route.startsWith("menu.") && (body.itemId || body.id)) permissionRestaurantId = (await sql<{restaurant_id:string}[]>(`SELECT restaurant_id FROM menu_items WHERE id=$1::uuid`,[body.itemId ?? body.id]))[0]?.restaurant_id;
        if (!permissionRestaurantId && route === "tables.remove" && body.tableId) permissionRestaurantId = (await sql<{restaurant_id:string}[]>(`SELECT restaurant_id FROM restaurant_tables WHERE id=$1::uuid`,[body.tableId]))[0]?.restaurant_id;
      }
      if (permission && permissionRestaurantId) {
        const owners = await sql<{owner_id:string}[]>(`SELECT owner_id FROM restaurants WHERE id=$1::uuid`,[permissionRestaurantId]);
        if (owners[0]?.owner_id !== payload.sub) {
          const plan = owners[0] ? await getOwnerPlan(owners[0].owner_id) : null;
          if (!hasPlanFeature(plan,"custom_permissions")) {
            await next();
            return;
          }
          const override = await sql<{allowed:boolean}[]>(`SELECT allowed FROM restaurant_staff_permissions WHERE restaurant_id=$1::uuid AND user_id=$2::uuid AND permission=$3`,[permissionRestaurantId,payload.sub,permission]);
          const roles = await sql<{role:string}[]>(`SELECT role::text FROM restaurant_staff WHERE restaurant_id=$1::uuid AND user_id=$2::uuid AND deleted_at IS NULL`,[permissionRestaurantId,payload.sub]);
          const role = roles[0]?.role;
          const defaultAllowed = role === "manager" || (role === "cashier" && permission === "cashier.collect_payment") || (role === "kitchen" && permission === "kitchen.update_order") || (role === "delivery" && route === "orders.setStatus") || (role === "waiter" && permission === "orders.create");
          const allowed = override[0]?.allowed ?? defaultAllowed;
          if (!allowed) return c.json({error:"Cette action n’est pas autorisée pour votre compte."},403);
        }
      }
    }
    await next();
  });

  app.onError((err, c) => {
    const requestError = err as Error & { code?: string };
    const isAbortedHttpRequest = c.req.raw.signal.aborted || (
      requestError.code === "ECONNRESET" &&
      (requestError.message.toLowerCase() === "aborted" || requestError.stack?.includes("abortIncoming") === true)
    );
    if (isAbortedHttpRequest) {
      // Le client a fermé la requête (navigation, délai navigateur ou réseau).
      // Ne pas la présenter comme une panne Neon ni polluer les logs au démarrage.
      return new Response(null, { status: 499 });
    }
    void sql(`INSERT INTO saas_runtime_events (severity, category, message) VALUES ($1, $2, $3)`, [
      isTransientDatabaseError(err) ? "warning" : "error", "http_exception", `${c.req.method} ${new URL(c.req.url).pathname}: ${err.message}`.slice(0, 2000),
    ]).catch(() => undefined);
    if (isTransientDatabaseError(err)) {
      console.error("Neon database is temporarily unreachable:", err);
      return c.json(
        { error: "La base de données est temporairement indisponible. Réessayez dans quelques instants." },
        503,
      );
    }
    console.error("Hono error:", err);
    return c.json({ error: "Internal Server Error", details: err.message }, 500);
  });

  /* ====================================================================
     Routes
     ==================================================================== */

  app.get("/api/health", async (c) => {
    try {
      await sql("SELECT 1");
      return c.json({ ok: true, database: "connected" });
    } catch (error) {
      console.error("Database health check failed:", error);
      return c.json(
        {
          ok: false,
          database: "unavailable",
          error: "Connexion à Neon temporairement indisponible. Vérifiez le réseau puis réessayez.",
        },
        503,
      );
    }
  });

  app.get("/api/marketplace", async (c) => {
    type MarketplaceRow = {
      restaurantId: string;
      ownerId: string;
      restaurantName: string;
      restaurantDescription: string | null;
      restaurantAddress: string | null;
      restaurantLogoUrl: string | null;
      restaurantPhone: string | null;
      restaurantLandmark: string | null;
      acceptingOrders: boolean;
      deliveryEnabled: boolean;
      pickupEnabled: boolean;
      deliveryFeeFcfa: number | string;
      deliveryBaseKm?: number | string | null;
      deliveryPerKmFcfa?: number | string | null;
      deliveryNightSurchargeFcfa?: number | string | null;
      deliveryRoundStepFcfa?: number | string | null;
      deliveryEtaMin: number | string;
      cashActive: boolean;
      momoActive: boolean;
      omActive: boolean;
      paymentInstructions: string | null;
      momoNumber: string | null;
      momoName: string | null;
      omNumber: string | null;
      omName: string | null;
      averageRating: number | string | null;
      reviewCount: number | string;
      latitude: number | string | null;
      longitude: number | string | null;
      menuItemId: string | null;
      menuItemName: string | null;
      menuItemDescription: string | null;
      menuItemPriceFcfa: number | string | null;
      menuItemImageUrl: string | null;
    };
    const rows = await sql<MarketplaceRow[]>(
      `SELECT r.id AS "restaurantId", r.owner_id AS "ownerId", r.name AS "restaurantName",
              r.description AS "restaurantDescription", r.address AS "restaurantAddress",
              CASE WHEN ROW_NUMBER() OVER (PARTITION BY r.id ORDER BY m.name NULLS FIRST, m.id) = 1
                   AND length(r.logo_url) <= 160000 THEN r.logo_url ELSE NULL END AS "restaurantLogoUrl",
              r.phone AS "restaurantPhone", r.landmark AS "restaurantLandmark",
              r.accepting_orders AS "acceptingOrders", r.delivery_enabled AS "deliveryEnabled",
              r.pickup_enabled AS "pickupEnabled", r.delivery_fee_fcfa AS "deliveryFeeFcfa",
              r.delivery_base_km AS "deliveryBaseKm", r.delivery_per_km_fcfa AS "deliveryPerKmFcfa",
              r.delivery_night_surcharge_fcfa AS "deliveryNightSurchargeFcfa", r.delivery_round_step_fcfa AS "deliveryRoundStepFcfa",
              r.delivery_eta_min AS "deliveryEtaMin", r.cash_active AS "cashActive",
              r.momo_active AS "momoActive", r.om_active AS "omActive",
              r.payment_instructions AS "paymentInstructions", r.momo_number AS "momoNumber",
              r.momo_name AS "momoName", r.om_number AS "omNumber", r.om_name AS "omName",
              reviews.average_rating AS "averageRating", COALESCE(reviews.review_count, 0) AS "reviewCount",
              r.latitude, r.longitude,
              m.id AS "menuItemId", m.name AS "menuItemName",
              m.description AS "menuItemDescription", m.price_fcfa AS "menuItemPriceFcfa",
              CASE WHEN length(m.image_url) <= 160000 THEN m.image_url ELSE NULL END AS "menuItemImageUrl"
       FROM restaurants r
       LEFT JOIN menu_items m
         ON m.restaurant_id = r.id AND m.deleted_at IS NULL AND m.is_available = true
       LEFT JOIN (
         SELECT restaurant_id, ROUND(AVG(rating)::numeric, 1) AS average_rating, COUNT(*)::int AS review_count
         FROM marketplace_reviews GROUP BY restaurant_id
       ) reviews ON reviews.restaurant_id = r.id
       WHERE r.deleted_at IS NULL AND r.is_active = true
       ORDER BY r.name ASC, m.name ASC`,
    );
    const restaurants = new Map<
      string,
      {
        id: string;
        ownerId: string;
        name: string;
        description: string | null;
        address: string | null;
        logoUrl: string | null;
        phone: string | null;
        landmark: string | null;
        acceptingOrders: boolean;
        deliveryEnabled: boolean;
        pickupEnabled: boolean;
        deliveryFeeFcfa: number;
        deliveryBaseKm: number;
        deliveryPerKmFcfa: number;
        deliveryNightSurchargeFcfa: number;
        deliveryRoundStepFcfa: number;
        deliveryEtaMin: number;
        cashActive: boolean;
        momoActive: boolean;
        omActive: boolean;
        paymentInstructions: string | null;
        momoNumber: string | null;
        momoName: string | null;
        omNumber: string | null;
        omName: string | null;
        averageRating: number | null;
        reviewCount: number;
        latitude: number | null;
        longitude: number | null;
        menuItems: {
          id: string;
          name: string;
          description: string | null;
          priceFcfa: number;
          imageUrl: string | null;
        }[];
      }
    >();

    for (const row of rows) {
      let restaurant = restaurants.get(row.restaurantId);
      if (!restaurant) {
        const latitude = row.latitude == null ? null : Number(row.latitude);
        const longitude = row.longitude == null ? null : Number(row.longitude);
        restaurant = {
          id: row.restaurantId,
          ownerId: row.ownerId,
          name: row.restaurantName,
          description: row.restaurantDescription,
          address: row.restaurantAddress,
          logoUrl: row.restaurantLogoUrl,
          phone: row.restaurantPhone,
          landmark: row.restaurantLandmark,
          acceptingOrders: row.acceptingOrders ?? true,
          deliveryEnabled: row.deliveryEnabled ?? true,
          pickupEnabled: row.pickupEnabled ?? true,
          deliveryFeeFcfa: Number(row.deliveryFeeFcfa ?? 0),
          deliveryBaseKm: Number(row.deliveryBaseKm ?? 2.5),
          deliveryPerKmFcfa: Number(row.deliveryPerKmFcfa ?? 150),
          deliveryNightSurchargeFcfa: Number(row.deliveryNightSurchargeFcfa ?? 0),
          deliveryRoundStepFcfa: Number(row.deliveryRoundStepFcfa ?? 25),
          deliveryEtaMin: Number(row.deliveryEtaMin ?? 45),
          cashActive: row.cashActive ?? true,
          momoActive: row.momoActive ?? false,
          omActive: row.omActive ?? false,
          paymentInstructions: row.paymentInstructions,
          momoNumber: row.momoNumber,
          momoName: row.momoName,
          omNumber: row.omNumber,
          omName: row.omName,
          averageRating: row.averageRating == null ? null : Number(row.averageRating),
          reviewCount: Number(row.reviewCount ?? 0),
          latitude:
            latitude != null && Number.isFinite(latitude) && Math.abs(latitude) <= 90
              ? latitude
              : null,
          longitude:
            longitude != null && Number.isFinite(longitude) && Math.abs(longitude) <= 180
              ? longitude
              : null,
          menuItems: [],
        };
        restaurants.set(row.restaurantId, restaurant);
      }
      if (row.menuItemId && row.menuItemName) {
        restaurant.menuItems.push({
          id: row.menuItemId,
          name: row.menuItemName,
          description: row.menuItemDescription,
          priceFcfa: Number(row.menuItemPriceFcfa ?? 0),
          imageUrl: row.menuItemImageUrl,
        });
      }
    }

    const publicRestaurants = await Promise.all([...restaurants.values()].map(async (restaurant) => {
      const plan = await getOwnerPlan(restaurant.ownerId);
      const active = isPlanActive(plan);
      const { ownerId, ...publicRestaurant } = restaurant;
      const deliveryEnabled = publicRestaurant.deliveryEnabled && hasPlanFeature(plan, "delivery");
      const cashActive = publicRestaurant.cashActive && hasPlanFeature(plan, "cash_payment");
      const momoActive = publicRestaurant.momoActive && hasPlanFeature(plan, "mobile_money");
      const omActive = publicRestaurant.omActive && hasPlanFeature(plan, "mobile_money");
      return {
        ...publicRestaurant,
        acceptingOrders: publicRestaurant.acceptingOrders && active &&
          (deliveryEnabled || publicRestaurant.pickupEnabled) && (cashActive || momoActive || omActive),
        deliveryEnabled,
        cashActive,
        momoActive,
        omActive,
      };
    }));
    return c.json(publicRestaurants);
  });

  app.get("/api/marketplace/orders/:id", async (c) => {
    const orderId = c.req.param("id");
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(orderId)) {
      return c.json({ error: "Commande introuvable." }, 404);
    }
    const rows = await sql<{ id: string; order_number: string; status: string; order_type: string; total_fcfa: number; payment_method: string; restaurant_name: string }[]>(
      `SELECT o.id, 'CMD-' || UPPER(SUBSTRING(o.id::text,1,4)) AS order_number,
              o.status::text AS status, o.order_type::text AS order_type, o.total_fcfa,
              o.payment_method::text AS payment_method, r.name AS restaurant_name
       FROM orders o JOIN restaurants r ON r.id=o.restaurant_id
       WHERE o.id=$1::uuid AND o.table_id IS NULL`, [orderId],
    );
    if (!rows[0]) return c.json({ error: "Commande introuvable." }, 404);
    const review = await sql<{ rating: number; comment: string | null }[]>(
      `SELECT rating, comment FROM marketplace_reviews WHERE order_id=$1::uuid`, [orderId],
    );
    return c.json({ ...rows[0], review: review[0] ?? null });
  });

  // Suivi client d'une commande : la clé de suivi est l'identifiant de la commande (UUID).
  app.get("/api/marketplace/orders/:id/tracking", async (c) => {
    const orderId = c.req.param("id");
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(orderId)) {
      return c.json({ error: "Commande introuvable." }, 404);
    }
    type TrackingRow = {
      id: string; order_number: string; status: string; order_type: string; total_fcfa: number;
      delivery_address: string | null; created_at: string; pickup_started_at: string | null;
      dispatched_at: string | null; delivered_at: string | null; driver_id: string | null;
      delivery_code: string | null; delivery_proof_photo: string | null; delivery_proof_at: string | null;
      restaurant_id: string; restaurant_name: string; restaurant_lat: number | null;
      restaurant_lng: number | null; restaurant_phone: string | null; restaurant_logo: string | null;
      driver_name: string | null; driver_phone: string | null; driver_avatar: string | null;
    };
    const rows = await sql<TrackingRow[]>(
      `SELECT o.id::text AS id, 'CMD-' || UPPER(SUBSTRING(o.id::text,1,4)) AS order_number,
              o.status::text AS status, o.order_type::text AS order_type, o.total_fcfa,
              o.delivery_address, o.created_at, o.pickup_started_at, o.dispatched_at, o.delivered_at,
              o.delivery_code, o.delivery_proof_photo, o.delivery_proof_at,
              o.delivery_driver_id::text AS driver_id,
              r.id::text AS restaurant_id, r.name AS restaurant_name,
              r.latitude AS restaurant_lat, r.longitude AS restaurant_lng,
              r.phone AS restaurant_phone,
              CASE WHEN length(r.logo_url) <= 4000 THEN r.logo_url ELSE NULL END AS restaurant_logo,
              u.full_name AS driver_name, u.phone AS driver_phone, u.avatar_url AS driver_avatar
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       LEFT JOIN users u ON u.id = o.delivery_driver_id
       WHERE o.id = $1::uuid AND o.table_id IS NULL LIMIT 1`,
      [orderId],
    );
    const row = rows[0];
    if (!row) return c.json({ error: "Commande introuvable." }, 404);

    const restaurant = {
      id: row.restaurant_id,
      name: row.restaurant_name,
      lat: row.restaurant_lat != null ? Number(row.restaurant_lat) : null,
      lng: row.restaurant_lng != null ? Number(row.restaurant_lng) : null,
      phone: row.restaurant_phone,
      logoUrl: row.restaurant_logo,
    };

    const active = row.status === "out_for_delivery" || row.status === "ready";
    let driver: { fullName: string; phone: string | null; avatarUrl: string | null; lat: number | null; lng: number | null; updatedAt: string | null } | null = null;
    if (row.driver_id) {
      let loc: { lat: number; lng: number; updated_at: string } | undefined;
      try {
        const locRows = await sql<{ lat: number; lng: number; updated_at: string }[]>(
          `SELECT lat, lng, updated_at FROM driver_locations WHERE user_id = $1::uuid AND restaurant_id = $2::uuid LIMIT 1`,
          [row.driver_id, row.restaurant_id],
        );
        loc = locRows[0];
      } catch (error) { console.warn("tracking driver location:", error); }
      const fresh = loc != null && Date.now() - new Date(loc.updated_at).getTime() < 5 * 60_000;
      driver = {
        fullName: row.driver_name ?? "Livreur",
        phone: row.driver_phone,
        avatarUrl: row.driver_avatar,
        lat: active && fresh && loc ? Number(loc.lat) : null,
        lng: active && fresh && loc ? Number(loc.lng) : null,
        updatedAt: loc?.updated_at ?? null,
      };
    }

    let trailRows: { lat: number; lng: number; recorded_at: string }[] = [];
    try {
      trailRows = await sql<{ lat: number; lng: number; recorded_at: string }[]>(
        `SELECT lat, lng, recorded_at FROM driver_location_points
         WHERE order_id = $1::uuid AND recorded_at > NOW() - INTERVAL '4 hours'
         ORDER BY recorded_at ASC LIMIT 400`,
        [orderId],
      );
    } catch (error) { console.warn("tracking trail:", error); }

    // Code de remise : généré à la première consultation pour les commandes anciennes.
    let deliveryCode: string | null = row.delivery_code;
    if (row.order_type === "delivery" && !deliveryCode && !["delivered", "served", "cancelled"].includes(row.status)) {
      deliveryCode = String(crypto.getRandomValues(new Uint32Array(1))[0] % 10000).padStart(4, "0");
      await sql(`UPDATE orders SET delivery_code = $2 WHERE id = $1::uuid AND delivery_code IS NULL`, [orderId, deliveryCode]).catch(() => undefined);
    }

    const restaurantPoint = restaurant.lat != null && restaurant.lng != null
      ? { lat: restaurant.lat, lng: restaurant.lng }
      : null;
    const destination = row.order_type === "delivery" && row.delivery_address?.trim()
      ? await geocodeAddress(row.delivery_address)
      : null;
    const deliveryRoute = restaurantPoint && destination ? await fetchRoute(restaurantPoint, destination) : null;
    const driverPos = driver && driver.lat != null && driver.lng != null
      ? { lat: driver.lat, lng: driver.lng }
      : null;
    const target = row.status === "out_for_delivery" ? destination : restaurantPoint;
    const nextRoute = driverPos && target ? await fetchRoute(driverPos, target) : null;

    return c.json({
      order: {
        id: row.id,
        orderNumber: row.order_number,
        status: row.status,
        orderType: row.order_type,
        totalFcfa: Number(row.total_fcfa),
        deliveryAddress: row.delivery_address,
        createdAt: row.created_at,
        pickupStartedAt: row.pickup_started_at,
        dispatchedAt: row.dispatched_at,
        deliveredAt: row.delivered_at,
      },
      restaurant,
      driver,
      destination: destination ? { lat: destination.lat, lng: destination.lng, label: destination.label } : null,
      deliveryRoute,
      nextRoute,
      trail: trailRows.map((point) => ({ lat: Number(point.lat), lng: Number(point.lng), at: point.recorded_at })),
      deliveryCode: row.order_type === "delivery" ? deliveryCode : null,
      proof: row.delivery_proof_photo || row.delivery_proof_at
        ? { photo: row.delivery_proof_photo, at: row.delivery_proof_at }
        : null,
    });
  });

  // Notifications push pour le client qui suit une commande (compte client ou invité).
  app.post("/api/marketplace/orders/:id/push", async (c) => {
    const orderId = c.req.param("id");
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(orderId)) {
      return c.json({ error: "Commande introuvable." }, 404);
    }
    const body = await c.req.json<{ endpoint?: string; p256dh?: string; auth?: string }>();
    if (!body.endpoint || !body.p256dh || !body.auth) return c.json({ error: "Abonnement push incomplet." }, 400);
    const exists = await sql<{ id: string }[]>(`SELECT id FROM orders WHERE id = $1::uuid AND table_id IS NULL LIMIT 1`, [orderId]);
    if (!exists.length) return c.json({ error: "Commande introuvable." }, 404);
    const customerToken = await customerSessionFromCookie(getCookie(c, CUSTOMER_COOKIE));
    await sql(
      `INSERT INTO push_subscriptions (user_id, restaurant_id, endpoint, p256dh, auth, order_id)
       VALUES ($1::uuid, NULL, $2, $3, $4, $5::uuid)
       ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, order_id = EXCLUDED.order_id`,
      [customerToken?.sub ?? null, body.endpoint, body.p256dh, body.auth, orderId],
    );
    return c.json({ ok: true });
  });
  app.post("/api/marketplace/orders/:id/push/unsubscribe", async (c) => {
    const orderId = c.req.param("id");
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(orderId)) {
      return c.json({ error: "Commande introuvable." }, 404);
    }
    const body = await c.req.json<{ endpoint?: string }>();
    if (body.endpoint) {
      await sql(`DELETE FROM push_subscriptions WHERE endpoint = $1 AND order_id = $2::uuid`, [body.endpoint, orderId]);
    }
    return c.json({ ok: true });
  });

  app.post("/api/marketplace/reviews", async (c) => {
    const body = await c.req.json<{ orderId?: string; rating?: number; comment?: string }>();
    if (!body.orderId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.orderId)) {
      return c.json({ error: "Commande introuvable." }, 404);
    }
    if (!Number.isInteger(body.rating) || Number(body.rating) < 1 || Number(body.rating) > 5) {
      return c.json({ error: "Choisissez une note entre 1 et 5." }, 400);
    }
    const result = await sql<{ id: string }[]>(
      `INSERT INTO marketplace_reviews (order_id, restaurant_id, customer_name, rating, comment)
       SELECT o.id, o.restaurant_id, COALESCE(NULLIF(o.customer_name,''),'Client'), $2, NULLIF(LEFT(TRIM($3),800),'')
       FROM orders o WHERE o.id=$1::uuid AND o.table_id IS NULL AND o.status IN ('served','delivered')
       ON CONFLICT (order_id) DO NOTHING RETURNING id`,
      [body.orderId, body.rating, body.comment ?? ""],
    );
    if (result.length) return c.json({ ok: true });
    const existing = await sql<{ has_review: boolean; is_delivered: boolean }[]>(
      `SELECT EXISTS(SELECT 1 FROM marketplace_reviews WHERE order_id=$1::uuid) AS has_review,
              EXISTS(SELECT 1 FROM orders WHERE id=$1::uuid AND table_id IS NULL AND status IN ('served','delivered')) AS is_delivered`,
      [body.orderId],
    );
    if (!existing[0]?.is_delivered) return c.json({ error: "Tu pourras noter le restaurant après la livraison ou le retrait." }, 409);
    if (existing[0]?.has_review) return c.json({ error: "Cette commande a déjà été notée." }, 409);
    return c.json({ error: "Impossible d’enregistrer cet avis." }, 400);
  });

  /* ── Auth ──────────────────────────────────────────────────────────── */

  app.post("/api/auth/signup", async (c) => {
    const body = await c.req.json<{ fullName?: string; email?: string; password?: string }>();
    const fullName = body.fullName?.trim();
    const email = body.email?.trim().toLowerCase();
    const password = body.password ?? "";
    if (!fullName || fullName.length < 2 || !email?.includes("@") || password.length < 8) {
      return c.json({ error: "Nom, email valide et mot de passe de 8 caractères minimum requis." }, 400);
    }
    if (superAdminEmails.has(email)) {
      return c.json({ error: "Cette adresse est réservée à l’initialisation du compte super-admin." }, 403);
    }
    if (!(runtime?.sendEmail || hasBuiltInEmailTransport())) {
      return c.json({ error: "La vérification par email n’est pas configurée. Configurez Brevo, Resend ou Gmail SMTP." }, 503);
    }
    const publicOrigin = resolvePublicOrigin(c.req.url);
    if ("error" in publicOrigin) return c.json({ error: publicOrigin.error }, 500);
    const baseUrl = new URL(publicOrigin.origin);
    try {
      const passwordHash = await hashPassword(password);
      const result = await sql<{ id: string }[]>(
        `WITH business_plan AS (
           SELECT id FROM subscription_plans WHERE code = 'business' AND is_active = true
         ), created_user AS (
           INSERT INTO users (full_name, email, password_hash, global_role, is_active, email_verified)
           SELECT $1, $2, $3, 'owner', true, false FROM business_plan
           RETURNING id
         )
         SELECT id FROM created_user`,
        [fullName, email, passwordHash],
      );
      if (!result[0]) {
        throw new Error("Le plan BUSINESS est introuvable. Appliquez la migration des abonnements avant l’inscription.");
      }
      const tokenBytes = crypto.getRandomValues(new Uint8Array(32));
      const token = Array.from(tokenBytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
      const tokenHash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
      const tokenHashHex = Array.from(new Uint8Array(tokenHash), (byte) => byte.toString(16).padStart(2, "0")).join("");
      await sql(
        `INSERT INTO email_verification_tokens (token_hash, user_id, expires_at)
         VALUES ($1, $2::uuid, NOW() + INTERVAL '30 minutes')`,
        [tokenHashHex, result[0].id],
      );
      const verificationUrl = new URL("/auth", `${baseUrl.origin}/`);
      verificationUrl.searchParams.set("mode", "verify");
      verificationUrl.searchParams.set("token", token);
      let emailSent = false;
      try {
        await deliverEmail({
          to: email,
          subject: "Confirmez votre adresse email ChopMboa",
          text: `Pour confirmer votre adresse email et activer votre compte ChopMboa, ouvrez ce lien (valable 30 minutes) : ${verificationUrl.toString()}`,
          html: `<p>Bienvenue sur ChopMboa.</p><p><a href="${verificationUrl.toString()}">Confirmer mon adresse email</a></p><p>Ce lien expire dans 30 minutes. Si vous n'êtes pas à l'origine de cette inscription, ignorez cet email.</p>`,
        });
        emailSent = true;
      } catch (error) {
        console.error("Signup verification email delivery failed:", error);
      }
      return c.json({ ok: true, emailSent });
    } catch (error: any) {
      if (error?.code === "23505") return c.json({ error: "Un compte existe déjà avec cet email." }, 409);
      if (isTransientDatabaseError(error)) {
        console.error("Signup temporarily unavailable because Neon cannot be reached:", error);
        return c.json(
          { error: "La base de données est temporairement indisponible. Réessayez dans quelques instants." },
          503,
        );
      }
      console.error("Signup failed", error);
      return c.json({ error: "Création du compte impossible." }, 500);
    }
  });

  app.post("/api/auth/email-verification/request", async (c) => {
    const body = await c.req.json<{ email?: string }>();
    const email = body.email?.trim().toLowerCase();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return c.json({ error: "Entrez une adresse email valide." }, 400);
    }
    if (!(runtime?.sendEmail || hasBuiltInEmailTransport())) {
      return c.json({ error: "La vérification par email n’est pas configurée." }, 503);
    }
    const publicOrigin = resolvePublicOrigin(c.req.url);
    if ("error" in publicOrigin) return c.json({ error: publicOrigin.error }, 500);
    const baseUrl = new URL(publicOrigin.origin);
    const users = await sql<{ id: string; email: string }[]>(
      `SELECT id, email FROM users WHERE email = $1 AND is_active = true AND email_verified = false LIMIT 1`, [email],
    );
    const user = users[0];
    if (!user?.email) return c.json({ ok: true });
    const recentRequests = await sql<{ count: number }[]>(
      `SELECT COUNT(*)::int AS count FROM email_verification_tokens
       WHERE user_id = $1::uuid AND created_at > NOW() - INTERVAL '15 minutes'`, [user.id],
    );
    if ((recentRequests[0]?.count ?? 0) >= 3) return c.json({ ok: true });
    const tokenBytes = crypto.getRandomValues(new Uint8Array(32));
    const token = Array.from(tokenBytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    const tokenHash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
    const tokenHashHex = Array.from(new Uint8Array(tokenHash), (byte) => byte.toString(16).padStart(2, "0")).join("");
    await sql(
      `INSERT INTO email_verification_tokens (token_hash, user_id, expires_at)
       VALUES ($1, $2::uuid, NOW() + INTERVAL '30 minutes')`, [tokenHashHex, user.id],
    );
    const verificationUrl = new URL("/auth", `${baseUrl.origin}/`);
    verificationUrl.searchParams.set("mode", "verify");
    verificationUrl.searchParams.set("token", token);
    try {
      await deliverEmail({
        to: user.email,
        subject: "Confirmez votre adresse email ChopMboa",
        text: `Pour confirmer votre adresse email et activer votre compte ChopMboa, ouvrez ce lien (valable 30 minutes) : ${verificationUrl.toString()}`,
        html: `<p>Vous avez demandé un nouveau lien de vérification pour ChopMboa.</p><p><a href="${verificationUrl.toString()}">Confirmer mon adresse email</a></p><p>Ce lien expire dans 30 minutes.</p>`,
      });
    } catch (error) {
      console.error("Email verification resend failed:", error);
    }
    return c.json({ ok: true });
  });

  app.post("/api/auth/email-verification/confirm", async (c) => {
    const body = await c.req.json<{ token?: string }>();
    if (!body.token || !/^[a-f0-9]{64}$/i.test(body.token)) {
      return c.json({ error: "Ce lien de vérification est invalide ou expiré." }, 400);
    }
    const tokenHash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body.token));
    const tokenHashHex = Array.from(new Uint8Array(tokenHash), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const activatedUsers = await sql<{ id: string }[]>(
      `WITH business_plan AS MATERIALIZED (
         SELECT id FROM subscription_plans WHERE code = 'business' AND is_active = true LIMIT 1
       ), consumed_token AS (
         UPDATE email_verification_tokens
         SET used_at = NOW()
         WHERE token_hash = $1 AND used_at IS NULL AND expires_at > NOW()
           AND EXISTS (SELECT 1 FROM business_plan)
         RETURNING user_id
       ), activated_user AS (
         UPDATE users SET email_verified = true
         WHERE id = (SELECT user_id FROM consumed_token) AND is_active = true AND email_verified = false
         RETURNING id
       ), created_subscription AS (
         INSERT INTO subscriptions (owner_id, plan_id, status, trial_ends_at)
         SELECT activated_user.id, business_plan.id, 'trial', NOW() + INTERVAL '14 days'
         FROM activated_user CROSS JOIN business_plan
         WHERE NOT EXISTS (SELECT 1 FROM subscriptions s WHERE s.owner_id = activated_user.id)
         RETURNING owner_id
       )
       SELECT id FROM activated_user`,
      [tokenHashHex],
    );
    if (!activatedUsers[0]) {
      return c.json({ error: "Ce lien de vérification est invalide, expiré ou déjà utilisé." }, 400);
    }
    return c.json({ ok: true });
  });

  app.get("/api/auth/super-admin/setup-status", async (c) => {
    const missingSuperAdminEmails = superAdminEmails.size === 0;
    const missingSetupToken = superAdminSetupToken.length < 32;

    if (missingSuperAdminEmails) {
      return c.json({
        configured: false,
        available: false,
        completed: false,
        missingSuperAdminEmails: true,
        missingSetupToken,
      });
    }

    const existingAdmins = await sql<{ id: string }[]>(
      `SELECT id FROM users WHERE lower(email) = ANY($1::text[]) LIMIT 1`,
      [Array.from(superAdminEmails)],
    );
    const completed = existingAdmins.length > 0;
    return c.json({
      configured: !missingSetupToken,
      available: !missingSetupToken && !completed,
      completed,
      missingSuperAdminEmails: false,
      missingSetupToken,
    });
  });

  app.post("/api/auth/super-admin/bootstrap", async (c) => {
    const body = await c.req.json<{
      fullName?: string;
      email?: string;
      password?: string;
      setupToken?: string;
    }>();
    const fullName = body.fullName?.trim();
    const email = body.email?.trim().toLowerCase();
    const password = body.password ?? "";
    const setupToken = body.setupToken ?? "";

    if (!superAdminSetupToken || superAdminSetupToken.length < 32) {
      return c.json({ error: "L’initialisation super-admin n’est pas configurée." }, 503);
    }
    if (!secureStringEqual(setupToken, superAdminSetupToken)) {
      return c.json({ error: "Code d’initialisation invalide." }, 403);
    }
    if (!fullName || fullName.length < 2 || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return c.json({ error: "Indiquez un nom et une adresse email valides." }, 400);
    }
    if (!superAdminEmails.has(email)) {
      return c.json({ error: "Cette adresse n’est pas autorisée pour le compte super-admin." }, 403);
    }
    if (password.length < 12) {
      return c.json({ error: "Le mot de passe doit contenir au moins 12 caractères." }, 400);
    }

    try {
      const passwordHash = await hashPassword(password);
      const result = await sql<{ id: string }[]>(
        `WITH bootstrap_lock AS MATERIALIZED (
           SELECT pg_advisory_xact_lock(684217903)
         )
         INSERT INTO users (full_name, email, password_hash, global_role, is_active)
         SELECT $1, $2, $3, 'owner', true
         FROM bootstrap_lock
         WHERE NOT EXISTS (
           SELECT 1 FROM users WHERE lower(email) = ANY($4::text[])
         )
         RETURNING id`,
        [fullName, email, passwordHash, Array.from(superAdminEmails)],
      );
      const user = result[0];
      if (!user) {
        return c.json({ error: "Le compte super-admin est déjà initialisé." }, 409);
      }

      const token = await signToken({
        sub: user.id,
        exp: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 7,
      });
      c.header("Set-Cookie", issueSessionHeader(token), { append: true });
      return c.json({ ok: true });
    } catch (error: any) {
      if (error?.code === "23505") {
        return c.json({ error: "Un compte existe déjà avec cette adresse email." }, 409);
      }
      if (isTransientDatabaseError(error)) {
        console.error("Super-admin bootstrap temporarily unavailable because Neon cannot be reached:", error);
        return c.json(
          { error: "La base de données est temporairement indisponible. Réessayez dans quelques instants." },
          503,
        );
      }
      console.error("Super-admin bootstrap failed", error);
      return c.json({ error: "Initialisation du compte super-admin impossible." }, 500);
    }
  });

  // Inscription publique d'un livreur : crée le compte + son profil livreur.
  // Il doit ensuite être ajouté comme livreur par un restaurant (avec cet email).
  app.post("/api/driver/signup", async (c) => {
    const body = await c.req.json<{
      fullName?: string; email?: string; phone?: string; password?: string; city?: string; districts?: string;
      vehicleType?: string; vehicleModel?: string; vehiclePlate?: string;
    }>();
    const fullName = body.fullName?.trim();
    const email = body.email?.trim().toLowerCase();
    const phone = body.phone?.trim() ?? "";
    const password = body.password ?? "";
    const city = body.city?.trim() ?? "";
    if (!fullName || fullName.length < 2 || fullName.length > 120) return c.json({ error: "Indique ton nom complet." }, 400);
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return c.json({ error: "Entrez une adresse email valide." }, 400);
    if (phone.replace(/\D/g, "").length < 9) return c.json({ error: "Entrez un numéro de téléphone valide (9 chiffres minimum)." }, 400);
    if (password.length < 8) return c.json({ error: "Le mot de passe doit contenir au moins 8 caractères." }, 400);
    if (!city) return c.json({ error: "Indique ta ville." }, 400);
    if (superAdminEmails.has(email)) return c.json({ error: "Cette adresse est réservée à l’administration." }, 403);
    const vehicleType = ["moto", "voiture", "velo", "tricycle"].includes(body.vehicleType ?? "") ? body.vehicleType! : "moto";
    try {
      const existing = await sql<{ id: string }[]>(`SELECT id FROM users WHERE email = $1 LIMIT 1`, [email]);
      if (existing[0]) {
        const profile = await sql<{ user_id: string }[]>(
          `SELECT user_id FROM driver_profiles WHERE user_id = $1::uuid LIMIT 1`, [existing[0].id],
        );
        return c.json({
          error: profile[0]
            ? "Un compte livreur existe déjà avec cet email. Connectez-vous."
            : "Un compte ChopMboa existe déjà avec cet email. Connectez-vous, puis demandez à un restaurant de t’ajouter comme livreur.",
        }, 409);
      }
      const phoneOwner = await sql<{ id: string }[]>(`SELECT id FROM users WHERE phone = $1 LIMIT 1`, [phone]);
      if (phoneOwner[0]) return c.json({ error: "Ce numéro de téléphone est déjà utilisé." }, 409);
      const passwordHash = await hashPassword(password);
      const created = await sql<{ id: string }[]>(
        `INSERT INTO users (full_name, email, phone, password_hash, global_role, is_active, email_verified)
         VALUES ($1, $2, $3, $4, 'customer'::global_role, true, true) RETURNING id`,
        [fullName, email, phone, passwordHash],
      );
      await sql(
        `INSERT INTO driver_profiles (user_id, city, districts, vehicle_type, vehicle_model, vehicle_plate)
         VALUES ($1::uuid, $2, $3, $4, $5, $6)
         ON CONFLICT (user_id) DO UPDATE SET city = EXCLUDED.city, districts = EXCLUDED.districts,
           vehicle_type = EXCLUDED.vehicle_type, vehicle_model = EXCLUDED.vehicle_model, vehicle_plate = EXCLUDED.vehicle_plate, updated_at = NOW()`,
        [created[0].id, city.slice(0, 120), body.districts?.trim().slice(0, 400) || null, vehicleType,
         body.vehicleModel?.trim().slice(0, 120) || null, body.vehiclePlate?.trim().slice(0, 40) || null],
      );
      return c.json({ ok: true });
    } catch (error: unknown) {
      if ((error as { code?: string })?.code === "23505") return c.json({ error: "Un compte existe déjà avec cet email ou ce téléphone." }, 409);
      if (isTransientDatabaseError(error)) {
        console.error("Driver signup temporarily unavailable:", error);
        return c.json({ error: "La base de données est temporairement indisponible. Réessayez dans quelques instants." }, 503);
      }
      console.error("Driver signup failed", error);
      return c.json({ error: "Création du compte impossible." }, 500);
    }
  });

  app.post("/api/auth/signin", async (c) => {
    const body = await c.req.json<{ email?: string; password?: string }>();
    const result = await sql<{ id: string; full_name: string; email: string | null; password_hash: string; is_active: boolean; email_verified: boolean }[]>(
      `SELECT id, full_name, email, password_hash, is_active, email_verified FROM users WHERE email = $1 LIMIT 1`,
      [body.email?.trim().toLowerCase()],
    );
    const user = result[0];
    if (!user || !user.is_active || !(await comparePassword(body.password ?? "", user.password_hash))) {
      return c.json({ error: "Email ou mot de passe incorrect." }, 401);
    }
    if (!user.email_verified) {
      return c.json({ error: "Confirmez votre adresse email avant de vous connecter." }, 403);
    }
    const token = await signToken({ sub: user.id, exp: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 7 });
    c.header("Set-Cookie", issueSessionHeader(token), { append: true });
    await recordSaasUsage(user.id);
    return c.json({ ok: true });
  });

  app.post("/api/auth/password-reset/request", async (c) => {
    const body = await c.req.json<{ email?: string }>();
    const email = body.email?.trim().toLowerCase();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return c.json({ error: "Entrez une adresse email valide." }, 400);
    }

    if (!(runtime?.sendEmail || hasBuiltInEmailTransport())) {
      console.error("Password reset email is not configured; set Gmail SMTP or BREVO_API_KEY/RESEND_API_KEY with EMAIL_FROM.");
      return c.json({ error: "La réinitialisation par email n'est pas configurée." }, 503);
    }

    const genericMessage = "Si un compte correspond à cette adresse, un code de réinitialisation vient d'être envoyé.";
    const users = await sql<{ id: string; email: string }[]>(
      `SELECT id, email FROM users WHERE email = $1 AND is_active = true LIMIT 1`,
      [email],
    );
    const user = users[0];
    if (!user?.email) {
      return c.json({ ok: true, message: genericMessage });
    }

    const recentRequests = await sql<{ count: number }[]>(
      `SELECT COUNT(*)::int AS count FROM password_reset_tokens
       WHERE user_id = $1::uuid AND created_at > NOW() - INTERVAL '15 minutes'`,
      [user.id],
    );
    if ((recentRequests[0]?.count ?? 0) >= 3) {
      return c.json({ ok: true, message: genericMessage });
    }

    // Code à 6 chiffres, valable 10 minutes. Seul le hash est stocké.
    const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, "0");
    const codeHash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${user.id}:${code}`));
    const codeHashHex = Array.from(new Uint8Array(codeHash), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");

    // Un seul code actif à la fois : les anciens codes sont invalidés.
    await sql(
      `UPDATE password_reset_tokens SET used_at = NOW()
       WHERE user_id = $1::uuid AND used_at IS NULL`,
      [user.id],
    );
    await sql(
      `INSERT INTO password_reset_tokens (token_hash, user_id, expires_at)
       VALUES ($1, $2::uuid, NOW() + INTERVAL '10 minutes')`,
      [codeHashHex, user.id],
    );

    try {
      await deliverEmail({
        to: user.email,
        subject: "Votre code de réinitialisation ChopMboa",
        text: `Votre code de réinitialisation ChopMboa est : ${code}\n\nEntrez ce code sur la page « Mot de passe oublié » pour choisir un nouveau mot de passe. Il est valable 10 minutes. Si vous n'êtes pas à l'origine de cette demande, ignorez cet email.`,
        html: `<p>Vous avez demandé à réinitialiser votre mot de passe ChopMboa.</p><p style="font-size:28px;font-weight:700;letter-spacing:6px;margin:16px 0;">${code}</p><p>Entrez ce code sur la page « Mot de passe oublié » pour choisir un nouveau mot de passe. Il est valable 10 minutes.</p><p>Si vous n'êtes pas à l'origine de cette demande, ignorez cet email.</p>`,
      });
    } catch (error) {
      console.error("Password reset email delivery failed:", error);
      await sql(
        `UPDATE password_reset_tokens SET used_at = NOW()
         WHERE token_hash = $1 AND used_at IS NULL`,
        [codeHashHex],
      );
      return c.json({ error: "Impossible d’envoyer le code par email. Réessayez plus tard ou contactez l’assistance." }, 502);
    }

    return c.json({ ok: true, message: genericMessage });
  });

  app.post("/api/auth/password-reset/verify-code", async (c) => {
    const body = await c.req.json<{ email?: string; code?: string }>();
    const email = body.email?.trim().toLowerCase();
    const code = body.code?.trim() ?? "";
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return c.json({ error: "Entrez une adresse email valide." }, 400);
    }
    if (!/^\d{6}$/.test(code)) {
      return c.json({ error: "Le code doit contenir 6 chiffres." }, 400);
    }

    const users = await sql<{ id: string }[]>(
      `SELECT id FROM users WHERE email = $1 AND is_active = true LIMIT 1`,
      [email],
    );
    const user = users[0];
    if (!user) {
      return c.json({ error: "Code incorrect ou expiré. Demandez un nouveau code." }, 400);
    }

    const tokens = await sql<{ token_hash: string; attempts: number }[]>(
      `SELECT token_hash, attempts FROM password_reset_tokens
       WHERE user_id = $1::uuid AND used_at IS NULL AND expires_at > NOW()
       ORDER BY created_at DESC LIMIT 1`,
      [user.id],
    );
    const token = tokens[0];
    if (!token) {
      return c.json({ error: "Code incorrect ou expiré. Demandez un nouveau code." }, 400);
    }
    if (token.attempts >= 5) {
      return c.json({ error: "Trop de tentatives. Demandez un nouveau code." }, 429);
    }

    const codeHash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${user.id}:${code}`));
    const codeHashHex = Array.from(new Uint8Array(codeHash), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    if (!secureStringEqual(codeHashHex, token.token_hash)) {
      await sql(
        `UPDATE password_reset_tokens SET attempts = attempts + 1 WHERE token_hash = $1 AND attempts < 5`,
        [token.token_hash],
      );
      return c.json({ error: "Code incorrect ou expiré. Demandez un nouveau code." }, 400);
    }

    const resetToken = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    const resetTokenHash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(resetToken));
    const resetTokenHashHex = Array.from(new Uint8Array(resetTokenHash), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    const verified = await sql<{ token_hash: string }[]>(
      `UPDATE password_reset_tokens
       SET verified_token_hash = $2
       WHERE token_hash = $1 AND used_at IS NULL AND expires_at > NOW() AND attempts < 5
       RETURNING token_hash`,
      [token.token_hash, resetTokenHashHex],
    );
    if (!verified[0]) {
      return c.json({ error: "Code incorrect ou expiré. Demandez un nouveau code." }, 400);
    }

    return c.json({ ok: true, resetToken });
  });

  app.post("/api/auth/password-reset/confirm", async (c) => {
    const body = await c.req.json<{ email?: string; resetToken?: string; password?: string }>();
    const email = body.email?.trim().toLowerCase();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return c.json({ error: "Entrez une adresse email valide." }, 400);
    }
    if (!body.resetToken || !/^[a-f0-9]{64}$/i.test(body.resetToken)) {
      return c.json({ error: "Vérifiez d’abord le code reçu par email." }, 400);
    }
    if (!body.password || body.password.length < 8) {
      return c.json({ error: "Le mot de passe doit contenir au moins 8 caractères." }, 400);
    }

    const resetTokenHash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body.resetToken));
    const resetTokenHashHex = Array.from(new Uint8Array(resetTokenHash), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");

    const passwordHash = await hashPassword(body.password);
    const updated = await sql<{ id: string }[]>(
      `WITH consumed_token AS (
         UPDATE password_reset_tokens
         SET used_at = NOW()
         WHERE user_id = (
           SELECT id FROM users WHERE email = $1 AND is_active = true LIMIT 1
         )
           AND verified_token_hash = $2
           AND used_at IS NULL
           AND expires_at > NOW()
         RETURNING user_id
       )
       UPDATE users
       SET password_hash = $3
       WHERE id = (SELECT user_id FROM consumed_token)
       RETURNING id`,
      [email, resetTokenHashHex, passwordHash],
    );
    if (!updated[0]) {
      return c.json({ error: "Code incorrect ou expiré. Demandez un nouveau code." }, 400);
    }
    return c.json({ ok: true });
  });

  /* ── Espace client (marketplace) ──────────────────────────────────────── */

  app.post("/api/customer/signup/request", async (c) => {
    const body = await c.req.json<{ fullName?: string; phone?: string; email?: string; orderId?: string; remember?: boolean }>().catch(() => ({} as { fullName?: string; phone?: string; email?: string; orderId?: string; remember?: boolean }));
    const fullName = body.fullName?.trim() ?? "";
    const phone = body.phone?.trim() ?? "";
    const email = normalizeEmail(body.email);
    if (fullName.length < 2) return c.json({ error: "Indiquez votre nom complet." }, 400);
    if (normalizePhoneDigits(phone).length < 8) return c.json({ error: "Entrez un numéro de téléphone valide." }, 400);
    if (!isValidEmail(email)) return c.json({ error: "Entrez une adresse email valide." }, 400);
    if (!(runtime?.sendEmail || hasBuiltInEmailTransport())) {
      return c.json({ error: "La vérification par email n’est pas configurée. Réessayez plus tard." }, 503);
    }
    const remember = body.remember !== false;
    const existing = await sql<{ id: string; is_active: boolean }[]>(
      `SELECT id, is_active FROM users WHERE lower(email) = $1 AND deleted_at IS NULL LIMIT 1`,
      [email],
    );
    if (existing[0] && !existing[0].is_active) {
      return c.json({ error: "Ce compte est désactivé. Contactez l’assistance ChopMboa." }, 409);
    }
    if (!existing[0]) {
      const digits = normalizePhoneDigits(phone).slice(-9);
      const phoneTaken = await sql<{ id: string }[]>(
        `SELECT id FROM users
         WHERE deleted_at IS NULL AND is_active = true AND phone IS NOT NULL
           AND right(regexp_replace(phone, '[^0-9]', '', 'g'), 9) = $1
           AND (email IS NULL OR lower(email) <> $2)
         LIMIT 1`,
        [digits, email],
      );
      if (phoneTaken[0]) {
        return c.json({ error: "Ce numéro est déjà lié à un autre compte. Connectez-vous avec l’email de ce compte, ou utilisez un autre numéro." }, 409);
      }
    }
    const orderId = await resolveGuestOrderForCustomer(body.orderId, phone);
    const issued = await issueCustomerLoginCode({
      email,
      purpose: existing[0] ? "login" : "signup",
      fullName,
      phone,
      orderId,
      remember,
    });
    if ("error" in issued) return c.json({ error: issued.error }, 502);
    return c.json({
      ok: true,
      message: existing[0]
        ? "Un compte existe déjà avec cet email. Un code à 6 chiffres vient d’être envoyé pour vous y connecter."
        : "Un code à 6 chiffres vient d’être envoyé à votre email. Il est valable 10 minutes.",
    });
  });

  app.post("/api/customer/login/request", async (c) => {
    const body = await c.req.json<{ email?: string; fullName?: string; phone?: string; remember?: boolean }>().catch(() => ({} as { email?: string; fullName?: string; phone?: string; remember?: boolean }));
    if (!(runtime?.sendEmail || hasBuiltInEmailTransport())) {
      return c.json({ error: "La connexion par email n’est pas configurée. Réessayez plus tard." }, 503);
    }
    const generic = { ok: true, message: "Si un compte correspond, un code à 6 chiffres vient d’être envoyé à l’adresse email du compte. Vérifiez aussi vos courriers indésirables." };
    const email = normalizeEmail(body.email);
    let account: { id: string; email: string | null } | null = null;
    if (email) {
      if (!isValidEmail(email)) return c.json({ error: "Entrez une adresse email valide." }, 400);
      const rows = await sql<{ id: string; email: string | null }[]>(
        `SELECT id, email FROM users WHERE lower(email) = $1 AND is_active = true AND deleted_at IS NULL LIMIT 1`,
        [email],
      );
      account = rows[0] ?? null;
    } else if (body.fullName?.trim() && body.phone?.trim()) {
      account = await findCustomerAccountByPhoneAndName(body.phone, body.fullName);
    } else {
      return c.json({ error: "Indiquez votre email, ou votre nom et votre téléphone." }, 400);
    }
    if (!account?.email) return c.json(generic);
    const issued = await issueCustomerLoginCode({
      email: account.email,
      purpose: "login",
      remember: body.remember !== false,
    });
    if ("error" in issued) return c.json({ error: issued.error }, 502);
    return c.json(generic);
  });

  app.post("/api/customer/verify", async (c) => {
    const body = await c.req.json<{ email?: string; fullName?: string; phone?: string; code?: string }>().catch(() => ({} as { email?: string; fullName?: string; phone?: string; code?: string }));
    const code = (body.code ?? "").trim();
    if (!/^\d{6}$/.test(code)) return c.json({ error: "Entrez le code à 6 chiffres reçu par email." }, 400);
    let email = normalizeEmail(body.email);
    if (!email && body.fullName?.trim() && body.phone?.trim()) {
      const account = await findCustomerAccountByPhoneAndName(body.phone, body.fullName);
      if (!account?.email) return c.json({ error: "Code incorrect ou expiré. Demandez un nouveau code." }, 400);
      email = normalizeEmail(account.email);
    }
    if (!isValidEmail(email)) return c.json({ error: "Entrez une adresse email valide." }, 400);
    const rows = await sql<CustomerCodeRow[]>(
      `SELECT token_hash, email, purpose, full_name, phone, order_id::text AS order_id, remember, attempts
       FROM customer_login_codes
       WHERE lower(email) = $1 AND used_at IS NULL AND expires_at > NOW()
       ORDER BY created_at DESC LIMIT 1`,
      [email],
    );
    const pending = rows[0];
    if (!pending) return c.json({ error: "Code incorrect ou expiré. Demandez un nouveau code." }, 400);
    if (pending.attempts >= 5) return c.json({ error: "Trop de tentatives. Demandez un nouveau code." }, 429);
    const codeHash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${email}:${code}`));
    const codeHashHex = Array.from(new Uint8Array(codeHash), (byte) => byte.toString(16).padStart(2, "0")).join("");
    if (!secureStringEqual(codeHashHex, pending.token_hash)) {
      await sql(`UPDATE customer_login_codes SET attempts = attempts + 1 WHERE token_hash = $1 AND attempts < 5`, [pending.token_hash]);
      return c.json({ error: "Code incorrect ou expiré. Demandez un nouveau code." }, 400);
    }
    const consumed = await sql<{ purpose: string; full_name: string | null; phone: string | null; order_id: string | null; remember: boolean }[]>(
      `UPDATE customer_login_codes SET used_at = NOW()
       WHERE token_hash = $1 AND used_at IS NULL AND expires_at > NOW() AND attempts < 5
       RETURNING purpose, full_name, phone, order_id::text AS order_id, remember`,
      [pending.token_hash],
    );
    const entry = consumed[0];
    if (!entry) return c.json({ error: "Code incorrect ou expiré. Demandez un nouveau code." }, 400);

    let account = (await sql<{ id: string; is_active: boolean }[]>(
      `SELECT id, is_active FROM users WHERE lower(email) = $1 AND deleted_at IS NULL LIMIT 1`,
      [email],
    ))[0];
    if (account && !account.is_active) return c.json({ error: "Ce compte est désactivé. Contactez l’assistance ChopMboa." }, 403);
    if (!account) {
      if (entry.purpose !== "signup" || !entry.full_name || !entry.phone) {
        return c.json({ error: "Code incorrect ou expiré. Demandez un nouveau code." }, 400);
      }
      const digits = normalizePhoneDigits(entry.phone).slice(-9);
      const phoneTaken = await sql<{ id: string }[]>(
        `SELECT id FROM users
         WHERE deleted_at IS NULL AND phone IS NOT NULL
           AND right(regexp_replace(phone, '[^0-9]', '', 'g'), 9) = $1
         LIMIT 1`,
        [digits],
      );
      if (phoneTaken[0]) {
        return c.json({ error: "Ce numéro est déjà lié à un autre compte. Connectez-vous avec l’email de ce compte." }, 409);
      }
      try {
        const created = await sql<{ id: string }[]>(
          `INSERT INTO users (full_name, email, phone, password_hash, global_role, is_active, email_verified)
           VALUES ($1, $2, $3, '', 'customer', true, true) RETURNING id`,
          [entry.full_name.trim(), email, entry.phone.trim()],
        );
        account = { id: created[0].id, is_active: true };
      } catch (error: any) {
        if (error?.code === "23505") {
          return c.json({ error: "Cet email ou ce numéro est déjà utilisé par un autre compte." }, 409);
        }
        throw error;
      }
    }

    // Rattache la commande invité tout juste passée (même téléphone).
    if (entry.order_id && entry.phone) {
      const digits = normalizePhoneDigits(entry.phone).slice(-9);
      if (digits.length >= 8) {
        await sql(
          `UPDATE orders SET customer_id = $1::uuid, updated_at = NOW()
           WHERE id = $2::uuid AND table_id IS NULL
             AND (customer_id IS NULL OR customer_id = $1::uuid)
             AND right(regexp_replace(COALESCE(customer_phone, ''), '[^0-9]', '', 'g'), 9) = $3`,
          [account.id, entry.order_id, digits],
        );
      }
    }

    const remember = entry.remember !== false;
    const ttlSeconds = remember
      ? 60 * 60 * 24 * CUSTOMER_SESSION_LONG_DAYS
      : 60 * 60 * CUSTOMER_SESSION_SHORT_HOURS;
    const token = await signToken({
      sub: account.id,
      exp: Math.floor(Date.now() / 1000) + ttlSeconds,
      scope: "customer",
    });
    c.header("Set-Cookie", issueCustomerSessionHeader(token, remember), { append: true });
    const profile = (await sql<{ id: string; full_name: string; email: string | null; phone: string | null }[]>(
      `SELECT id, full_name, email, phone FROM users WHERE id = $1::uuid LIMIT 1`,
      [account.id],
    ))[0];
    return c.json({
      ok: true,
      customer: profile
        ? { id: profile.id, name: profile.full_name, email: profile.email, phone: profile.phone }
        : { id: account.id, name: entry.full_name ?? "", email, phone: entry.phone },
    });
  });

  app.get("/api/customer/me", async (c) => {
    const token = await customerSessionFromCookie(getCookie(c, CUSTOMER_COOKIE));
    if (!token) return c.json({ customer: null });
    const rows = await sql<{ id: string; full_name: string; email: string | null; phone: string | null }[]>(
      `SELECT id, full_name, email, phone FROM users
       WHERE id = $1::uuid AND is_active = true AND deleted_at IS NULL LIMIT 1`,
      [token.sub],
    );
    const customer = rows[0];
    return c.json({
      customer: customer
        ? { id: customer.id, name: customer.full_name, email: customer.email, phone: customer.phone }
        : null,
    });
  });

  app.get("/api/customer/orders", async (c) => {
    const token = await customerSessionFromCookie(getCookie(c, CUSTOMER_COOKIE));
    if (!token) return c.json({ error: "Non autorisé." }, 401);
    const orders = await sql<{
      id: string;
      order_number: string;
      status: string;
      order_type: string;
      total_fcfa: number;
      payment_method: string;
      restaurant_name: string;
      created_at: string;
      review: { rating: number; comment: string | null } | null;
    }[]>(
      `SELECT o.id, 'CMD-' || UPPER(SUBSTRING(o.id::text,1,4)) AS order_number,
              o.status::text AS status, o.order_type::text AS order_type, o.total_fcfa,
              o.payment_method::text AS payment_method, r.name AS restaurant_name, o.created_at,
              (SELECT json_build_object('rating', mr.rating, 'comment', mr.comment)
                 FROM marketplace_reviews mr WHERE mr.order_id = o.id) AS review
       FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.customer_id = $1::uuid AND o.table_id IS NULL
       ORDER BY o.created_at DESC LIMIT 50`,
      [token.sub],
    );
    return c.json(orders);
  });

  app.post("/api/customer/signout", (c) => {
    c.header(
      "Set-Cookie",
      `${CUSTOMER_COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=None; Secure; Expires=Thu, 01 Jan 1970 00:00:00 GMT`,
      { append: true },
    );
    return c.json({ ok: true });
  });

  app.get("/api/auth/me", async (c) => {
    const payload = await verifyToken(getCookie(c, "chopmboa_session"));
    if (!payload || payload.scope === "customer") return c.json({ user: null });
    const result = await sql<{ id: string; full_name: string; email: string | null; global_role: string }[]>(
      `SELECT id, full_name, email, global_role FROM users WHERE id = $1::uuid AND is_active = true`,
      [payload.sub],
    );
    const user = result[0];
    const admin = user ? await isSuperAdmin(user.id) : false;
    return c.json({
      user: user
        ? {
            id: user.id,
            name: user.full_name,
            email: user.email,
            role: admin ? "super_admin" : user.global_role,
            isSuperAdmin: admin,
          }
        : null,
    });
  });

  app.post("/api/auth/signout", (c) => {
    c.header(
      "Set-Cookie",
      "chopmboa_session=; Max-Age=0; Path=/; HttpOnly; SameSite=None; Secure; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
      { append: true }
    );
    return c.json({ ok: true });
  });

  /* ── Actions métier ──────────────────────────────────────────────────── */

  app.post("/api/actions/:actionRef", async (c) => {
    const actionRef = c.req.param("actionRef");
    // Résolution du payload JWT (lazy, chaque action qui en a besoin l'utilise)
    const getAuth = async () => {
      const token = await verifyToken(getCookie(c, "chopmboa_session"));
      return token && token.scope !== "customer" ? token : null;
    };
    const payload = await getAuth();
    const subscriptionMutationActions = new Set([
      "restaurants.create", "restaurants.update", "restaurants.updateSettings",
      "menu.createCategory", "menu.createItem", "menu.updateItem", "menu.deleteItem",
      "orders.create", "orders.createByQr", "orders.setStatus", "orders.markPaid",
      "orders.claimOrder", "orders.unclaimOrder",
      "staff.createAndAssign", "staff.update", "staff.changeRole", "staff.remove",
      "tables.create", "tables.remove",
      "delivery.updateLocation",
      "delivery.setAvailability",
      "delivery.claimOrder",
      "demoSeed.seedForCurrentUser",
    ]);

    if (actionRef === "plans.activate") {
      return c.json(
        { error: "L’activation nécessite la validation d’un paiement par l’administration." },
        403,
      );
    }

    const isSubscriptionMutation = subscriptionMutationActions.has(actionRef);
    let actionBody: Record<string, unknown> = {};
    if (isSubscriptionMutation) {
      try {
        const parsed = await c.req.raw.clone().json();
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          actionBody = parsed as Record<string, unknown>;
        }
      } catch {
        return c.json({ error: "Corps de requête JSON invalide." }, 400);
      }
      if (actionRef === "orders.create" || actionRef === "orders.createByQr") {
        actionBody.paymentMethod = typeof actionBody.paymentMethod === "string" && actionBody.paymentMethod.trim()
          ? actionBody.paymentMethod.trim()
          : "cash";
      }

      const payload = await getAuth();
      const restaurantId = typeof actionBody.restaurantId === "string"
        ? actionBody.restaurantId
        : null;
      let ownerId: string | null = null;
      if (restaurantId) {
        ownerId = await getRestaurantOwnerId(restaurantId);
      } else if (actionRef === "orders.createByQr" && typeof actionBody.tableToken === "string") {
        const owners = await sql<{ owner_id: string }[]>(
          `SELECT r.owner_id FROM restaurant_tables t
           JOIN restaurants r ON r.id = t.restaurant_id
           WHERE t.qr_code_token = $1::uuid AND t.deleted_at IS NULL AND r.deleted_at IS NULL
           LIMIT 1`,
          [actionBody.tableToken],
        );
        ownerId = owners[0]?.owner_id ?? null;
      } else if (typeof actionBody.tableId === "string") {
        const owners = await sql<{ owner_id: string }[]>(
          `SELECT r.owner_id FROM restaurant_tables t
           JOIN restaurants r ON r.id = t.restaurant_id
           WHERE t.id = $1::uuid AND t.deleted_at IS NULL AND r.deleted_at IS NULL
           LIMIT 1`,
          [actionBody.tableId],
        );
        ownerId = owners[0]?.owner_id ?? null;
      } else if (typeof actionBody.orderId === "string") {
        const owners = await sql<{ owner_id: string }[]>(
          `SELECT r.owner_id FROM orders o
           JOIN restaurants r ON r.id = o.restaurant_id
           WHERE o.id = $1::uuid AND r.deleted_at IS NULL LIMIT 1`,
          [actionBody.orderId],
        );
        ownerId = owners[0]?.owner_id ?? null;
      } else if (typeof actionBody.itemId === "string" || typeof actionBody.id === "string") {
        const itemId = typeof actionBody.itemId === "string" ? actionBody.itemId : actionBody.id as string;
        const owners = await sql<{ owner_id: string }[]>(
          `SELECT r.owner_id FROM menu_items m
           JOIN restaurants r ON r.id = m.restaurant_id
           WHERE m.id = $1::uuid AND r.deleted_at IS NULL LIMIT 1`,
          [itemId],
        );
        ownerId = owners[0]?.owner_id ?? null;
      } else if (typeof actionBody.staffId === "string" && !actionBody.staffId.startsWith("owner-")) {
        const owners = await sql<{ owner_id: string }[]>(
          `SELECT r.owner_id FROM restaurant_staff rs
           JOIN restaurants r ON r.id = rs.restaurant_id
           WHERE rs.id = $1::uuid AND r.deleted_at IS NULL LIMIT 1`,
          [actionBody.staffId],
        );
        ownerId = owners[0]?.owner_id ?? null;
      } else if (payload) {
        const owners = await sql<{ owner_id: string }[]>(
          `SELECT r.owner_id FROM restaurants r
           LEFT JOIN restaurant_staff rs ON rs.restaurant_id = r.id AND rs.user_id = $1::uuid AND rs.deleted_at IS NULL
           WHERE r.owner_id = $1::uuid OR rs.id IS NOT NULL
           ORDER BY r.created_at DESC LIMIT 1`,
          [payload.sub],
        );
        ownerId = owners[0]?.owner_id ?? null;
      }

      if (ownerId) {
        const plan = await getOwnerPlan(ownerId);
        if (!isPlanActive(plan)) {
          return c.json(
            { error: "Votre abonnement est expiré. Le compte est en lecture seule jusqu’à l’activation d’un plan." },
            403,
          );
        }
        const requiresDelivery = actionRef.startsWith("delivery.")
          || actionBody.orderType === "delivery"
          || actionBody.role === "delivery"
          || ["out_for_delivery", "delivered"].includes(String(actionBody.status ?? ""));
        if (requiresDelivery && !hasPlanFeature(plan, "delivery")) {
          return c.json({ error: "Le module de livraison n’est pas inclus dans les options actives de cet abonnement." }, 403);
        }
        if (actionRef === "orders.createByQr" && !hasPlanFeature(plan, "qr_orders")) {
          return c.json({ error: "La commande par QR code n’est pas incluse dans les options actives de cet abonnement." }, 403);
        }
        if (actionBody.orderType === "dine_in" && !hasPlanFeature(plan, "service")) {
          return c.json({ error: "Le service en salle n’est pas inclus dans les options actives de cet abonnement." }, 403);
        }
        if (actionBody.paymentMethod === "cash" && !hasPlanFeature(plan, "cash_payment")) {
          return c.json({ error: "Le paiement en espèces n’est pas inclus dans les options actives de cet abonnement." }, 403);
        }
        if (actionBody.paymentMethod === "mobile_money" && !hasPlanFeature(plan, "mobile_money")) {
          return c.json({ error: "Le paiement Mobile Money n’est pas inclus dans les options actives de cet abonnement." }, 403);
        }
      }
    }
    if (actionRef === "delivery.listDriverLocations") {
      let body: { restaurantId?: string };
      try {
        body = await c.req.raw.clone().json() as { restaurantId?: string };
      } catch {
        return c.json({ error: "Corps de requête JSON invalide." }, 400);
      }
      if (body.restaurantId) {
        const planOwnerId = await getRestaurantOwnerId(body.restaurantId);
        const plan = planOwnerId ? await getOwnerPlan(planOwnerId) : null;
        if (!hasPlanFeature(plan, "delivery")) {
          return c.json({ error: "Le module de livraison n’est pas inclus dans les options actives de cet abonnement." }, 403);
        }
      }
    }

    if (actionRef.startsWith("support.") && actionRef !== "support.create") {
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<Record<string, string>>();
      if (actionRef === "support.listMine") return c.json(await sql(
        `SELECT id, subject, message, status, priority, created_at, updated_at
         FROM saas_support_tickets WHERE owner_id = $1::uuid ORDER BY updated_at DESC LIMIT 100`, [payload.sub]));
      if (actionRef === "support.create") return c.json({ error: "Action invalide" }, 400);
      return c.json({ error: "Action support inconnue" }, 404);
    }
    if (actionRef === "support.create") {
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ subject?: string; message?: string }>();
      if (!body.subject?.trim() || body.subject.trim().length > 160 || !body.message?.trim() || body.message.trim().length > 5000) return c.json({ error: "Sujet et message requis (limites 160 et 5000 caractères)." }, 400);
      const rows = await sql<{ id: string }[]>(`INSERT INTO saas_support_tickets (owner_id, subject, message) VALUES ($1::uuid, $2, $3) RETURNING id`, [payload.sub, body.subject.trim(), body.message.trim()]);
      return c.json({ ok: true, id: rows[0].id });
    }

    if (actionRef.startsWith("superAdmin.")) {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      if (!(await isSuperAdmin(payload.sub))) {
        return c.json({ error: "Accès réservé au super-administrateur." }, 403);
      }

      const audit = async (
        action: string,
        targetType: string,
        targetId: string | null,
        details: Record<string, unknown> = {},
      ) => {
        await sql(
          `INSERT INTO saas_admin_audit_log (admin_user_id, action, target_type, target_id, details)
           VALUES ($1::uuid, $2, $3, $4, $5::jsonb)`,
          [payload.sub, action, targetType, targetId, JSON.stringify(details)],
        );
      };

      if (actionRef === "superAdmin.overview") {
        const [accounts, restaurants, usage, plans] = await Promise.all([
          sql<{ total: number; active: number; adminCreated: number }[]>(
            `SELECT COUNT(*)::int AS total,
                    COUNT(*) FILTER (WHERE is_active)::int AS active,
                    COUNT(*) FILTER (WHERE created_by_admin)::int AS admin_created
             FROM users
             WHERE (global_role = 'owner' OR id IN (SELECT owner_id FROM restaurants WHERE deleted_at IS NULL))
               AND lower(email) <> ALL($1::text[])`, [Array.from(superAdminEmails)],
          ),
          sql<{ total: number; active: number; located: number }[]>(
            `SELECT COUNT(*)::int AS total,
                    COUNT(*) FILTER (WHERE is_active)::int AS active,
                    COUNT(*) FILTER (WHERE latitude IS NOT NULL AND longitude IS NOT NULL)::int AS located
             FROM restaurants WHERE deleted_at IS NULL`,
          ),
          sql<{ activeToday: number; active30Days: number; actions30Days: number }[]>(
            `SELECT COUNT(DISTINCT user_id) FILTER (WHERE activity_date = CURRENT_DATE)::int AS active_today,
                    COUNT(DISTINCT user_id)::int AS active_30_days,
                    COALESCE(SUM(action_count), 0)::int AS actions_30_days
             FROM saas_usage_daily
             WHERE activity_date >= CURRENT_DATE - INTERVAL '29 days'`,
          ),
          sql<{ total: number; trial: number; expired: number }[]>(
            `SELECT COUNT(*)::int AS total,
                    COUNT(*) FILTER (WHERE status = 'trial' AND trial_ends_at > NOW())::int AS trial,
                    COUNT(*) FILTER (WHERE status = 'expired' OR (status = 'trial' AND trial_ends_at <= NOW()))::int AS expired
             FROM subscriptions`,
          ),
        ]);
        return c.json({
          accounts: accounts[0],
          restaurants: restaurants[0],
          usage: usage[0],
          subscriptions: plans[0],
        });
      }

      if (actionRef === "superAdmin.listAccounts") {
        const rows = await sql(
          `SELECT u.id, u.full_name, u.email, u.is_active, u.created_by_admin, u.created_at,
                  COALESCE(rc.restaurant_count, 0)::int AS restaurant_count,
                  COALESCE(ua.actions_30_days, 0)::int AS actions_30_days,
                  ua.last_active_at,
                  s.plan_id, p.code AS plan_code, p.name AS plan_name,
                  s.status AS subscription_status, s.trial_ends_at,
                  CASE WHEN o.custom_price_fcfa IS NOT NULL
                         AND (o.expires_at IS NULL OR o.expires_at > NOW())
                       THEN o.custom_price_fcfa ELSE p.price_fcfa END AS effective_price_fcfa,
                  o.custom_price_fcfa,
                  CASE WHEN o.expires_at IS NULL OR o.expires_at > NOW()
                       THEN COALESCE(o.max_restaurants, p.max_restaurants)
                       ELSE p.max_restaurants END AS effective_max_restaurants,
                  CASE WHEN o.expires_at IS NULL OR o.expires_at > NOW()
                       THEN COALESCE(o.max_tables_per_restaurant, p.max_tables_per_restaurant)
                       ELSE p.max_tables_per_restaurant END AS effective_max_tables,
                  CASE WHEN o.expires_at IS NULL OR o.expires_at > NOW()
                       THEN COALESCE(o.max_users_per_restaurant, p.max_users_per_restaurant)
                       ELSE p.max_users_per_restaurant END AS effective_max_users,
                  CASE WHEN o.custom_features IS NOT NULL AND (o.expires_at IS NULL OR o.expires_at > NOW())
                       THEN o.custom_features ELSE p.features END AS effective_features,
                  p.features AS plan_features,
                  o.custom_features,
                  s.current_period_start, s.current_period_end,
                  s.billing_months, s.billing_total_fcfa::text AS billing_total_fcfa,
                  o.max_restaurants AS override_max_restaurants,
                  o.max_tables_per_restaurant AS override_max_tables,
                  o.max_users_per_restaurant AS override_max_users,
                  o.expires_at AS override_expires_at, o.reason AS override_reason
           FROM users u
           LEFT JOIN LATERAL (
             SELECT COUNT(*) AS restaurant_count FROM restaurants r
             WHERE r.owner_id = u.id AND r.deleted_at IS NULL
           ) rc ON true
           LEFT JOIN LATERAL (
             SELECT SUM(action_count) AS actions_30_days, MAX(last_active_at) AS last_active_at
             FROM saas_usage_daily WHERE user_id = u.id
               AND activity_date >= CURRENT_DATE - INTERVAL '29 days'
           ) ua ON true
           LEFT JOIN LATERAL (
             SELECT plan_id, status, trial_ends_at, current_period_start, current_period_end,
                    billing_months, billing_total_fcfa
             FROM subscriptions
             WHERE owner_id = u.id ORDER BY created_at DESC LIMIT 1
           ) s ON true
           LEFT JOIN subscription_plans p ON p.id = s.plan_id
           LEFT JOIN saas_subscription_overrides o ON o.owner_id = u.id
           WHERE (u.global_role = 'owner'
              OR EXISTS (SELECT 1 FROM restaurants r WHERE r.owner_id = u.id AND r.deleted_at IS NULL))
             AND lower(u.email) <> ALL($1::text[])
           ORDER BY u.created_at DESC`,
          [Array.from(superAdminEmails)],
        );
        return c.json(rows);
      }

      if (actionRef === "superAdmin.listPlans") {
        return c.json(await sql(
          `SELECT id, code, name, price_fcfa, max_restaurants,
                  max_tables_per_restaurant, max_users_per_restaurant, features
           FROM subscription_plans WHERE is_active = true
           ORDER BY price_fcfa, name`,
        ));
      }

      if (actionRef === "superAdmin.listRestaurants") {
        return c.json(await sql(
          `SELECT r.id, r.name, r.address, r.phone, r.latitude, r.longitude,
                  r.is_active, r.created_at, r.owner_id,
                  u.full_name AS owner_name, u.email AS owner_email,
                  COALESCE(ua.actions_30_days, 0)::int AS actions_30_days,
                  ua.last_active_at
           FROM restaurants r
           LEFT JOIN users u ON u.id = r.owner_id
           LEFT JOIN LATERAL (
             SELECT SUM(action_count) AS actions_30_days, MAX(last_active_at) AS last_active_at
               FROM saas_restaurant_usage_daily
               WHERE restaurant_id = r.id
                 AND activity_date >= CURRENT_DATE - INTERVAL '29 days'
           ) ua ON true
           WHERE r.deleted_at IS NULL
           ORDER BY r.created_at DESC`,
        ));
      }

      if (actionRef === "superAdmin.listDrivers") {
        const rows = await sql<{
          id: string; full_name: string; email: string | null; phone: string | null; is_active: boolean; created_at: string;
          city: string | null; districts: string | null; vehicle_type: string | null; vehicle_model: string | null; vehicle_plate: string | null;
          id_number: string | null; id_expiry: string | null; cni_photo: string | null;
          license_number: string | null; license_expiry: string | null; license_photo: string | null;
          insurance_expiry: string | null; technical_control_expiry: string | null; vignette_expiry: string | null;
          is_approved: boolean; approved_at: string | null; approval_note: string | null; approved_by_name: string | null;
          memberships: { restaurantId: string; restaurantName: string; role: string }[] | string;
          deliveries_count: number; has_profile: boolean;
        }[]>(
          `SELECT u.id, u.full_name, u.email, u.phone, u.is_active, u.created_at,
                  dp.city, dp.districts, dp.vehicle_type, dp.vehicle_model, dp.vehicle_plate,
                  dp.id_number, dp.id_expiry::text AS id_expiry, dp.cni_photo,
                  dp.license_number, dp.license_expiry::text AS license_expiry, dp.license_photo,
                  dp.insurance_expiry::text AS insurance_expiry, dp.technical_control_expiry::text AS technical_control_expiry, dp.vignette_expiry::text AS vignette_expiry,
                  COALESCE(dp.is_approved, false) AS is_approved, dp.approved_at, dp.approval_note,
                  (dp.user_id IS NOT NULL) AS has_profile,
                  au.full_name AS approved_by_name,
                  COALESCE((SELECT json_agg(json_build_object('restaurantId', r.id, 'restaurantName', r.name, 'role', rs.role::text) ORDER BY r.name)
                            FROM restaurant_staff rs JOIN restaurants r ON r.id = rs.restaurant_id
                            WHERE rs.user_id = u.id AND rs.deleted_at IS NULL AND r.deleted_at IS NULL), '[]'::json) AS memberships,
                  COALESCE((SELECT COUNT(*)::int FROM orders o WHERE o.delivery_driver_id = u.id AND o.status = 'delivered'), 0) AS deliveries_count
           FROM users u
           LEFT JOIN driver_profiles dp ON dp.user_id = u.id
           LEFT JOIN users au ON au.id = dp.approved_by
           WHERE dp.user_id IS NOT NULL
              OR EXISTS (SELECT 1 FROM restaurant_staff rs WHERE rs.user_id = u.id AND rs.role = 'delivery' AND rs.deleted_at IS NULL)
           ORDER BY COALESCE(dp.is_approved, false) ASC, u.created_at DESC`,
        );
        return c.json(rows.map((row) => {
          const docs = evaluateDriverDocuments(row.has_profile ? row : null);
          const memberships = typeof row.memberships === "string" ? JSON.parse(row.memberships) : (row.memberships ?? []);
          return {
            id: row.id, fullName: row.full_name, email: row.email, phone: row.phone, isActive: row.is_active, createdAt: row.created_at,
            city: row.city, districts: row.districts, vehicleType: row.vehicle_type, vehicleModel: row.vehicle_model, vehiclePlate: row.vehicle_plate,
            idNumber: row.id_number, idExpiry: row.id_expiry, cniPhoto: row.cni_photo,
            licenseNumber: row.license_number, licenseExpiry: row.license_expiry, licensePhoto: row.license_photo,
            insuranceExpiry: row.insurance_expiry, technicalControlExpiry: row.technical_control_expiry, vignetteExpiry: row.vignette_expiry,
            isApproved: Boolean(row.is_approved) && docs.documentsComplete,
            documentsComplete: docs.documentsComplete, missingDocuments: docs.missingDocuments,
            approvedAt: row.approved_at, approvedByName: row.approved_by_name, approvalNote: row.approval_note,
            hasProfile: row.has_profile, memberships, deliveriesCount: Number(row.deliveries_count ?? 0),
          };
        }));
      }
      if (actionRef === "superAdmin.setDriverApproval") {
        const body = await c.req.json<{ driverUserId?: string; approved?: boolean; reason?: string }>();
        if (!body.driverUserId || typeof body.approved !== "boolean") return c.json({ error: "Livreur et décision requis." }, 400);
        const driverRows = await sql<{
          id: string; full_name: string; email: string | null; has_profile: boolean;
          id_number: string | null; id_expiry: string | null; cni_photo: string | null;
          license_number: string | null; license_expiry: string | null; license_photo: string | null;
        }[]>(
          `SELECT u.id, u.full_name, u.email, (dp.user_id IS NOT NULL) AS has_profile,
                  dp.id_number, dp.id_expiry::text AS id_expiry, dp.cni_photo,
                  dp.license_number, dp.license_expiry::text AS license_expiry, dp.license_photo
           FROM users u LEFT JOIN driver_profiles dp ON dp.user_id = u.id
           WHERE u.id = $1::uuid AND (
             dp.user_id IS NOT NULL OR EXISTS (SELECT 1 FROM restaurant_staff rs WHERE rs.user_id = u.id AND rs.role = 'delivery' AND rs.deleted_at IS NULL)
           ) LIMIT 1`,
          [body.driverUserId],
        );
        const driver = driverRows[0];
        if (!driver) return c.json({ error: "Livreur introuvable." }, 404);
        if (body.approved) {
          if (!driver.has_profile) return c.json({ error: "Ce livreur n’a pas encore rempli son profil (CNI et permis de conduire)." }, 400);
          const docs = evaluateDriverDocuments(driver);
          if (!docs.documentsComplete) return c.json({ error: `Validation impossible : documents manquants ou invalides (${docs.missingDocuments.join(", ")}).` }, 400);
          await sql(
            `UPDATE driver_profiles SET is_approved = true, approved_at = NOW(), approved_by = $2::uuid, approval_note = $3, updated_at = NOW()
             WHERE user_id = $1::uuid`,
            [driver.id, payload.sub, body.reason?.trim().slice(0, 500) || null],
          );
        } else {
          await sql(
            `UPDATE driver_profiles SET is_approved = false, approved_at = NULL, approved_by = NULL, approval_note = $2, updated_at = NOW()
             WHERE user_id = $1::uuid`,
            [driver.id, body.reason?.trim().slice(0, 500) || null],
          );
          await sql(`UPDATE driver_availability SET is_online = false, updated_at = NOW() WHERE user_id = $1::uuid`, [driver.id]).catch(() => undefined);
          await sql(
            `UPDATE driver_sessions SET status = 'closed', ended_at = COALESCE(ended_at, NOW()), closing_note = 'Autorisation retirée par l’administration'
             WHERE driver_id = $1::uuid AND status = 'open'`,
            [driver.id],
          ).catch(() => undefined);
        }
        await audit(
          body.approved ? "DRIVER_APPROVED" : "DRIVER_APPROVAL_REVOKED",
          "driver",
          driver.id,
          { driverName: driver.full_name, driverEmail: driver.email, reason: body.reason?.trim() || null },
        );
        return c.json({ ok: true, isApproved: body.approved });
      }

      if (actionRef === "superAdmin.listAudit") {
        const body = await c.req.json<{ page?: number; pageSize?: number; action?: string; admin?: string; from?: string; to?: string }>();
        const page = Math.max(1, Math.min(10000, Math.floor(body.page ?? 1)));
        const pageSize = Math.max(10, Math.min(100, Math.floor(body.pageSize ?? 25)));
        const action = body.action?.trim() || null;
        const admin = body.admin?.trim() || null;
        const from = body.from || null;
        const to = body.to || null;
        const rows = await sql(`SELECT a.id, a.action, a.target_type, a.target_id, a.details, a.created_at,
                  u.full_name AS admin_name, u.email AS admin_email, COUNT(*) OVER()::int AS total_count
           FROM saas_admin_audit_log a JOIN users u ON u.id = a.admin_user_id
           WHERE ($1::text IS NULL OR a.action ILIKE '%' || $1 || '%')
             AND ($2::text IS NULL OR u.email ILIKE '%' || $2 || '%' OR u.full_name ILIKE '%' || $2 || '%')
             AND ($3::date IS NULL OR a.created_at >= $3::date)
             AND ($4::date IS NULL OR a.created_at < $4::date + INTERVAL '1 day')
           ORDER BY a.created_at DESC LIMIT $5 OFFSET $6`, [action, admin, from, to, pageSize, (page - 1) * pageSize]);
        return c.json({ rows, total: rows[0]?.total_count ?? 0, page, pageSize });
      }

      if (actionRef === "superAdmin.supportList") return c.json(await sql(
        `SELECT t.id, t.subject, t.message, t.status, t.priority, t.created_at, t.updated_at,
                u.id AS owner_id, u.full_name AS owner_name, u.email AS owner_email,
                COALESCE((SELECT json_agg(json_build_object('message', r.message, 'created_at', r.created_at, 'author_name', ru.full_name) ORDER BY r.created_at)
                          FROM saas_support_replies r JOIN users ru ON ru.id = r.author_id WHERE r.ticket_id = t.id), '[]'::json) AS replies
         FROM saas_support_tickets t JOIN users u ON u.id = t.owner_id
         ORDER BY CASE t.status WHEN 'open' THEN 0 WHEN 'in_progress' THEN 1 ELSE 2 END, t.updated_at DESC LIMIT 500`));
      if (actionRef === "superAdmin.accountHistory") {
        const body = await c.req.json<{ ownerId?: string }>();
        if (!body.ownerId) return c.json({ error: "Client requis." }, 400);
        const [payments, subscriptions, actions] = await Promise.all([
          sql(`SELECT 'payment' AS kind, sp.id, sp.paid_at AS created_at, sp.amount_fcfa::text AS summary, sp.plan_name, sp.voided_at, sp.void_reason, sp.reference, admin.full_name AS actor
               FROM saas_subscription_payments sp JOIN users admin ON admin.id=sp.recorded_by WHERE sp.owner_id=$1::uuid ORDER BY sp.paid_at DESC LIMIT 100`,[body.ownerId]),
          sql(`SELECT 'subscription' AS kind, a.id, a.created_at, a.action AS summary, a.details, u.full_name AS actor FROM saas_admin_audit_log a JOIN users u ON u.id=a.admin_user_id WHERE a.target_type='user' AND a.target_id=$1 AND a.action='SUBSCRIPTION_UPDATED' ORDER BY a.created_at DESC LIMIT 100`,[body.ownerId]),
          sql(`SELECT 'admin_action' AS kind, a.id, a.created_at, a.action AS summary, a.details, u.full_name AS actor FROM saas_admin_audit_log a JOIN users u ON u.id=a.admin_user_id WHERE a.target_id=$1 ORDER BY a.created_at DESC LIMIT 100`,[body.ownerId]),
        ]);
        return c.json({ payments, subscriptions, actions });
      }
      if (actionRef === "superAdmin.voidPayment") {
        const body = await c.req.json<{paymentId?:string;reason?:string}>();
        if (!body.paymentId || !body.reason?.trim()) return c.json({error:"Paiement et motif requis."},400);
        const rows = await sql(`UPDATE saas_subscription_payments SET voided_at=NOW(), void_reason=$1, corrected_by=$2::uuid WHERE id=$3::uuid AND voided_at IS NULL RETURNING owner_id, amount_fcfa`,[body.reason.trim().slice(0,1000),payload.sub,body.paymentId]);
        if (!rows.length) return c.json({error:"Paiement introuvable ou déjà corrigé."},404);
        await sql(`INSERT INTO saas_admin_audit_log (admin_user_id,action,target_type,target_id,details) VALUES ($1::uuid,'PAYMENT_VOIDED','payment',$2,jsonb_build_object('ownerId',$3,'amountFcfa',$4,'reason',$5))`,[payload.sub,body.paymentId,rows[0].owner_id,rows[0].amount_fcfa,body.reason.trim()]);
        return c.json({ok:true});
      }
      if (actionRef === "superAdmin.supportUpdate") {
        const body = await c.req.json<{ ticketId?: string; status?: string; reply?: string }>();
        if (!body.ticketId || !["open", "in_progress", "resolved"].includes(body.status ?? "")) return c.json({ error: "Ticket et statut requis." }, 400);
        await sql(`UPDATE saas_support_tickets SET status = $1, updated_at = NOW() WHERE id = $2::uuid`, [body.status, body.ticketId]);
        if (body.reply?.trim()) await sql(`INSERT INTO saas_support_replies (ticket_id, author_id, message) VALUES ($1::uuid, $2::uuid, $3)`, [body.ticketId, payload.sub, body.reply.trim().slice(0, 5000)]);
        await sql(`INSERT INTO saas_admin_audit_log (admin_user_id, action, target_type, target_id, details) VALUES ($1::uuid, 'SUPPORT_TICKET_UPDATED', 'support_ticket', $2, jsonb_build_object('status', $3, 'replied', $4))`, [payload.sub, body.ticketId, body.status, Boolean(body.reply?.trim())]);
        return c.json({ ok: true });
      }
      if (actionRef === "superAdmin.runtimeStatus") {
        const [db] = await sql<{ ok: number; now: string }[]>(`SELECT 1 AS ok, NOW()::text AS now`);
        const events = await sql(`SELECT id, severity, category, message, created_at FROM saas_runtime_events ORDER BY created_at DESC LIMIT 100`);
        return c.json({ database: db ? "ok" : "error", checkedAt: db?.now ?? new Date().toISOString(), events });
      }

      if (actionRef === "superAdmin.dashboardOverview") {
        const body = await c.req.json<{ period?: string }>();
        const periods = {
          "7days": { interval: "7 days", unit: "day", seriesStart: "6 days" },
          "30days": { interval: "30 days", unit: "day", seriesStart: "29 days" },
          "12months": { interval: "12 months", unit: "month", seriesStart: "11 months" },
        } as const;
        if (!body.period || !Object.hasOwn(periods, body.period)) {
          return c.json({ error: "Période du tableau de bord invalide." }, 400);
        }
        const selected = periods[body.period as keyof typeof periods];
        const truncUnit = selected.unit;
        const bucketInterval = selected.unit === "day" ? "1 day" : "1 month";
        const [accountMetrics, subscriptionRows, paymentMetrics, trends, alerts, recentPayments] = await Promise.all([
          sql(
            `WITH owners AS (
               SELECT u.id, u.created_at
               FROM users u
               WHERE u.global_role = 'owner'
                  OR EXISTS (SELECT 1 FROM restaurants r WHERE r.owner_id = u.id AND r.deleted_at IS NULL)
             ), owner_restaurants AS (
               SELECT created_at FROM restaurants WHERE deleted_at IS NULL
             )
             SELECT
               (SELECT COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '${selected.interval}')::int FROM owners) AS new_accounts,
               (SELECT COUNT(*) FILTER (
                  WHERE created_at >= NOW() - INTERVAL '${selected.interval}' * 2
                    AND created_at < NOW() - INTERVAL '${selected.interval}'
                )::int FROM owners) AS previous_accounts,
               (SELECT COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '${selected.interval}')::int FROM owner_restaurants) AS new_restaurants,
               (SELECT COUNT(*) FILTER (
                  WHERE created_at >= NOW() - INTERVAL '${selected.interval}' * 2
                    AND created_at < NOW() - INTERVAL '${selected.interval}'
                )::int FROM owner_restaurants) AS previous_restaurants,
               (SELECT COUNT(*)::int FROM users
                WHERE is_active = false AND (
                  global_role = 'owner'
                  OR id IN (SELECT owner_id FROM restaurants WHERE deleted_at IS NULL)
                )) AS suspended_accounts`,
          ),
          sql<{
            plan_name: string;
            active_count: number;
            trial_count: number;
            expired_count: number;
            cancelled_count: number;
            expiring_count: number;
            monthly_recurring_fcfa: string;
            current_period_forecast_fcfa: string;
          }[]>(
            `WITH latest_subscriptions AS (
               SELECT DISTINCT ON (s.owner_id)
                      s.owner_id, s.status, s.trial_ends_at, s.current_period_end,
                      s.billing_months, s.billing_total_fcfa, p.name AS plan_name,
                      p.price_fcfa, o.custom_price_fcfa, o.expires_at AS override_expires_at
               FROM subscriptions s
               JOIN subscription_plans p ON p.id = s.plan_id
               LEFT JOIN saas_subscription_overrides o ON o.owner_id = s.owner_id
               ORDER BY s.owner_id, s.created_at DESC
             ), effective AS (
               SELECT *, CASE WHEN custom_price_fcfa IS NOT NULL
                                   AND (override_expires_at IS NULL OR override_expires_at > NOW())
                              THEN custom_price_fcfa ELSE price_fcfa END::bigint AS monthly_price
               FROM latest_subscriptions
             )
             SELECT plan_name,
                    COUNT(*) FILTER (
                      WHERE status = 'active' AND (current_period_end IS NULL OR current_period_end > NOW())
                    )::int AS active_count,
                    COUNT(*) FILTER (
                      WHERE status = 'trial' AND trial_ends_at > NOW()
                    )::int AS trial_count,
                    COUNT(*) FILTER (
                      WHERE status = 'expired'
                         OR (status = 'trial' AND trial_ends_at <= NOW())
                         OR (status = 'active' AND current_period_end <= NOW())
                    )::int AS expired_count,
                    COUNT(*) FILTER (WHERE status = 'cancelled')::int AS cancelled_count,
                    COUNT(*) FILTER (
                      WHERE (status = 'trial' AND trial_ends_at > NOW() AND trial_ends_at <= NOW() + INTERVAL '7 days')
                         OR (status = 'active' AND current_period_end > NOW()
                             AND current_period_end <= NOW() + INTERVAL '7 days')
                    )::int AS expiring_count,
                    COALESCE(SUM(monthly_price) FILTER (
                      WHERE status = 'active' AND (current_period_end IS NULL OR current_period_end > NOW())
                    ), 0)::text AS monthly_recurring_fcfa,
                    COALESCE(SUM(COALESCE(billing_total_fcfa, monthly_price * GREATEST(billing_months, 1))) FILTER (
                      WHERE status = 'active' AND (current_period_end IS NULL OR current_period_end > NOW())
                    ), 0)::text AS current_period_forecast_fcfa
             FROM effective
             GROUP BY plan_name
             ORDER BY plan_name`,
          ),
          sql<{ collected_fcfa: string; payment_count: number }[]>(
            `SELECT COALESCE(SUM(amount_fcfa), 0)::text AS collected_fcfa, COUNT(*)::int AS payment_count
             FROM saas_subscription_payments
             WHERE paid_at >= NOW() - INTERVAL '${selected.interval}'`,
          ),
          sql(
            `WITH buckets AS (
               SELECT generate_series(
                 date_trunc('${truncUnit}', NOW() - INTERVAL '${selected.seriesStart}'),
                 date_trunc('${truncUnit}', NOW()),
                 INTERVAL '${bucketInterval}'
               ) AS bucket
             ), owners AS (
               SELECT date_trunc('${truncUnit}', created_at) AS bucket, COUNT(*)::int AS total
               FROM users
               WHERE created_at >= NOW() - INTERVAL '${selected.interval}'
                 AND (
                   global_role = 'owner'
                   OR id IN (SELECT owner_id FROM restaurants WHERE deleted_at IS NULL)
                 )
               GROUP BY 1
             ), subscriptions AS (
               SELECT date_trunc('${truncUnit}', created_at) AS bucket, COUNT(*)::int AS total
               FROM saas_admin_audit_log
               WHERE action = 'SUBSCRIPTION_UPDATED'
                 AND created_at >= NOW() - INTERVAL '${selected.interval}'
               GROUP BY 1
             ), payments AS (
               SELECT date_trunc('${truncUnit}', paid_at) AS bucket, SUM(amount_fcfa)::bigint AS total
               FROM saas_subscription_payments
               WHERE paid_at >= NOW() - INTERVAL '${selected.interval}'
               GROUP BY 1
             )
             SELECT buckets.bucket::date::text AS bucket,
                    COALESCE(owners.total, 0)::int AS new_accounts,
                    COALESCE(subscriptions.total, 0)::int AS subscription_changes,
                    COALESCE(payments.total, 0)::text AS collected_fcfa
             FROM buckets
             LEFT JOIN owners USING (bucket)
             LEFT JOIN subscriptions USING (bucket)
             LEFT JOIN payments USING (bucket)
             ORDER BY buckets.bucket`,
          ),
          sql(
            `WITH latest_subscriptions AS (
               SELECT DISTINCT ON (s.owner_id)
                      s.owner_id, s.status, s.trial_ends_at, s.current_period_end,
                      p.name AS plan_name
               FROM subscriptions s
               JOIN subscription_plans p ON p.id = s.plan_id
               ORDER BY s.owner_id, s.created_at DESC
             ), owner_states AS (
               SELECT u.id AS owner_id, u.full_name AS owner_name, u.email AS owner_email,
                      u.is_active, s.plan_name, s.status, s.trial_ends_at, s.current_period_end,
                      CASE
                        WHEN u.is_active = false THEN 'suspended'
                        WHEN s.status = 'trial' AND s.trial_ends_at > NOW()
                          AND s.trial_ends_at <= NOW() + INTERVAL '7 days' THEN 'trial_ending'
                        WHEN s.status = 'active' AND s.current_period_end > NOW()
                          AND s.current_period_end <= NOW() + INTERVAL '7 days' THEN 'subscription_ending'
                        ELSE 'expired'
                      END AS type,
                      CASE WHEN s.status = 'trial' THEN s.trial_ends_at ELSE s.current_period_end END AS due_at
               FROM users u
               LEFT JOIN latest_subscriptions s ON s.owner_id = u.id
               WHERE u.global_role = 'owner'
                  OR EXISTS (SELECT 1 FROM restaurants r WHERE r.owner_id = u.id AND r.deleted_at IS NULL)
             )
             SELECT owner_id, owner_name, owner_email, plan_name, type, due_at
             FROM owner_states
             WHERE is_active = false
                OR (status = 'trial' AND trial_ends_at > NOW() AND trial_ends_at <= NOW() + INTERVAL '7 days')
                OR (status = 'active' AND current_period_end > NOW() AND current_period_end <= NOW() + INTERVAL '7 days')
                OR status = 'expired'
                OR (status = 'trial' AND trial_ends_at <= NOW())
                OR (status = 'active' AND current_period_end <= NOW())
             ORDER BY CASE type
               WHEN 'expired' THEN 0
               WHEN 'suspended' THEN 1
               WHEN 'trial_ending' THEN 2
               ELSE 3
             END, due_at NULLS FIRST
             LIMIT 12`,
          ),
          sql(
            `SELECT sp.id, sp.owner_id, u.full_name AS owner_name, u.email AS owner_email,
                    sp.plan_name, sp.amount_fcfa::text AS amount_fcfa, sp.payment_method,
                    sp.reference, sp.note, sp.paid_at, sp.created_at, sp.voided_at, sp.void_reason,
                    admin.full_name AS recorded_by_name
             FROM saas_subscription_payments sp
             JOIN users u ON u.id = sp.owner_id
             JOIN users admin ON admin.id = sp.recorded_by
             ORDER BY sp.paid_at DESC LIMIT 6`,
          ),
        ]);
        const metrics = {
          ...accountMetrics[0],
          active_subscriptions: subscriptionRows.reduce((total, row) => total + row.active_count, 0),
          trial_subscriptions: subscriptionRows.reduce((total, row) => total + row.trial_count, 0),
          expiring_soon: subscriptionRows.reduce((total, row) => total + row.expiring_count, 0),
          expired_subscriptions: subscriptionRows.reduce((total, row) => total + row.expired_count, 0),
          cancelled_subscriptions: subscriptionRows.reduce((total, row) => total + row.cancelled_count, 0),
          monthly_recurring_fcfa: subscriptionRows.reduce(
            (total, row) => total + BigInt(row.monthly_recurring_fcfa),
            0n,
          ).toString(),
          current_period_forecast_fcfa: subscriptionRows.reduce(
            (total, row) => total + BigInt(row.current_period_forecast_fcfa),
            0n,
          ).toString(),
          collected_fcfa: paymentMetrics[0].collected_fcfa,
          payment_count: paymentMetrics[0].payment_count,
        };
        return c.json({
          period: body.period,
          metrics,
          byPlan: subscriptionRows,
          trends,
          alerts,
          recentPayments,
        });
      }

      if (actionRef === "superAdmin.financialOverview") {
        const body = await c.req.json<{ period?: string }>();
        const allowedPeriods = new Set(["month", "30days", "year", "all"]);
        const period = body.period ?? "month";
        if (!allowedPeriods.has(period)) {
          return c.json({ error: "Période de revenus invalide." }, 400);
        }
        const paymentPeriodCondition = `voided_at IS NULL AND (${period === "month"
          ? "paid_at >= date_trunc('month', NOW())"
          : period === "30days"
            ? "paid_at >= NOW() - INTERVAL '30 days'"
            : period === "year"
              ? "paid_at >= date_trunc('year', NOW())"
              : "TRUE"})`;
        const [collections, planTotals, payments, activeSubscriptions] = await Promise.all([
          sql<{ total_fcfa: string; payment_count: number }[]>(
            `SELECT COALESCE(SUM(amount_fcfa), 0)::text AS total_fcfa,
                    COUNT(*)::int AS payment_count
             FROM saas_subscription_payments
             WHERE ${paymentPeriodCondition}`,
          ),
          sql<{
            plan_name: string;
            collected_fcfa: string;
            payment_count: number;
            forecast_fcfa: string;
            active_count: number;
          }[]>(
            `WITH collected AS (
               SELECT plan_name, SUM(amount_fcfa) AS collected_fcfa, COUNT(*)::int AS payment_count
               FROM saas_subscription_payments
               WHERE ${paymentPeriodCondition}
               GROUP BY plan_name
             ), current_subscriptions AS (
               SELECT p.name AS plan_name,
                      COALESCE(s.billing_total_fcfa, effective_price.price_fcfa * GREATEST(s.billing_months, 1)) AS forecast_fcfa
               FROM users u
               JOIN LATERAL (
                 SELECT plan_id, status, current_period_end, billing_months, billing_total_fcfa
                 FROM subscriptions
                 WHERE owner_id = u.id
                 ORDER BY created_at DESC LIMIT 1
               ) s ON true
               JOIN subscription_plans p ON p.id = s.plan_id
               LEFT JOIN saas_subscription_overrides o ON o.owner_id = u.id
               CROSS JOIN LATERAL (
                 SELECT CASE WHEN o.custom_price_fcfa IS NOT NULL
                                  AND (o.expires_at IS NULL OR o.expires_at > NOW())
                             THEN o.custom_price_fcfa ELSE p.price_fcfa END::bigint AS price_fcfa
               ) effective_price
               WHERE s.status = 'active'
                 AND (s.current_period_end IS NULL OR s.current_period_end > NOW())
             ), forecast AS (
               SELECT plan_name, SUM(forecast_fcfa) AS forecast_fcfa, COUNT(*)::int AS active_count
               FROM current_subscriptions
               GROUP BY plan_name
             )
             SELECT COALESCE(c.plan_name, f.plan_name) AS plan_name,
                    COALESCE(c.collected_fcfa, 0)::text AS collected_fcfa,
                    COALESCE(c.payment_count, 0)::int AS payment_count,
                    COALESCE(f.forecast_fcfa, 0)::text AS forecast_fcfa,
                    COALESCE(f.active_count, 0)::int AS active_count
             FROM collected c
             FULL OUTER JOIN forecast f ON f.plan_name = c.plan_name
             ORDER BY COALESCE(c.plan_name, f.plan_name)`,
          ),
          sql(
            `SELECT sp.id, sp.owner_id, u.full_name AS owner_name, u.email AS owner_email,
                    sp.plan_name, sp.amount_fcfa::text AS amount_fcfa, sp.payment_method,
                    sp.reference, sp.note, sp.paid_at, sp.created_at,
                    admin.full_name AS recorded_by_name
             FROM saas_subscription_payments sp
             JOIN users u ON u.id = sp.owner_id
             JOIN users admin ON admin.id = sp.recorded_by
             WHERE ${paymentPeriodCondition}
             ORDER BY sp.paid_at DESC LIMIT 500`,
          ),
          sql(
            `SELECT u.id AS owner_id, u.full_name AS owner_name, u.email AS owner_email,
                    p.name AS plan_name, effective_price.price_fcfa::text AS monthly_price_fcfa,
                    s.billing_months,
                    COALESCE(s.billing_total_fcfa, effective_price.price_fcfa * GREATEST(s.billing_months, 1))::text AS forecast_fcfa,
                    s.current_period_end
             FROM users u
             JOIN LATERAL (
               SELECT plan_id, status, current_period_end, billing_months, billing_total_fcfa
               FROM subscriptions
               WHERE owner_id = u.id
               ORDER BY created_at DESC LIMIT 1
             ) s ON true
             JOIN subscription_plans p ON p.id = s.plan_id
             LEFT JOIN saas_subscription_overrides o ON o.owner_id = u.id
             CROSS JOIN LATERAL (
               SELECT CASE WHEN o.custom_price_fcfa IS NOT NULL
                                AND (o.expires_at IS NULL OR o.expires_at > NOW())
                           THEN o.custom_price_fcfa ELSE p.price_fcfa END::bigint AS price_fcfa
             ) effective_price
             WHERE s.status = 'active'
               AND (s.current_period_end IS NULL OR s.current_period_end > NOW())
             ORDER BY s.current_period_end NULLS LAST, u.full_name
             LIMIT 500`,
          ),
        ]);
        return c.json({
          period,
          collected: collections[0],
          byPlan: planTotals,
          payments,
          activeSubscriptions,
        });
      }

      if (actionRef === "superAdmin.recordSubscriptionPayment") {
        const body = await c.req.json<{
          ownerId?: string;
          amountFcfa?: number;
          paymentMethod?: string;
          reference?: string | null;
          note?: string | null;
          paidAt?: string;
          confirmed?: boolean;
        }>();
        const methods = new Set(["cash", "mobile_money", "bank_transfer", "other"]);
        const paidAt = body.paidAt ? new Date(body.paidAt) : null;
        if (
          !body.ownerId ||
          !Number.isSafeInteger(body.amountFcfa) ||
          (body.amountFcfa ?? 0) <= 0 ||
          (body.amountFcfa ?? 0) > 1_000_000_000 ||
          !body.paymentMethod || !methods.has(body.paymentMethod) ||
          !paidAt || Number.isNaN(paidAt.getTime()) ||
          body.confirmed !== true ||
          (body.reference != null && (typeof body.reference !== "string" || body.reference.length > 200)) ||
          (body.note != null && (typeof body.note !== "string" || body.note.length > 1000))
        ) {
          return c.json({ error: "Confirmez la réception et vérifiez le montant, la date et les informations du paiement." }, 400);
        }
        const saved = await sql<{ id: string; owner_name: string; plan_name: string }[]>(
          `WITH payment AS (
             INSERT INTO saas_subscription_payments
               (owner_id, subscription_id, plan_name, amount_fcfa, payment_method,
                reference, note, paid_at, recorded_by)
             SELECT u.id, current_subscription.id, COALESCE(p.name, 'Sans plan'),
                    $2::bigint, $3::text, NULLIF($4::text, ''), NULLIF($5::text, ''),
                    $6::timestamptz, $7::uuid
             FROM users u
             LEFT JOIN LATERAL (
               SELECT id, plan_id FROM subscriptions
               WHERE owner_id = u.id
               ORDER BY created_at DESC LIMIT 1
             ) current_subscription ON true
             LEFT JOIN subscription_plans p ON p.id = current_subscription.plan_id
             WHERE u.id = $1::uuid
               AND (u.global_role = 'owner' OR EXISTS (
                 SELECT 1 FROM restaurants r WHERE r.owner_id = u.id AND r.deleted_at IS NULL
               ))
             RETURNING id, owner_id, plan_name, amount_fcfa, payment_method, reference, paid_at
           ), audit_entry AS (
             INSERT INTO saas_admin_audit_log (admin_user_id, action, target_type, target_id, details)
             SELECT $7::uuid, 'SUBSCRIPTION_PAYMENT_RECORDED', 'user', payment.owner_id::text,
                    jsonb_build_object(
                      'paymentId', payment.id,
                      'amountFcfa', payment.amount_fcfa,
                      'paymentMethod', payment.payment_method,
                      'reference', payment.reference,
                      'paidAt', payment.paid_at,
                      'planName', payment.plan_name
                    )
             FROM payment
             RETURNING id
           )
           SELECT payment.id, u.full_name AS owner_name, payment.plan_name
           FROM payment
           JOIN users u ON u.id = payment.owner_id
           CROSS JOIN audit_entry`,
          [
            body.ownerId, body.amountFcfa, body.paymentMethod, body.reference?.trim() ?? "",
            body.note?.trim() ?? "", paidAt.toISOString(), payload.sub,
          ],
        );
        if (!saved.length) return c.json({ error: "Propriétaire introuvable." }, 404);
        return c.json({ ok: true, paymentId: saved[0].id });
      }

      if (actionRef === "superAdmin.updateAccountStatus") {
        const body = await c.req.json<{ userId?: string; active?: boolean; reason?: string }>();
        if (!body.userId || typeof body.active !== "boolean" || !body.reason?.trim()) {
          return c.json({ error: "Compte, statut et motif sont requis." }, 400);
        }
        if (body.userId === payload.sub) {
          return c.json({ error: "Vous ne pouvez pas désactiver votre propre compte." }, 400);
        }
        if (await isAllowlistedAdmin(body.userId)) {
          return c.json({ error: "Un compte super-admin ne peut pas être modifié ici." }, 400);
        }
        const updated = await sql<{ id: string }[]>(
          `UPDATE users SET is_active = $1
           WHERE id = $2::uuid AND (
             global_role = 'owner' OR EXISTS (
               SELECT 1 FROM restaurants r WHERE r.owner_id = users.id AND r.deleted_at IS NULL
             )
           ) RETURNING id`,
          [body.active, body.userId],
        );
        if (!updated.length) return c.json({ error: "Propriétaire introuvable." }, 404);
        await audit(body.active ? "ACCOUNT_ACTIVATED" : "ACCOUNT_SUSPENDED", "user", body.userId, { reason: body.reason.trim() });
        return c.json({ ok: true });
      }

      if (actionRef === "superAdmin.updateRestaurantStatus") {
        const body = await c.req.json<{ restaurantId?: string; active?: boolean; reason?: string }>();
        if (!body.restaurantId || typeof body.active !== "boolean" || !body.reason?.trim()) {
          return c.json({ error: "Restaurant, statut et motif sont requis." }, 400);
        }
        const updated = await sql<{ id: string }[]>(
          `UPDATE restaurants SET is_active = $1 WHERE id = $2::uuid AND deleted_at IS NULL RETURNING id`,
          [body.active, body.restaurantId],
        );
        if (!updated.length) return c.json({ error: "Restaurant introuvable." }, 404);
        await audit(body.active ? "RESTAURANT_ACTIVATED" : "RESTAURANT_SUSPENDED", "restaurant", body.restaurantId, { reason: body.reason.trim() });
        return c.json({ ok: true });
      }

      if (actionRef === "superAdmin.updateSubscription") {
        const body = await c.req.json<{
          ownerId?: string;
          planId?: string;
          status?: "trial" | "active" | "expired" | "cancelled";
          trialEndsAt?: string | null;
          durationMonths?: number;
          customPriceFcfa?: number | null;
          maxRestaurants?: number | null;
          maxTablesPerRestaurant?: number | null;
          maxUsersPerRestaurant?: number | null;
          features?: string[];
          reason?: string;
        }>();
        const allowedStatuses = new Set(["trial", "active", "expired", "cancelled"]);
        const allowedFeatures = new Set([
          "qr_orders", "service", "cash_payment", "mobile_money", "basic_reports",
          "full_reports", "delivery", "inventory", "ai_suggestions", "advanced_kds",
          "custom_permissions",
        ]);
        const durationMonths = body.durationMonths ?? 1;
        const isValidLimit = (value: number | null | undefined) =>
          value == null || (Number.isInteger(value) && value >= -1 && value <= 10000);
        if (!body.ownerId || !body.planId || !body.status || !allowedStatuses.has(body.status) || !body.reason?.trim()) {
          return c.json({ error: "Propriétaire, plan, statut et motif sont requis." }, 400);
        }
        if (
          !Number.isInteger(durationMonths) || durationMonths < 1 || durationMonths > 120 ||
          !isValidLimit(body.maxRestaurants) ||
          !isValidLimit(body.maxTablesPerRestaurant) ||
          !isValidLimit(body.maxUsersPerRestaurant) ||
          (body.customPriceFcfa != null &&
            (!Number.isSafeInteger(body.customPriceFcfa) || body.customPriceFcfa < 0 || body.customPriceFcfa > 1_000_000_000)) ||
          (body.features !== undefined &&
            (!Array.isArray(body.features) || body.features.some((feature) => !allowedFeatures.has(feature))))
        ) {
          return c.json({ error: "Durée, options, prix ou limites invalides." }, 400);
        }
        const plan = await sql<{ id: string; price_fcfa: number }[]>(
          `SELECT id, price_fcfa FROM subscription_plans WHERE id = $1::uuid AND is_active = true`,
          [body.planId],
        );
        const owner = await sql<{ id: string }[]>(`SELECT id FROM users WHERE id = $1::uuid`, [body.ownerId]);
        if (!plan.length || !owner.length) return c.json({ error: "Propriétaire ou plan introuvable." }, 404);
        const trialEndsAt = body.trialEndsAt
          ? new Date(body.trialEndsAt)
          : body.status === "trial" ? new Date(Date.now() + 14 * 24 * 60 * 60 * 1000) : null;
        if (body.trialEndsAt && Number.isNaN(trialEndsAt?.getTime())) {
          return c.json({ error: "La date d’expiration est invalide." }, 400);
        }
        const customPriceFcfa = body.customPriceFcfa ?? null;
        const monthlyPrice = customPriceFcfa ?? Number(plan[0].price_fcfa);
        const hasCustomization = body.features !== undefined ||
          body.customPriceFcfa !== undefined ||
          body.maxRestaurants !== undefined ||
          body.maxTablesPerRestaurant !== undefined ||
          body.maxUsersPerRestaurant !== undefined;
        const updated = await sql<{ id: string; current_period_end: string | null }[]>(
          `WITH existing_subscription AS MATERIALIZED (
             SELECT id FROM subscriptions
             WHERE owner_id = $1::uuid
             ORDER BY created_at DESC LIMIT 1
           ), updated_subscription AS (
             UPDATE subscriptions s
             SET plan_id = $2::uuid,
                 status = $3::subscription_status,
                 trial_ends_at = CASE WHEN $3::subscription_status = 'trial'
                   THEN COALESCE($14::timestamptz, NOW() + INTERVAL '14 days') ELSE NULL END,
                 current_period_start = CASE WHEN $3::subscription_status = 'active' THEN NOW() ELSE NULL END,
                 current_period_end = CASE WHEN $3::subscription_status = 'active'
                   THEN NOW() + ($4::integer * INTERVAL '1 month') ELSE NULL END,
                 billing_months = $4::integer,
                 billing_total_fcfa = CASE WHEN $3::subscription_status = 'active'
                   THEN $5::bigint * $4::bigint ELSE NULL END
             FROM existing_subscription e
             WHERE s.id = e.id
             RETURNING s.id, s.current_period_end, s.trial_ends_at
           ), inserted_subscription AS (
             INSERT INTO subscriptions
               (owner_id, plan_id, status, trial_ends_at, current_period_start,
                current_period_end, billing_months, billing_total_fcfa)
             SELECT $1::uuid, $2::uuid, $3::subscription_status,
                    CASE WHEN $3::subscription_status = 'trial'
                      THEN COALESCE($14::timestamptz, NOW() + INTERVAL '14 days') ELSE NULL END,
                    CASE WHEN $3::subscription_status = 'active' THEN NOW() ELSE NULL END,
                    CASE WHEN $3::subscription_status = 'active'
                      THEN NOW() + ($4::integer * INTERVAL '1 month') ELSE NULL END,
                    $4::integer,
                    CASE WHEN $3::subscription_status = 'active'
                      THEN $5::bigint * $4::bigint ELSE NULL END
             WHERE NOT EXISTS (SELECT 1 FROM existing_subscription)
             RETURNING id, current_period_end, trial_ends_at
           ), saved_subscription AS (
             SELECT * FROM updated_subscription
             UNION ALL
             SELECT * FROM inserted_subscription
           ), saved_override AS (
             INSERT INTO saas_subscription_overrides
               (owner_id, max_restaurants, max_tables_per_restaurant, max_users_per_restaurant,
                custom_price_fcfa, custom_features, expires_at, reason, updated_by)
             SELECT $1::uuid, $7::integer, $8::integer, $9::integer,
                    $6::integer, $10::jsonb,
                    CASE WHEN $3::subscription_status = 'active' THEN saved_subscription.current_period_end
                         WHEN $3::subscription_status = 'trial' THEN saved_subscription.trial_ends_at
                         ELSE NOW() END,
                    $11::text, $12::uuid
             FROM saved_subscription
             WHERE $13::boolean
             ON CONFLICT (owner_id) DO UPDATE SET
               max_restaurants = EXCLUDED.max_restaurants,
               max_tables_per_restaurant = EXCLUDED.max_tables_per_restaurant,
               max_users_per_restaurant = EXCLUDED.max_users_per_restaurant,
               custom_price_fcfa = EXCLUDED.custom_price_fcfa,
               custom_features = EXCLUDED.custom_features,
               expires_at = EXCLUDED.expires_at,
               reason = EXCLUDED.reason,
               updated_by = EXCLUDED.updated_by,
               updated_at = NOW()
             RETURNING owner_id
           )
           SELECT id, current_period_end FROM saved_subscription`,
          [
            body.ownerId, body.planId, body.status, durationMonths, monthlyPrice,
            customPriceFcfa, body.maxRestaurants ?? null, body.maxTablesPerRestaurant ?? null,
            body.maxUsersPerRestaurant ?? null, JSON.stringify(body.features ?? []),
            body.reason.trim(), payload.sub, hasCustomization, trialEndsAt,
          ],
        );
        if (!updated.length) return c.json({ error: "Impossible d’enregistrer l’abonnement." }, 500);
        await audit("SUBSCRIPTION_UPDATED", "user", body.ownerId, {
          planId: body.planId,
          status: body.status,
          durationMonths,
          monthlyPriceFcfa: monthlyPrice,
          totalPriceFcfa: body.status === "active" ? monthlyPrice * durationMonths : null,
          features: body.features ?? null,
          expiresAt: updated[0].current_period_end,
          trialEndsAt: trialEndsAt?.toISOString() ?? null,
          reason: body.reason.trim(),
        });
        return c.json({ ok: true });
      }

      if (actionRef === "superAdmin.updateEntitlements") {
        const body = await c.req.json<{
          ownerId?: string;
          maxRestaurants?: number | null;
          maxTablesPerRestaurant?: number | null;
          maxUsersPerRestaurant?: number | null;
          customPriceFcfa?: number | null;
          expiresAt?: string | null;
          reason?: string;
        }>();
        const isValidLimit = (value: number | null | undefined) =>
          value == null || (Number.isInteger(value) && value >= -1 && value <= 10000);
        if (
          !body.ownerId ||
          !body.reason?.trim() ||
          !isValidLimit(body.maxRestaurants) ||
          !isValidLimit(body.maxTablesPerRestaurant) ||
          !isValidLimit(body.maxUsersPerRestaurant) ||
          (body.customPriceFcfa != null &&
            (!Number.isInteger(body.customPriceFcfa) ||
              body.customPriceFcfa < 0 ||
              body.customPriceFcfa > 1_000_000_000))
        ) {
          return c.json({ error: "Propriétaire, limites, prix personnalisé valides et motif sont requis." }, 400);
        }
        const expiry = body.expiresAt ? new Date(body.expiresAt) : null;
        if (body.expiresAt && Number.isNaN(expiry?.getTime())) {
          return c.json({ error: "La date d’expiration est invalide." }, 400);
        }
        const owner = await sql<{ id: string }[]>(`SELECT id FROM users WHERE id = $1::uuid`, [body.ownerId]);
        if (!owner.length) return c.json({ error: "Propriétaire introuvable." }, 404);
        await sql(
          `INSERT INTO saas_subscription_overrides
             (owner_id, max_restaurants, max_tables_per_restaurant,
              max_users_per_restaurant, custom_price_fcfa, expires_at, reason, updated_by)
           VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8::uuid)
           ON CONFLICT (owner_id) DO UPDATE SET
             max_restaurants = EXCLUDED.max_restaurants,
             max_tables_per_restaurant = EXCLUDED.max_tables_per_restaurant,
             max_users_per_restaurant = EXCLUDED.max_users_per_restaurant,
             custom_price_fcfa = EXCLUDED.custom_price_fcfa,
             expires_at = EXCLUDED.expires_at,
             reason = EXCLUDED.reason,
             updated_by = EXCLUDED.updated_by,
             updated_at = NOW()`,
          [
            body.ownerId,
            body.maxRestaurants ?? null,
            body.maxTablesPerRestaurant ?? null,
            body.maxUsersPerRestaurant ?? null,
            body.customPriceFcfa ?? null,
            expiry,
            body.reason.trim(),
            payload.sub,
          ],
        );
        await audit("ENTITLEMENTS_UPDATED", "user", body.ownerId, {
          maxRestaurants: body.maxRestaurants ?? null,
          maxTablesPerRestaurant: body.maxTablesPerRestaurant ?? null,
          maxUsersPerRestaurant: body.maxUsersPerRestaurant ?? null,
          customPriceFcfa: body.customPriceFcfa ?? null,
          expiresAt: expiry?.toISOString() ?? null,
          reason: body.reason.trim(),
        });
        return c.json({ ok: true });
      }

      if (actionRef === "superAdmin.assignRestaurantOwner") {
        const body = await c.req.json<{ restaurantId?: string; ownerId?: string; reason?: string }>();
        if (!body.restaurantId || !body.ownerId || !body.reason?.trim()) {
          return c.json({ error: "Restaurant, propriétaire et motif sont requis." }, 400);
        }
        const owner = await sql<{ id: string }[]>(
          `SELECT id FROM users WHERE id = $1::uuid AND global_role = 'owner' AND is_active = true`,
          [body.ownerId],
        );
        if (!owner.length) return c.json({ error: "Propriétaire actif introuvable." }, 404);
        const updated = await sql<{ id: string }[]>(
          `UPDATE restaurants SET owner_id = $1::uuid
           WHERE id = $2::uuid AND deleted_at IS NULL RETURNING id`,
          [body.ownerId, body.restaurantId],
        );
        if (!updated.length) return c.json({ error: "Restaurant introuvable." }, 404);
        await audit("RESTAURANT_OWNER_CHANGED", "restaurant", body.restaurantId, {
          ownerId: body.ownerId,
          reason: body.reason.trim(),
        });
        return c.json({ ok: true });
      }

      if (actionRef === "superAdmin.createOwner") {
        const body = await c.req.json<{
          fullName?: string;
          email?: string;
          restaurantName?: string;
          city?: string;
          address?: string;
          phone?: string;
          latitude?: number;
          longitude?: number;
        }>();
        const fullName = body.fullName?.trim();
        const email = body.email?.trim().toLowerCase();
        if (!fullName || fullName.length < 2 || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return c.json({ error: "Nom complet et adresse email valide requis." }, 400);
        }
        if (superAdminEmails.has(email)) {
          return c.json({ error: "Cette adresse est réservée au compte super-admin." }, 400);
        }
        const existing = await sql<{ id: string }[]>(`SELECT id FROM users WHERE email = $1 LIMIT 1`, [email]);
        if (existing.length) return c.json({ error: "Un compte existe déjà avec cet email." }, 409);
        const initialPassword = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join("");
        const passwordHash = await hashPassword(initialPassword);
        const userRows = await sql<{ id: string }[]>(
          `WITH business_plan AS (
             SELECT id FROM subscription_plans WHERE code = 'business' AND is_active = true
           ), created_user AS (
             INSERT INTO users (full_name, email, password_hash, global_role, is_active, created_by_admin)
             SELECT $1, $2, $3, 'owner', true, true FROM business_plan
             RETURNING id
           )
           INSERT INTO subscriptions (owner_id, plan_id, status, trial_ends_at)
           SELECT created_user.id, business_plan.id, 'trial', NOW() + INTERVAL '14 days'
           FROM created_user CROSS JOIN business_plan
           RETURNING owner_id AS id`,
          [fullName, email, passwordHash],
        );
        if (!userRows[0]) {
          throw new Error("Le plan BUSINESS est introuvable. Appliquez la migration des abonnements avant de créer un propriétaire.");
        }
        const ownerId = userRows[0].id;
        let restaurantId: string | null = null;
        if (body.restaurantName?.trim()) {
          const formattedAddress = body.city?.trim()
            ? `${body.address?.trim() || ""} — ${body.city.trim()}`.replace(/^ — /, "")
            : body.address?.trim() || null;
          const restaurantRows = await sql<{ id: string }[]>(
            `INSERT INTO restaurants (owner_id, name, address, phone, latitude, longitude)
             VALUES ($1::uuid, $2, $3, $4, $5, $6) RETURNING id`,
            [
              ownerId,
              body.restaurantName.trim(),
              formattedAddress,
              body.phone?.trim() || null,
              body.latitude ?? null,
              body.longitude ?? null,
            ],
          );
          restaurantId = restaurantRows[0].id;
        }
        await audit("OWNER_CREATED", "user", ownerId, { email, restaurantId });
        return c.json({ ok: true, ownerId, restaurantId, mustResetPassword: true });
      }

      return c.json({ error: "Action super-admin inconnue." }, 404);
    }

    /* ── staff.whoAmI ── */
    if (actionRef === "staff.whoAmI") {
      const payload = await getAuth();
      if (payload) {
        const users = await sql<{ id: string; full_name: string; email: string; global_role: string }[]>(
          `SELECT id, full_name, email, global_role FROM users WHERE id = $1::uuid AND is_active = true`,
          [payload.sub]
        );
        const user = users[0];
        if (user) {
          const restRows = await sql<{ id: string; name: string; is_owner: boolean; staff_role: string | null }[]>(
            `SELECT r.id, r.name, (r.owner_id = $1::uuid) as is_owner, rs.role as staff_role
             FROM restaurants r
             LEFT JOIN restaurant_staff rs ON r.id = rs.restaurant_id AND rs.user_id = $1::uuid AND rs.deleted_at IS NULL
             WHERE (r.owner_id = $1::uuid OR rs.id IS NOT NULL) AND r.deleted_at IS NULL
             ORDER BY r.created_at DESC`,
            [payload.sub]
          );
          const myRestaurants = restRows.map(r => ({ id: r.id, name: r.name, isOwner: Boolean(r.is_owner) }));
          const isOwner = user.global_role === "owner" || myRestaurants.some(r => r.isOwner);
          const staffRole = restRows.find(r => r.staff_role)?.staff_role || null;
          let effectiveRole = isOwner ? "owner" : (staffRole || "customer");
          // Un livreur inscrit mais encore sans restaurant garde son espace livreur.
          if (effectiveRole === "customer") {
            const driverProfile = await sql<{ user_id: string }[]>(
              `SELECT user_id FROM driver_profiles WHERE user_id = $1::uuid LIMIT 1`,
              [payload.sub],
            );
            if (driverProfile.length) effectiveRole = "delivery";
          }
          return c.json({
            userId: user.id, fullName: user.full_name, email: user.email, role: effectiveRole,
            restaurants: myRestaurants,
            primaryRestaurantId: myRestaurants[0]?.id || null,
            primaryRestaurantName: myRestaurants[0]?.name || null,
          });
        }
      }
      return c.json(null);
    }

    /* ── restaurants.create ── */
    if (actionRef === "restaurants.create") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const userRows = await sql<{ global_role: string }[]>(`SELECT global_role FROM users WHERE id = $1::uuid`, [payload.sub]);
      if (!userRows[0] || userRows[0].global_role !== "owner") {
        return c.json({ error: "Seul le propriétaire a le droit de créer un restaurant." }, 403);
      }
      const ownerPlan = await getOwnerPlan(payload.sub);
      if (!ownerPlan || !isPlanActive(ownerPlan)) {
        return c.json({ error: "Aucun abonnement actif. Activez un plan pour créer un restaurant." }, 403);
      }
      const currentRestaurantCount = await sql<{ count: number }[]>(
        `SELECT COUNT(*)::int AS count FROM restaurants
         WHERE owner_id = $1::uuid AND deleted_at IS NULL`,
        [payload.sub],
      );
      const maxRestaurants = ownerPlan?.max_restaurants;
      if (maxRestaurants != null && currentRestaurantCount[0].count >= maxRestaurants) {
        return c.json(
          { error: `La limite de votre abonnement est de ${maxRestaurants} restaurant(s).` },
          403,
        );
      }
      const body = await c.req.json<{ name?: string; city?: string; address?: string; phone?: string; description?: string; logoUrl?: string; latitude?: number; longitude?: number; landmark?: string }>();
      if (!body.name?.trim()) return c.json({ error: "Le nom du restaurant est requis" }, 400);
      const formattedAddress = body.city
        ? `${body.address?.trim() || ""} — ${body.city.trim()}`.replace(/^ — /, "")
        : body.address?.trim() || null;
      const result = await sql(
        `INSERT INTO restaurants (owner_id, name, description, address, phone, logo_url, latitude, longitude, landmark)
         VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING id, name, description, address, phone, is_active, created_at, logo_url, latitude, longitude, landmark`,
        [payload.sub, body.name.trim(), body.description?.trim() || null, formattedAddress || null, body.phone?.trim() || null, body.logoUrl?.trim() || null, body.latitude ?? null, body.longitude ?? null, body.landmark?.trim() || null]
      );
      const restaurant = result[0];
      await sql(`INSERT INTO audit_logs (restaurant_id, user_id, action, target_entity, metadata) VALUES ($1::uuid, $2::uuid, 'CREATE_RESTAURANT', 'restaurant', $3)`, [restaurant.id, payload.sub, JSON.stringify({ name: restaurant.name })]);
      return c.json(restaurant);
    }

    /* ── restaurants.listMine ── */
    if (actionRef === "restaurants.listMine") {
      const payload = await getAuth();
      if (!payload) return c.json([]);
      return c.json(await listMyRestaurants(payload.sub));
    }

    /* ── restaurants.get / restaurants.getSettings ── */
    if (actionRef === "restaurants.get" || actionRef === "restaurants.getSettings") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ restaurantId?: string; id?: string }>();
      const restaurantId = body.restaurantId || body.id;
      if (!restaurantId) return c.json({ error: "ID requis" }, 400);
      const rows = await sql(
        `SELECT r.id, r.name, r.description, r.address, r.phone, r.is_active, r.created_at,
                r.logo_url, r.latitude, r.longitude, r.landmark,
                r.momo_active, r.momo_number, r.momo_name,
                r.om_active, r.om_number, r.om_name,
                r.cash_active, r.payment_instructions,
                r.accepting_orders, r.delivery_enabled, r.pickup_enabled,
                r.delivery_fee_fcfa, r.delivery_eta_min,
                r.delivery_base_km, r.delivery_per_km_fcfa, r.delivery_night_surcharge_fcfa, r.delivery_round_step_fcfa,
                (r.owner_id = $1::uuid) as is_owner
         FROM restaurants r WHERE r.id = $2::uuid AND r.deleted_at IS NULL`,
        [payload.sub, restaurantId]
      );
      if (rows.length === 0) return c.json({ error: "Restaurant non trouvé" }, 404);
      return c.json(rows[0]);
    }

    /* ── restaurants.update / restaurants.updateSettings ── */
    if (actionRef === "restaurants.update" || actionRef === "restaurants.updateSettings") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{
        restaurantId?: string; id?: string; name?: string; description?: string; address?: string; city?: string;
        phone?: string; logoUrl?: string | null; latitude?: number | null; longitude?: number | null; landmark?: string | null;
        momoActive?: boolean; momoNumber?: string | null; momoName?: string | null;
        omActive?: boolean; omNumber?: string | null; omName?: string | null;
        cashActive?: boolean; paymentInstructions?: string | null;
        acceptingOrders?: boolean; deliveryEnabled?: boolean; pickupEnabled?: boolean;
        deliveryFeeFcfa?: number; deliveryEtaMin?: number;
        deliveryBaseKm?: number; deliveryPerKmFcfa?: number; deliveryNightSurchargeFcfa?: number; deliveryRoundStepFcfa?: number;
      }>();
      const restaurantId = body.restaurantId || body.id;
      if (!restaurantId) return c.json({ error: "ID restaurant requis" }, 400);
      const permCheck = await sql(
        `SELECT r.id FROM restaurants r
         LEFT JOIN restaurant_staff rs ON rs.restaurant_id = r.id AND rs.user_id = $1::uuid AND rs.deleted_at IS NULL
         WHERE r.id = $2::uuid AND (r.owner_id = $1::uuid OR rs.role = 'manager')`,
        [payload.sub, restaurantId]
      );
      if (permCheck.length === 0) return c.json({ error: "Action réservée au propriétaire ou au gérant." }, 403);
      const formattedAddress = body.city !== undefined && body.city !== null
        ? `${body.address?.trim() || ""} — ${body.city.trim()}`.replace(/^ — /, "")
        : (body.address !== undefined ? body.address?.trim() || null : null);
      const result = await sql(
        `UPDATE restaurants
         SET name = COALESCE($1, name),
             description = CASE WHEN $2::boolean THEN $3 ELSE description END,
             address = CASE WHEN $4::boolean THEN $5 ELSE address END,
             phone = CASE WHEN $6::boolean THEN $7 ELSE phone END,
             logo_url = CASE WHEN $8::boolean THEN $9 ELSE logo_url END,
             latitude = CASE WHEN $10::boolean THEN $11::double precision ELSE latitude END,
             longitude = CASE WHEN $12::boolean THEN $13::double precision ELSE longitude END,
             landmark = CASE WHEN $14::boolean THEN $15 ELSE landmark END,
             momo_active = CASE WHEN $16::boolean THEN $17::boolean ELSE momo_active END,
             momo_number = CASE WHEN $18::boolean THEN $19 ELSE momo_number END,
             momo_name = CASE WHEN $20::boolean THEN $21 ELSE momo_name END,
             om_active = CASE WHEN $22::boolean THEN $23::boolean ELSE om_active END,
             om_number = CASE WHEN $24::boolean THEN $25 ELSE om_number END,
             om_name = CASE WHEN $26::boolean THEN $27 ELSE om_name END,
             cash_active = CASE WHEN $28::boolean THEN $29::boolean ELSE cash_active END,
             payment_instructions = CASE WHEN $30::boolean THEN $31 ELSE payment_instructions END,
             accepting_orders = CASE WHEN $32::boolean THEN $33::boolean ELSE accepting_orders END,
             delivery_enabled = CASE WHEN $34::boolean THEN $35::boolean ELSE delivery_enabled END,
             pickup_enabled = CASE WHEN $36::boolean THEN $37::boolean ELSE pickup_enabled END,
             delivery_fee_fcfa = CASE WHEN $38::boolean THEN GREATEST(0, LEAST(100000, $39::integer)) ELSE delivery_fee_fcfa END,
             delivery_eta_min = CASE WHEN $40::boolean THEN GREATEST(5, LEAST(240, $41::integer)) ELSE delivery_eta_min END,
             delivery_base_km = CASE WHEN $43::boolean THEN GREATEST(0.5, LEAST(50, $44::numeric)) ELSE delivery_base_km END,
             delivery_per_km_fcfa = CASE WHEN $45::boolean THEN GREATEST(0, LEAST(100000, $46::integer)) ELSE delivery_per_km_fcfa END,
             delivery_night_surcharge_fcfa = CASE WHEN $47::boolean THEN GREATEST(0, LEAST(100000, $48::integer)) ELSE delivery_night_surcharge_fcfa END,
             delivery_round_step_fcfa = CASE WHEN $49::boolean THEN GREATEST(5, LEAST(500, $50::integer)) ELSE delivery_round_step_fcfa END,
             updated_at = NOW()
         WHERE id = $42::uuid
         RETURNING id, name, description, address, phone, is_active, created_at, logo_url, latitude, longitude, landmark,
                   momo_active, momo_number, momo_name, om_active, om_number, om_name, cash_active, payment_instructions,
                   accepting_orders, delivery_enabled, pickup_enabled, delivery_fee_fcfa, delivery_eta_min,
                   delivery_base_km, delivery_per_km_fcfa, delivery_night_surcharge_fcfa, delivery_round_step_fcfa`,
        [
          body.name?.trim() || null,
          body.description !== undefined, body.description?.trim() || null,
          body.address !== undefined || body.city !== undefined, formattedAddress,
          body.phone !== undefined, body.phone?.trim() || null,
          body.logoUrl !== undefined, body.logoUrl?.trim() || null,
          body.latitude !== undefined, body.latitude != null && !isNaN(Number(body.latitude)) ? Number(body.latitude) : null,
          body.longitude !== undefined, body.longitude != null && !isNaN(Number(body.longitude)) ? Number(body.longitude) : null,
          body.landmark !== undefined, body.landmark?.trim() || null,
          body.momoActive !== undefined, !!body.momoActive,
          body.momoNumber !== undefined, body.momoNumber?.trim() || null,
          body.momoName !== undefined, body.momoName?.trim() || null,
          body.omActive !== undefined, !!body.omActive,
          body.omNumber !== undefined, body.omNumber?.trim() || null,
          body.omName !== undefined, body.omName?.trim() || null,
          body.cashActive !== undefined, !!body.cashActive,
          body.paymentInstructions !== undefined, body.paymentInstructions?.trim() || null,
          body.acceptingOrders !== undefined, body.acceptingOrders ?? true,
          body.deliveryEnabled !== undefined, body.deliveryEnabled ?? true,
          body.pickupEnabled !== undefined, body.pickupEnabled ?? true,
          body.deliveryFeeFcfa !== undefined, Number.isFinite(Number(body.deliveryFeeFcfa)) ? Number(body.deliveryFeeFcfa) : 0,
          body.deliveryEtaMin !== undefined, Number.isFinite(Number(body.deliveryEtaMin)) ? Number(body.deliveryEtaMin) : 45,
          restaurantId,
          body.deliveryBaseKm !== undefined, Number.isFinite(Number(body.deliveryBaseKm)) ? Number(body.deliveryBaseKm) : 2.5,
          body.deliveryPerKmFcfa !== undefined, Number.isFinite(Number(body.deliveryPerKmFcfa)) ? Number(body.deliveryPerKmFcfa) : 150,
          body.deliveryNightSurchargeFcfa !== undefined, Number.isFinite(Number(body.deliveryNightSurchargeFcfa)) ? Number(body.deliveryNightSurchargeFcfa) : 0,
          body.deliveryRoundStepFcfa !== undefined, Number.isFinite(Number(body.deliveryRoundStepFcfa)) ? Number(body.deliveryRoundStepFcfa) : 25,
        ]
      );
      await sql(`INSERT INTO audit_logs (restaurant_id, user_id, action, target_entity, metadata) VALUES ($1::uuid, $2::uuid, 'UPDATE_RESTAURANT_SETTINGS', 'restaurant', $3)`, [restaurantId, payload.sub, JSON.stringify({ name: body.name, landmark: body.landmark, hasLogo: !!body.logoUrl })]);
      return c.json(result[0]);
    }

    /* ── reports.ownerComparison / restaurants.ownerComparison ── */
    if (actionRef === "reports.ownerComparison" || actionRef === "restaurants.ownerComparison") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const userRows = await sql<{ id: string; full_name: string; email: string; global_role: string }[]>(
        `SELECT id, full_name, email, global_role FROM users WHERE id = $1::uuid`, [payload.sub]
      );
      const user = userRows[0];
      if (!user || user.global_role !== "owner") return c.json({ error: "Accès réservé au propriétaire." }, 403);
      const allRestaurants = await sql<{ id: string; name: string; description: string | null; address: string | null; phone: string | null; is_active: boolean; created_at: string }[]>(
        `SELECT id, name, description, address, phone, is_active, created_at FROM restaurants WHERE owner_id = $1::uuid AND deleted_at IS NULL ORDER BY created_at ASC`,
        [payload.sub]
      );
      const ownerPlan = await getOwnerPlan(payload.sub);
      if (!hasPlanFeature(ownerPlan, "basic_reports") && !hasPlanFeature(ownerPlan, "full_reports")) {
        return c.json({ error: "Les rapports ne sont pas inclus dans les options actives de cet abonnement." }, 403);
      }
      const hasFullReports = hasPlanFeature(ownerPlan, "full_reports");
      const reportWindowDays = hasFullReports ? null : 3;
      const restaurants = hasFullReports ? allRestaurants : allRestaurants.slice(0, 1);
      if (restaurants.length === 0) {
        return c.json({ summary: { totalRestaurants: 0, totalRevenueAllTime: 0, totalRevenueToday: 0, totalOrdersAllTime: 0, totalOrdersToday: 0, totalActiveOrders: 0, overallAvgTicket: 0, totalTables: 0, totalTablesOccupied: 0, overallOccupancyRate: 0, totalStaff: 0, totalMenuItems: 0 }, highlights: { topByRevenue: null, topByOrders: null, topByAvgTicket: null, topByOccupancy: null }, restaurants: [], chartData: [], reportWindowDays, comparisonAvailable: hasFullReports });
      }
      const restaurantIds = restaurants.map((r) => r.id);
      const ordersRes = await sql(`SELECT id, restaurant_id, status, total_fcfa, created_at, order_type, payment_method, payment_status FROM orders WHERE restaurant_id = ANY($1::uuid[]) AND ($2::boolean OR created_at >= NOW() - INTERVAL '3 days')`, [restaurantIds, hasFullReports]);
      const tablesRes = await sql(`SELECT id, restaurant_id, status, capacity FROM restaurant_tables WHERE restaurant_id = ANY($1::uuid[]) AND deleted_at IS NULL`, [restaurantIds]);
      const menuRes = await sql(`SELECT id, restaurant_id, is_available FROM menu_items WHERE restaurant_id = ANY($1::uuid[]) AND deleted_at IS NULL`, [restaurantIds]);
      const staffRes = await sql(`SELECT rs.id, rs.restaurant_id, rs.role FROM restaurant_staff rs WHERE rs.restaurant_id = ANY($1::uuid[]) AND rs.deleted_at IS NULL`, [restaurantIds]);
      const now = new Date();
      const todayStr = now.toISOString().split("T")[0];
      const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      let globalRevenueAllTime = 0, globalRevenueToday = 0, globalOrdersAllTime = 0, globalOrdersToday = 0, globalActiveOrders = 0;
      const globalTables = tablesRes.length;
      const globalTablesOccupied = tablesRes.filter((t: { status: string }) => t.status === "occupied").length;
      const comparisonList = restaurants.map((rest) => {
        const restOrders = ordersRes.filter((o: { restaurant_id: string }) => o.restaurant_id === rest.id);
        const restTables = tablesRes.filter((t: { restaurant_id: string }) => t.restaurant_id === rest.id);
        const restMenu = menuRes.filter((m: { restaurant_id: string }) => m.restaurant_id === rest.id);
        const restStaff = staffRes.filter((s: { restaurant_id: string }) => s.restaurant_id === rest.id);
        let revenueAllTime = 0, revenueToday = 0, revenue7d = 0, revenue30d = 0, ordersToday = 0, activeOrders = 0;
        restOrders.forEach((o: { created_at: string | Date; total_fcfa: number; status: string }) => {
          const oDate = new Date(o.created_at);
          const oDateStr = oDate.toISOString().split("T")[0];
          const val = Number(o.total_fcfa || 0);
          if (o.status !== "cancelled") {
            revenueAllTime += val;
            if (oDateStr === todayStr) { revenueToday += val; ordersToday++; }
            if (oDate >= sevenDaysAgo) revenue7d += val;
            if (oDate >= thirtyDaysAgo) revenue30d += val;
          }
          if (["pending", "confirmed", "in_kitchen", "ready", "out_for_delivery"].includes(o.status)) activeOrders++;
        });
        const totalOrders = restOrders.filter((o: { status: string }) => o.status !== "cancelled").length;
        const avgTicket = totalOrders > 0 ? Math.round(revenueAllTime / totalOrders) : 0;
        const totalTables = restTables.length;
        const occupiedTables = restTables.filter((t: { status: string }) => t.status === "occupied").length;
        const occupancyRate = totalTables > 0 ? Math.round((occupiedTables / totalTables) * 100) : 0;
        globalRevenueAllTime += revenueAllTime; globalRevenueToday += revenueToday;
        globalOrdersAllTime += totalOrders; globalOrdersToday += ordersToday; globalActiveOrders += activeOrders;
        return {
          id: rest.id, name: rest.name, address: rest.address, phone: rest.phone, description: rest.description, isActive: rest.is_active, createdAt: rest.created_at,
          revenueAllTime, revenueToday, revenue7d, revenue30d, totalOrders, ordersToday, activeOrders,
          avgTicket, avgTicketToday: ordersToday > 0 ? Math.round(revenueToday / ordersToday) : 0,
          totalTables, occupiedTables, occupancyRate,
          menuItemsCount: restMenu.length,
          menuAvailableCount: restMenu.filter((m: { is_available: boolean }) => m.is_available).length,
          staffCount: restStaff.length,
          staffBreakdown: { manager: restStaff.filter((s: { role: string }) => s.role === "manager").length, kitchen: restStaff.filter((s: { role: string }) => s.role === "kitchen").length, cashier: restStaff.filter((s: { role: string }) => s.role === "cashier").length, waiter: restStaff.filter((s: { role: string }) => s.role === "waiter").length, delivery: restStaff.filter((s: { role: string }) => s.role === "delivery").length },
        };
      });
      const enrichedList = comparisonList.map((c: any) => ({ ...c, revenueSharePercent: globalRevenueAllTime > 0 ? Math.round((c.revenueAllTime / globalRevenueAllTime) * 100) : 0 }));
      const chartData = [];
      for (let i = hasFullReports ? 6 : 2; i >= 0; i--) {
        const d = new Date(Date.now() - i * 24 * 60 * 60 * 1000);
        const dateKey = d.toISOString().split("T")[0];
        const dayLabel = d.toLocaleDateString("fr-FR", { weekday: "short", day: "numeric" });
        const entry: Record<string, any> = { date: dateKey, label: dayLabel };
        restaurants.forEach((r) => {
          entry[r.name] = ordersRes.filter((o: { restaurant_id: string; status: string; created_at: string | Date; total_fcfa: number }) => o.restaurant_id === r.id && o.status !== "cancelled" && new Date(o.created_at).toISOString().split("T")[0] === dateKey).reduce((sum: number, o: { total_fcfa: number }) => sum + Number(o.total_fcfa || 0), 0);
        });
        chartData.push(entry);
      }
      const overallAvgTicket = globalOrdersAllTime > 0 ? Math.round(globalRevenueAllTime / globalOrdersAllTime) : 0;
      const overallOccupancyRate = globalTables > 0 ? Math.round((globalTablesOccupied / globalTables) * 100) : 0;
      return c.json({
        summary: { totalRestaurants: restaurants.length, totalRevenueAllTime: globalRevenueAllTime, totalRevenueToday: globalRevenueToday, totalOrdersAllTime: globalOrdersAllTime, totalOrdersToday: globalOrdersToday, totalActiveOrders: globalActiveOrders, overallAvgTicket, totalTables: globalTables, totalTablesOccupied: globalTablesOccupied, overallOccupancyRate, totalStaff: staffRes.length, totalMenuItems: menuRes.length },
        highlights: { topByRevenue: [...enrichedList].sort((a: any, b: any) => b.revenueAllTime - a.revenueAllTime)[0] || null, topByOrders: [...enrichedList].sort((a: any, b: any) => b.totalOrders - a.totalOrders)[0] || null, topByAvgTicket: [...enrichedList].sort((a: any, b: any) => b.avgTicket - a.avgTicket)[0] || null, topByOccupancy: [...enrichedList].sort((a: any, b: any) => b.occupancyRate - a.occupancyRate)[0] || null },
        restaurants: enrichedList, chartData, reportWindowDays, comparisonAvailable: hasFullReports,
      });
    }

    /* ── restaurants.listMembers ── */
    if (actionRef === "restaurants.listMembers") {
      const body = await c.req.json<{ restaurantId?: string }>();
      if (!body.restaurantId) return c.json([]);
      return c.json(await listRestaurantMembers(body.restaurantId));
    }

    /* ── restaurants.kpis ── */
    if (actionRef === "restaurants.kpis") {
      const body = await c.req.json<{ restaurantId?: string; period?: 7 | 30 }>();
      if (!body.restaurantId) return c.json({ revenueTodayFcfa: 0, revenueYesterdayFcfa: 0, ordersToday: 0, ordersYesterday: 0, avgTicketFcfa: 0, activeOrders: 0, menuCount: 0, tableCount: 0, occupiedTables: 0, revenuePeriodDays: 7, revenueSeries: [], attention: { pendingOrders: 0, lowStockItems: 0, deliveriesToFollow: 0 } });
      const resId = body.restaurantId;
      const periodDays = body.period === 30 ? 30 : 7;
      const rows = await sql<any[]>(`WITH restaurant_context AS (
          SELECT id, owner_id FROM restaurants WHERE id = $1::uuid AND deleted_at IS NULL
        ), effective_features AS (
          SELECT COALESCE(
            CASE WHEN o.custom_features IS NOT NULL AND (o.expires_at IS NULL OR o.expires_at > NOW())
              THEN o.custom_features ELSE p.features END,
            '[]'::jsonb
          ) AS features
          FROM restaurant_context r
          LEFT JOIN LATERAL (
            SELECT s.plan_id, s.owner_id FROM subscriptions s
            WHERE s.owner_id = r.owner_id ORDER BY s.created_at DESC LIMIT 1
          ) s ON true
          LEFT JOIN subscription_plans p ON p.id = s.plan_id AND p.is_active = true
          LEFT JOIN saas_subscription_overrides o ON o.owner_id = r.owner_id
        ), order_summary AS (
          SELECT
          COALESCE(SUM(total_fcfa) FILTER (WHERE created_at >= CURRENT_DATE AND status <> 'cancelled'),0)::bigint AS revenue_today,
          COUNT(*) FILTER (WHERE created_at >= CURRENT_DATE AND status <> 'cancelled')::int AS orders_today,
          COALESCE(SUM(total_fcfa) FILTER (WHERE created_at >= CURRENT_DATE - INTERVAL '1 day' AND created_at < CURRENT_DATE AND status <> 'cancelled'),0)::bigint AS revenue_yesterday,
          COUNT(*) FILTER (WHERE created_at >= CURRENT_DATE - INTERVAL '1 day' AND created_at < CURRENT_DATE AND status <> 'cancelled')::int AS orders_yesterday,
          COUNT(*) FILTER (WHERE status IN ('pending','confirmed','in_kitchen','ready','out_for_delivery'))::int AS active_orders,
          COUNT(*) FILTER (WHERE status = 'pending')::int AS pending_orders,
          COUNT(*) FILTER (WHERE created_at >= CURRENT_DATE AND status <> 'cancelled' AND payment_method = 'cash')::int AS cash_count,
          COUNT(*) FILTER (WHERE created_at >= CURRENT_DATE AND status <> 'cancelled' AND payment_method <> 'cash')::int AS momo_count,
          COALESCE(SUM(total_fcfa) FILTER (WHERE created_at >= CURRENT_DATE AND status <> 'cancelled' AND payment_method = 'cash'),0)::bigint AS cash_volume,
          COALESCE(SUM(total_fcfa) FILTER (WHERE created_at >= CURRENT_DATE AND status <> 'cancelled' AND payment_method <> 'cash'),0)::bigint AS momo_volume,
          COUNT(*) FILTER (WHERE created_at >= CURRENT_DATE AND status <> 'cancelled' AND order_type = 'dine_in')::int AS dine_in_count,
          COUNT(*) FILTER (WHERE created_at >= CURRENT_DATE AND status <> 'cancelled' AND order_type = 'delivery')::int AS delivery_count,
          COUNT(*) FILTER (WHERE created_at >= CURRENT_DATE AND status <> 'cancelled' AND order_type NOT IN ('dine_in','delivery'))::int AS takeout_count,
          COUNT(*) FILTER (WHERE order_type = 'delivery' AND status IN ('ready','out_for_delivery'))::int AS deliveries_to_follow
          FROM orders WHERE restaurant_id = $1::uuid
        ), days AS (
          SELECT generate_series(CURRENT_DATE - (($2::int - 1) * INTERVAL '1 day'), CURRENT_DATE, INTERVAL '1 day')::date AS day
        ), revenue_series AS (
          SELECT days.day,
          COALESCE(SUM(o.total_fcfa) FILTER (WHERE o.status <> 'cancelled'),0)::bigint AS total_fcfa,
          COUNT(o.id) FILTER (WHERE o.status <> 'cancelled')::int AS orders
          FROM days LEFT JOIN orders o ON o.restaurant_id = $1::uuid AND o.created_at >= days.day AND o.created_at < days.day + INTERVAL '1 day'
          GROUP BY days.day
        ), top_items AS (
          SELECT mi.id, mi.name, SUM(oi.quantity)::int AS quantity_sold, SUM(oi.subtotal_fcfa)::bigint AS total_revenue
          FROM order_items oi JOIN menu_items mi ON oi.menu_item_id = mi.id JOIN orders o ON oi.order_id = o.id
          WHERE o.restaurant_id = $1::uuid AND o.status <> 'cancelled' AND o.created_at >= CURRENT_DATE - (($2::int - 1) * INTERVAL '1 day')
          GROUP BY mi.id, mi.name ORDER BY quantity_sold DESC LIMIT 5
        )
        SELECT
          s.*,
          (SELECT COUNT(*)::int FROM menu_items WHERE restaurant_id = $1::uuid AND deleted_at IS NULL) AS menu_count,
          (SELECT COUNT(*)::int FROM restaurant_tables WHERE restaurant_id = $1::uuid AND deleted_at IS NULL) AS table_count,
          (SELECT COUNT(*)::int FROM restaurant_tables WHERE restaurant_id = $1::uuid AND deleted_at IS NULL AND status = 'occupied') AS occupied_tables,
          COALESCE((SELECT json_agg(json_build_object('day',to_char(day,'DD/MM'),'totalFcfa',total_fcfa,'orders',orders) ORDER BY day) FROM revenue_series),'[]'::json) AS revenue_series,
          COALESCE((SELECT json_agg(json_build_object('name',name,'quantity_sold',quantity_sold,'total_revenue',total_revenue) ORDER BY quantity_sold DESC) FROM top_items),'[]'::json) AS top_items,
          CASE WHEN COALESCE((SELECT features ? 'inventory' FROM effective_features),false)
            THEN (SELECT COUNT(*)::int FROM inventory_items WHERE restaurant_id = $1::uuid AND is_active AND quantity <= min_quantity)
            ELSE 0 END AS low_stock_items
        FROM order_summary s`, [resId, periodDays]);
      const summary = rows[0] ?? {};
      const revenueTodayFcfa = Number(summary.revenue_today ?? 0);
      const ordersToday = Number(summary.orders_today ?? 0);
      return c.json({
        revenueTodayFcfa,
        revenueYesterdayFcfa: Number(summary.revenue_yesterday ?? 0),
        ordersToday,
        ordersYesterday: Number(summary.orders_yesterday ?? 0),
        avgTicketFcfa: ordersToday > 0 ? Math.round(revenueTodayFcfa / ordersToday) : 0,
        activeOrders: Number(summary.active_orders ?? 0),
        menuCount: Number(summary.menu_count ?? 0),
        tableCount: Number(summary.table_count ?? 0),
        occupiedTables: Number(summary.occupied_tables ?? 0),
        revenuePeriodDays: periodDays,
        revenueSeries: (summary.revenue_series ?? []).map((row: any) => ({ day: row.day, totalFcfa: Number(row.totalFcfa ?? 0), orders: Number(row.orders ?? 0) })),
        paymentMethodBreakdown: { cash: Number(summary.cash_count ?? 0), momo: Number(summary.momo_count ?? 0), cashVolume: Number(summary.cash_volume ?? 0), momoVolume: Number(summary.momo_volume ?? 0) },
        orderTypeBreakdown: { dine_in: Number(summary.dine_in_count ?? 0), delivery: Number(summary.delivery_count ?? 0), takeout: Number(summary.takeout_count ?? 0) },
        topItems: (summary.top_items ?? []).map((row: any) => ({ ...row, total_revenue: Number(row.total_revenue ?? 0) })),
        attention: { pendingOrders: Number(summary.pending_orders ?? 0), lowStockItems: Number(summary.low_stock_items ?? 0), deliveriesToFollow: Number(summary.deliveries_to_follow ?? 0) },
      });
    }

    if (actionRef.startsWith("inventory.")) {
      if (!payload) return c.json({error:"Non autorisé."},401);
      const body = await c.req.json<{restaurantId?:string;itemId?:string;name?:string;unit?:string;quantity?:number;initialQuantity?:number;minQuantity?:number;reason?:string;menuItemId?:string;ingredientId?:string;movementType?:string;isActive?:boolean;serviceDate?:string;mode?:string;note?:string;closingNote?:string;lines?:{itemId:string;openingQuantity?:number;closingQuantity?:number;reportedUsage?:number|null}[];days?:number;from?:string;to?:string}>();
      if (!body.restaurantId) return c.json({error:"Restaurant requis."},400);
      const owners = await sql<{owner_id:string}[]>(`SELECT owner_id FROM restaurants WHERE id=$1::uuid AND deleted_at IS NULL`,[body.restaurantId]);
      const plan = owners[0] ? await getOwnerPlan(owners[0].owner_id) : null;
      if (!hasPlanFeature(plan,"inventory")) return c.json({error:"Le module de stock n’est pas inclus dans votre abonnement."},403);
      if (actionRef === "inventory.list") return c.json(await sql(`SELECT id,name,unit,quantity::text,min_quantity::text,is_active,updated_at,created_at FROM inventory_items WHERE restaurant_id=$1::uuid ORDER BY is_active DESC,name`,[body.restaurantId]));
      if (actionRef === "inventory.create") {
        if (!body.name?.trim() || !body.unit?.trim() || !Number.isFinite(body.minQuantity) || (body.minQuantity??-1)<0 || !Number.isFinite(body.initialQuantity) || (body.initialQuantity??-1)<0) return c.json({error:"Nom, unité, quantité initiale et seuil minimum valides requis."},400);
        const rows=await sql(`WITH item AS (
          INSERT INTO inventory_items(restaurant_id,name,unit,quantity,min_quantity,created_by) VALUES($1::uuid,$2,$3,$4,$5,$6::uuid)
          RETURNING id,name,unit,quantity::text,min_quantity::text,is_active,updated_at,created_at
        ), movement AS (
          INSERT INTO inventory_movements(item_id,user_id,quantity_delta,reason,movement_type,balance_after)
          SELECT id,$6::uuid,$4,'Stock initial','opening_count',$4 FROM item WHERE $4>0 RETURNING id
        ) SELECT * FROM item`,[body.restaurantId,body.name.trim(),body.unit.trim(),body.initialQuantity,body.minQuantity,payload.sub]);
        return c.json(rows[0]);
      }
      if (actionRef === "inventory.updateItem") {
        if (!body.itemId || !body.name?.trim() || !body.unit?.trim() || !Number.isFinite(body.quantity) || (body.quantity??-1)<0 || !Number.isFinite(body.minQuantity) || (body.minQuantity??-1)<0 || !body.reason?.trim()) return c.json({error:"Article, nom, unité, quantité, seuil et motif valides requis."},400);
        const rows=await sql(`WITH previous AS MATERIALIZED (
          SELECT id,quantity FROM inventory_items WHERE id=$1::uuid AND restaurant_id=$2::uuid
        ), updated AS (
          UPDATE inventory_items i SET name=$3,unit=$4,quantity=$5,min_quantity=$6,is_active=$7,updated_at=NOW()
          FROM previous p WHERE i.id=p.id RETURNING i.id,i.name,i.unit,i.quantity::text,i.min_quantity::text,i.is_active,i.updated_at,i.created_at,p.quantity AS previous_quantity
        ), movement AS (
          INSERT INTO inventory_movements(item_id,user_id,quantity_delta,reason,movement_type,balance_after)
          SELECT id,$8::uuid,quantity::numeric-previous_quantity,$9,'correction',quantity::numeric FROM updated
          WHERE quantity::numeric<>previous_quantity RETURNING id
        ) SELECT * FROM updated`,[body.itemId,body.restaurantId,body.name.trim(),body.unit.trim(),body.quantity,body.minQuantity,body.isActive!==false,payload.sub,body.reason.trim().slice(0,500)]);
        return rows[0]?c.json(rows[0]):c.json({error:"Article introuvable."},404);
      }
      if (actionRef === "inventory.move" || actionRef === "inventory.adjust") {
        if (!body.itemId || !Number.isFinite(body.quantity) || !body.quantity || !body.reason?.trim()) return c.json({error:"Article, quantité et motif requis."},400);
        const kind=body.movementType??"adjustment";
        if (!["purchase","withdrawal","waste","adjustment"].includes(kind) || (kind!=="adjustment"&&(body.quantity??0)<=0)) return c.json({error:"Type ou quantité de mouvement invalide."},400);
        const delta=kind==="purchase"?Math.abs(body.quantity!):kind==="withdrawal"||kind==="waste"?-Math.abs(body.quantity!):body.quantity!;
        const changed=await sql(`WITH day AS MATERIALIZED (
            SELECT id,mode FROM inventory_service_days WHERE restaurant_id=$3::uuid AND status='open' ORDER BY opened_at DESC LIMIT 1
          ), updated AS (
            UPDATE inventory_items i SET quantity=i.quantity+$1,updated_at=NOW()
            WHERE i.id=$2::uuid AND i.restaurant_id=$3::uuid AND i.is_active AND i.quantity+$1>=0
              AND NOT EXISTS(SELECT 1 FROM day WHERE mode='summary' AND $6 IN ('withdrawal','waste'))
            RETURNING i.id,i.quantity::text AS quantity
          ), movement AS (
            INSERT INTO inventory_movements(item_id,user_id,quantity_delta,reason,movement_type,service_day_id,balance_after)
            SELECT u.id,$4::uuid,$1,$5,$6,d.id,u.quantity::numeric FROM updated u LEFT JOIN day d ON true RETURNING id
          ) SELECT id,quantity FROM updated`,[delta,body.itemId,body.restaurantId,payload.sub,body.reason.trim().slice(0,500),kind]);
        if (!changed.length) {
          const day=await sql<{mode:string}[]>(`SELECT mode FROM inventory_service_days WHERE restaurant_id=$1::uuid AND status='open' ORDER BY opened_at DESC LIMIT 1`,[body.restaurantId]);
          if (day[0]?.mode==="summary"&&(kind==="withdrawal"||kind==="waste")) return c.json({error:"Cette journée utilise la saisie groupée. Enregistre la consommation au moment de la clôture."},409);
          return c.json({error:"Article introuvable, inactif ou quantité insuffisante."},409);
        }
        return c.json({ok:true,quantity:changed[0].quantity});
      }
      if (actionRef === "inventory.serviceDay") {
        if (!body.serviceDate) return c.json({error:"Date de service requise."},400);
        const rows=await sql(`SELECT d.id,d.service_date::text,d.mode,d.status,d.opened_at,d.closed_at,d.opening_note,d.closing_note,
          COALESCE(json_agg(json_build_object('item_id',i.id,'name',i.name,'unit',i.unit,'quantity',i.quantity::text,'opening_quantity',di.opening_quantity::text,'closing_quantity',di.closing_quantity::text,'logged_usage_quantity',di.logged_usage_quantity::text,'reported_usage_quantity',di.reported_usage_quantity::text,'variance_quantity',di.variance_quantity::text) ORDER BY i.name) FILTER(WHERE i.id IS NOT NULL),'[]'::json) AS items
          FROM inventory_service_days d LEFT JOIN inventory_service_day_items di ON di.service_day_id=d.id LEFT JOIN inventory_items i ON i.id=di.inventory_item_id
          WHERE d.restaurant_id=$1::uuid AND d.service_date=$2::date GROUP BY d.id ORDER BY d.opened_at DESC LIMIT 1`,[body.restaurantId,body.serviceDate]);
        return c.json(rows[0]??null);
      }
      if (actionRef === "inventory.openDay") {
        if (!body.serviceDate||!body.lines?.length||!body.mode||!["live","summary","mixed"].includes(body.mode)) return c.json({error:"Date, mode et comptage d’ouverture requis."},400);
        const rows=await sql(`WITH submitted AS MATERIALIZED (
            SELECT item_id,opening_quantity FROM jsonb_to_recordset($5::jsonb) AS x(item_id uuid,opening_quantity numeric)
          ), snapshot AS MATERIALIZED (
            SELECT i.id,i.quantity AS previous_quantity,COALESCE(s.opening_quantity,i.quantity) AS opening_quantity
            FROM inventory_items i LEFT JOIN submitted s ON s.item_id=i.id
            WHERE i.restaurant_id=$1::uuid AND i.is_active
          ), valid AS (
            SELECT COUNT(*)=(SELECT COUNT(*) FROM snapshot) AND COUNT(*)=(SELECT COUNT(DISTINCT item_id) FROM submitted)
              AND COUNT(*)=(SELECT COUNT(*) FROM submitted) AS ok FROM submitted JOIN snapshot ON snapshot.id=submitted.item_id
          ), created_day AS (
            INSERT INTO inventory_service_days(restaurant_id,service_date,mode,opened_by,opening_note)
            SELECT $1::uuid,$2::date,$3,$4::uuid,$6 FROM valid WHERE ok
            ON CONFLICT(restaurant_id,service_date) DO NOTHING RETURNING id
          ), day_items AS (
            INSERT INTO inventory_service_day_items(service_day_id,inventory_item_id,opening_quantity)
            SELECT d.id,s.id,s.opening_quantity FROM created_day d CROSS JOIN snapshot s RETURNING service_day_id,inventory_item_id,opening_quantity
          ), update_stock AS (
            UPDATE inventory_items i SET quantity=s.opening_quantity,updated_at=NOW()
            FROM snapshot s CROSS JOIN created_day d WHERE i.id=s.id RETURNING i.id
          ), movements AS (
            INSERT INTO inventory_movements(item_id,user_id,quantity_delta,reason,movement_type,service_day_id,balance_after)
            SELECT s.id,$4::uuid,s.opening_quantity-s.previous_quantity,'Comptage d’ouverture','opening_count',d.id,s.opening_quantity
            FROM snapshot s CROSS JOIN created_day d WHERE s.opening_quantity<>s.previous_quantity RETURNING id
          ) SELECT id FROM created_day`,[body.restaurantId,body.serviceDate,body.mode,payload.sub,JSON.stringify(body.lines.map((line)=>({item_id:line.itemId,opening_quantity:line.openingQuantity}))),body.note?.trim().slice(0,1000)||null]);
        return rows[0]?c.json({ok:true,id:rows[0].id}):c.json({error:"La journée existe déjà, ou le comptage ne correspond plus aux ingrédients actifs."},409);
      }
      if (actionRef === "inventory.closeDay") {
        if (!body.serviceDate||!body.lines?.length) return c.json({error:"Date et comptage de clôture requis."},400);
        const rows=await sql(`WITH submitted AS MATERIALIZED (
            SELECT item_id,closing_quantity,reported_usage FROM jsonb_to_recordset($4::jsonb) AS x(item_id uuid,closing_quantity numeric,reported_usage numeric)
          ), current_day AS MATERIALIZED (
            SELECT * FROM inventory_service_days WHERE restaurant_id=$1::uuid AND service_date=$2::date AND status='open'
          ), calculated AS MATERIALIZED (
            SELECT di.inventory_item_id,di.opening_quantity,i.quantity AS current_quantity,
              COALESCE(SUM(-m.quantity_delta) FILTER(WHERE m.movement_type IN ('withdrawal','waste','recipe_consumption') AND m.quantity_delta<0),0)::numeric AS logged_usage,
              s.closing_quantity,COALESCE(s.reported_usage,0)::numeric AS submitted_usage,
              d.mode,d.id AS day_id
            FROM current_day d JOIN inventory_service_day_items di ON di.service_day_id=d.id
            JOIN inventory_items i ON i.id=di.inventory_item_id LEFT JOIN submitted s ON s.item_id=i.id
            LEFT JOIN inventory_movements m ON m.service_day_id=d.id AND m.item_id=i.id
            GROUP BY di.inventory_item_id,di.opening_quantity,i.quantity,s.closing_quantity,s.reported_usage,d.mode,d.id
          ), valid AS (
            SELECT COUNT(*)=(SELECT COUNT(*) FROM calculated)
              AND COUNT(*)=(SELECT COUNT(DISTINCT item_id) FROM submitted)
              AND COUNT(*)=(SELECT COUNT(*) FROM submitted)
              AND BOOL_AND(closing_quantity>=0 AND (reported_usage IS NULL OR reported_usage>=0))
              AND BOOL_AND(mode='live' OR reported_usage IS NOT NULL) AS ok FROM submitted JOIN calculated ON calculated.inventory_item_id=submitted.item_id
          ), reconcile AS MATERIALIZED (
            SELECT c.*,
              CASE WHEN c.mode='live' AND s.reported_usage IS NULL THEN c.logged_usage ELSE COALESCE(s.reported_usage,0) END AS actual_usage,
              (c.logged_usage-CASE WHEN c.mode='live' AND s.reported_usage IS NULL THEN c.logged_usage ELSE COALESCE(s.reported_usage,0) END) AS usage_delta
            FROM calculated c JOIN submitted s ON s.item_id=c.inventory_item_id CROSS JOIN valid v WHERE v.ok
          ), totals AS MATERIALIZED (
            SELECT r.*,r.current_quantity+r.usage_delta AS expected_close,r.closing_quantity-(r.current_quantity+r.usage_delta) AS variance
            FROM reconcile r JOIN submitted s ON s.item_id=r.inventory_item_id
          ), update_stock AS (
            UPDATE inventory_items i SET quantity=t.closing_quantity,updated_at=NOW()
            FROM totals t WHERE i.id=t.inventory_item_id RETURNING i.id
          ), usage_logs AS (
            INSERT INTO inventory_movements(item_id,user_id,quantity_delta,reason,movement_type,service_day_id,balance_after)
            SELECT inventory_item_id,$3::uuid,usage_delta,CASE WHEN mode='summary' THEN 'Consommation groupée de fin de service' ELSE 'Rapprochement de consommation de fin de service' END,CASE WHEN mode='summary' THEN 'daily_consumption' ELSE 'usage_reconciliation' END,day_id,expected_close
            FROM totals WHERE usage_delta<>0 RETURNING id
          ), variance_logs AS (
            INSERT INTO inventory_movements(item_id,user_id,quantity_delta,reason,movement_type,service_day_id,balance_after)
            SELECT inventory_item_id,$3::uuid,variance,'Écart entre stock théorique et comptage physique','closing_reconciliation',day_id,closing_quantity
            FROM totals WHERE variance<>0 RETURNING id
          ), updated_lines AS (
            UPDATE inventory_service_day_items di SET closing_quantity=t.closing_quantity,logged_usage_quantity=t.logged_usage,reported_usage_quantity=t.actual_usage,variance_quantity=t.variance
            FROM totals t WHERE di.service_day_id=t.day_id AND di.inventory_item_id=t.inventory_item_id RETURNING di.inventory_item_id
          ), closed AS (
            UPDATE inventory_service_days d SET status='closed',closed_by=$3::uuid,closed_at=NOW(),closing_note=$5
            WHERE d.id=(SELECT day_id FROM totals LIMIT 1) AND (SELECT ok FROM valid) RETURNING d.id,d.service_date::text,d.mode,d.status,d.closed_at
          ) SELECT * FROM closed`,[body.restaurantId,body.serviceDate,payload.sub,JSON.stringify(body.lines.map((line)=>({item_id:line.itemId,closing_quantity:line.closingQuantity,reported_usage:line.reportedUsage??null}))),body.closingNote?.trim().slice(0,1000)||null]);
        if (!rows.length) return c.json({error:"Journée introuvable, déjà clôturée ou comptage incomplet/invalide."},409);
        return c.json({ok:true,day:rows[0]});
      }
      if (actionRef === "inventory.history") {
        const rows=await sql(`SELECT m.id,m.item_id,i.name AS item_name,i.unit,m.quantity_delta::text,m.balance_after::text,m.movement_type,m.reason,m.created_at,d.service_date::text AS service_date,u.full_name AS actor_name
          FROM inventory_movements m JOIN inventory_items i ON i.id=m.item_id JOIN users u ON u.id=m.user_id LEFT JOIN inventory_service_days d ON d.id=m.service_day_id
          WHERE i.restaurant_id=$1::uuid AND ($2::date IS NULL OR m.created_at >= $2::date) AND ($3::date IS NULL OR m.created_at < $3::date+INTERVAL '1 day')
          AND ($4::text IS NULL OR m.movement_type=$4) ORDER BY m.created_at DESC LIMIT 500`,[body.restaurantId,body.from||null,body.to||null,body.movementType||null]);
        return c.json(rows);
      }
      if (actionRef === "inventory.report") {
        const days=Math.max(7,Math.min(180,Math.floor(body.days??30)));
        const [items,daily,topItems,staff,serviceDays]=await Promise.all([
          sql(`SELECT COUNT(*)::int AS total,COUNT(*) FILTER(WHERE is_active)::int AS active,COUNT(*) FILTER(WHERE is_active AND quantity<=min_quantity)::int AS low_stock FROM inventory_items WHERE restaurant_id=$1::uuid`,[body.restaurantId]),
          sql(`SELECT DATE(m.created_at)::text AS date,
            COALESCE(SUM(ABS(m.quantity_delta)) FILTER(WHERE m.movement_type='purchase'),0)::text AS received,
            COALESCE(SUM(-m.quantity_delta) FILTER(WHERE m.quantity_delta<0 AND m.movement_type IN ('withdrawal','waste','daily_consumption','usage_reconciliation','recipe_consumption')),0)::text AS consumed,
            COALESCE(SUM(m.quantity_delta) FILTER(WHERE m.movement_type='closing_reconciliation'),0)::text AS variance
            FROM inventory_movements m JOIN inventory_items i ON i.id=m.item_id WHERE i.restaurant_id=$1::uuid AND m.created_at>=NOW()-($2::int*INTERVAL '1 day') GROUP BY DATE(m.created_at) ORDER BY DATE(m.created_at)`,[body.restaurantId,days]),
          sql(`SELECT i.name,i.unit,SUM(-m.quantity_delta)::text AS quantity FROM inventory_movements m JOIN inventory_items i ON i.id=m.item_id WHERE i.restaurant_id=$1::uuid AND m.quantity_delta<0 AND m.created_at>=NOW()-($2::int*INTERVAL '1 day') AND m.movement_type IN ('withdrawal','waste','daily_consumption','usage_reconciliation','recipe_consumption') GROUP BY i.id ORDER BY SUM(-m.quantity_delta) DESC LIMIT 8`,[body.restaurantId,days]),
          sql(`SELECT u.full_name AS name,COUNT(*)::int AS movements,COALESCE(SUM(ABS(m.quantity_delta)),0)::text AS quantity FROM inventory_movements m JOIN inventory_items i ON i.id=m.item_id JOIN users u ON u.id=m.user_id WHERE i.restaurant_id=$1::uuid AND m.created_at>=NOW()-($2::int*INTERVAL '1 day') GROUP BY u.id,u.full_name ORDER BY SUM(ABS(m.quantity_delta)) DESC LIMIT 10`,[body.restaurantId,days]),
          sql(`SELECT d.id,d.service_date::text,d.mode,d.status,d.opened_at,d.closed_at,u.full_name AS opened_by_name,cu.full_name AS closed_by_name,
            COUNT(di.inventory_item_id)::int AS item_count,COALESCE(SUM(ABS(di.variance_quantity)),0)::text AS total_variance
            FROM inventory_service_days d JOIN users u ON u.id=d.opened_by LEFT JOIN users cu ON cu.id=d.closed_by LEFT JOIN inventory_service_day_items di ON di.service_day_id=d.id
            WHERE d.restaurant_id=$1::uuid GROUP BY d.id,u.full_name,cu.full_name ORDER BY d.service_date DESC LIMIT 60`,[body.restaurantId,days]),
        ]);
        return c.json({days,items:items[0]??{total:0,active:0,low_stock:0},daily,topItems,staff,serviceDays});
      }
      if (actionRef === "inventory.recipes") return c.json(await sql(`SELECT r.menu_item_id,m.name AS menu_name,r.inventory_item_id,i.name AS ingredient_name,i.unit,r.quantity::text
        FROM menu_recipes r JOIN menu_items m ON m.id=r.menu_item_id JOIN inventory_items i ON i.id=r.inventory_item_id
        WHERE m.restaurant_id=$1::uuid AND i.restaurant_id=$1::uuid ORDER BY m.name,i.name`,[body.restaurantId]));
      if (actionRef === "inventory.setRecipe") {
        if (!body.menuItemId || !body.ingredientId || !Number.isFinite(body.quantity) || (body.quantity??0)<=0) return c.json({error:"Plat, ingrédient et quantité positive requis."},400);
        const valid = await sql(`SELECT 1 FROM menu_items m JOIN inventory_items i ON i.restaurant_id=m.restaurant_id WHERE m.id=$1::uuid AND i.id=$2::uuid AND m.restaurant_id=$3::uuid`,[body.menuItemId,body.ingredientId,body.restaurantId]);
        if (!valid.length) return c.json({error:"Plat ou ingrédient introuvable dans ce restaurant."},404);
        await sql(`INSERT INTO menu_recipes(menu_item_id,inventory_item_id,quantity) VALUES($1::uuid,$2::uuid,$3) ON CONFLICT(menu_item_id,inventory_item_id) DO UPDATE SET quantity=EXCLUDED.quantity`,[body.menuItemId,body.ingredientId,body.quantity]);
        return c.json({ok:true});
      }
      return c.json({error:"Action stock inconnue."},404);
    }

    if (actionRef === "suggestions.owner") {
      const body = await c.req.json<{restaurantId?:string}>();
      if (!body.restaurantId) return c.json({error:"Restaurant requis."},400);
      const owner = await sql<{owner_id:string}[]>(`SELECT owner_id FROM restaurants WHERE id=$1::uuid AND deleted_at IS NULL`,[body.restaurantId]);
      const plan = owner[0] ? await getOwnerPlan(owner[0].owner_id) : null;
      if (!hasPlanFeature(plan,"ai_suggestions")) return c.json({error:"Les suggestions ne sont pas incluses dans votre abonnement."},403);
      const [best, quiet, stock] = await Promise.all([
        sql(`SELECT mi.name, SUM(oi.quantity)::int AS sold FROM order_items oi JOIN orders o ON o.id=oi.order_id JOIN menu_items mi ON mi.id=oi.menu_item_id WHERE o.restaurant_id=$1::uuid AND o.created_at>=NOW()-INTERVAL '30 days' AND o.status<>'cancelled' GROUP BY mi.name ORDER BY sold DESC LIMIT 3`,[body.restaurantId]),
        sql(`SELECT COUNT(*)::int AS count FROM orders WHERE restaurant_id=$1::uuid AND created_at>=NOW()-INTERVAL '30 days' AND status<>'cancelled'`,[body.restaurantId]),
        sql(`SELECT name,quantity::text,unit FROM inventory_items WHERE restaurant_id=$1::uuid AND quantity<=min_quantity ORDER BY quantity LIMIT 10`,[body.restaurantId]),
      ]);
      return c.json({generatedAt:new Date().toISOString(),suggestions:[...(best.length?[{type:"popular",text:`Mets en avant ${best.map((row:any)=>row.name).join(", ")}, vos meilleures ventes des 30 derniers jours.`}]:[]),{type:"activity",text:`${quiet[0]?.count??0} commandes enregistrées sur les 30 derniers jours.`},...stock.map((row:any)=>({type:"stock",text:`Vérifie le stock de ${row.name} (${row.quantity} ${row.unit}).`}))]});
    }

    if (actionRef.startsWith("permissions.")) {
      if (!payload) return c.json({error:"Non autorisé."},401);
      const body = await c.req.json<{restaurantId?:string;userId?:string;permissions?:Record<string,boolean>}>();
      if (!body.restaurantId) return c.json({error:"Restaurant requis."},400);
      const owner = await sql<{owner_id:string}[]>(`SELECT owner_id FROM restaurants WHERE id=$1::uuid AND deleted_at IS NULL`,[body.restaurantId]);
      if (owner[0]?.owner_id !== payload.sub) return c.json({error:"Seul le propriétaire peut gérer ces permissions."},403);
      if (!hasPlanFeature(await getOwnerPlan(payload.sub),"custom_permissions")) return c.json({error:"Les permissions personnalisées ne sont pas incluses dans votre abonnement."},403);
      if (actionRef === "permissions.list") return c.json(await sql(`SELECT rs.user_id,u.full_name,u.email,rs.role::text AS role,COALESCE(json_object_agg(p.permission,p.allowed) FILTER(WHERE p.permission IS NOT NULL),'{}'::json) AS permissions FROM restaurant_staff rs JOIN users u ON u.id=rs.user_id LEFT JOIN restaurant_staff_permissions p ON p.restaurant_id=rs.restaurant_id AND p.user_id=rs.user_id WHERE rs.restaurant_id=$1::uuid AND rs.deleted_at IS NULL GROUP BY rs.user_id,u.full_name,u.email,rs.role ORDER BY u.full_name`,[body.restaurantId]));
      const valid = await sql(`SELECT 1 FROM restaurant_staff WHERE restaurant_id=$1::uuid AND user_id=$2::uuid AND deleted_at IS NULL`,[body.restaurantId,body.userId]);
      const allowedPermissions = new Set(["cashier.collect_payment","kitchen.update_order","kitchen.manage","orders.create","menu.manage","tables.manage","staff.manage","inventory.manage"]);
      if (!body.userId || !valid.length || !body.permissions || Object.keys(body.permissions).some(key=>!allowedPermissions.has(key))) return c.json({error:"Membre ou permissions invalides."},400);
      for (const [permission,allowed] of Object.entries(body.permissions)) await sql(`INSERT INTO restaurant_staff_permissions(restaurant_id,user_id,permission,allowed) VALUES($1::uuid,$2::uuid,$3,$4) ON CONFLICT(restaurant_id,user_id,permission) DO UPDATE SET allowed=EXCLUDED.allowed,updated_at=NOW()`,[body.restaurantId,body.userId,permission,allowed]);
      return c.json({ok:true});
    }

    /* ── menu ── */
    if (actionRef === "menu.listCategories") {
      const body = await c.req.json<{ restaurantId?: string }>();
      if (!body.restaurantId) return c.json([]);
      return c.json(await sql(`SELECT id, name, display_order FROM menu_categories WHERE restaurant_id = $1::uuid AND deleted_at IS NULL ORDER BY display_order ASC, name ASC`, [body.restaurantId]));
    }
    if (actionRef === "menu.createCategory") {
      const body = await c.req.json<{ restaurantId?: string; name?: string; displayOrder?: number }>();
      if (!body.restaurantId || !body.name?.trim()) return c.json({ error: "Champs invalides" }, 400);
      const result = await sql(`INSERT INTO menu_categories (restaurant_id, name, display_order) VALUES ($1::uuid, $2, $3) RETURNING id, name, display_order`, [body.restaurantId, body.name.trim(), body.displayOrder || 0]);
      return c.json(result[0]);
    }
    if (actionRef === "menu.listItems") {
      const body = await c.req.json<{ restaurantId?: string }>();
      if (!body.restaurantId) return c.json([]);
      return c.json(await sql(`SELECT id, category_id, name, description, price_fcfa, is_available, image_url FROM menu_items WHERE restaurant_id = $1::uuid AND deleted_at IS NULL ORDER BY name ASC`, [body.restaurantId]));
    }
    if (actionRef === "menu.createItem") {
      const body = await c.req.json<{ restaurantId?: string; categoryId?: string; name?: string; description?: string; priceFcfa?: number; imageUrl?: string }>();
      if (!body.restaurantId || !body.name?.trim()) return c.json({ error: "Nom requis" }, 400);
      const result = await sql(`INSERT INTO menu_items (restaurant_id, category_id, name, description, price_fcfa, image_url) VALUES ($1::uuid, $2, $3, $4, $5, $6) RETURNING id, category_id, name, description, price_fcfa, is_available, image_url`, [body.restaurantId, body.categoryId || null, body.name.trim(), body.description?.trim() || null, body.priceFcfa || 0, body.imageUrl?.trim() || null]);
      return c.json(result[0]);
    }
    if (actionRef === "menu.updateItem") {
      const body = await c.req.json<{ itemId?: string; id?: string; name?: string; description?: string; priceFcfa?: number; categoryId?: string; isAvailable?: boolean; imageUrl?: string | null }>();
      const id = body.itemId || body.id;
      if (!id) return c.json({ error: "ID requis" }, 400);
      const result = await sql(
        `UPDATE menu_items SET name = COALESCE($1, name), description = CASE WHEN $2::boolean THEN $3 ELSE description END, price_fcfa = COALESCE($4, price_fcfa), category_id = CASE WHEN $5::boolean THEN $6 ELSE category_id END, is_available = COALESCE($7, is_available), image_url = CASE WHEN $8::boolean THEN $9 ELSE image_url END, updated_at = NOW() WHERE id = $10::uuid RETURNING id, category_id, name, description, price_fcfa, is_available, image_url`,
        [body.name?.trim() || null, body.description !== undefined, body.description?.trim() || null, body.priceFcfa ?? null, body.categoryId !== undefined, body.categoryId || null, body.isAvailable ?? null, body.imageUrl !== undefined, body.imageUrl?.trim() || null, id]
      );
      return c.json(result[0] || {});
    }
    if (actionRef === "menu.deleteItem") {
      const body = await c.req.json<{ itemId?: string; id?: string }>();
      const id = body.itemId || body.id;
      if (id) await sql(`UPDATE menu_items SET deleted_at = NOW() WHERE id = $1::uuid`, [id]);
      return c.json({ ok: true });
    }
    if (actionRef === "menu.duplicateItem") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ itemId?: string; restaurantId?: string }>();
      if (!body.itemId || !body.restaurantId) return c.json({ error: "itemId et restaurantId requis" }, 400);
      const src = await sql<{ restaurant_id: string; category_id: string | null; name: string; description: string | null; price_fcfa: number; image_url: string | null }[]>(
        `SELECT restaurant_id, category_id, name, description, price_fcfa, image_url FROM menu_items WHERE id = $1::uuid AND deleted_at IS NULL`,
        [body.itemId],
      );
      if (!src.length) return c.json({ error: "Plat introuvable" }, 404);
      const s = src[0];
      if (s.restaurant_id !== body.restaurantId) return c.json({ error: "Accès refusé" }, 403);
      const result = await sql(
        `INSERT INTO menu_items (restaurant_id, category_id, name, description, price_fcfa, image_url)
         VALUES ($1::uuid, $2, $3, $4, $5, $6)
         RETURNING id, category_id, name, description, price_fcfa, is_available, image_url`,
        [s.restaurant_id, s.category_id, `${s.name} (copie)`, s.description, s.price_fcfa, s.image_url],
      );
      return c.json(result[0]);
    }
    if (actionRef === "menu.reorderCategories") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ restaurantId?: string; order?: string[] }>();
      if (!body.restaurantId || !Array.isArray(body.order)) return c.json({ error: "restaurantId et order requis" }, 400);
      await enforceRestaurantAccess(payload.sub, body.restaurantId, false);
      for (let i = 0; i < body.order.length; i++) {
        await sql(
          `UPDATE menu_categories SET display_order = $1 WHERE id = $2::uuid AND restaurant_id = $3::uuid`,
          [i + 1, body.order[i], body.restaurantId],
        );
      }
      return c.json({ ok: true });
    }
    if (actionRef === "menu.bulkUpdateAvailability") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ restaurantId?: string; itemIds?: string[]; isAvailable?: boolean }>();
      if (!body.restaurantId || !Array.isArray(body.itemIds) || body.isAvailable === undefined) return c.json({ error: "Paramètres requis" }, 400);
      if (body.itemIds.length === 0) return c.json({ ok: true, updated: 0 });
      await enforceRestaurantAccess(payload.sub, body.restaurantId, false);
      const result = await sql<{ count: number }[]>(
        `UPDATE menu_items SET is_available = $1, updated_at = NOW()
         WHERE id = ANY($2::uuid[]) AND restaurant_id = $3::uuid AND deleted_at IS NULL
         RETURNING id`,
        [body.isAvailable, body.itemIds, body.restaurantId],
      );
      return c.json({ ok: true, updated: result.length });
    }

    /* ── tables ── */
    if (actionRef === "tables.list") {
      const body = await c.req.json<{ restaurantId?: string }>();
      if (!body.restaurantId) return c.json([]);
      return c.json(await sql(`SELECT id, table_number, qr_code_token, capacity, status FROM restaurant_tables WHERE restaurant_id = $1::uuid AND deleted_at IS NULL ORDER BY table_number ASC`, [body.restaurantId]));
    }
    if (actionRef === "tables.create") {
      const body = await c.req.json<{ restaurantId?: string; tableNumber?: string; capacity?: number }>();
      if (!body.restaurantId || !body.tableNumber?.trim()) return c.json({ error: "Numéro de table requis" }, 400);
      const usage = await sql<{ count: number }[]>(
        `SELECT COUNT(*)::int AS count FROM restaurant_tables
         WHERE restaurant_id = $1::uuid AND deleted_at IS NULL`,
        [body.restaurantId],
      );
      const maxTables = await getMaxTablesForRestaurant(body.restaurantId);
      if (maxTables >= 0 && usage[0].count >= maxTables) {
        return c.json({ error: `La limite de votre abonnement est de ${maxTables} table(s) par restaurant.` }, 403);
      }
      const result = await sql(`INSERT INTO restaurant_tables (restaurant_id, table_number, capacity) VALUES ($1::uuid, $2, $3) RETURNING id, table_number, qr_code_token, capacity, status`, [body.restaurantId, body.tableNumber.trim(), body.capacity || 4]);
      return c.json(result[0]);
    }
    if (actionRef === "tables.cycleStatus") {
      return c.json({ error: "La modification manuelle de l'état des tables est désactivée." }, 400);
    }
    if (actionRef === "tables.setStatus") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ tableId?: string; restaurantId?: string; status?: string }>();
      if (!body.tableId || !body.restaurantId || !["free","occupied","reserved"].includes(body.status ?? "")) {
        return c.json({ error: "tableId, restaurantId et status (free|occupied|reserved) requis" }, 400);
      }
      await enforceRestaurantAccess(payload.sub, body.restaurantId, false);
      const result = await sql<{ id: string; status: string }[]>(
        `UPDATE restaurant_tables SET status = $1 WHERE id = $2::uuid AND restaurant_id = $3::uuid AND deleted_at IS NULL RETURNING id, status`,
        [body.status, body.tableId, body.restaurantId],
      );
      if (!result.length) return c.json({ error: "Table introuvable" }, 404);
      return c.json(result[0]);
    }
    if (actionRef === "tables.update") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ tableId?: string; restaurantId?: string; tableNumber?: string; capacity?: number }>();
      if (!body.tableId || !body.restaurantId) return c.json({ error: "tableId et restaurantId requis" }, 400);
      await enforceRestaurantAccess(payload.sub, body.restaurantId, false);
      const result = await sql<{ id: string; table_number: string; capacity: number; status: string; qr_code_token: string }[]>(
        `UPDATE restaurant_tables
         SET table_number = COALESCE($1, table_number),
             capacity     = COALESCE($2, capacity)
         WHERE id = $3::uuid AND restaurant_id = $4::uuid AND deleted_at IS NULL
         RETURNING id, table_number, qr_code_token, capacity, status`,
        [body.tableNumber?.trim() || null, body.capacity ?? null, body.tableId, body.restaurantId],
      );
      if (!result.length) return c.json({ error: "Table introuvable" }, 404);
      return c.json(result[0]);
    }
    if (actionRef === "tables.activeOrders") {
      const body = await c.req.json<{ restaurantId?: string }>();
      if (!body.restaurantId) return c.json([]);
      const rows = await sql<{ table_id: string; order_count: number; total_fcfa: number }[]>(
        `SELECT o.table_id, COUNT(*)::int AS order_count, SUM(o.total_fcfa)::bigint AS total_fcfa
         FROM orders o
         WHERE o.restaurant_id = $1::uuid
           AND o.table_id IS NOT NULL
           AND o.status IN ('pending','confirmed','in_kitchen','ready')
         GROUP BY o.table_id`,
        [body.restaurantId],
      );
      return c.json(rows);
    }
    if (actionRef === "tables.remove") {
      const body = await c.req.json<{ tableId?: string }>();
      if (body.tableId) await sql(`UPDATE restaurant_tables SET deleted_at = NOW() WHERE id = $1::uuid`, [body.tableId]);
      return c.json({ ok: true });
    }
    if (actionRef === "tables.usage") {
      const body = await c.req.json<{ restaurantId?: string }>();
      if (!body.restaurantId) return c.json({ count: 0, max: -1, canAdd: true });
      const countRes = await sql<{ count: number }[]>(`SELECT COUNT(*)::int as count FROM restaurant_tables WHERE restaurant_id = $1::uuid AND deleted_at IS NULL`, [body.restaurantId]);
      const count = countRes[0]?.count || 0;
      const max = await getMaxTablesForRestaurant(body.restaurantId);
      return c.json({ count, max, canAdd: max < 0 || count < max });
    }
    if (actionRef === "tables.resolveByToken") {
      const body = await c.req.json<{ token?: string }>();
      if (!body.token) return c.json(null);
      const rows = await sql(
        `SELECT t.id as table_id, t.table_number, r.id as restaurant_id, r.name as restaurant_name,
                t.id as "tableId", t.table_number as "tableNumber",
                r.id as "restaurantId", r.name as "restaurantName",
                r.description as "restaurantDescription", r.address as "restaurantAddress",
                r.phone as "restaurantPhone",
                CASE WHEN length(r.logo_url) <= 4000 THEN r.logo_url ELSE NULL END as "logoUrl",
                CASE WHEN length(r.logo_url) <= 4000 THEN r.logo_url ELSE NULL END as logo_url,
                r.latitude, r.longitude, r.landmark,
                r.momo_active as "momoActive", r.momo_number as "momoNumber", r.momo_name as "momoName",
                r.om_active as "omActive", r.om_number as "omNumber", r.om_name as "omName",
                r.cash_active as "cashActive", r.payment_instructions as "paymentInstructions"
         FROM restaurant_tables t JOIN restaurants r ON t.restaurant_id = r.id
         WHERE t.qr_code_token = $1::uuid AND t.deleted_at IS NULL
           AND r.deleted_at IS NULL AND r.is_active = true`,
        [body.token]
      );
      return c.json(rows[0] || null);
    }

    /* ── orders ── */
    if (actionRef === "orders.listRecent") {
      const body = await c.req.json<{ restaurantId?: string; limit?: number; offset?: number; status?: string; orderType?: string; search?: string }>();
      if (!body.restaurantId) return c.json([]);
      const conditions: string[] = ["o.restaurant_id = $1::uuid"];
      const params: unknown[] = [body.restaurantId];
      if (body.status && body.status !== "all") {
        if (body.status === "active") {
          params.push(["pending","confirmed","in_kitchen","ready","out_for_delivery"]);
          conditions.push(`o.status = ANY($${params.length}::text[])`);
        } else if (body.status === "done") {
          params.push(["served","delivered"]);
          conditions.push(`o.status = ANY($${params.length}::text[])`);
        } else {
          params.push(body.status);
          conditions.push(`o.status = $${params.length}`);
        }
      }
      if (body.orderType && body.orderType !== "all") {
        params.push(body.orderType);
        conditions.push(`o.order_type = $${params.length}`);
      }
      if (body.search?.trim()) {
        params.push(`%${body.search.trim().toLowerCase()}%`);
        conditions.push(`(LOWER(o.customer_name) LIKE $${params.length} OR LOWER('CMD-' || UPPER(SUBSTRING(o.id::text,1,4))) LIKE UPPER($${params.length}))`);
      }
      const where = conditions.join(" AND ");
      params.push(body.limit ?? 50);
      const limitIdx = params.length;
      params.push(body.offset ?? 0);
      const offsetIdx = params.length;
      const rows = await sql<unknown[]>(`
        SELECT o.id,
          'CMD-' || UPPER(SUBSTRING(o.id::text, 1, 4)) AS order_number,
          o.order_type, o.status, o.subtotal_fcfa, o.total_fcfa,
          o.payment_method, o.payment_status, o.customer_name,
          o.delivery_address, o.created_at, o.table_id,
          o.waiter_id, o.waiter_name, o.waiter_avatar,
          rt.table_number,
          COALESCE(json_agg(json_build_object(
            'id', oi.id,
            'menu_item_id', oi.menu_item_id,
            'item_name', mi.name,
            'quantity', oi.quantity,
            'unit_price_fcfa', oi.unit_price_fcfa,
            'subtotal_fcfa', oi.subtotal_fcfa
          )) FILTER (WHERE oi.id IS NOT NULL), '[]'::json) AS items
        FROM orders o
        LEFT JOIN order_items oi ON o.id = oi.order_id
        LEFT JOIN menu_items mi ON oi.menu_item_id = mi.id
        LEFT JOIN restaurant_tables rt ON o.table_id = rt.id
        WHERE ${where}
        GROUP BY o.id, o.order_type, o.status, o.subtotal_fcfa, o.total_fcfa,
          o.payment_method, o.payment_status, o.customer_name, o.delivery_address,
          o.created_at, o.table_id, o.waiter_id, o.waiter_name, o.waiter_avatar,
          rt.table_number
        ORDER BY o.created_at DESC
        LIMIT $${limitIdx} OFFSET $${offsetIdx}
      `, params);
      return c.json(rows);
    }
    if (actionRef === "orders.cancel") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ orderId?: string; restaurantId?: string }>();
      if (!body.orderId || !body.restaurantId) return c.json({ error: "orderId et restaurantId requis" }, 400);
      await enforceRestaurantAccess(payload.sub, body.restaurantId, false);
      const result = await sql<{ id: string; status: string }[]>(
        `UPDATE orders SET status = 'cancelled', updated_at = NOW()
         WHERE id = $1::uuid AND restaurant_id = $2::uuid
           AND status NOT IN ('cancelled','served','delivered')
         RETURNING id, status`,
        [body.orderId, body.restaurantId]
      );
      if (result.length === 0) return c.json({ error: "Commande introuvable ou déjà clôturée." }, 404);
      await sql(
        `INSERT INTO audit_logs (restaurant_id, user_id, action, metadata)
         VALUES ($1::uuid, $2::uuid, 'orders.cancel', $3)`,
        [body.restaurantId, payload.sub, JSON.stringify({ orderId: body.orderId })]
      );
      return c.json({ ok: true });
    }
    if (actionRef === "orders.activeWithItems") {
      const body = await c.req.json<{ restaurantId?: string; limit?: number }>();
      if (!body.restaurantId) return c.json([]);
      return c.json(await sql(
                 `SELECT o.id, 'CMD-' || UPPER(SUBSTRING(o.id::text, 1, 4)) AS order_number, o.order_type, o.status, o.subtotal_fcfa, o.total_fcfa, o.delivery_fee_fcfa, o.delivery_surcharge_fcfa, o.delivery_distance_km, o.payment_method, o.payment_status, o.customer_name, o.customer_phone, o.delivery_address, o.delivery_note, o.dispatched_at, o.pickup_started_at, o.delivery_driver_id, o.delivery_driver_name, o.route_distance_m, o.route_duration_s, o.created_at, o.table_id, o.waiter_id, o.waiter_name, o.waiter_avatar, rt.table_number,
         COALESCE(json_agg(json_build_object('id', oi.id, 'quantity', oi.quantity, 'item_name', mi.name, 'menu_item_id', oi.menu_item_id, 'price_fcfa', mi.price_fcfa, 'notes', NULL, 'kitchen_status', COALESCE(ks.status,'pending'), 'station_id', COALESCE(ks.station_id,ms.station_id), 'station_name', st.name)) FILTER (WHERE oi.id IS NOT NULL), '[]'::json) AS items
         FROM orders o LEFT JOIN order_items oi ON o.id = oi.order_id LEFT JOIN menu_items mi ON oi.menu_item_id = mi.id
         LEFT JOIN order_item_kitchen_status ks ON ks.order_item_id=oi.id LEFT JOIN menu_item_kitchen_stations ms ON ms.menu_item_id=oi.menu_item_id
         LEFT JOIN kitchen_stations st ON st.id=COALESCE(ks.station_id,ms.station_id)
         LEFT JOIN restaurant_tables rt ON o.table_id = rt.id
         WHERE o.restaurant_id = $1::uuid AND o.status IN ('pending','confirmed','in_kitchen','ready','out_for_delivery')
         GROUP BY o.id, o.order_type, o.status, o.subtotal_fcfa, o.total_fcfa, o.delivery_fee_fcfa, o.delivery_surcharge_fcfa, o.delivery_distance_km, o.payment_method, o.payment_status, o.customer_name, o.customer_phone, o.delivery_address, o.delivery_note, o.dispatched_at, o.pickup_started_at, o.delivery_driver_id, o.delivery_driver_name, o.route_distance_m, o.route_duration_s, o.created_at, o.table_id, o.waiter_id, o.waiter_name, o.waiter_avatar, rt.table_number
         ORDER BY o.created_at DESC LIMIT $2`,
        [body.restaurantId, body.limit || 50]
      ));
    }
    if (actionRef.startsWith("kitchen.")) {
      const body = await c.req.json<{restaurantId?:string;name?:string;itemId?:string;menuItemId?:string;stationId?:string|null;status?:string}>();
      if (!body.restaurantId) return c.json({error:"Restaurant requis."},400);
      const restaurant = await sql<{owner_id:string}[]>(`SELECT owner_id FROM restaurants WHERE id=$1::uuid AND deleted_at IS NULL`,[body.restaurantId]);
      const plan = restaurant[0] ? await getOwnerPlan(restaurant[0].owner_id) : null;
      if (actionRef === "kitchen.capabilities") return c.json({hasAdvancedKds:hasPlanFeature(plan,"advanced_kds")});
      if (!hasPlanFeature(plan,"advanced_kds")) return c.json({error:"Le KDS avancé n’est pas inclus dans votre abonnement."},403);
      if (actionRef === "kitchen.listStations") return c.json(await sql(`SELECT id,name FROM kitchen_stations WHERE restaurant_id=$1::uuid ORDER BY name`,[body.restaurantId]));
      if (actionRef === "kitchen.listMenuRouting") return c.json(await sql(`SELECT m.id,m.name,ms.station_id FROM menu_items m LEFT JOIN menu_item_kitchen_stations ms ON ms.menu_item_id=m.id WHERE m.restaurant_id=$1::uuid AND m.deleted_at IS NULL ORDER BY m.name`,[body.restaurantId]));
      if (actionRef === "kitchen.createStation") {
        if (!body.name?.trim() || body.name.trim().length>80) return c.json({error:"Nom du poste requis (80 caractères maximum)."},400);
        return c.json((await sql(`INSERT INTO kitchen_stations(restaurant_id,name) VALUES($1::uuid,$2) ON CONFLICT(restaurant_id,name) DO UPDATE SET name=EXCLUDED.name RETURNING id,name`,[body.restaurantId,body.name.trim()]))[0]);
      }
      if (actionRef === "kitchen.routeMenuItem") {
        if (!body.menuItemId) return c.json({error:"Plat et restaurant requis."},400);
        const item=await sql(`SELECT id FROM menu_items WHERE id=$1::uuid AND restaurant_id=$2::uuid AND deleted_at IS NULL`,[body.menuItemId,body.restaurantId]);
        if (!item.length) return c.json({error:"Plat introuvable dans ce restaurant."},404);
        if (body.stationId) {
          const station=await sql(`SELECT id FROM kitchen_stations WHERE id=$1::uuid AND restaurant_id=$2::uuid`,[body.stationId,body.restaurantId]);
          if (!station.length) return c.json({error:"Poste invalide."},400);
          await sql(`INSERT INTO menu_item_kitchen_stations(menu_item_id,station_id) VALUES($1::uuid,$2::uuid) ON CONFLICT(menu_item_id) DO UPDATE SET station_id=EXCLUDED.station_id`,[body.menuItemId,body.stationId]);
        } else await sql(`DELETE FROM menu_item_kitchen_stations WHERE menu_item_id=$1::uuid`,[body.menuItemId]);
        return c.json({ok:true});
      }
      if (actionRef === "kitchen.updateItem") {
        if (!body.itemId || !["pending","in_progress","ready"].includes(body.status??"")) return c.json({error:"Article ou statut invalide."},400);
        const valid = await sql(`SELECT oi.id FROM order_items oi JOIN orders o ON o.id=oi.order_id WHERE oi.id=$1::uuid AND o.restaurant_id=$2::uuid AND o.status NOT IN ('served','delivered','cancelled')`,[body.itemId,body.restaurantId]);
        if (!valid.length) return c.json({error:"Article de commande introuvable ou déjà clôturé."},404);
        if (body.stationId) {
          const station = await sql(`SELECT id FROM kitchen_stations WHERE id=$1::uuid AND restaurant_id=$2::uuid`,[body.stationId,body.restaurantId]);
          if (!station.length) return c.json({error:"Poste invalide."},400);
        }
        await sql(`INSERT INTO order_item_kitchen_status(order_item_id,station_id,status,started_at,ready_at)
          VALUES($1::uuid,$2::uuid,$3,NOW(),CASE WHEN $3='ready' THEN NOW() ELSE NULL END)
          ON CONFLICT(order_item_id) DO UPDATE SET station_id=COALESCE($2::uuid,order_item_kitchen_status.station_id),status=$3,
          started_at=CASE WHEN $3='in_progress' THEN COALESCE(order_item_kitchen_status.started_at,NOW()) ELSE order_item_kitchen_status.started_at END,
          ready_at=CASE WHEN $3='ready' THEN NOW() ELSE NULL END`,[body.itemId,body.stationId??null,body.status]);
        await sql(`UPDATE orders o SET status=CASE
          WHEN EXISTS(SELECT 1 FROM order_items oi WHERE oi.order_id=o.id)
            AND NOT EXISTS(SELECT 1 FROM order_items oi LEFT JOIN order_item_kitchen_status ks ON ks.order_item_id=oi.id WHERE oi.order_id=o.id AND COALESCE(ks.status,'pending')<>'ready') THEN 'ready'
          WHEN EXISTS(SELECT 1 FROM order_items oi JOIN order_item_kitchen_status ks ON ks.order_item_id=oi.id WHERE oi.order_id=o.id AND ks.status<>'pending') THEN 'in_kitchen'
          ELSE o.status END,updated_at=NOW()
          WHERE o.restaurant_id=$1::uuid AND o.id=(SELECT oi.order_id FROM order_items oi WHERE oi.id=$2::uuid) AND o.status NOT IN ('served','delivered','cancelled')`,[body.restaurantId,body.itemId]);
        return c.json({ok:true});
      }
      return c.json({error:"Action KDS inconnue."},404);
    }
    if (actionRef === "orders.create" || actionRef === "orders.createByQr") {
      const body = await c.req.json<{ restaurantId?: string; orderType?: string; tableId?: string; tableToken?: string; requestId?: string; items?: { menuItemId: string; quantity: number; unitPriceFcfa?: number }[]; customerName?: string; customerPhone?: string; deliveryAddress?: string; deliveryNote?: string; paymentMethod?: string }>();
      let restaurantId = body.restaurantId;
      let tableId = body.tableId;
      if (actionRef === "orders.createByQr" || body.tableToken) {
        const tokenToResolve = body.tableToken || body.tableId;
        if (!tokenToResolve) return c.json({ error: "Token de table manquant" }, 400);
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tokenToResolve)) return c.json({ error: "Token de table invalide" }, 400);
        const tableRes = await sql<{ id: string; restaurant_id: string }[]>(`SELECT id, restaurant_id FROM restaurant_tables WHERE qr_code_token = $1::uuid AND deleted_at IS NULL`, [tokenToResolve]);
        if (tableRes.length === 0) return c.json({ error: "Table ou QR code introuvable" }, 404);
        tableId = tableRes[0].id; restaurantId = tableRes[0].restaurant_id;
      }
      if (!restaurantId) return c.json({ error: "Restaurant requis" }, 400);
      const requestedOrderType = body.orderType || (tableId ? "dine_in" : "delivery");
      const requestedPaymentMethod = body.paymentMethod?.trim() || "cash";
      if (!["dine_in", "delivery", "takeout"].includes(requestedOrderType)) {
        return c.json({ error: "Mode de commande invalide." }, 400);
      }
      if (!["cash", "mobile_money"].includes(requestedPaymentMethod)) {
        return c.json({ error: "Mode de paiement invalide." }, 400);
      }
      if (requestedOrderType === "delivery" && !body.deliveryAddress?.trim()) {
        return c.json({ error: "L’adresse de livraison est requise." }, 400);
      }
      if (actionRef === "orders.create") {
        const isRestaurantWorker = payload ? (await sql<{ allowed: boolean }[]>(
          `SELECT EXISTS(
             SELECT 1 FROM restaurants r
             LEFT JOIN restaurant_staff rs ON rs.restaurant_id=r.id AND rs.user_id=$2::uuid AND rs.deleted_at IS NULL
             WHERE r.id=$1::uuid AND (r.owner_id=$2::uuid OR rs.id IS NOT NULL)
           ) AS allowed`, [restaurantId, payload.sub],
        ))[0]?.allowed : false;
        if (!isRestaurantWorker) {
          const publicRestaurant = await sql<{ accepting_orders: boolean; delivery_enabled: boolean; pickup_enabled: boolean; cash_active: boolean; momo_active: boolean; om_active: boolean }[]>(
            `SELECT accepting_orders, delivery_enabled, pickup_enabled, cash_active, momo_active, om_active
             FROM restaurants WHERE id=$1::uuid AND is_active=true AND deleted_at IS NULL`, [restaurantId],
          );
          const restaurantConfig = publicRestaurant[0];
          if (!restaurantConfig || !restaurantConfig.accepting_orders) return c.json({ error: "Ce restaurant ne prend pas de commandes pour le moment." }, 409);
          if (requestedOrderType === "delivery" && !restaurantConfig.delivery_enabled) return c.json({ error: "Ce restaurant ne propose pas la livraison actuellement." }, 409);
          if (requestedOrderType === "takeout" && !restaurantConfig.pickup_enabled) return c.json({ error: "Ce restaurant ne propose pas le retrait actuellement." }, 409);
          if (requestedPaymentMethod === "cash" && !restaurantConfig.cash_active) return c.json({ error: "Le restaurant n’accepte pas les paiements en espèces." }, 409);
          if (requestedPaymentMethod === "mobile_money" && !restaurantConfig.momo_active && !restaurantConfig.om_active) return c.json({ error: "Le paiement Mobile Money n’est pas configuré par ce restaurant." }, 409);
        }
      }
      const items = body.items || [];
      if (items.length === 0) return c.json({ error: "La commande doit contenir au moins un article." }, 400);
      const requestId = body.requestId ?? crypto.randomUUID();
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) return c.json({error:"Identifiant de commande invalide."},400);
      // Si le client est connecté à son espace marketplace, la commande lui est rattachée.
      let customerId: string | null = null;
      const customerToken = await customerSessionFromCookie(getCookie(c, CUSTOMER_COOKIE));
      if (actionRef === "orders.create" && customerToken) {
        const activeCustomer = await sql<{ id: string }[]>(
          `SELECT id FROM users WHERE id = $1::uuid AND is_active = true AND deleted_at IS NULL LIMIT 1`,
          [customerToken.sub],
        );
        customerId = activeCustomer[0]?.id ?? null;
      }
      const deliveryCode = requestedOrderType === "delivery"
        ? String(crypto.getRandomValues(new Uint32Array(1))[0] % 10000).padStart(4, "0")
        : null;
      // Tarif de livraison selon la distance routière restaurant → client.
      let deliveryDistanceKm: number | null = null;
      let deliveryFeeBaseFcfa = 0;
      let deliverySurchargeFcfa = 0;
      if (requestedOrderType === "delivery") {
        const tariffRows = await sql<{
          delivery_fee_fcfa: number; delivery_base_km: string | number; delivery_per_km_fcfa: number;
          delivery_night_surcharge_fcfa: number; delivery_round_step_fcfa: number;
          latitude: number | null; longitude: number | null;
        }[]>(
          `SELECT delivery_fee_fcfa, delivery_base_km, delivery_per_km_fcfa, delivery_night_surcharge_fcfa,
                  delivery_round_step_fcfa, latitude, longitude
           FROM restaurants WHERE id = $1::uuid LIMIT 1`,
          [restaurantId],
        );
        const tariffRow = tariffRows[0];
        if (tariffRow) {
          const tariff: DeliveryTariff = {
            baseFeeFcfa: Number(tariffRow.delivery_fee_fcfa ?? 0),
            baseKm: Number(tariffRow.delivery_base_km ?? 2.5),
            perKmFcfa: Number(tariffRow.delivery_per_km_fcfa ?? 150),
            nightSurchargeFcfa: Number(tariffRow.delivery_night_surcharge_fcfa ?? 0),
            roundStepFcfa: Number(tariffRow.delivery_round_step_fcfa ?? 25),
          };
          if (tariffRow.latitude != null && tariffRow.longitude != null && body.deliveryAddress?.trim()) {
            deliveryDistanceKm = await resolveDeliveryDistanceKm(
              { lat: Number(tariffRow.latitude), lng: Number(tariffRow.longitude) },
              body.deliveryAddress.trim(),
            ).catch(() => null);
          }
          const charge = computeDeliveryCharge({ tariff, distanceKm: deliveryDistanceKm });
          deliveryFeeBaseFcfa = charge.feeBaseFcfa;
          deliverySurchargeFcfa = charge.surchargeFcfa;
        }
      }
      const orderRes = await sql(`WITH requested_items AS MATERIALIZED (
          SELECT x.menu_item_id,x.quantity FROM jsonb_to_recordset($7::jsonb) AS x(menu_item_id uuid,quantity integer)
        ), valid_items AS MATERIALIZED (
          SELECT r.menu_item_id,r.quantity,m.price_fcfa FROM requested_items r
          JOIN menu_items m ON m.id=r.menu_item_id AND m.restaurant_id=$1::uuid AND m.deleted_at IS NULL
          WHERE r.quantity>0 AND m.is_available=true
        ), total AS (
          SELECT COALESCE(SUM(v.price_fcfa*v.quantity),0)::bigint AS subtotal,
                 CASE WHEN $2='delivery' THEN $14::bigint ELSE 0 END::bigint AS delivery_fee,
                 CASE WHEN $2='delivery' THEN $15::bigint ELSE 0 END::bigint AS surcharge,
                 (COALESCE(SUM(v.price_fcfa*v.quantity),0)+CASE WHEN $2='delivery' THEN $14::bigint + $15::bigint ELSE 0 END)::bigint AS amount
          FROM valid_items v CROSS JOIN restaurants r WHERE r.id=$1::uuid GROUP BY r.id
        ), written AS (
          INSERT INTO orders (restaurant_id,order_type,table_id,customer_name,customer_phone,delivery_note,delivery_address,subtotal_fcfa,total_fcfa,payment_method,status,client_request_id,customer_id,delivery_code,delivery_fee_fcfa,delivery_surcharge_fcfa,delivery_distance_km)
          SELECT $1::uuid,$2::order_type,$3::uuid,$4,$9,$10,$11,t.subtotal,t.amount,$5::payment_method,'pending',$6::uuid,$12::uuid,$13,t.delivery_fee,t.surcharge,$16::numeric
          FROM total t
          WHERE ((SELECT COUNT(*) FROM requested_items)=(SELECT COUNT(*) FROM valid_items)
             AND (SELECT COUNT(*) FROM requested_items)>0)
             OR EXISTS(SELECT 1 FROM orders WHERE restaurant_id=$1::uuid AND client_request_id=$6::uuid)
          ON CONFLICT (restaurant_id,client_request_id) WHERE client_request_id IS NOT NULL DO UPDATE SET client_request_id=EXCLUDED.client_request_id
          RETURNING id,order_type,status,subtotal_fcfa,total_fcfa,delivery_fee_fcfa,delivery_surcharge_fcfa,delivery_distance_km,payment_method,payment_status,customer_name,created_at,restaurant_id,table_id,(xmax=0) AS is_new
        ), inserted_items AS (
          INSERT INTO order_items(order_id,menu_item_id,quantity,unit_price_fcfa,subtotal_fcfa)
          SELECT w.id,v.menu_item_id,v.quantity,v.price_fcfa,v.price_fcfa*v.quantity
          FROM written w CROSS JOIN valid_items v WHERE w.is_new RETURNING id
        ), occupied_table AS (
          UPDATE restaurant_tables t SET status='occupied'
          WHERE t.id=$3::uuid AND (SELECT is_new FROM written LIMIT 1) AND ($8::boolean)
          RETURNING t.id
        )
        SELECT id,order_type,status,subtotal_fcfa,total_fcfa,delivery_fee_fcfa,delivery_surcharge_fcfa,delivery_distance_km,payment_method,payment_status,customer_name,created_at,
               'CMD-' || UPPER(SUBSTRING(id::text,1,4)) AS order_number,
               ((SELECT COUNT(*) FROM requested_items)=(SELECT COUNT(*) FROM valid_items)
                 OR EXISTS(SELECT 1 FROM orders WHERE restaurant_id=$1::uuid AND client_request_id=$6::uuid)) AS items_valid
        FROM written`,
        [restaurantId,requestedOrderType,tableId||null,body.customerName?.trim()||"Client",requestedPaymentMethod,requestId,JSON.stringify(items.map(({menuItemId,quantity})=>({menu_item_id:menuItemId,quantity}))),actionRef==="orders.createByQr"||Boolean(body.tableToken),body.customerPhone?.trim()||null,body.deliveryNote?.trim()||null,body.deliveryAddress?.trim()||null,customerId,deliveryCode,deliveryFeeBaseFcfa,deliverySurchargeFcfa,deliveryDistanceKm]);
      const order = orderRes[0];
      if (!order) return c.json({error:"Un ou plusieurs plats ne sont plus disponibles dans ce restaurant."},400);
      if (!order.items_valid) return c.json({error:"Les plats de cette commande ne sont pas tous valides."},400);
      return c.json(order);
    }
    if (actionRef === "orders.setStatus") {
      if (!payload) return c.json({error:"Non autorisé."},401);
      const body = await c.req.json<{ orderId?: string; status?: string; deliveryCode?: string; proofPhoto?: string }>();
      if (!body.orderId || !body.status) return c.json({ error: "Paramètres manquants" }, 400);
      {
        const guard = await sql<{ order_type: string; status: string; delivery_driver_id: string | null; restaurant_id: string; owner_id: string; staff_role: string | null; delivery_code: string | null }[]>(
          `SELECT o.order_type, o.status::text AS status, o.delivery_driver_id, o.restaurant_id::text AS restaurant_id, r.owner_id, rs.role::text AS staff_role, o.delivery_code
           FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
           LEFT JOIN restaurant_staff rs ON rs.restaurant_id = r.id AND rs.user_id = $2::uuid AND rs.deleted_at IS NULL
           WHERE o.id = $1::uuid LIMIT 1`,
          [body.orderId, payload.sub],
        );
        const current = guard[0];
        const isRestrictedStatus = body.status === "out_for_delivery" || body.status === "delivered";
        const isDeliveryStaff = current?.staff_role === "delivery" && current.owner_id !== payload.sub;
        if (current && current.order_type === "delivery" && (isRestrictedStatus || isDeliveryStaff)) {
          const isManager = current.owner_id === payload.sub || current.staff_role === "manager";
          if (!isManager) {
            if (current.staff_role !== "delivery") return c.json({ error: "Seul le livreur assigné peut faire avancer cette livraison." }, 403);
            // Un livreur ne peut que récupérer ou livrer une course.
            if (!isRestrictedStatus) return c.json({ error: "Un livreur peut seulement récupérer ou livrer une course." }, 403);
            // Un livreur non validé (CNI + permis validés par le super-admin) ne peut ni récupérer ni livrer.
            const verification = await getDriverVerification(payload.sub);
            const blocked = driverAuthorizationError(verification);
            if (blocked) return c.json({ error: blocked, code: verification.documentsComplete ? "DRIVER_PENDING_APPROVAL" : "DRIVER_DOCUMENTS_MISSING" }, 403);
            if (current.delivery_driver_id !== payload.sub) return c.json({ error: "Prenez d’abord cette livraison avant de la récupérer au restaurant." }, 403);
          }
          if (!isManager && body.status === "out_for_delivery") {
            const pickup = await sql<{ pickup_started_at: string | null }[]>(`SELECT pickup_started_at FROM orders WHERE id=$1::uuid LIMIT 1`, [body.orderId]);
            if (!pickup[0]?.pickup_started_at) return c.json({ error: "Démarrez d’abord le trajet vers le restaurant." }, 409);
            const availability = await sql<{ is_online: boolean }[]>(`SELECT is_online FROM driver_availability WHERE restaurant_id=$1::uuid AND user_id=$2::uuid LIMIT 1`, [current.restaurant_id, payload.sub]);
            if (!availability[0]?.is_online) return c.json({ error: "Mettez-vous en ligne avant de démarrer une course." }, 403);
            const location = await sql<{ user_id: string }[]>(`SELECT user_id FROM driver_locations WHERE user_id=$1::uuid AND restaurant_id=$2::uuid AND updated_at>NOW()-INTERVAL '2 minutes' LIMIT 1`, [payload.sub, current.restaurant_id]);
            if (!location.length) return c.json({ error: "Votre position GPS est indisponible. Rétablissez le partage avant de récupérer la commande." }, 409);
          }
          if (!isManager && body.status === "delivered" && current.status !== "out_for_delivery") return c.json({ error: "La commande doit être en livraison avant d’être marquée comme livrée." }, 409);
          // Code de remise : le livreur doit saisir le code à 4 chiffres du client.
          if (!isManager && body.status === "delivered" && current.delivery_code) {
            const givenCode = String(body.deliveryCode ?? "").replace(/\D/g, "");
            if (givenCode !== current.delivery_code) {
              return c.json({ error: "Code de remise incorrect. Demande le code à 4 chiffres au client." }, 409);
            }
          }
        }
      }
      const result = await sql(`WITH candidate AS MATERIALIZED (
        SELECT id,status FROM orders WHERE id=$2::uuid AND status<>$1::order_status
      ), changed AS (
        UPDATE orders o SET status=$1::order_status,
          dispatched_at=CASE WHEN $1::order_status='out_for_delivery' THEN COALESCE(o.dispatched_at,NOW()) ELSE o.dispatched_at END,
          updated_at=NOW()
        FROM candidate p WHERE o.id=p.id
        RETURNING o.id,o.status,o.restaurant_id,o.waiter_id,o.customer_name,p.status AS previous_status,o.order_type,o.delivery_driver_id,o.delivery_fee_fcfa,o.delivery_surcharge_fcfa
      ), service_day AS MATERIALIZED (
        SELECT id,restaurant_id FROM inventory_service_days
        WHERE restaurant_id=(SELECT restaurant_id FROM changed LIMIT 1) AND status='open' LIMIT 1
      ), usage AS (
        SELECT r.inventory_item_id, SUM(r.quantity * oi.quantity)::numeric AS amount
        FROM changed c JOIN order_items oi ON oi.order_id=c.id
        JOIN menu_recipes r ON r.menu_item_id=oi.menu_item_id
        WHERE c.status IN ('served','delivered') AND c.previous_status NOT IN ('served','delivered')
          AND NOT EXISTS(SELECT 1 FROM inventory_service_days summary_day WHERE summary_day.restaurant_id=c.restaurant_id AND summary_day.status='open' AND summary_day.mode='summary')
          AND NOT EXISTS(SELECT 1 FROM inventory_movements prior WHERE prior.source_order_id=c.id AND prior.item_id=r.inventory_item_id AND prior.movement_type='recipe_consumption')
        GROUP BY r.inventory_item_id
      ), stock_update AS (
        UPDATE inventory_items i SET quantity=i.quantity-u.amount,updated_at=NOW() FROM usage u
        WHERE i.id=u.inventory_item_id RETURNING i.id,i.quantity::numeric AS balance_after
      ), stock_log AS (
        INSERT INTO inventory_movements(item_id,user_id,quantity_delta,reason,movement_type,service_day_id,balance_after,source_order_id)
        SELECT u.inventory_item_id,$3::uuid,-u.amount,'Vente · commande '||LEFT(c.id::text,8),
          'recipe_consumption',d.id,s.balance_after,c.id
        FROM usage u JOIN stock_update s ON s.id=u.inventory_item_id CROSS JOIN changed c
        LEFT JOIN service_day d ON d.restaurant_id=c.restaurant_id
        ON CONFLICT DO NOTHING RETURNING id
      ) SELECT * FROM changed`, [body.status, body.orderId, payload.sub]);
      const order = result[0];
      if (!order) {
        const existing = await sql<{id:string;status:string}[]>(`SELECT id,status FROM orders WHERE id=$1::uuid`,[body.orderId]);
        return existing[0] ? c.json(existing[0]) : c.json({ error: "Commande introuvable" }, 404);
      }
      // Track delivery timestamps
      if (order.status === "out_for_delivery") {
        void estimateDeliveryRoute(order.id).catch((error) => console.warn("Route estimate failed", error));
      }
      // Preuve de livraison : photo optionnelle envoyée par le livreur (JPEG/PNG/WebP, taille limitée).
      let proofPhoto: string | null = null;
      if (
        body.status === "delivered" &&
        typeof body.proofPhoto === "string" &&
        body.proofPhoto.length <= 400_000 &&
        /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(body.proofPhoto)
      ) {
        proofPhoto = body.proofPhoto;
      }
      if (order.status === "delivered") {
        await sql(
          `UPDATE orders SET delivered_at = COALESCE(delivered_at, NOW()),
             delivery_proof_photo = COALESCE($2, delivery_proof_photo),
             delivery_proof_at = CASE WHEN $2::text IS NOT NULL THEN COALESCE(delivery_proof_at, NOW()) ELSE delivery_proof_at END
           WHERE id = $1::uuid`,
          [body.orderId, proofPhoto],
        ).catch(() => {});
        // Paie du livreur : part des frais de livraison + provision carnet panne (figées sur la commande).
        if (order.order_type === "delivery" && order.delivery_driver_id) {
          try {
            const already = await sql<{ driver_earning_fcfa: number | null }[]>(
              `SELECT driver_earning_fcfa FROM orders WHERE id = $1::uuid`, [body.orderId],
            );
            if (already[0]?.driver_earning_fcfa == null) {
              const feeTotal = Number(order.delivery_fee_fcfa ?? 0) + Number(order.delivery_surcharge_fcfa ?? 0);
              const settings = await sql<{ pay_percent: number | null; provision_per_course_fcfa: number }[]>(
                `SELECT pay_percent, provision_per_course_fcfa FROM driver_pay_settings
                 WHERE restaurant_id = $1::uuid AND user_id = $2::uuid LIMIT 1`,
                [order.restaurant_id, order.delivery_driver_id],
              );
              const percent = settings[0]?.pay_percent == null
                ? 100
                : Math.max(0, Math.min(100, Number(settings[0].pay_percent)));
              const provisionPerCourse = Math.max(0, Number(settings[0]?.provision_per_course_fcfa ?? 50));
              const earning = Math.ceil((feeTotal * percent) / 100);
              const provision = Math.min(provisionPerCourse, earning);
              await sql(
                `UPDATE orders SET driver_earning_fcfa = $2, driver_pay_percent = $3, driver_provision_fcfa = $4
                 WHERE id = $1::uuid AND driver_earning_fcfa IS NULL`,
                [body.orderId, earning, percent, provision],
              );
            }
          } catch (error) { console.warn("driver earning snapshot:", error); }
        }
      }
      scheduleOrderStatusPush(order.id, order.status, order.restaurant_id, order.waiter_id ?? null, order.customer_name ?? null);
      return c.json({ id: order.id, status: order.status });
    }
    if (actionRef === "orders.markPaid") {
      const body = await c.req.json<{ orderId?: string }>();
      if (!body.orderId) return c.json({ error: "ID requis" }, 400);
      const orderInfo = await sql<{ table_id: string | null }[]>(`SELECT table_id FROM orders WHERE id = $1::uuid`, [body.orderId]);
      const tableId = orderInfo[0]?.table_id;
      const result = await sql(`UPDATE orders SET payment_status = 'paid', updated_at = NOW() WHERE id = $1::uuid RETURNING id, payment_status`, [body.orderId]);
      if (tableId) await sql(`UPDATE restaurant_tables SET status = 'free' WHERE id = $1::uuid`, [tableId]);
      return c.json(result[0]);
    }
    if (actionRef === "orders.get") {
      const body = await c.req.json<{ orderId?: string }>();
      if (!body.orderId) return c.json({ error: "ID requis" }, 400);
      const result = await sql(`SELECT o.id, o.order_type, o.status, o.subtotal_fcfa, o.total_fcfa, o.payment_method, o.payment_status, o.customer_name, o.created_at, o.waiter_id, o.waiter_name, o.waiter_avatar, 'CMD-' || UPPER(SUBSTRING(o.id::text, 1, 4)) AS order_number FROM orders o WHERE o.id = $1::uuid`, [body.orderId]);
      if (result.length === 0) return c.json({ error: "Commande introuvable" }, 404);
      return c.json(result[0]);
    }
    if (actionRef === "orders.claimOrder") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ orderId?: string }>();
      if (!body.orderId) return c.json({ error: "orderId requis" }, 400);
      const userRes = await sql<{ full_name: string; avatar_url: string | null }[]>(`SELECT full_name, avatar_url FROM users WHERE id = $1::uuid`, [payload.sub]);
      const user = userRes[0];
      if (!user) return c.json({ error: "Utilisateur introuvable" }, 404);
      const result = await sql(`UPDATE orders SET waiter_id = $1::uuid, waiter_name = $2, waiter_avatar = $3, updated_at = NOW() WHERE id = $4::uuid AND waiter_id IS NULL RETURNING id, waiter_id, waiter_name, waiter_avatar`, [payload.sub, user.full_name, user.avatar_url || null, body.orderId]);
      if (result.length === 0) {
        const current = await sql<{ waiter_name: string }[]>(`SELECT waiter_name FROM orders WHERE id = $1::uuid`, [body.orderId]);
        return c.json({ error: `Déjà prise en charge par ${current[0]?.waiter_name || "un serveur"}` }, 409);
      }
      return c.json(result[0]);
    }
    if (actionRef === "orders.unclaimOrder") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ orderId?: string }>();
      if (!body.orderId) return c.json({ error: "orderId requis" }, 400);
      await sql(`UPDATE orders SET waiter_id = NULL, waiter_name = NULL, waiter_avatar = NULL, updated_at = NOW() WHERE id = $1::uuid AND waiter_id = $2::uuid`, [body.orderId, payload.sub]);
      return c.json({ ok: true });
    }

    /* ── audit ── */
    if (actionRef === "audit.listByRestaurant") {
      const body = await c.req.json<{ restaurantId?: string }>();
      if (!body.restaurantId) return c.json([]);
      return c.json(await sql(`SELECT id, action, metadata, created_at FROM audit_logs WHERE restaurant_id = $1::uuid ORDER BY created_at DESC LIMIT 50`, [body.restaurantId]));
    }

    /* ── push ── */
    if (actionRef === "push.subscribe") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ endpoint?: string; p256dh?: string; auth?: string; restaurantId?: string }>();
      if (!body.endpoint || !body.p256dh || !body.auth) return c.json({ error: "Subscription incomplète" }, 400);
      if (body.restaurantId) {
        const access = await sql<{ id: string }[]>(`SELECT r.id FROM restaurants r
          LEFT JOIN restaurant_staff rs ON rs.restaurant_id=r.id AND rs.user_id=$2::uuid AND rs.deleted_at IS NULL
          WHERE r.id=$1::uuid AND r.deleted_at IS NULL AND (r.owner_id=$2::uuid OR rs.id IS NOT NULL) LIMIT 1`, [body.restaurantId, payload.sub]);
        if (!access.length) return c.json({ error: "Vous ne pouvez pas vous abonner aux notifications de ce restaurant." }, 403);
      }
      await sql(`INSERT INTO push_subscriptions (user_id, restaurant_id, endpoint, p256dh, auth) VALUES ($1::uuid, $2, $3, $4, $5) ON CONFLICT (endpoint) DO UPDATE SET user_id = $1::uuid, restaurant_id = $2, p256dh = $4, auth = $5`, [payload.sub, body.restaurantId || null, body.endpoint, body.p256dh, body.auth]);
      return c.json({ ok: true });
    }
    if (actionRef === "push.unsubscribe") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ endpoint?: string }>();
      if (body.endpoint) await sql(`DELETE FROM push_subscriptions WHERE endpoint = $1 AND user_id=$2::uuid`, [body.endpoint, payload.sub]);
      return c.json({ ok: true });
    }

    /* ── staff ── */
    if (actionRef === "staff.createAndAssign") {
      const body = await c.req.json<{ restaurantId?: string; fullName?: string; email?: string; password?: string; phone?: string | null; role?: string; avatarUrl?: string | null; confirmAffiliation?: boolean }>();
      if (!body.restaurantId || !body.fullName?.trim() || !body.email?.trim()) return c.json({ error: "Nom, email et restaurant requis" }, 400);
      const cleanEmail = body.email.trim().toLowerCase();
      const cleanName = body.fullName.trim();
      const cleanRole = body.role || "waiter";
      const cleanAvatar = body.avatarUrl?.trim() || null;
      const cleanPhone = body.phone?.trim() || null;
      const rawPassword = body.password?.trim() || "";
      const restaurantRows = await sql<{ owner_id: string; name: string; phone: string | null }[]>(
        `SELECT owner_id, name, phone FROM restaurants WHERE id = $1::uuid AND deleted_at IS NULL LIMIT 1`,
        [body.restaurantId],
      );
      if (!restaurantRows.length) return c.json({ error: "Restaurant introuvable." }, 404);
      const restaurant = restaurantRows[0];
      const ownerPlan = await getOwnerPlan(restaurant.owner_id);
      if (!ownerPlan || !isPlanActive(ownerPlan)) {
        return c.json({ error: "L’abonnement du restaurant est expiré. Le compte est en lecture seule." }, 403);
      }
      let userId: string;
      let accountCreated = false;
      let temporaryPassword: string | null = null;
      const existingUser = (await sql<{ id: string; phone: string | null }[]>(`SELECT id, phone FROM users WHERE email = $1 LIMIT 1`, [cleanEmail]))[0];
      const existingStaff = existingUser
        ? await sql<{ id: string; role: string; deleted_at: string | null }[]>(
            `SELECT id, role, deleted_at FROM restaurant_staff
             WHERE restaurant_id = $1::uuid AND user_id = $2::uuid LIMIT 1`,
            [body.restaurantId, existingUser.id],
          )
        : [];
      // Un email déjà utilisé n’est accepté que pour un livreur existant :
      // il garde son compte, on ajoute seulement l’affiliation au restaurant.
      if (existingUser) {
        if (cleanRole !== "delivery") {
          return c.json(
            { error: "Cet email est déjà utilisé par un compte ChopMboa. Choisissez une autre adresse email pour ce membre." },
            409,
          );
        }
        const deliveryRows = await sql<{ id: string }[]>(
          `SELECT id FROM restaurant_staff WHERE user_id = $1::uuid AND role = 'delivery'::staff_role AND deleted_at IS NULL LIMIT 1`,
          [existingUser.id],
        );
        const driverProfiles = await sql<{ user_id: string }[]>(
          `SELECT user_id FROM driver_profiles WHERE user_id = $1::uuid LIMIT 1`,
          [existingUser.id],
        );
        const activeRowHere = existingStaff[0]?.deleted_at == null ? existingStaff[0] : null;
        if ((!deliveryRows.length && !driverProfiles.length) || (activeRowHere && activeRowHere.role !== "delivery")) {
          return c.json(
            { error: "Cet email est déjà utilisé par un compte ChopMboa. Choisissez une autre adresse email pour ce membre." },
            409,
          );
        }
        if (activeRowHere?.role === "delivery") {
          return c.json({
            id: activeRowHere.id, role: "delivery", accountCreated: false, alreadyAffiliated: true,
            emailSent: false, whatsappUrl: null, recipientPhone: null,
            restaurantPhone: restaurant.phone || null, restaurantName: restaurant.name,
          });
        }
        if (!body.confirmAffiliation) {
          const existingNameRows = await sql<{ full_name: string }[]>(`SELECT full_name FROM users WHERE id = $1::uuid LIMIT 1`, [existingUser.id]);
          return c.json({
            needsAffiliationConfirm: true,
            existingName: existingNameRows[0]?.full_name || cleanName,
            existingEmail: cleanEmail,
            restaurantName: restaurant.name,
          });
        }
      }
      if (cleanPhone) {
        const phoneOwner = await sql<{ id: string }[]>(
          `SELECT id FROM users WHERE phone = $1 AND ($2::uuid IS NULL OR id <> $2::uuid) LIMIT 1`,
          [cleanPhone, existingUser?.id ?? null],
        );
        if (phoneOwner.length) {
          return c.json(
            { error: "Ce numéro de téléphone est déjà utilisé par un autre compte ChopMboa. Utilisez un autre numéro." },
            409,
          );
        }
      }
      const countsTowardQuota = ownerPlan.code !== "discovery" || cleanRole !== "delivery";
      const isAlreadyCounted = Boolean(
        existingStaff[0]
        && existingStaff[0].deleted_at == null
        && (ownerPlan.code !== "discovery" || existingStaff[0].role !== "delivery"),
      );
      if (countsTowardQuota && !isAlreadyCounted) {
        const usage = await sql<{ count: number }[]>(
          `SELECT COUNT(DISTINCT user_id)::int AS count FROM restaurant_staff
           WHERE restaurant_id = $1::uuid AND deleted_at IS NULL
             AND user_id <> (SELECT owner_id FROM restaurants WHERE id = $1::uuid)
             AND ($2::boolean OR role <> 'delivery'::staff_role)`,
          [body.restaurantId, ownerPlan.code !== "discovery"],
        );
        const maxUsers = ownerPlan.max_users_per_restaurant ?? -1;
        if (maxUsers >= 0 && usage[0].count >= maxUsers) {
          return c.json(
            { error: `La limite de votre abonnement est de ${maxUsers} utilisateur(s) par restaurant, propriétaire exclu.` },
            403,
          );
        }
      }
      if (existingUser) {
        userId = existingUser.id;
        await sql(`UPDATE users SET avatar_url = COALESCE($1, avatar_url), phone = COALESCE($2, phone) WHERE id = $3::uuid`, [cleanAvatar, cleanPhone, userId]);
      } else {
        const useDefaultPassword = rawPassword.length < 8;
        if (useDefaultPassword) temporaryPassword = "ChopMboa2026!";
        const passwordHash = await hashPassword(useDefaultPassword ? "ChopMboa2026!" : rawPassword);
        const newUser = await sql<{ id: string }[]>(`INSERT INTO users (full_name, email, password_hash, global_role, avatar_url, phone) VALUES ($1, $2, $3, 'customer'::global_role, $4, $5) RETURNING id`, [cleanName, cleanEmail, passwordHash, cleanAvatar, cleanPhone]);
        userId = newUser[0].id;
        accountCreated = true;
      }
      let staffId: string;
      if (existingStaff.length > 0) {
        const updated = await sql<{ id: string; role: string }[]>(`UPDATE restaurant_staff SET role = $1::staff_role, deleted_at = NULL WHERE id = $2::uuid RETURNING id, role`, [cleanRole, existingStaff[0].id]);
        staffId = updated[0].id;
      } else {
        const inserted = await sql<{ id: string; role: string }[]>(`INSERT INTO restaurant_staff (restaurant_id, user_id, role) VALUES ($1::uuid, $2::uuid, $3::staff_role) RETURNING id, role`, [body.restaurantId, userId, cleanRole]);
        staffId = inserted[0].id;
      }
      const authPayload = await getAuth();
      if (authPayload) await sql(`INSERT INTO audit_logs (restaurant_id, user_id, action, target_entity, metadata) VALUES ($1::uuid, $2::uuid, 'ADD_STAFF', 'restaurant_staff', $3)`, [body.restaurantId, authPayload.sub, JSON.stringify({ fullName: cleanName, email: cleanEmail, phone: cleanPhone, role: cleanRole, accountCreated, affiliatedExistingDelivery: Boolean(existingUser) })]);

      // Message au membre : email automatique ChopMboa + lien WhatsApp pré-rempli.
      const isExistingDelivery = Boolean(existingUser);
      const roleLabel = staffRoleLabelsServer[cleanRole] ?? cleanRole;
      const recipientPhone = cleanPhone || existingUser?.phone || null;
      const publicOrigin = resolvePublicOrigin(c.req.url);
      const loginUrl = "error" in publicOrigin ? null : `${publicOrigin.origin}/auth?mode=signin`;
      let emailSent = false;
      if (runtime?.sendEmail || hasBuiltInEmailTransport()) {
        try {
          const mail = buildStaffInviteMessage({
            fullName: cleanName,
            email: cleanEmail,
            restaurantName: restaurant.name,
            restaurantPhone: restaurant.phone || null,
            role: cleanRole,
            isExistingDelivery,
            temporaryPassword,
            loginUrl,
          });
          await deliverEmail({ to: cleanEmail, ...mail });
          emailSent = true;
        } catch (error) {
          console.error("Staff invite email delivery failed:", error);
        }
      }
      let whatsappUrl: string | null = null;
      let waPhone: string | null = null;
      if (recipientPhone) {
        const digits = toWhatsAppPhone(recipientPhone);
        if (digits.length >= 8) {
          waPhone = digits;
          const waLines = [
            `Bonjour ${cleanName} 👋`,
            isExistingDelivery
              ? `Vous êtes maintenant livreur affilié au restaurant ${restaurant.name} sur ChopMboa. Votre compte reste le même : connectez-vous avec votre email ${cleanEmail} et votre mot de passe habituel.`
              : temporaryPassword
                ? `Vous avez été ajouté(e) à l’équipe de ${restaurant.name} sur ChopMboa comme ${roleLabel.toLowerCase()}. Votre compte : ${cleanEmail} · mot de passe temporaire : ${temporaryPassword}`
                : `Vous avez été ajouté(e) à l’équipe de ${restaurant.name} sur ChopMboa comme ${roleLabel.toLowerCase()}. Votre compte : ${cleanEmail} · mot de passe fourni par le restaurant.`,
            loginUrl ? `Se connecter : ${loginUrl}` : "",
            restaurant.phone ? `📞 Restaurant ${restaurant.name} : ${restaurant.phone}` : `Restaurant : ${restaurant.name}`,
          ].filter(Boolean);
          whatsappUrl = `https://wa.me/${waPhone}?text=${encodeURIComponent(waLines.join("\n"))}`;
        }
      }
      return c.json({
        id: staffId, role: cleanRole, accountCreated, emailSent, whatsappUrl,
        recipientPhone: waPhone, restaurantPhone: restaurant.phone || null, restaurantName: restaurant.name,
      });
    }
    if (actionRef === "staff.changeRole") {
      const body = await c.req.json<{ staffId?: string; role?: string; restaurantId?: string }>();
      if (!body.staffId || !body.role) return c.json({ error: "Paramètres requis" }, 400);
      if (body.staffId.startsWith("owner-")) return c.json({ error: "Impossible de modifier le rôle du propriétaire" }, 400);
      const currentStaff = await sql<{ user_id: string; role: string; restaurant_id: string; owner_id: string }[]>(
        `SELECT rs.user_id, rs.role, rs.restaurant_id, r.owner_id
         FROM restaurant_staff rs JOIN restaurants r ON r.id = rs.restaurant_id
         WHERE rs.id = $1::uuid AND rs.deleted_at IS NULL AND r.deleted_at IS NULL
         LIMIT 1`,
        [body.staffId],
      );
      if (!currentStaff[0]) return c.json({ error: "Membre introuvable." }, 404);
      const ownerPlan = await getOwnerPlan(currentStaff[0].owner_id);
      if (!ownerPlan) return c.json({ error: "Abonnement du restaurant introuvable." }, 403);
      const quotaError = await getStaffRoleQuotaError(
        currentStaff[0].restaurant_id,
        currentStaff[0].user_id,
        ownerPlan,
        currentStaff[0].role,
        body.role,
      );
      if (quotaError) return c.json({ error: quotaError }, 403);
      const result = await sql(`UPDATE restaurant_staff SET role = $1::staff_role WHERE id = $2::uuid RETURNING id, role`, [body.role, body.staffId]);
      const authPayload = await getAuth();
      if (authPayload && body.restaurantId) await sql(`INSERT INTO audit_logs (restaurant_id, user_id, action, target_entity, metadata) VALUES ($1::uuid, $2::uuid, 'CHANGE_STAFF_ROLE', 'restaurant_staff', $3)`, [body.restaurantId, authPayload.sub, JSON.stringify({ staffId: body.staffId, newRole: body.role })]);
      return c.json(result[0] || {});
    }
    if (actionRef === "staff.update") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ restaurantId?: string; staffId?: string; fullName?: string; email?: string; phone?: string | null; role?: string; avatarUrl?: string | null; password?: string }>();
      if (!body.restaurantId || !body.staffId || !body.fullName?.trim() || !body.email?.trim()) return c.json({ error: "Restaurant, identifiant, nom et email requis" }, 400);
      const cleanName = body.fullName.trim();
      const cleanEmail = body.email.trim().toLowerCase();
      const cleanPhone = body.phone !== undefined ? (body.phone ? body.phone.trim() : null) : null;
      const cleanAvatar = body.avatarUrl !== undefined ? (body.avatarUrl ? body.avatarUrl.trim() : null) : null;
      const isOwnerMember = body.staffId.startsWith("owner-");
      let targetUserId: string;
      if (isOwnerMember) {
        targetUserId = body.staffId.replace("owner-", "");
        const rest = await sql<{ owner_id: string }[]>(`SELECT owner_id FROM restaurants WHERE id = $1::uuid LIMIT 1`, [body.restaurantId]);
        if (rest.length === 0 || rest[0].owner_id !== targetUserId) return c.json({ error: "Propriétaire invalide" }, 403);
      } else {
        const staffRes = await sql<{ user_id: string; role: string }[]>(`SELECT user_id, role FROM restaurant_staff WHERE id = $1::uuid AND restaurant_id = $2::uuid AND deleted_at IS NULL LIMIT 1`, [body.staffId, body.restaurantId]);
        if (staffRes.length === 0) return c.json({ error: "Membre introuvable" }, 404);
        targetUserId = staffRes[0].user_id;
        if (body.role && ["manager", "waiter", "kitchen", "cashier", "delivery"].includes(body.role)) {
          const owners = await sql<{ owner_id: string }[]>(
            `SELECT owner_id FROM restaurants WHERE id = $1::uuid AND deleted_at IS NULL`,
            [body.restaurantId],
          );
          const ownerPlan = owners[0] ? await getOwnerPlan(owners[0].owner_id) : null;
          if (!ownerPlan) return c.json({ error: "Abonnement du restaurant introuvable." }, 403);
          const quotaError = await getStaffRoleQuotaError(
            body.restaurantId,
            targetUserId,
            ownerPlan,
            staffRes[0].role,
            body.role,
          );
          if (quotaError) return c.json({ error: quotaError }, 403);
        }
      }
      const emailConflict = await sql<{ id: string }[]>(`SELECT id FROM users WHERE email = $1 AND id != $2::uuid LIMIT 1`, [cleanEmail, targetUserId]);
      if (emailConflict.length > 0) return c.json({ error: "Cet email est déjà associé à un autre compte." }, 409);
      await sql(`UPDATE users SET full_name = $1, email = $2, phone = $3, avatar_url = $4 WHERE id = $5::uuid`, [cleanName, cleanEmail, cleanPhone, cleanAvatar, targetUserId]);
      if (body.password && body.password.trim().length >= 6) {
        const passwordHash = await hashPassword(body.password.trim());
        await sql(`UPDATE users SET password_hash = $1 WHERE id = $2::uuid`, [passwordHash, targetUserId]);
      }
      let newRole = isOwnerMember ? "owner" : null;
      if (!isOwnerMember && body.role && ["manager", "waiter", "kitchen", "cashier", "delivery"].includes(body.role)) {
        await sql(`UPDATE restaurant_staff SET role = $1::staff_role WHERE id = $2::uuid`, [body.role, body.staffId]);
        newRole = body.role;
      }
      await sql(`INSERT INTO audit_logs (restaurant_id, user_id, action, target_entity, metadata) VALUES ($1::uuid, $2::uuid, 'UPDATE_STAFF', 'restaurant_staff', $3)`, [body.restaurantId, payload.sub, JSON.stringify({ staffId: body.staffId, targetUserId, fullName: cleanName, email: cleanEmail, phone: cleanPhone, role: newRole, passwordUpdated: !!(body.password && body.password.trim().length >= 6) })]);
      return c.json({ ok: true, staffId: body.staffId });
    }
    if (actionRef === "staff.remove") {
      const body = await c.req.json<{ staffId?: string; restaurantId?: string }>();
      const authPayload = await getAuth();
      if (!authPayload) return c.json({ error: "Non autorisé" }, 401);
      if (body.staffId && !body.staffId.startsWith("owner-")) {
        const rows = await sql<{ id: string; user_id: string; restaurant_id: string }[]>(
          `SELECT id, user_id, restaurant_id FROM restaurant_staff WHERE id = $1::uuid LIMIT 1`,
          [body.staffId],
        );
        if (rows.length === 0) return c.json({ error: "Membre introuvable" }, 404);
        const staff = rows[0];
        const access = await sql<{ owner_id: string; is_member: boolean }[]>(
          `SELECT r.owner_id, EXISTS (SELECT 1 FROM restaurant_staff rs WHERE rs.restaurant_id = r.id AND rs.user_id = $1::uuid AND rs.deleted_at IS NULL) AS is_member
           FROM restaurants r WHERE r.id = $2::uuid AND r.deleted_at IS NULL LIMIT 1`,
          [authPayload.sub, staff.restaurant_id],
        );
        const requester = access[0];
        if (!requester || (requester.owner_id !== authPayload.sub && !requester.is_member)) {
          return c.json({ error: "Non autorisé" }, 403);
        }
        await sql(`DELETE FROM restaurant_staff_permissions WHERE restaurant_id = $1::uuid AND user_id = $2::uuid`, [staff.restaurant_id, staff.user_id]);
        await sql(`DELETE FROM restaurant_staff WHERE id = $1::uuid`, [body.staffId]);
        const rid = body.restaurantId || staff.restaurant_id;
        await sql(`INSERT INTO audit_logs (restaurant_id, user_id, action, target_entity, metadata) VALUES ($1::uuid, $2::uuid, 'REMOVE_STAFF', 'restaurant_staff', $3)`, [rid, authPayload.sub, JSON.stringify({ staffId: body.staffId, userId: staff.user_id })]);
      }
      return c.json({ ok: true });
    }

    /* ── delivery ── */
    if (actionRef === "delivery.claimOrder") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ orderId?: string; restaurantId?: string }>();
      if (!body.orderId || !body.restaurantId) return c.json({ error: "Commande et restaurant requis." }, 400);
      const staff = await sql<{ id: string }[]>(`SELECT rs.id FROM restaurant_staff rs JOIN restaurants r ON r.id=rs.restaurant_id
        WHERE rs.restaurant_id=$1::uuid AND rs.user_id=$2::uuid AND rs.role='delivery' AND rs.deleted_at IS NULL AND r.deleted_at IS NULL AND r.is_active=true LIMIT 1`, [body.restaurantId, payload.sub]);
      if (!staff.length) return c.json({ error: "Seul un livreur affecté à ce restaurant peut prendre cette course." }, 403);
      const verification = await getDriverVerification(payload.sub);
      const blocked = driverAuthorizationError(verification);
      if (blocked) return c.json({ error: blocked, code: verification.documentsComplete ? "DRIVER_PENDING_APPROVAL" : "DRIVER_DOCUMENTS_MISSING" }, 403);
      const availability = await sql<{ is_online: boolean }[]>(`SELECT is_online FROM driver_availability WHERE restaurant_id=$1::uuid AND user_id=$2::uuid LIMIT 1`, [body.restaurantId, payload.sub]);
      if (!availability[0]?.is_online) return c.json({ error: "Mettez-vous en ligne avant de prendre une course." }, 409);
      const otherActive = await sql<{ id: string }[]>(`SELECT id FROM orders WHERE restaurant_id=$1::uuid AND delivery_driver_id=$2::uuid AND order_type='delivery'
        AND id<>$3::uuid AND (status='out_for_delivery' OR (status='ready' AND pickup_started_at IS NOT NULL)) LIMIT 1`, [body.restaurantId, payload.sub, body.orderId]);
      if (otherActive.length) return c.json({ error: "Terminez d’abord la livraison que vous avez déjà prise en charge." }, 409);
      const location = await sql<{ user_id: string }[]>(`SELECT user_id FROM driver_locations WHERE user_id=$1::uuid AND restaurant_id=$2::uuid AND updated_at>NOW()-INTERVAL '2 minutes' LIMIT 1`, [payload.sub, body.restaurantId]);
      if (!location.length) return c.json({ error: "Votre position GPS n’est pas encore disponible. Attendez le signal GPS puis réessayez." }, 409);
      const claimed = await sql<{ id: string; pickup_started_at: string }[]>(`UPDATE orders o
        SET delivery_driver_id=$1::uuid,
            delivery_driver_name=(SELECT full_name FROM users WHERE id=$1::uuid),
            pickup_started_at=COALESCE(o.pickup_started_at,NOW()), updated_at=NOW()
        WHERE o.id=$2::uuid AND o.restaurant_id=$3::uuid AND o.order_type='delivery' AND o.status='ready'
          AND (o.delivery_driver_id IS NULL OR o.delivery_driver_id=$1::uuid)
        RETURNING o.id, o.pickup_started_at`, [payload.sub, body.orderId, body.restaurantId]);
      if (!claimed.length) {
        const current = await sql<{ status: string; delivery_driver_id: string | null }[]>(`SELECT status, delivery_driver_id::text FROM orders WHERE id=$1::uuid AND restaurant_id=$2::uuid LIMIT 1`, [body.orderId, body.restaurantId]);
        if (!current.length) return c.json({ error: "Commande introuvable." }, 404);
        if (current[0].delivery_driver_id && current[0].delivery_driver_id !== payload.sub) return c.json({ error: "Cette course est déjà prise par un autre livreur." }, 409);
        return c.json({ error: "Cette course n’est plus disponible pour le retrait." }, 409);
      }
      return c.json({ id: claimed[0].id, pickupStartedAt: claimed[0].pickup_started_at });
    }
    if (actionRef === "delivery.assignOrder") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ orderId?: string; restaurantId?: string; driverUserId?: string | null }>();
      if (!body.orderId || !body.restaurantId) return c.json({ error: "orderId et restaurantId requis" }, 400);
      const assignAccess = await sql<{ owner_id: string; role: string | null }[]>(
        `SELECT r.owner_id, rs.role::text AS role FROM restaurants r
         LEFT JOIN restaurant_staff rs ON rs.restaurant_id = r.id AND rs.user_id = $2::uuid AND rs.deleted_at IS NULL
         WHERE r.id = $1::uuid AND r.deleted_at IS NULL AND r.is_active = true LIMIT 1`,
        [body.restaurantId, payload.sub],
      );
      if (!assignAccess[0] || (assignAccess[0].owner_id !== payload.sub && assignAccess[0].role !== "manager")) {
        return c.json({ error: "L’assignation d’un livreur est réservée au propriétaire et au manager." }, 403);
      }
      if (body.driverUserId) {
        const driver = await sql<{ full_name: string }[]>(
          `SELECT u.full_name FROM restaurant_staff rs JOIN users u ON u.id = rs.user_id
           WHERE rs.restaurant_id = $1::uuid AND rs.user_id = $2::uuid AND rs.role = 'delivery' AND rs.deleted_at IS NULL`,
          [body.restaurantId, body.driverUserId],
        );
        if (!driver.length) return c.json({ error: "Livreur introuvable dans ce restaurant." }, 404);
        const targetVerification = await getDriverVerification(body.driverUserId);
        if (!targetVerification.isApproved) {
          return c.json({ error: "Ce livreur n’est pas encore autorisé à faire des courses : ses documents (CNI et permis) doivent être validés par le super-admin." }, 409);
        }
        const result = await sql(
          `UPDATE orders SET delivery_driver_id = $1::uuid, delivery_driver_name = $2, updated_at = NOW()
           WHERE id = $3::uuid AND restaurant_id = $4::uuid AND order_type = 'delivery' AND status='ready' AND pickup_started_at IS NULL
           RETURNING id`,
          [body.driverUserId, driver[0].full_name, body.orderId, body.restaurantId],
        );
        if (!result.length) return c.json({ error: "Commande introuvable ou déjà prise en charge par un livreur." }, 409);
      } else {
        const result = await sql(
          `UPDATE orders SET delivery_driver_id = NULL, delivery_driver_name = NULL, updated_at = NOW()
           WHERE id = $1::uuid AND restaurant_id = $2::uuid AND status='ready' AND pickup_started_at IS NULL
           RETURNING id`,
          [body.orderId, body.restaurantId],
        );
        if (!result.length) return c.json({ error: "Commande introuvable ou déjà prise en charge par un livreur." }, 409);
      }
      const readyOrder = await sql<{ status: string }[]>(`SELECT status::text FROM orders WHERE id=$1::uuid AND restaurant_id=$2::uuid LIMIT 1`, [body.orderId, body.restaurantId]);
      if (readyOrder[0]?.status === "ready") scheduleOrderStatusPush(body.orderId, "ready", body.restaurantId, null, null);
      return c.json({ ok: true });
    }
    if (actionRef === "delivery.listDelivered") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ restaurantId?: string }>();
      if (!body.restaurantId) return c.json([]);
      await enforceRestaurantAccess(payload.sub, body.restaurantId, false);
      const rows = await sql(
        `SELECT o.id, 'CMD-' || UPPER(SUBSTRING(o.id::text,1,4)) AS order_number,
                o.customer_name, o.customer_phone, o.delivery_address, o.delivery_note,
                o.total_fcfa, o.payment_method, o.payment_status,
                o.delivery_driver_name, o.dispatched_at, o.delivered_at, o.created_at,
                o.route_distance_m, o.route_duration_s,
                COALESCE(json_agg(json_build_object('item_name', mi.name, 'quantity', oi.quantity)) FILTER (WHERE oi.id IS NOT NULL), '[]'::json) AS items
         FROM orders o
         LEFT JOIN order_items oi ON o.id = oi.order_id
         LEFT JOIN menu_items mi ON oi.menu_item_id = mi.id
         WHERE o.restaurant_id = $1::uuid
           AND o.order_type = 'delivery'
           AND o.status = 'delivered'
           AND COALESCE(o.delivered_at, o.created_at) >= CURRENT_DATE
           GROUP BY o.id, o.customer_name, o.customer_phone, o.delivery_address, o.delivery_note,
                  o.total_fcfa, o.payment_method, o.payment_status,
                  o.delivery_driver_name, o.dispatched_at, o.delivered_at, o.created_at,
                  o.route_distance_m, o.route_duration_s
         ORDER BY o.delivered_at DESC NULLS LAST`,
        [body.restaurantId],
      );
      return c.json(rows);
    }
    if (actionRef === "delivery.stats") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ restaurantId?: string }>();
      if (!body.restaurantId) return c.json({});
      await enforceRestaurantAccess(payload.sub, body.restaurantId, false);
      const rows = await sql<{
        to_prepare: number; in_kitchen: number; ready: number;
        en_route: number; delivered_today: number; revenue_today: number; collected_today: number;
      }[]>(
        `SELECT
          COUNT(*) FILTER (WHERE status IN ('pending','confirmed'))::int AS to_prepare,
          COUNT(*) FILTER (WHERE status = 'in_kitchen')::int AS in_kitchen,
          COUNT(*) FILTER (WHERE status = 'ready')::int AS ready,
          COUNT(*) FILTER (WHERE status = 'out_for_delivery')::int AS en_route,
          COUNT(*) FILTER (WHERE status = 'delivered' AND COALESCE(delivered_at, created_at) >= CURRENT_DATE)::int AS delivered_today,
          COALESCE(SUM(total_fcfa) FILTER (WHERE status = 'delivered' AND COALESCE(delivered_at, created_at) >= CURRENT_DATE), 0)::bigint AS revenue_today,
          COALESCE(SUM(total_fcfa) FILTER (WHERE status = 'delivered' AND payment_status = 'paid' AND COALESCE(delivered_at, created_at) >= CURRENT_DATE), 0)::bigint AS collected_today
         FROM orders
         WHERE restaurant_id = $1::uuid AND order_type = 'delivery'`,
        [body.restaurantId],
      );
      return c.json(rows[0] ?? {});
    }
    if (actionRef === "delivery.listDrivers") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ restaurantId?: string }>();
      if (!body.restaurantId) return c.json([]);
      await enforceRestaurantAccess(payload.sub, body.restaurantId, false);
      const rows = await sql(
        `SELECT rs.user_id::text AS id, u.full_name, u.phone, u.avatar_url,
                ps.pay_percent, COALESCE(ps.provision_per_course_fcfa, 50) AS provision_per_course_fcfa
         FROM restaurant_staff rs JOIN users u ON u.id = rs.user_id
         LEFT JOIN driver_pay_settings ps ON ps.restaurant_id = rs.restaurant_id AND ps.user_id = rs.user_id
         WHERE rs.restaurant_id = $1::uuid AND rs.role = 'delivery' AND rs.deleted_at IS NULL
         ORDER BY u.full_name`,
        [body.restaurantId],
      );
      return c.json(rows);
    }
    if (actionRef === "delivery.myAvailability") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ restaurantId?: string }>();
      if (!body.restaurantId) return c.json({ error: "Restaurant requis." }, 400);
      const assignment = await sql<{ id: string }[]>(`SELECT id FROM restaurant_staff WHERE restaurant_id=$1::uuid AND user_id=$2::uuid AND role='delivery' AND deleted_at IS NULL LIMIT 1`, [body.restaurantId, payload.sub]);
      if (!assignment.length) return c.json({ error: "Réservé aux livreurs de ce restaurant." }, 403);
      const rows = await sql<{ is_online: boolean }[]>(`SELECT is_online FROM driver_availability WHERE restaurant_id=$1::uuid AND user_id=$2::uuid LIMIT 1`, [body.restaurantId, payload.sub]);
      const verification = await getDriverVerification(payload.sub);
      return c.json({
        online: rows[0]?.is_online ?? false,
        isApproved: verification.isApproved,
        documentsComplete: verification.documentsComplete,
        missingDocuments: verification.missingDocuments,
        approvedAt: verification.approvedAt,
      });
    }
    if (actionRef === "delivery.setAvailability") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ restaurantId?: string; online?: boolean }>();
      if (!body.restaurantId || typeof body.online !== "boolean") return c.json({ error: "Restaurant et disponibilité requis." }, 400);
      const assignment = await sql<{ id: string }[]>(`SELECT rs.id FROM restaurant_staff rs JOIN restaurants r ON r.id=rs.restaurant_id
        WHERE rs.restaurant_id=$1::uuid AND rs.user_id=$2::uuid AND rs.role='delivery' AND rs.deleted_at IS NULL AND r.deleted_at IS NULL AND r.is_active=true LIMIT 1`, [body.restaurantId, payload.sub]);
      if (!assignment.length) return c.json({ error: "Seul un livreur affecté à ce restaurant peut modifier sa disponibilité." }, 403);
      if (body.online) {
        const verification = await getDriverVerification(payload.sub);
        const blocked = driverAuthorizationError(verification);
        if (blocked) return c.json({ error: blocked, code: verification.documentsComplete ? "DRIVER_PENDING_APPROVAL" : "DRIVER_DOCUMENTS_MISSING" }, 403);
      }
      if (!body.online) {
        const active = await sql<{ id: string }[]>(`SELECT id FROM orders WHERE restaurant_id=$1::uuid AND delivery_driver_id=$2::uuid AND order_type='delivery'
          AND (status='out_for_delivery' OR (status='ready' AND pickup_started_at IS NOT NULL)) LIMIT 1`, [body.restaurantId, payload.sub]);
        if (active.length) return c.json({ error: "Terminez ou annulez votre livraison en cours avant de passer hors ligne." }, 409);
      }
      const rows = await sql<{ is_online: boolean }[]>(`INSERT INTO driver_availability (user_id, restaurant_id, is_online, updated_at)
        VALUES ($1::uuid, $2::uuid, $3, NOW())
        ON CONFLICT (user_id, restaurant_id) DO UPDATE SET is_online=EXCLUDED.is_online, updated_at=NOW()
        RETURNING is_online`, [payload.sub, body.restaurantId, body.online]);
      // Session de service : passer en ligne ouvre une session, passer hors ligne la ferme.
      let sessionStartedAt: string | null = null;
      try {
        if (body.online) {
          await sql(
            `INSERT INTO driver_sessions (restaurant_id, driver_id)
             SELECT $1::uuid, $2::uuid
             WHERE NOT EXISTS (
               SELECT 1 FROM driver_sessions WHERE restaurant_id = $1::uuid AND driver_id = $2::uuid AND status = 'open'
             )`,
            [body.restaurantId, payload.sub],
          );
          const openRows = await sql<{ started_at: string }[]>(
            `SELECT started_at FROM driver_sessions WHERE restaurant_id = $1::uuid AND driver_id = $2::uuid AND status = 'open' ORDER BY started_at DESC LIMIT 1`,
            [body.restaurantId, payload.sub],
          );
          sessionStartedAt = openRows[0]?.started_at ?? null;
        } else {
          await sql(
            `UPDATE driver_sessions SET status = 'closed', ended_at = COALESCE(ended_at, NOW())
             WHERE restaurant_id = $1::uuid AND driver_id = $2::uuid AND status = 'open'`,
            [body.restaurantId, payload.sub],
          );
        }
      } catch (error) { console.warn("driver session toggle:", error); }
      return c.json({ online: rows[0]?.is_online ?? body.online, sessionStartedAt });
    }
    if (actionRef === "delivery.updateLocation") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Unauthorized" }, 401);
      const body = await c.req.json<{ restaurantId?: string; lat?: number; lng?: number }>();
      if (!body.restaurantId || !Number.isFinite(body.lat) || !Number.isFinite(body.lng) || Math.abs(body.lat!)>90 || Math.abs(body.lng!)>180) return c.json({ error: "Restaurant et coordonnées GPS valides requis." }, 400);
      const assignment = await sql<{id:string}[]>(`SELECT rs.id FROM restaurant_staff rs JOIN restaurants r ON r.id=rs.restaurant_id
        WHERE rs.restaurant_id=$1::uuid AND rs.user_id=$2::uuid AND rs.role='delivery' AND rs.deleted_at IS NULL AND r.deleted_at IS NULL AND r.is_active=true LIMIT 1`,[body.restaurantId,payload.sub]);
      if (!assignment.length) return c.json({error:"La position doit être envoyée depuis le compte d’un livreur affecté à ce restaurant."},403);
      const verification = await getDriverVerification(payload.sub);
      const blocked = driverAuthorizationError(verification);
      if (blocked) return c.json({ error: blocked, code: verification.documentsComplete ? "DRIVER_PENDING_APPROVAL" : "DRIVER_DOCUMENTS_MISSING" }, 403);
      const availability = await sql<{ is_online: boolean }[]>(`SELECT is_online FROM driver_availability WHERE user_id=$1::uuid AND restaurant_id=$2::uuid LIMIT 1`, [payload.sub, body.restaurantId]);
      if (!availability[0]?.is_online) return c.json({ error: "Mettez-vous en ligne pour partager votre position." }, 409);
      await sql(`INSERT INTO driver_locations (user_id, restaurant_id, lat, lng, updated_at) VALUES ($1::uuid, $2::uuid, $3, $4, NOW()) ON CONFLICT (user_id) DO UPDATE SET restaurant_id = EXCLUDED.restaurant_id, lat = EXCLUDED.lat, lng = EXCLUDED.lng, updated_at = NOW()`, [payload.sub, body.restaurantId, body.lat, body.lng]);
      // Trace du chemin parcouru : un point seulement pendant une course active.
      await sql(
        `INSERT INTO driver_location_points (driver_id, restaurant_id, order_id, lat, lng)
         SELECT $1::uuid, $2::uuid, o.id, $3, $4
         FROM orders o
         WHERE o.restaurant_id = $2::uuid AND o.delivery_driver_id = $1::uuid
           AND o.order_type = 'delivery'
           AND (o.status = 'out_for_delivery' OR (o.status = 'ready' AND o.pickup_started_at IS NOT NULL))
         ORDER BY (o.status = 'out_for_delivery') DESC, o.pickup_started_at DESC NULLS LAST LIMIT 1`,
        [payload.sub, body.restaurantId, body.lat, body.lng],
      ).catch((error) => console.warn("driver_location_points:", error));
      return c.json({ ok: true });
    }
    if (actionRef === "delivery.listDriverLocations") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Unauthorized" }, 401);
      const body = await c.req.json<{ restaurantId: string }>();
      if (!body.restaurantId) return c.json([]);
      const access = await sql<{owner_id:string;role:string|null}[]>(`SELECT r.owner_id,rs.role::text AS role FROM restaurants r
        LEFT JOIN restaurant_staff rs ON rs.restaurant_id=r.id AND rs.user_id=$2::uuid AND rs.deleted_at IS NULL
        WHERE r.id=$1::uuid AND r.deleted_at IS NULL AND r.is_active=true LIMIT 1`,[body.restaurantId,payload.sub]);
      if (!access[0] || (access[0].owner_id!==payload.sub && access[0].role!=="manager")) return c.json({error:"La supervision des livreurs est réservée au propriétaire et au manager du restaurant."},403);
      const locRes = await sql(`SELECT dl.user_id::text, u.full_name, u.avatar_url, dl.lat, dl.lng, dl.updated_at, COALESCE(da.is_online, false) AS is_online FROM driver_locations dl
        JOIN users u ON u.id = dl.user_id
        LEFT JOIN driver_availability da ON da.user_id=dl.user_id AND da.restaurant_id=dl.restaurant_id
        JOIN restaurant_staff rs ON rs.restaurant_id=dl.restaurant_id AND rs.user_id=dl.user_id AND rs.role='delivery' AND rs.deleted_at IS NULL
        WHERE dl.restaurant_id = $1::uuid AND dl.updated_at > NOW() - INTERVAL '12 hours'
        ORDER BY dl.updated_at DESC`, [body.restaurantId]);
      const result = await Promise.all(locRes.map(async (driver: { user_id: string; full_name: string; avatar_url: string | null; lat: number; lng: number; updated_at: string; is_online: boolean }) => {
        const ordRes = await sql(`SELECT id::text, 'CMD-' || UPPER(SUBSTRING(id::text,1,4)) AS order_number, status, pickup_started_at, customer_name, delivery_address, total_fcfa FROM orders WHERE restaurant_id = $1::uuid AND order_type = 'delivery' AND status IN ('ready', 'out_for_delivery') AND delivery_driver_id = $2::uuid`, [body.restaurantId, driver.user_id]);
        const online = driver.is_online && new Date(driver.updated_at).getTime() > Date.now() - 5 * 60_000;
        return { userId: driver.user_id, fullName: driver.full_name, avatarUrl: driver.avatar_url, lat: Number(driver.lat), lng: Number(driver.lng), updatedAt: driver.updated_at, online, activeOrders: ordRes.map((o: { id: string; order_number: string; status: string; pickup_started_at: string | null; customer_name: string; delivery_address: string; total_fcfa: number }) => ({ id: o.id, orderNumber: o.order_number, status: o.status, pickupStartedAt: o.pickup_started_at, customerName: o.customer_name, deliveryAddress: o.delivery_address, totalFcfa: Number(o.total_fcfa) })) };
      }));
      return c.json(result);
    }
    /** Position, tracé de la route et chemin parcouru d'un livreur (propriétaire, manager, livreur). */
    if (actionRef === "delivery.liveRoute") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Unauthorized" }, 401);
      let body: { restaurantId?: string; driverUserId?: string };
      try {
        body = await c.req.raw.clone().json() as { restaurantId?: string; driverUserId?: string };
      } catch {
        return c.json({ error: "Corps de requête JSON invalide." }, 400);
      }
      if (!body.restaurantId) return c.json({ error: "Restaurant requis." }, 400);
      const driverId = body.driverUserId ?? payload.sub;
      const access = await sql<{ owner_id: string; role: string | null }[]>(
        `SELECT r.owner_id, rs.role::text AS role FROM restaurants r
         LEFT JOIN restaurant_staff rs ON rs.restaurant_id = r.id AND rs.user_id = $2::uuid AND rs.deleted_at IS NULL
         WHERE r.id = $1::uuid AND r.deleted_at IS NULL AND r.is_active = true LIMIT 1`,
        [body.restaurantId, payload.sub],
      );
      const isSupervisor = Boolean(access[0] && (access[0].owner_id === payload.sub || access[0].role === "manager"));
      if (!access[0] || (!isSupervisor && payload.sub !== driverId)) {
        return c.json({ error: "Suivi réservé au propriétaire, au manager et au livreur concerné." }, 403);
      }
      const restRows = await sql<{ name: string; lat: number | null; lng: number | null }[]>(
        `SELECT name, latitude AS lat, longitude AS lng FROM restaurants WHERE id = $1::uuid LIMIT 1`,
        [body.restaurantId],
      );
      const rest = restRows[0];
      const restaurantPoint = rest && rest.lat != null && rest.lng != null
        ? { name: rest.name, lat: Number(rest.lat), lng: Number(rest.lng) }
        : null;
      const orderRows = await sql<{ id: string; order_number: string; status: string; pickup_started_at: string | null; customer_name: string | null; delivery_address: string | null }[]>(
        `SELECT id::text, 'CMD-' || UPPER(SUBSTRING(id::text,1,4)) AS order_number, status, pickup_started_at, customer_name, delivery_address FROM orders
         WHERE restaurant_id = $1::uuid AND order_type = 'delivery' AND delivery_driver_id = $2::uuid
           AND (status='out_for_delivery' OR (status='ready' AND pickup_started_at IS NOT NULL))
         ORDER BY (status = 'out_for_delivery') DESC, created_at DESC LIMIT 1`,
        [body.restaurantId, driverId],
      );
      const order = orderRows[0] ?? null;
      const driverRows = await sql<{ full_name: string; lat: number | null; lng: number | null; updated_at: string | null }[]>(
        `SELECT u.full_name, dl.lat, dl.lng, dl.updated_at FROM users u
         LEFT JOIN driver_locations dl ON dl.user_id = u.id AND dl.restaurant_id = $2::uuid
         WHERE u.id = $1::uuid LIMIT 1`,
        [driverId, body.restaurantId],
      );
      const driverRow = driverRows[0];
      const driverPos = driverRow && driverRow.lat != null && driverRow.lng != null
        ? { lat: Number(driverRow.lat), lng: Number(driverRow.lng) }
        : null;
      let trailRows: { lat: number; lng: number; recorded_at: string }[] = [];
      if (order) {
        try {
          trailRows = await sql<{ lat: number; lng: number; recorded_at: string }[]>(
            `SELECT lat, lng, recorded_at FROM driver_location_points
             WHERE order_id = $1::uuid AND recorded_at > NOW() - INTERVAL '4 hours'
             ORDER BY recorded_at ASC LIMIT 400`,
            [order.id],
          );
        } catch (error) { console.warn("driver trail:", error); }
      }
      const destination = order?.delivery_address?.trim() ? await geocodeAddress(order.delivery_address) : null;
      const deliveryRoute = restaurantPoint && destination ? await fetchRoute(restaurantPoint, destination) : null;
      const target = order?.status === "out_for_delivery" ? destination : restaurantPoint;
      const nextRoute = driverPos && target ? await fetchRoute(driverPos, target) : null;
      return c.json({
        driver: driverRow
          ? { userId: driverId, fullName: driverRow.full_name, lat: driverPos?.lat ?? null, lng: driverPos?.lng ?? null, updatedAt: driverRow.updated_at }
          : null,
        restaurant: restaurantPoint,
        order: order
          ? { id: order.id, orderNumber: order.order_number, status: order.status, pickupStartedAt: order.pickup_started_at, customerName: order.customer_name, deliveryAddress: order.delivery_address }
          : null,
        destination: destination ? { lat: destination.lat, lng: destination.lng, label: destination.label } : null,
        nextRoute,
        deliveryRoute,
        trail: trailRows.map((point) => ({ lat: Number(point.lat), lng: Number(point.lng), at: point.recorded_at })),
      });
    }

    /* ── delivery extras (phase C) ── */
    if (actionRef === "delivery.markFailed") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ orderId?: string; restaurantId?: string; reason?: string }>();
      if (!body.orderId) return c.json({ error: "orderId requis" }, 400);
      const guard = await sql<{ restaurant_id: string; delivery_driver_id: string | null; owner_id: string; staff_role: string | null; status: string }[]>(
        `SELECT o.restaurant_id, o.delivery_driver_id, r.owner_id, rs.role::text AS staff_role, o.status::text AS status
         FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
         LEFT JOIN restaurant_staff rs ON rs.restaurant_id = r.id AND rs.user_id = $2::uuid AND rs.deleted_at IS NULL
         WHERE o.id = $1::uuid LIMIT 1`,
        [body.orderId, payload.sub],
      );
      const current = guard[0];
      if (!current) return c.json({ error: "Commande introuvable" }, 404);
      const isSupervisor = current.owner_id === payload.sub || current.staff_role === "manager";
      if (!isSupervisor && current.delivery_driver_id !== payload.sub) return c.json({ error: "Cette livraison ne vous est pas assignée." }, 403);
      const reason = (body.reason ?? "").trim();
      if (reason) {
        await sql(`UPDATE orders SET delivery_note = COALESCE(delivery_note,'') || CASE WHEN delivery_note IS NULL OR delivery_note='' THEN '' ELSE E'\n' END || $2, updated_at = NOW() WHERE id = $1::uuid`, [body.orderId, `[Échec] ${reason}`]).catch(() => {});
      }
      const result = await sql(`UPDATE orders SET status = 'cancelled'::order_status, updated_at = NOW() WHERE id = $1::uuid AND status <> 'cancelled'::order_status RETURNING id, status`, [body.orderId]);
      if (!result.length) {
        const existing = await sql<{ id: string; status: string }[]>(`SELECT id, status::text AS status FROM orders WHERE id = $1::uuid`, [body.orderId]);
        return c.json(existing[0] ?? { ok: true });
      }
      void sendOrderStatusPush(result[0].id, "cancelled", current.restaurant_id, null, null).catch(() => {});
      return c.json({ id: result[0].id, status: result[0].status });
    }
    if (actionRef === "delivery.assignAuto") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ restaurantId?: string }>();
      if (!body.restaurantId) return c.json({ error: "restaurantId requis" }, 400);
      const access = await sql<{ owner_id: string; role: string | null }[]>(`SELECT r.owner_id, rs.role::text AS role FROM restaurants r LEFT JOIN restaurant_staff rs ON rs.restaurant_id = r.id AND rs.user_id = $2::uuid AND rs.deleted_at IS NULL WHERE r.id = $1::uuid AND r.deleted_at IS NULL AND r.is_active = true LIMIT 1`, [body.restaurantId, payload.sub]);
      if (!access[0] || (access[0].owner_id !== payload.sub && access[0].role !== "manager")) return c.json({ error: "Réservé au propriétaire et au manager." }, 403);
      // L’assignation automatique ne choisit que les livreurs ayant activé
      // leur disponibilité et partageant encore une position récente.
      const driverPool = await sql<{ user_id: string }[]>(`SELECT rs.user_id FROM restaurant_staff rs
        JOIN driver_availability da ON da.user_id=rs.user_id AND da.restaurant_id=rs.restaurant_id AND da.is_online=true
        JOIN driver_locations dl ON dl.user_id=rs.user_id AND dl.restaurant_id=rs.restaurant_id AND dl.updated_at > NOW() - INTERVAL '5 minutes'
        JOIN driver_profiles dp ON dp.user_id=rs.user_id
        WHERE rs.restaurant_id=$1::uuid AND rs.role='delivery' AND rs.deleted_at IS NULL
          AND dp.is_approved = true
          AND NULLIF(BTRIM(COALESCE(dp.id_number,'')),'') IS NOT NULL AND dp.id_expiry >= (NOW() AT TIME ZONE 'Africa/Douala')::date AND dp.cni_photo IS NOT NULL
          AND NULLIF(BTRIM(COALESCE(dp.license_number,'')),'') IS NOT NULL AND dp.license_expiry >= (NOW() AT TIME ZONE 'Africa/Douala')::date AND dp.license_photo IS NOT NULL`, [body.restaurantId]);
      if (!driverPool.length) return c.json({ assigned: 0, reason: "Aucun livreur en ligne avec une position récente." });
      const unassigned = await sql<{ id: string }[]>(`SELECT id FROM orders WHERE restaurant_id = $1::uuid AND order_type = 'delivery' AND status = 'ready' AND delivery_driver_id IS NULL ORDER BY created_at ASC`, [body.restaurantId]);
      let assigned = 0;
      // Charge actuelle par livreur.
      const loadMap = new Map<string, number>();
      for (const d of driverPool) loadMap.set(d.user_id, 0);
      const loads = await sql<{ driver_id: string; n: number }[]>(`SELECT delivery_driver_id::text AS driver_id, COUNT(*)::int AS n FROM orders WHERE restaurant_id = $1::uuid AND status IN ('ready','out_for_delivery') AND delivery_driver_id IS NOT NULL GROUP BY delivery_driver_id`, [body.restaurantId]);
      for (const l of loads) if (loadMap.has(l.driver_id)) loadMap.set(l.driver_id, Number(l.n));
      for (const order of unassigned) {
        // Choisir le livreur le moins chargé.
        let chosen: string | null = null; let minLoad = Infinity;
        for (const [uid, load] of loadMap) { if (load < minLoad) { minLoad = load; chosen = uid; } }
        if (!chosen) break;
        const driver = await sql<{ full_name: string }[]>(`SELECT u.full_name FROM users u WHERE u.id = $1::uuid`, [chosen]);
        if (!driver.length) continue;
        await sql(`UPDATE orders SET delivery_driver_id = $1::uuid, delivery_driver_name = $2, updated_at = NOW() WHERE id = $3::uuid`, [chosen, driver[0].full_name, order.id]);
        loadMap.set(chosen, (loadMap.get(chosen) ?? 0) + 1);
        assigned += 1;
      }
      return c.json({ assigned });
    }
    if (actionRef === "delivery.driverStats") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ restaurantId?: string }>();
      if (!body.restaurantId) return c.json([]);
      const access = await sql<{ owner_id: string; role: string | null }[]>(`SELECT r.owner_id, rs.role::text AS role FROM restaurants r LEFT JOIN restaurant_staff rs ON rs.restaurant_id = r.id AND rs.user_id = $2::uuid AND rs.deleted_at IS NULL WHERE r.id = $1::uuid AND r.deleted_at IS NULL AND r.is_active = true LIMIT 1`, [body.restaurantId, payload.sub]);
      if (!access[0] || (access[0].owner_id !== payload.sub && access[0].role !== "manager")) return c.json({ error: "Réservé au propriétaire et au manager." }, 403);
      const drivers = await sql<{ user_id: string; full_name: string; avatar_url: string | null; phone: string | null; is_online: boolean }[]>(`SELECT rs.user_id::text AS user_id, u.full_name, u.avatar_url, u.phone, COALESCE(da.is_online,false) AS is_online
        FROM restaurant_staff rs JOIN users u ON u.id=rs.user_id
        LEFT JOIN driver_availability da ON da.user_id=rs.user_id AND da.restaurant_id=rs.restaurant_id
        WHERE rs.restaurant_id=$1::uuid AND rs.role='delivery' AND rs.deleted_at IS NULL ORDER BY u.full_name`, [body.restaurantId]);
      const result = await Promise.all(drivers.map(async (d) => {
        const loc = await sql<{ lat: number; lng: number; updated_at: string }[]>(`SELECT lat, lng, updated_at FROM driver_locations WHERE user_id=$1::uuid AND restaurant_id=$2::uuid LIMIT 1`, [d.user_id, body.restaurantId]);
        const l = loc[0];
        const online = d.is_online && !!l && new Date(l.updated_at).getTime() > Date.now() - 5 * 60_000;
        const delivered = await sql<{ n: number; revenue: number }[]>(`SELECT COUNT(*)::int AS n, COALESCE(SUM(total_fcfa),0)::bigint AS revenue FROM orders WHERE restaurant_id = $1::uuid AND order_type = 'delivery' AND delivery_driver_id = $2::uuid AND status = 'delivered' AND COALESCE(delivered_at, created_at) >= CURRENT_DATE`, [body.restaurantId, d.user_id]);
        const active = await sql<{ n: number }[]>(`SELECT COUNT(*)::int AS n FROM orders WHERE restaurant_id = $1::uuid AND delivery_driver_id = $2::uuid AND status IN ('ready','out_for_delivery')`, [body.restaurantId, d.user_id]);
        return {
          userId: d.user_id, fullName: d.full_name, avatarUrl: d.avatar_url, phone: d.phone,
          online, lastSeen: l?.updated_at ?? null, lat: l ? Number(l.lat) : null, lng: l ? Number(l.lng) : null,
          deliveredToday: Number(delivered[0]?.n ?? 0), revenueToday: Number(delivered[0]?.revenue ?? 0),
          activeOrders: Number(active[0]?.n ?? 0),
        };
      }));
      return c.json(result);
    }
    if (actionRef === "delivery.myDelivered") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ restaurantId?: string }>();
      if (!body.restaurantId) return c.json([]);
      // Vérifie que l'utilisateur est un livreur de ce restaurant.
      const staff = await sql<{ id: string }[]>(`SELECT id FROM restaurant_staff WHERE restaurant_id = $1::uuid AND user_id = $2::uuid AND role = 'delivery' AND deleted_at IS NULL LIMIT 1`, [body.restaurantId, payload.sub]);
      if (!staff.length) return c.json({ error: "Réservé aux livreurs." }, 403);
      const rows = await sql(`SELECT o.id, 'CMD-' || UPPER(SUBSTRING(o.id::text,1,4)) AS order_number, o.customer_name, o.customer_phone, o.delivery_address, o.delivery_note, o.total_fcfa, o.delivery_fee_fcfa, o.delivery_surcharge_fcfa, o.driver_earning_fcfa, o.driver_provision_fcfa, o.delivery_distance_km, o.payment_method, o.payment_status, o.dispatched_at, o.delivered_at, o.created_at, o.route_distance_m, o.route_duration_s, o.delivery_proof_photo, o.delivery_proof_at, COALESCE(json_agg(json_build_object('item_name', mi.name, 'quantity', oi.quantity)) FILTER (WHERE oi.id IS NOT NULL), '[]'::json) AS items FROM orders o LEFT JOIN order_items oi ON o.id = oi.order_id LEFT JOIN menu_items mi ON oi.menu_item_id = mi.id WHERE o.restaurant_id = $1::uuid AND o.order_type = 'delivery' AND o.status = 'delivered' AND o.delivery_driver_id = $2::uuid AND COALESCE(o.delivered_at, o.created_at) >= CURRENT_DATE GROUP BY o.id, o.customer_name, o.customer_phone, o.delivery_address, o.delivery_note, o.total_fcfa, o.delivery_fee_fcfa, o.delivery_surcharge_fcfa, o.driver_earning_fcfa, o.driver_provision_fcfa, o.delivery_distance_km, o.payment_method, o.payment_status, o.dispatched_at, o.delivered_at, o.created_at, o.route_distance_m, o.route_duration_s, o.delivery_proof_photo, o.delivery_proof_at ORDER BY o.delivered_at DESC NULLS LAST`, [body.restaurantId, payload.sub]);
      return c.json(rows);
    }

    /* ── Sessions de service & finance livreur ── */
    if (actionRef === "delivery.mySession") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ restaurantId?: string }>();
      if (!body.restaurantId) return c.json({ error: "Restaurant requis." }, 400);
      if (!(await requireDeliveryStaff(body.restaurantId, payload.sub))) return c.json({ error: "Réservé aux livreurs de ce restaurant." }, 403);
      const restaurantId = body.restaurantId;
      const availability = await sql<{ is_online: boolean }[]>(
        `SELECT is_online FROM driver_availability WHERE restaurant_id = $1::uuid AND user_id = $2::uuid LIMIT 1`,
        [restaurantId, payload.sub],
      );
      const openRows = await sql<{ id: string; started_at: string }[]>(
        `SELECT id, started_at FROM driver_sessions WHERE restaurant_id = $1::uuid AND driver_id = $2::uuid AND status = 'open' ORDER BY started_at DESC LIMIT 1`,
        [restaurantId, payload.sub],
      );
      const open = openRows[0] ?? null;
      const nowIso = new Date().toISOString();
      const farFuture = new Date(Date.now() + 10 * 365 * 86_400_000).toISOString();
      let session: Record<string, unknown> | null = null;
      if (open) {
        const totals = await computeDriverPeriodTotals(restaurantId, payload.sub, open.started_at, nowIso);
        const orderRows = await sql<{
          id: string; order_number: string; customer_name: string | null; status: string; total_fcfa: number;
          pickup_started_at: string | null; dispatched_at: string | null; delivered_at: string | null; updated_at: string | null;
          driver_earning_fcfa: number | null;
        }[]>(
          `SELECT id::text, 'CMD-' || UPPER(SUBSTRING(id::text,1,4)) AS order_number, customer_name, status::text AS status, total_fcfa,
                  pickup_started_at, dispatched_at, delivered_at, updated_at, driver_earning_fcfa
           FROM orders WHERE restaurant_id = $1::uuid AND order_type = 'delivery' AND delivery_driver_id = $2::uuid
             AND (pickup_started_at >= $3::timestamptz OR dispatched_at >= $3::timestamptz OR delivered_at >= $3::timestamptz
                  OR (status = 'cancelled' AND updated_at >= $3::timestamptz))
           ORDER BY COALESCE(delivered_at, updated_at, dispatched_at, pickup_started_at) DESC LIMIT 40`,
          [restaurantId, payload.sub, open.started_at],
        ).catch(() => []);
        const events: { at: string; type: string; label: string; orderNumber: string; customerName: string | null; amountFcfa: number }[] = [];
        for (const row of orderRows) {
          if (row.status === "cancelled" && row.updated_at && row.updated_at >= open.started_at) {
            events.push({ at: row.updated_at, type: "failed", label: "Échec", orderNumber: row.order_number, customerName: row.customer_name, amountFcfa: 0 });
          }
          if (row.delivered_at && row.delivered_at >= open.started_at) {
            events.push({ at: row.delivered_at, type: "delivered", label: "Livrée", orderNumber: row.order_number, customerName: row.customer_name, amountFcfa: Number(row.driver_earning_fcfa ?? 0) });
          }
          if (row.dispatched_at && row.dispatched_at >= open.started_at) {
            events.push({ at: row.dispatched_at, type: "picked", label: "Récupérée", orderNumber: row.order_number, customerName: row.customer_name, amountFcfa: 0 });
          }
          if (row.pickup_started_at && row.pickup_started_at >= open.started_at && row.status !== "cancelled") {
            events.push({ at: row.pickup_started_at, type: "taken", label: "Prise", orderNumber: row.order_number, customerName: row.customer_name, amountFcfa: 0 });
          }
        }
        events.sort((a, b) => (a.at < b.at ? 1 : -1));
        const handoverRows = await sql<{ id: string; amount_fcfa: number; note: string | null; created_at: string; confirmed_at: string | null }[]>(
          `SELECT id, amount_fcfa, note, created_at, confirmed_at FROM driver_cash_handovers
           WHERE restaurant_id = $1::uuid AND driver_id = $2::uuid AND created_at >= $3::timestamptz ORDER BY created_at DESC LIMIT 20`,
          [restaurantId, payload.sub, open.started_at],
        ).catch(() => []);
        session = {
          id: open.id,
          startedAt: open.started_at,
          ...totals,
          events: events.slice(0, 40),
          handovers: handoverRows.map((h) => ({ id: h.id, amountFcfa: Number(h.amount_fcfa), note: h.note, createdAt: h.created_at, confirmedAt: h.confirmed_at })),
        };
      }
      const historyRows = await sql<{ id: string; started_at: string; ended_at: string | null; closing_note: string | null }[]>(
        `SELECT id, started_at, ended_at, closing_note FROM driver_sessions
         WHERE restaurant_id = $1::uuid AND driver_id = $2::uuid AND status = 'closed'
         ORDER BY started_at DESC LIMIT 10`,
        [restaurantId, payload.sub],
      ).catch(() => []);
      const history = [];
      for (const row of historyRows) {
        const totals = await computeDriverPeriodTotals(restaurantId, payload.sub, row.started_at, row.ended_at ?? nowIso);
        history.push({ id: row.id, startedAt: row.started_at, endedAt: row.ended_at, closingNote: row.closing_note, ...totals });
      }
      const colleagues = await sql<{ id: string; fullName: string }[]>(
        `SELECT rs.user_id::text AS id, u.full_name AS "fullName"
         FROM restaurant_staff rs JOIN users u ON u.id = rs.user_id
         JOIN driver_availability da ON da.user_id = rs.user_id AND da.restaurant_id = rs.restaurant_id AND da.is_online = true
         WHERE rs.restaurant_id = $1::uuid AND rs.role = 'delivery' AND rs.deleted_at IS NULL AND rs.user_id <> $2::uuid
           AND NOT EXISTS (
             SELECT 1 FROM orders o WHERE o.restaurant_id = rs.restaurant_id AND o.delivery_driver_id = rs.user_id AND o.order_type = 'delivery'
               AND (o.status = 'out_for_delivery' OR (o.status = 'ready' AND o.pickup_started_at IS NOT NULL))
           )
         ORDER BY u.full_name`,
        [restaurantId, payload.sub],
      ).catch(() => []);
      const handoverAll = await sql<{ id: string; amount_fcfa: number; note: string | null; created_at: string; confirmed_at: string | null }[]>(
        `SELECT id, amount_fcfa, note, created_at, confirmed_at FROM driver_cash_handovers
         WHERE restaurant_id = $1::uuid AND driver_id = $2::uuid ORDER BY created_at DESC LIMIT 20`,
        [restaurantId, payload.sub],
      ).catch(() => []);
      const cashTodayRows = await sql<{ cash: number | string; confirmed: number | string }[]>(
        `SELECT COALESCE(SUM(CASE WHEN payment_method = 'cash' THEN o.total_fcfa ELSE 0 END),0)::bigint AS cash,
                COALESCE((SELECT SUM(h.amount_fcfa) FROM driver_cash_handovers h
                          WHERE h.restaurant_id = $1::uuid AND h.driver_id = $2::uuid AND h.confirmed_at IS NOT NULL
                            AND (h.created_at AT TIME ZONE 'Africa/Douala')::date = (NOW() AT TIME ZONE 'Africa/Douala')::date),0)::bigint AS confirmed
         FROM orders o
         WHERE o.restaurant_id = $1::uuid AND o.order_type = 'delivery' AND o.status = 'delivered' AND o.delivery_driver_id = $2::uuid
           AND (COALESCE(o.delivered_at, o.updated_at) AT TIME ZONE 'Africa/Douala')::date = (NOW() AT TIME ZONE 'Africa/Douala')::date`,
        [restaurantId, payload.sub],
      ).catch(() => [{ cash: 0, confirmed: 0 }]);
      return c.json({
        online: availability[0]?.is_online ?? false,
        session,
        history,
        colleagues,
        handovers: handoverAll.map((h) => ({ id: h.id, amountFcfa: Number(h.amount_fcfa), note: h.note, createdAt: h.created_at, confirmedAt: h.confirmed_at })),
        cashDueTodayFcfa: Math.max(0, Number(cashTodayRows[0]?.cash ?? 0) - Number(cashTodayRows[0]?.confirmed ?? 0)),
      });
    }
    if (actionRef === "delivery.endSession") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ restaurantId?: string; closingNote?: string }>();
      if (!body.restaurantId) return c.json({ error: "Restaurant requis." }, 400);
      if (!(await requireDeliveryStaff(body.restaurantId, payload.sub))) return c.json({ error: "Réservé aux livreurs de ce restaurant." }, 403);
      const active = await sql<{ id: string }[]>(
        `SELECT id FROM orders WHERE restaurant_id = $1::uuid AND delivery_driver_id = $2::uuid AND order_type = 'delivery'
           AND (status = 'out_for_delivery' OR (status = 'ready' AND pickup_started_at IS NOT NULL)) LIMIT 1`,
        [body.restaurantId, payload.sub],
      );
      if (active.length) return c.json({ error: "Termine ou passe la main sur tes courses en cours avant de fermer la session." }, 409);
      const closed = await sql<{ id: string }[]>(
        `UPDATE driver_sessions SET status = 'closed', ended_at = COALESCE(ended_at, NOW()), closing_note = $3
         WHERE restaurant_id = $1::uuid AND driver_id = $2::uuid AND status = 'open' RETURNING id`,
        [body.restaurantId, payload.sub, body.closingNote?.trim().slice(0, 300) || null],
      );
      await sql(
        `UPDATE driver_availability SET is_online = false, updated_at = NOW() WHERE restaurant_id = $1::uuid AND user_id = $2::uuid`,
        [body.restaurantId, payload.sub],
      ).catch(() => undefined);
      return c.json({ ok: true, sessionId: closed[0]?.id ?? null });
    }
    if (actionRef === "delivery.handoverOrders") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ restaurantId?: string; toDriverUserId?: string }>();
      if (!body.restaurantId || !body.toDriverUserId) return c.json({ error: "Restaurant et livreur de relais requis." }, 400);
      if (body.toDriverUserId === payload.sub) return c.json({ error: "Choisis un autre livreur pour le relais." }, 400);
      if (!(await requireDeliveryStaff(body.restaurantId, payload.sub))) return c.json({ error: "Réservé aux livreurs de ce restaurant." }, 403);
      const sourceVerification = await getDriverVerification(payload.sub);
      const sourceBlocked = driverAuthorizationError(sourceVerification);
      if (sourceBlocked) return c.json({ error: sourceBlocked, code: sourceVerification.documentsComplete ? "DRIVER_PENDING_APPROVAL" : "DRIVER_DOCUMENTS_MISSING" }, 403);
      if (!(await requireDeliveryStaff(body.restaurantId, body.toDriverUserId))) return c.json({ error: "Ce livreur n’est pas affecté à ce restaurant." }, 404);
      const targetVerification = await getDriverVerification(body.toDriverUserId);
      if (!targetVerification.isApproved) {
        return c.json({ error: "Ce livreur n’est pas encore autorisé à faire des courses : ses documents (CNI et permis) doivent être validés par le super-admin." }, 409);
      }
      const targetOnline = await sql<{ is_online: boolean }[]>(
        `SELECT is_online FROM driver_availability WHERE restaurant_id = $1::uuid AND user_id = $2::uuid LIMIT 1`,
        [body.restaurantId, body.toDriverUserId],
      );
      if (!targetOnline[0]?.is_online) return c.json({ error: "Ce livreur n’est pas en ligne." }, 409);
      const targetActive = await sql<{ id: string }[]>(
        `SELECT id FROM orders WHERE restaurant_id = $1::uuid AND delivery_driver_id = $2::uuid AND order_type = 'delivery'
           AND (status = 'out_for_delivery' OR (status = 'ready' AND pickup_started_at IS NOT NULL)) LIMIT 1`,
        [body.restaurantId, body.toDriverUserId],
      );
      if (targetActive.length) return c.json({ error: "Ce livreur a déjà une course en cours. Choisis-en un autre." }, 409);
      const targetName = await sql<{ full_name: string }[]>(`SELECT full_name FROM users WHERE id = $1::uuid LIMIT 1`, [body.toDriverUserId]);
      const moved = await sql<{ id: string }[]>(
        `UPDATE orders SET delivery_driver_id = $3::uuid, delivery_driver_name = $4,
                pickup_started_at = CASE WHEN status = 'ready' THEN NULL ELSE pickup_started_at END, updated_at = NOW()
         WHERE restaurant_id = $1::uuid AND delivery_driver_id = $2::uuid AND order_type = 'delivery'
           AND (status = 'out_for_delivery' OR (status = 'ready' AND pickup_started_at IS NOT NULL))
         RETURNING id`,
        [body.restaurantId, payload.sub, body.toDriverUserId, targetName[0]?.full_name ?? "Livreur"],
      );
      return c.json({ moved: moved.length });
    }
    if (actionRef === "delivery.myFinance") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ restaurantId?: string; from?: string; to?: string }>();
      if (!body.restaurantId) return c.json({ error: "Restaurant requis." }, 400);
      if (!(await requireDeliveryStaff(body.restaurantId, payload.sub))) return c.json({ error: "Réservé aux livreurs de ce restaurant." }, 403);
      const range = parseFinanceRange(body.from, body.to);
      if ("error" in range) return c.json({ error: range.error }, 400);
      const settings = await sql<{ pay_percent: number | null; provision_per_course_fcfa: number }[]>(
        `SELECT pay_percent, provision_per_course_fcfa FROM driver_pay_settings WHERE restaurant_id = $1::uuid AND user_id = $2::uuid LIMIT 1`,
        [body.restaurantId, payload.sub],
      );
      const dayRows = await sql<{
        day: string; deliveries: number; fees: number | string; share: number | string; provision: number | string;
        cash: number | string; distance_m: number | string;
      }[]>(
        `SELECT to_char((COALESCE(delivered_at, updated_at) AT TIME ZONE 'Africa/Douala')::date, 'YYYY-MM-DD') AS day,
                COUNT(*)::int AS deliveries,
                COALESCE(SUM(COALESCE(delivery_fee_fcfa,0)+COALESCE(delivery_surcharge_fcfa,0)),0)::bigint AS fees,
                COALESCE(SUM(COALESCE(driver_earning_fcfa,0)),0)::bigint AS share,
                COALESCE(SUM(COALESCE(driver_provision_fcfa,0)),0)::bigint AS provision,
                COALESCE(SUM(CASE WHEN payment_method = 'cash' THEN total_fcfa ELSE 0 END),0)::bigint AS cash,
                COALESCE(SUM(COALESCE(route_distance_m,0)),0)::bigint AS distance_m
         FROM orders
         WHERE restaurant_id = $1::uuid AND order_type = 'delivery' AND status = 'delivered' AND delivery_driver_id = $2::uuid
           AND (COALESCE(delivered_at, updated_at) AT TIME ZONE 'Africa/Douala')::date BETWEEN $3::date AND $4::date
         GROUP BY 1 ORDER BY 1 ASC`,
        [body.restaurantId, payload.sub, range.from, range.to],
      );
      const expenseRows = await sql<{
        id: string; category: string; amount_fcfa: number; note: string | null; receipt_photo: string | null; spent_at: string; created_at: string;
      }[]>(
        `SELECT id, category, amount_fcfa, note, receipt_photo, to_char(spent_at, 'YYYY-MM-DD') AS spent_at, created_at
         FROM driver_expenses WHERE restaurant_id = $1::uuid AND user_id = $2::uuid AND spent_at BETWEEN $3::date AND $4::date
         ORDER BY spent_at DESC, created_at DESC LIMIT 200`,
        [body.restaurantId, payload.sub, range.from, range.to],
      );
      const dayMap = new Map<string, { date: string; deliveries: number; feesFcfa: number; shareFcfa: number; provisionFcfa: number; expensesFcfa: number; netFcfa: number; cashCollectedFcfa: number; distanceKm: number }>();
      const ensureDay = (date: string) => {
        let entry = dayMap.get(date);
        if (!entry) {
          entry = { date, deliveries: 0, feesFcfa: 0, shareFcfa: 0, provisionFcfa: 0, expensesFcfa: 0, netFcfa: 0, cashCollectedFcfa: 0, distanceKm: 0 };
          dayMap.set(date, entry);
        }
        return entry;
      };
      for (const row of dayRows) {
        const entry = ensureDay(row.day);
        entry.deliveries = Number(row.deliveries ?? 0);
        entry.feesFcfa = Number(row.fees ?? 0);
        entry.shareFcfa = Number(row.share ?? 0);
        entry.provisionFcfa = Number(row.provision ?? 0);
        entry.cashCollectedFcfa = Number(row.cash ?? 0);
        entry.distanceKm = Math.round((Number(row.distance_m ?? 0) / 1000) * 10) / 10;
      }
      for (const expense of expenseRows) ensureDay(expense.spent_at).expensesFcfa += Number(expense.amount_fcfa ?? 0);
      const days = [...dayMap.values()].map((day) => ({ ...day, netFcfa: day.shareFcfa - day.expensesFcfa })).sort((a, b) => (a.date < b.date ? -1 : 1));
      const totals = {
        deliveries: days.reduce((sum, d) => sum + d.deliveries, 0),
        feesFcfa: days.reduce((sum, d) => sum + d.feesFcfa, 0),
        shareFcfa: days.reduce((sum, d) => sum + d.shareFcfa, 0),
        provisionFcfa: days.reduce((sum, d) => sum + d.provisionFcfa, 0),
        expensesFcfa: days.reduce((sum, d) => sum + d.expensesFcfa, 0),
        netFcfa: days.reduce((sum, d) => sum + d.netFcfa, 0),
        cashCollectedFcfa: days.reduce((sum, d) => sum + d.cashCollectedFcfa, 0),
        distanceKm: Math.round(days.reduce((sum, d) => sum + d.distanceKm, 0) * 10) / 10,
      };
      return c.json({
        from: range.from,
        to: range.to,
        payPercent: settings[0]?.pay_percent == null ? null : Number(settings[0].pay_percent),
        provisionPerCourseFcfa: Number(settings[0]?.provision_per_course_fcfa ?? 50),
        totals: { ...totals, restaurantShareFcfa: totals.feesFcfa - totals.shareFcfa },
        days,
        expenses: expenseRows.map((e) => ({
          id: e.id, category: e.category, amountFcfa: Number(e.amount_fcfa), note: e.note,
          receiptPhoto: e.receipt_photo, spentAt: e.spent_at, createdAt: e.created_at,
        })),
      });
    }
    if (actionRef === "delivery.financeReport") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ restaurantId?: string; from?: string; to?: string }>();
      if (!body.restaurantId) return c.json({ error: "Restaurant requis." }, 400);
      if (!(await requireDeliverySupervisor(body.restaurantId, payload.sub))) return c.json({ error: "Rapport réservé au propriétaire et au manager." }, 403);
      const range = parseFinanceRange(body.from, body.to);
      if ("error" in range) return c.json({ error: range.error }, 400);
      const driverRows = await sql<{
        id: string; full_name: string; phone: string | null; pay_percent: number | null; provision_per_course_fcfa: number;
      }[]>(
        `SELECT rs.user_id::text AS id, u.full_name, u.phone, ps.pay_percent, COALESCE(ps.provision_per_course_fcfa, 50)::int AS provision_per_course_fcfa
         FROM restaurant_staff rs JOIN users u ON u.id = rs.user_id
         LEFT JOIN driver_pay_settings ps ON ps.restaurant_id = rs.restaurant_id AND ps.user_id = rs.user_id
         WHERE rs.restaurant_id = $1::uuid AND rs.role = 'delivery' AND rs.deleted_at IS NULL
         ORDER BY u.full_name`,
        [body.restaurantId],
      );
      const dayRows = await sql<{
        driver_id: string; day: string; deliveries: number; fees: number | string; share: number | string;
        provision: number | string; cash: number | string; distance_m: number | string;
      }[]>(
        `SELECT delivery_driver_id::text AS driver_id,
                to_char((COALESCE(delivered_at, updated_at) AT TIME ZONE 'Africa/Douala')::date, 'YYYY-MM-DD') AS day,
                COUNT(*)::int AS deliveries,
                COALESCE(SUM(COALESCE(delivery_fee_fcfa,0)+COALESCE(delivery_surcharge_fcfa,0)),0)::bigint AS fees,
                COALESCE(SUM(COALESCE(driver_earning_fcfa,0)),0)::bigint AS share,
                COALESCE(SUM(COALESCE(driver_provision_fcfa,0)),0)::bigint AS provision,
                COALESCE(SUM(CASE WHEN payment_method = 'cash' THEN total_fcfa ELSE 0 END),0)::bigint AS cash,
                COALESCE(SUM(COALESCE(route_distance_m,0)),0)::bigint AS distance_m
         FROM orders
         WHERE restaurant_id = $1::uuid AND order_type = 'delivery' AND status = 'delivered' AND delivery_driver_id IS NOT NULL
           AND (COALESCE(delivered_at, updated_at) AT TIME ZONE 'Africa/Douala')::date BETWEEN $2::date AND $3::date
         GROUP BY 1, 2`,
        [body.restaurantId, range.from, range.to],
      );
      const expenseRows = await sql<{ user_id: string; total: number | string }[]>(
        `SELECT user_id::text AS user_id, COALESCE(SUM(amount_fcfa),0)::bigint AS total
         FROM driver_expenses WHERE restaurant_id = $1::uuid AND spent_at BETWEEN $2::date AND $3::date GROUP BY 1`,
        [body.restaurantId, range.from, range.to],
      );
      const handoverRows = await sql<{
        id: string; driver_id: string; driver_name: string | null; amount_fcfa: number; note: string | null;
        created_at: string; confirmed_at: string | null; confirmed_by_name: string | null;
      }[]>(
        `SELECT h.id, h.driver_id::text AS driver_id, u.full_name AS driver_name, h.amount_fcfa, h.note, h.created_at, h.confirmed_at, cu.full_name AS confirmed_by_name
         FROM driver_cash_handovers h JOIN users u ON u.id = h.driver_id LEFT JOIN users cu ON cu.id = h.confirmed_by
         WHERE h.restaurant_id = $1::uuid ORDER BY h.created_at DESC LIMIT 60`,
        [body.restaurantId],
      ).catch(() => []);
      const stats = new Map<string, { deliveries: number; feesFcfa: number; shareFcfa: number; provisionFcfa: number; cashCollectedFcfa: number; distanceKm: number }>();
      for (const row of dayRows) {
        const entry = stats.get(row.driver_id) ?? { deliveries: 0, feesFcfa: 0, shareFcfa: 0, provisionFcfa: 0, cashCollectedFcfa: 0, distanceKm: 0 };
        entry.deliveries += Number(row.deliveries ?? 0);
        entry.feesFcfa += Number(row.fees ?? 0);
        entry.shareFcfa += Number(row.share ?? 0);
        entry.provisionFcfa += Number(row.provision ?? 0);
        entry.cashCollectedFcfa += Number(row.cash ?? 0);
        entry.distanceKm += Number(row.distance_m ?? 0) / 1000;
        stats.set(row.driver_id, entry);
      }
      const expenseMap = new Map(expenseRows.map((row) => [row.user_id, Number(row.total ?? 0)]));
      const drivers = driverRows.map((driver) => {
        const entry = stats.get(driver.id) ?? { deliveries: 0, feesFcfa: 0, shareFcfa: 0, provisionFcfa: 0, cashCollectedFcfa: 0, distanceKm: 0 };
        const expensesFcfa = expenseMap.get(driver.id) ?? 0;
        return {
          userId: driver.id, fullName: driver.full_name, phone: driver.phone,
          payPercent: driver.pay_percent == null ? null : Number(driver.pay_percent),
          provisionPerCourseFcfa: Number(driver.provision_per_course_fcfa ?? 50),
          ...entry,
          distanceKm: Math.round(entry.distanceKm * 10) / 10,
          restaurantShareFcfa: entry.feesFcfa - entry.shareFcfa,
          expensesFcfa,
          netFcfa: entry.shareFcfa - expensesFcfa,
        };
      });
      const totals = {
        deliveries: drivers.reduce((sum, d) => sum + d.deliveries, 0),
        feesFcfa: drivers.reduce((sum, d) => sum + d.feesFcfa, 0),
        shareFcfa: drivers.reduce((sum, d) => sum + d.shareFcfa, 0),
        provisionFcfa: drivers.reduce((sum, d) => sum + d.provisionFcfa, 0),
        restaurantShareFcfa: drivers.reduce((sum, d) => sum + d.restaurantShareFcfa, 0),
        expensesFcfa: drivers.reduce((sum, d) => sum + d.expensesFcfa, 0),
        netFcfa: drivers.reduce((sum, d) => sum + d.netFcfa, 0),
        cashCollectedFcfa: drivers.reduce((sum, d) => sum + d.cashCollectedFcfa, 0),
      };
      return c.json({
        from: range.from, to: range.to, drivers, totals,
        handovers: handoverRows.map((h) => ({
          id: h.id, driverId: h.driver_id, driverName: h.driver_name, amountFcfa: Number(h.amount_fcfa),
          note: h.note, createdAt: h.created_at, confirmedAt: h.confirmed_at, confirmedByName: h.confirmed_by_name,
        })),
      });
    }
    if (actionRef === "delivery.setDriverPay") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ restaurantId?: string; driverUserId?: string; payPercent?: number | null; provisionPerCourseFcfa?: number }>();
      if (!body.restaurantId || !body.driverUserId) return c.json({ error: "Restaurant et livreur requis." }, 400);
      if (!(await requireDeliverySupervisor(body.restaurantId, payload.sub))) return c.json({ error: "Réservé au propriétaire et au manager." }, 403);
      const target = await sql<{ id: string }[]>(
        `SELECT id FROM restaurant_staff WHERE restaurant_id = $1::uuid AND user_id = $2::uuid AND role = 'delivery' AND deleted_at IS NULL LIMIT 1`,
        [body.restaurantId, body.driverUserId],
      );
      if (!target.length) return c.json({ error: "Livreur introuvable dans ce restaurant." }, 404);
      let payPercent: number | null = null;
      if (body.payPercent !== null && body.payPercent !== undefined) {
        const value = Number(body.payPercent);
        if (!Number.isFinite(value) || value < 0 || value > 100) return c.json({ error: "Le pourcentage doit être entre 0 et 100 (ou vide pour 100 %)." }, 400);
        payPercent = Math.round(value);
      }
      const provision = body.provisionPerCourseFcfa === undefined
        ? 50
        : Math.max(0, Math.min(10000, Math.round(Number(body.provisionPerCourseFcfa) || 0)));
      await sql(
        `INSERT INTO driver_pay_settings (restaurant_id, user_id, pay_percent, provision_per_course_fcfa, updated_by, updated_at)
         VALUES ($1::uuid, $2::uuid, $3, $4, $5::uuid, NOW())
         ON CONFLICT (restaurant_id, user_id) DO UPDATE SET
           pay_percent = EXCLUDED.pay_percent, provision_per_course_fcfa = EXCLUDED.provision_per_course_fcfa,
           updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
        [body.restaurantId, body.driverUserId, payPercent, provision, payload.sub],
      );
      await sql(
        `INSERT INTO audit_logs (restaurant_id, user_id, action, target_entity, metadata) VALUES ($1::uuid, $2::uuid, 'SET_DRIVER_PAY', 'restaurant_staff', $3)`,
        [body.restaurantId, payload.sub, JSON.stringify({ driverUserId: body.driverUserId, payPercent, provision })],
      ).catch(() => undefined);
      return c.json({ ok: true, payPercent, provisionPerCourseFcfa: provision });
    }
    if (actionRef === "delivery.addExpense") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ restaurantId?: string; category?: string; amountFcfa?: number; note?: string; spentAt?: string; receiptPhoto?: string | null }>();
      if (!body.restaurantId) return c.json({ error: "Restaurant requis." }, 400);
      if (!(await requireDeliveryStaff(body.restaurantId, payload.sub))) return c.json({ error: "Réservé aux livreurs de ce restaurant." }, 403);
      const category = ["fuel", "food", "maintenance", "other"].includes(body.category ?? "") ? body.category! : null;
      if (!category) return c.json({ error: "Catégorie de dépense invalide." }, 400);
      const amount = Math.round(Number(body.amountFcfa));
      if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000) return c.json({ error: "Montant invalide (entre 1 et 1 000 000 FCFA)." }, 400);
      const spentAt = body.spentAt && /^\d{4}-\d{2}-\d{2}$/.test(body.spentAt) && !Number.isNaN(Date.parse(body.spentAt))
        ? body.spentAt : doualaDate();
      const receipt = typeof body.receiptPhoto === "string" && body.receiptPhoto.length <= 400_000
        && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(body.receiptPhoto) ? body.receiptPhoto : null;
      const rows = await sql<{ id: string; category: string; amount_fcfa: number; note: string | null; spent_at: string; created_at: string }[]>(
        `INSERT INTO driver_expenses (restaurant_id, user_id, category, amount_fcfa, note, receipt_photo, spent_at)
         VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7::date)
         RETURNING id, category, amount_fcfa, note, to_char(spent_at, 'YYYY-MM-DD') AS spent_at, created_at`,
        [body.restaurantId, payload.sub, category, amount, body.note?.trim().slice(0, 300) || null, receipt, spentAt],
      );
      return c.json({ ok: true, expense: { id: rows[0].id, category: rows[0].category, amountFcfa: Number(rows[0].amount_fcfa), note: rows[0].note, spentAt: rows[0].spent_at, createdAt: rows[0].created_at } });
    }
    if (actionRef === "delivery.deleteExpense") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ id?: string }>();
      if (!body.id) return c.json({ error: "Dépense requise." }, 400);
      const rows = await sql<{ user_id: string; restaurant_id: string }[]>(
        `SELECT user_id::text AS user_id, restaurant_id::text AS restaurant_id FROM driver_expenses WHERE id = $1::uuid LIMIT 1`, [body.id],
      );
      if (!rows[0]) return c.json({ error: "Dépense introuvable." }, 404);
      if (rows[0].user_id !== payload.sub && !(await requireDeliverySupervisor(rows[0].restaurant_id, payload.sub))) {
        return c.json({ error: "Tu peux seulement supprimer tes propres dépenses." }, 403);
      }
      await sql(`DELETE FROM driver_expenses WHERE id = $1::uuid`, [body.id]);
      return c.json({ ok: true });
    }
    if (actionRef === "delivery.declareHandover") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ restaurantId?: string; amountFcfa?: number; note?: string }>();
      if (!body.restaurantId) return c.json({ error: "Restaurant requis." }, 400);
      if (!(await requireDeliveryStaff(body.restaurantId, payload.sub))) return c.json({ error: "Réservé aux livreurs de ce restaurant." }, 403);
      const amount = Math.round(Number(body.amountFcfa));
      if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000) return c.json({ error: "Montant invalide (entre 1 et 1 000 000 FCFA)." }, 400);
      const openRows = await sql<{ id: string }[]>(
        `SELECT id FROM driver_sessions WHERE restaurant_id = $1::uuid AND driver_id = $2::uuid AND status = 'open' ORDER BY started_at DESC LIMIT 1`,
        [body.restaurantId, payload.sub],
      );
      const rows = await sql<{ id: string; amount_fcfa: number; note: string | null; created_at: string }[]>(
        `INSERT INTO driver_cash_handovers (restaurant_id, driver_id, session_id, amount_fcfa, note, created_by)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $2::uuid)
         RETURNING id, amount_fcfa, note, created_at`,
        [body.restaurantId, payload.sub, openRows[0]?.id ?? null, amount, body.note?.trim().slice(0, 300) || null],
      );
      return c.json({ ok: true, handover: { id: rows[0].id, amountFcfa: Number(rows[0].amount_fcfa), note: rows[0].note, createdAt: rows[0].created_at } });
    }
    if (actionRef === "delivery.confirmHandover") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ restaurantId?: string; handoverId?: string }>();
      if (!body.restaurantId || !body.handoverId) return c.json({ error: "Restaurant et remise requis." }, 400);
      if (!(await requireDeliverySupervisor(body.restaurantId, payload.sub))) return c.json({ error: "Réservé au propriétaire et au manager." }, 403);
      const rows = await sql<{ id: string; confirmed_at: string }[]>(
        `UPDATE driver_cash_handovers SET confirmed_at = COALESCE(confirmed_at, NOW()), confirmed_by = COALESCE(confirmed_by, $3::uuid)
         WHERE id = $2::uuid AND restaurant_id = $1::uuid RETURNING id, confirmed_at`,
        [body.restaurantId, body.handoverId, payload.sub],
      );
      if (!rows[0]) return c.json({ error: "Remise introuvable." }, 404);
      return c.json({ ok: true, confirmedAt: rows[0].confirmed_at });
    }
    if (actionRef === "delivery.myProfile" || actionRef === "delivery.driverProfile") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ restaurantId?: string; driverUserId?: string }>();
      let targetId = payload.sub;
      if (actionRef === "delivery.driverProfile") {
        if (!body.restaurantId || !body.driverUserId) return c.json({ error: "Restaurant et livreur requis." }, 400);
        if (!(await requireDeliverySupervisor(body.restaurantId, payload.sub))) return c.json({ error: "Réservé au propriétaire et au manager." }, 403);
        if (!(await requireDeliveryStaff(body.restaurantId, body.driverUserId))) return c.json({ error: "Livreur introuvable dans ce restaurant." }, 404);
        targetId = body.driverUserId;
      }
      const userRows = await sql<{ full_name: string; email: string | null; phone: string | null; avatar_url: string | null }[]>(
        `SELECT full_name, email, phone, avatar_url FROM users WHERE id = $1::uuid LIMIT 1`, [targetId],
      );
      if (!userRows[0]) return c.json({ error: "Compte introuvable." }, 404);
      const profileRows = await sql<{
        city: string; districts: string | null; vehicle_type: string; vehicle_model: string | null; vehicle_plate: string | null;
        id_number: string | null; id_expiry: string | null; cni_photo: string | null;
        license_number: string | null; license_expiry: string | null; license_photo: string | null;
        insurance_expiry: string | null; technical_control_expiry: string | null; vignette_expiry: string | null;
        is_approved: boolean; approved_at: string | null; approval_note: string | null;
      }[]>(
        `SELECT city, districts, vehicle_type, vehicle_model, vehicle_plate, id_number, id_expiry::text AS id_expiry, cni_photo,
                license_number, license_expiry::text AS license_expiry, license_photo,
                insurance_expiry::text, technical_control_expiry::text, vignette_expiry::text,
                COALESCE(is_approved, false) AS is_approved, approved_at, approval_note
         FROM driver_profiles WHERE user_id = $1::uuid LIMIT 1`, [targetId],
      );
      const memberships = await sql<{
        restaurant_id: string; restaurant_name: string; role: string; pay_percent: number | null; provision_per_course_fcfa: number;
      }[]>(
        `SELECT rs.restaurant_id::text AS restaurant_id, r.name AS restaurant_name, rs.role::text AS role,
                ps.pay_percent, COALESCE(ps.provision_per_course_fcfa, 50)::int AS provision_per_course_fcfa
         FROM restaurant_staff rs JOIN restaurants r ON r.id = rs.restaurant_id
         LEFT JOIN driver_pay_settings ps ON ps.restaurant_id = rs.restaurant_id AND ps.user_id = rs.user_id
         WHERE rs.user_id = $1::uuid AND rs.deleted_at IS NULL AND r.deleted_at IS NULL ORDER BY r.name`, [targetId],
      );
      const profile = profileRows[0] ?? null;
      const docs = evaluateDriverDocuments(profile);
      const isApproved = Boolean(profile?.is_approved) && docs.documentsComplete;
      return c.json({
        user: { fullName: userRows[0].full_name, email: userRows[0].email, phone: userRows[0].phone, avatarUrl: userRows[0].avatar_url },
        profile: profile ? {
          city: profile.city, districts: profile.districts, vehicleType: profile.vehicle_type, vehicleModel: profile.vehicle_model,
          vehiclePlate: profile.vehicle_plate, idNumber: profile.id_number, idExpiry: profile.id_expiry, cniPhoto: profile.cni_photo,
          licenseNumber: profile.license_number, licenseExpiry: profile.license_expiry, licensePhoto: profile.license_photo,
          insuranceExpiry: profile.insurance_expiry, technicalControlExpiry: profile.technical_control_expiry, vignetteExpiry: profile.vignette_expiry,
        } : null,
        isApproved,
        documentsComplete: docs.documentsComplete,
        missingDocuments: docs.missingDocuments,
        approvedAt: isApproved ? profile?.approved_at ?? null : null,
        approvalNote: profile?.approval_note ?? null,
        memberships: memberships.map((m) => ({
          restaurantId: m.restaurant_id, restaurantName: m.restaurant_name, role: m.role,
          payPercent: m.pay_percent == null ? null : Number(m.pay_percent), provisionPerCourseFcfa: Number(m.provision_per_course_fcfa),
        })),
        isDriverAccount: Boolean(profile) || memberships.some((m) => m.role === "delivery"),
      });
    }
    if (actionRef === "delivery.updateMyProfile") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{
        fullName?: string; phone?: string | null; city?: string; districts?: string | null; vehicleType?: string;
        vehicleModel?: string | null; vehiclePlate?: string | null; idNumber?: string | null; idExpiry?: string | null; cniPhoto?: string | null;
        licenseNumber?: string | null; licenseExpiry?: string | null; licensePhoto?: string | null;
        insuranceExpiry?: string | null; technicalControlExpiry?: string | null; vignetteExpiry?: string | null;
      }>();
      const dateOrNull = (value: unknown) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)) ? value : null;
      const photoOrNull = (value: unknown, label: string): { ok: true; value: string | null } | { ok: false; error: string } => {
        if (value === undefined || value === null || value === "") return { ok: true, value: null };
        if (typeof value === "string" && value.length <= 450_000 && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(value)) {
          return { ok: true, value };
        }
        return { ok: false, error: `Photo ${label} invalide (image trop lourde ou format non accepté).` };
      };
      const existing = await sql<{
        full_name: string; phone: string | null; city: string | null; districts: string | null; vehicle_type: string | null;
        vehicle_model: string | null; vehicle_plate: string | null; id_number: string | null; id_expiry: string | null; cni_photo: string | null;
        license_number: string | null; license_expiry: string | null; license_photo: string | null;
        insurance_expiry: string | null; technical_control_expiry: string | null; vignette_expiry: string | null;
        is_approved: boolean; approved_at: string | null; approved_by: string | null; approval_note: string | null;
      }[]>(
        `SELECT u.full_name, u.phone, p.city, p.districts, p.vehicle_type, p.vehicle_model, p.vehicle_plate, p.id_number,
                p.id_expiry::text AS id_expiry, p.cni_photo, p.license_number, p.license_expiry::text AS license_expiry, p.license_photo,
                p.insurance_expiry::text, p.technical_control_expiry::text, p.vignette_expiry::text,
                COALESCE(p.is_approved, false) AS is_approved, p.approved_at, p.approved_by::text AS approved_by, p.approval_note
         FROM users u LEFT JOIN driver_profiles p ON p.user_id = u.id WHERE u.id = $1::uuid LIMIT 1`,
        [payload.sub],
      );
      if (!existing[0]) return c.json({ error: "Compte introuvable." }, 404);
      const fullName = body.fullName !== undefined ? body.fullName.trim() : existing[0].full_name;
      if (fullName.length < 2 || fullName.length > 120) return c.json({ error: "Nom invalide." }, 400);
      const phone = body.phone !== undefined ? (body.phone?.trim() || null) : existing[0].phone;
      if (phone && phone.replace(/\D/g, "").length < 9) return c.json({ error: "Numéro de téléphone invalide." }, 400);
      const allowedVehicles = ["moto", "voiture", "velo", "tricycle"];
      const vehicleType = body.vehicleType && allowedVehicles.includes(body.vehicleType) ? body.vehicleType : (existing[0].vehicle_type ?? "moto");
      try {
        await sql(
          `UPDATE users SET full_name = $2, phone = $3 WHERE id = $1::uuid`,
          [payload.sub, fullName, phone],
        );
      } catch (error: unknown) {
        if ((error as { code?: string })?.code === "23505") return c.json({ error: "Ce numéro de téléphone est déjà utilisé." }, 409);
        throw error;
      }
      const cniPhotoResult = photoOrNull(body.cniPhoto, "de la CNI");
      if (!cniPhotoResult.ok) return c.json({ error: cniPhotoResult.error }, 400);
      const licensePhotoResult = photoOrNull(body.licensePhoto, "du permis");
      if (!licensePhotoResult.ok) return c.json({ error: licensePhotoResult.error }, 400);
      const nextIdNumber = (body.idNumber !== undefined ? body.idNumber?.trim() || null : existing[0].id_number)?.slice(0, 80) ?? null;
      const nextIdExpiry = body.idExpiry !== undefined ? dateOrNull(body.idExpiry) : existing[0].id_expiry;
      const nextCniPhoto = body.cniPhoto !== undefined ? cniPhotoResult.value : existing[0].cni_photo;
      const nextLicenseNumber = (body.licenseNumber !== undefined ? body.licenseNumber?.trim() || null : existing[0].license_number)?.slice(0, 80) ?? null;
      const nextLicenseExpiry = body.licenseExpiry !== undefined ? dateOrNull(body.licenseExpiry) : existing[0].license_expiry;
      const nextLicensePhoto = body.licensePhoto !== undefined ? licensePhotoResult.value : existing[0].license_photo;
      const documentsChanged = nextIdNumber !== existing[0].id_number || nextIdExpiry !== existing[0].id_expiry || nextCniPhoto !== existing[0].cni_photo
        || nextLicenseNumber !== existing[0].license_number || nextLicenseExpiry !== existing[0].license_expiry || nextLicensePhoto !== existing[0].license_photo;
      const approvalReset = documentsChanged && Boolean(existing[0].is_approved);
      await sql(
        `INSERT INTO driver_profiles (user_id, city, districts, vehicle_type, vehicle_model, vehicle_plate, id_number, id_expiry, cni_photo,
                                      license_number, license_expiry, license_photo, insurance_expiry, technical_control_expiry, vignette_expiry, updated_at)
         VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8::date, $9, $10, $11::date, $12, $13::date, $14::date, $15::date, NOW())
         ON CONFLICT (user_id) DO UPDATE SET
           city = EXCLUDED.city, districts = EXCLUDED.districts, vehicle_type = EXCLUDED.vehicle_type,
           vehicle_model = EXCLUDED.vehicle_model, vehicle_plate = EXCLUDED.vehicle_plate, id_number = EXCLUDED.id_number,
           id_expiry = EXCLUDED.id_expiry, cni_photo = EXCLUDED.cni_photo,
           license_number = EXCLUDED.license_number, license_expiry = EXCLUDED.license_expiry, license_photo = EXCLUDED.license_photo,
           insurance_expiry = EXCLUDED.insurance_expiry, technical_control_expiry = EXCLUDED.technical_control_expiry,
           vignette_expiry = EXCLUDED.vignette_expiry, updated_at = NOW()`,
        [
          payload.sub,
          (body.city !== undefined ? body.city.trim() : (existing[0].city ?? "")).slice(0, 120),
          (body.districts !== undefined ? body.districts?.trim() || null : existing[0].districts)?.slice(0, 400) ?? null,
          vehicleType,
          (body.vehicleModel !== undefined ? body.vehicleModel?.trim() || null : existing[0].vehicle_model)?.slice(0, 120) ?? null,
          (body.vehiclePlate !== undefined ? body.vehiclePlate?.trim() || null : existing[0].vehicle_plate)?.slice(0, 40) ?? null,
          nextIdNumber, nextIdExpiry, nextCniPhoto,
          nextLicenseNumber, nextLicenseExpiry, nextLicensePhoto,
          body.insuranceExpiry !== undefined ? dateOrNull(body.insuranceExpiry) : existing[0].insurance_expiry,
          body.technicalControlExpiry !== undefined ? dateOrNull(body.technicalControlExpiry) : existing[0].technical_control_expiry,
          body.vignetteExpiry !== undefined ? dateOrNull(body.vignetteExpiry) : existing[0].vignette_expiry,
        ],
      );
      if (approvalReset) {
        // Toute modification des documents obligatoires annule la validation : seul le super-admin peut revalider.
        await sql(
          `UPDATE driver_profiles SET is_approved = false, approved_at = NULL, approved_by = NULL, approval_note = NULL WHERE user_id = $1::uuid`,
          [payload.sub],
        ).catch(() => undefined);
        await sql(
          `UPDATE driver_availability SET is_online = false, updated_at = NOW() WHERE user_id = $1::uuid`,
          [payload.sub],
        ).catch(() => undefined);
        await sql(
          `UPDATE driver_sessions SET status = 'closed', ended_at = COALESCE(ended_at, NOW()), closing_note = 'Documents modifiés — validation à refaire'
           WHERE driver_id = $1::uuid AND status = 'open'`,
          [payload.sub],
        ).catch(() => undefined);
      }
      const verification = await getDriverVerification(payload.sub);
      return c.json({ ok: true, approvalReset, ...verification });
    }

    /* ── plans ── */
    if (actionRef === "plans.ensureDefaults" || actionRef === "plans.ensure" || actionRef === "plans.sync") return c.json({ ok: true });
    if (actionRef === "plans.effective") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{restaurantId?:string}>();
      let planOwnerId = payload.sub;
      if (body.restaurantId) {
        const access = await sql<{owner_id:string;role:string|null}[]>(`SELECT r.owner_id,rs.role::text AS role FROM restaurants r
          LEFT JOIN restaurant_staff rs ON rs.restaurant_id=r.id AND rs.user_id=$2::uuid AND rs.deleted_at IS NULL
          WHERE r.id=$1::uuid AND r.deleted_at IS NULL AND r.is_active=true LIMIT 1`,[body.restaurantId,payload.sub]);
        if (!access[0] || (access[0].owner_id!==payload.sub && access[0].role!=="manager")) return c.json({error:"Accès aux informations de l’abonnement refusé."},403);
        planOwnerId = access[0].owner_id;
      }
      return c.json(await buildEffectivePlan(planOwnerId));
    }

    /* ── dashboard.ownerBootstrap ── */
    // Un seul appel pour les blocs légers du premier écran : restaurants,
    // plan et équipe. Les blocs lourds (indicateurs, commandes) gardent leur
    // propre appel, pour qu'un bloc lent ne bloque pas les autres.
    if (actionRef === "dashboard.ownerBootstrap") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ restaurantId?: string }>();
      const restaurants = await listMyRestaurants(payload.sub) as { id: string }[];
      const wantedId = body.restaurantId && restaurants.some((restaurant) => restaurant.id === body.restaurantId)
        ? body.restaurantId
        : restaurants[0]?.id ?? null;
      if (!wantedId) {
        return c.json({ restaurantId: null, restaurants, plan: await buildEffectivePlan(payload.sub), members: [] });
      }
      const access = (await sql<{ owner_id: string; role: string | null }[]>(
        `SELECT r.owner_id, rs.role::text AS role FROM restaurants r
         LEFT JOIN restaurant_staff rs ON rs.restaurant_id = r.id AND rs.user_id = $2::uuid AND rs.deleted_at IS NULL
         WHERE r.id = $1::uuid AND r.deleted_at IS NULL AND r.is_active = true LIMIT 1`,
        [wantedId, payload.sub],
      ))[0];
      const allowed = Boolean(access && (access.owner_id === payload.sub || access.role === "manager"));
      const [plan, members] = await Promise.all([
        buildEffectivePlan(allowed && access ? access.owner_id : payload.sub),
        allowed ? listRestaurantMembers(wantedId) : Promise.resolve([]),
      ]);
      return c.json({ restaurantId: wantedId, restaurants, plan, members });
    }

    /* ── demoSeed ── */
    if (actionRef === "demoSeed.seedForCurrentUser") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const userRows = await sql<{ global_role: string }[]>(`SELECT global_role FROM users WHERE id = $1::uuid`, [payload.sub]);
      if (!userRows[0] || userRows[0].global_role !== "owner") return c.json({ error: "Seul le propriétaire peut charger les données de démonstration." }, 403);
      const ownerPlan = await getOwnerPlan(payload.sub);
      if (!ownerPlan || !isPlanActive(ownerPlan)) {
        return c.json({ error: "Aucun abonnement actif. Le compte est en lecture seule." }, 403);
      }
      const restaurantCount = await sql<{ count: number }[]>(
        `SELECT COUNT(*)::int AS count FROM restaurants WHERE owner_id = $1::uuid AND deleted_at IS NULL`,
        [payload.sub],
      );
      if (ownerPlan.max_restaurants != null && ownerPlan.max_restaurants >= 0
        && restaurantCount[0].count >= ownerPlan.max_restaurants) {
        return c.json({ error: `La limite de votre abonnement est de ${ownerPlan.max_restaurants} restaurant(s).` }, 403);
      }
      if (ownerPlan.max_tables_per_restaurant != null && ownerPlan.max_tables_per_restaurant >= 0
        && ownerPlan.max_tables_per_restaurant < 6) {
        return c.json({ error: "La démo nécessite au moins 6 tables par restaurant." }, 403);
      }
      // Restaurant 1
      const r1 = await sql<{ id: string }[]>(`INSERT INTO restaurants (owner_id, name, description, address, phone) VALUES ($1::uuid, 'Chez Maman — Grillades & Spécialités', 'Cuisine authentique camerounaise.', 'Avenue Kennedy — Yaoundé', '+237 690 00 00 01') RETURNING id`, [payload.sub]);
      const r1Id = r1[0].id;
      const r1Cat1 = await sql<{ id: string }[]>(`INSERT INTO menu_categories (restaurant_id, name, display_order) VALUES ($1::uuid, 'Plats Chauds', 1) RETURNING id`, [r1Id]);
      const r1Cat2 = await sql<{ id: string }[]>(`INSERT INTO menu_categories (restaurant_id, name, display_order) VALUES ($1::uuid, 'Boissons & Jus', 2) RETURNING id`, [r1Id]);
      await sql(`INSERT INTO menu_items (restaurant_id, category_id, name, description, price_fcfa) VALUES ($1::uuid, $2::uuid, 'Poulet DG Royal', 'Poulet mijoté aux plantains mûrs', 4500)`, [r1Id, r1Cat1[0].id]);
      await sql(`INSERT INTO menu_items (restaurant_id, category_id, name, description, price_fcfa) VALUES ($1::uuid, $2::uuid, 'Ndolé Viande & Crevettes', 'Feuilles de ndolé, crevettes fraîches et bœuf', 4000)`, [r1Id, r1Cat1[0].id]);
      await sql(`INSERT INTO menu_items (restaurant_id, category_id, name, description, price_fcfa) VALUES ($1::uuid, $2::uuid, 'Jus de Foléré Maison', 'Fleurs d hibiscus fraîches et menthe', 1000)`, [r1Id, r1Cat2[0].id]);
      for (let i = 1; i <= 6; i++) await sql(`INSERT INTO restaurant_tables (restaurant_id, table_number, capacity, status) VALUES ($1::uuid, $2, 4, $3)`, [r1Id, `Table ${i}`, i <= 2 ? "occupied" : "free"]);
      await sql(`INSERT INTO orders (restaurant_id, order_type, customer_name, subtotal_fcfa, total_fcfa, payment_method, status, payment_status, created_at) VALUES ($1::uuid, 'dine_in', 'Serge M.', 9500, 9500, 'om', 'completed', 'paid', NOW()), ($1::uuid, 'dine_in', 'Carine N.', 5500, 5500, 'cash', 'in_kitchen', 'pending', NOW()), ($1::uuid, 'dine_in', 'Dr. Kamga', 14500, 14500, 'cash', 'completed', 'paid', NOW() - INTERVAL '1 day')`, [r1Id]);
      return c.json({ ok: true, restaurantId: r1Id });
    }

    /* ── fallback ── */
    if (actionRef.includes(".get") || actionRef.includes(".list") || actionRef.endsWith("s")) return c.json([]);
    return c.json({});
  });

  return { app, ensureSchema };
}

/* ======================================================================
   Export pour Cloudflare Pages Functions et les tests
   ====================================================================== */
export { createApp as default };
