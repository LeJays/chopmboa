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
}

/* ======================================================================
   Factory : crée l'app Hono avec les variables d'environnement injectées
   On utilise une factory pour que chaque requête CF Workers reçoive ses
   propres bindings (DATABASE_URL, JWT_SECRET, etc.)
   ====================================================================== */
export function createApp(env: Env) {
  const app = new Hono();

  const databaseUrl = env.DATABASE_URL?.replace(/^"|"$/g, "");
  const jwtSecret = env.JWT_SECRET?.replace(/^"|"$/g, "");
  const vapidPublicKey = env.VAPID_PUBLIC_KEY?.replace(/^"|"$/g, "");
  const vapidPrivateKey = env.VAPID_PRIVATE_KEY?.replace(/^"|"$/g, "");
  const vapidEmail = env.VAPID_EMAIL?.replace(/^"|"$/g, "") ?? "mailto:admin@chopmboa.cm";

  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  if (!jwtSecret) throw new Error("JWT_SECRET is required");

  // Connexion Neon (compatible CF Workers via fetch)
  const sql = neon(databaseUrl);

  /* ====================================================================
     Web Push — uniquement en Node.js (web-push ne tourne pas sur CF Workers)
     En production CF, les push sont désactivés silencieusement.
     ==================================================================== */
  let webPushModule: typeof import("web-push") | null = null;
  // Chargement dynamique uniquement en Node.js
  if (typeof process !== "undefined" && process.versions?.node) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      webPushModule = require("web-push") as typeof import("web-push");
      if (vapidPublicKey && vapidPrivateKey && webPushModule) {
        webPushModule.setVapidDetails(vapidEmail, vapidPublicKey, vapidPrivateKey);
        console.log("Web Push VAPID configured.");
      }
    } catch {
      console.warn("web-push not available.");
    }
  }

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

  /* ====================================================================
     JWT custom — Web Crypto API HMAC-SHA256
     ==================================================================== */
  type TokenPayload = { sub: string; exp: number };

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

  /* ====================================================================
     Push notification helper (Node.js uniquement)
     ==================================================================== */
  const STATUS_PUSH_CONFIG: Record<string, { title: string; body: (name: string) => string; url: string }> = {
    ready: { title: "🍽️ Commande prête !", body: (n) => `${n} est prête à être servie.`, url: "/waiter" },
    in_kitchen: { title: "👨‍🍳 En préparation", body: (n) => `${n} est en cours de préparation.`, url: "/kitchen" },
    served: { title: "✅ Commande servie", body: (n) => `${n} a été servie avec succès.`, url: "/waiter" },
    delivered: { title: "🛵 Livraison effectuée", body: (n) => `${n} a été livrée.`, url: "/deliveries" },
  };

  async function sendOrderStatusPush(
    orderId: string, status: string, restaurantId: string,
    waiterId: string | null, customerName: string | null,
  ): Promise<void> {
    if (!webPushModule || !vapidPublicKey || !vapidPrivateKey) return;
    const config = STATUS_PUSH_CONFIG[status];
    if (!config) return;
    const label = customerName ? `CMD de ${customerName}` : `Commande`;
    try {
      const subsRes = await sql(
        `SELECT endpoint, p256dh, auth, user_id FROM push_subscriptions WHERE restaurant_id = $1`,
        [restaurantId]
      );
      const targetSubs = status === "ready" && waiterId
        ? subsRes.filter((s: { user_id: string }) => s.user_id === waiterId)
        : subsRes;
      const finalSubs = targetSubs.length > 0 ? targetSubs : subsRes;
      const payload = JSON.stringify({
        title: config.title, body: config.body(label), url: config.url,
        tag: `order-${orderId}-${status}`, data: { orderId, status },
      });
      await Promise.allSettled(
        finalSubs.map((sub: { endpoint: string; p256dh: string; auth: string }) =>
          webPushModule!.sendNotification(
            { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
            payload,
          ).catch(async (err: any) => {
            if (err?.statusCode === 410 || err?.statusCode === 404) {
              await sql(`DELETE FROM push_subscriptions WHERE endpoint = $1`, [sub.endpoint]);
            }
          })
        )
      );
    } catch (err) {
      console.warn("Push notification error:", err);
    }
  }

  /* ====================================================================
     Schema migration (appelée une fois au démarrage en mode Node.js)
     En mode CF Workers, chaque requête est stateless — pas de migration.
     ==================================================================== */
  async function ensureSchema() {
    const alterations = [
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
      `ALTER TABLE orders ADD COLUMN IF NOT EXISTS waiter_id UUID`,
      `ALTER TABLE orders ADD COLUMN IF NOT EXISTS waiter_name TEXT`,
      `ALTER TABLE orders ADD COLUMN IF NOT EXISTS waiter_avatar TEXT`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_url TEXT`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT`,
      `ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_address TEXT`,
    ];
    for (const stmt of alterations) {
      try { await sql(stmt); } catch (err) { console.warn(`Schema migration warning: ${err}`); }
    }
    try {
      await sql(`CREATE TABLE IF NOT EXISTS driver_locations (
        user_id UUID PRIMARY KEY REFERENCES users(id),
        restaurant_id UUID NOT NULL REFERENCES restaurants(id),
        lat DOUBLE PRECISION NOT NULL, lng DOUBLE PRECISION NOT NULL,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )`);
    } catch (err) { console.warn("driver_locations:", err); }
    try {
      await sql(`CREATE TABLE IF NOT EXISTS push_subscriptions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id),
        restaurant_id UUID REFERENCES restaurants(id),
        endpoint TEXT NOT NULL UNIQUE, p256dh TEXT NOT NULL, auth TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )`);
    } catch (err) { console.warn("push_subscriptions:", err); }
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

  app.onError((err, c) => {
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
    } catch (error: any) {
      return c.json({ ok: false, database: "unavailable", error: String(error) }, 503);
    }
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
    try {
      const passwordHash = await hashPassword(password);
      const result = await sql<{ id: string }[]>(
        `INSERT INTO users (full_name, email, password_hash, global_role, is_active)
         VALUES ($1, $2, $3, 'owner', true) RETURNING id`,
        [fullName, email, passwordHash],
      );
      const token = await signToken({ sub: result[0].id, exp: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 7 });
      c.header("Set-Cookie", issueSessionHeader(token), { append: true });
      return c.json({ ok: true });
    } catch (error: any) {
      if (error?.code === "23505") return c.json({ error: "Un compte existe déjà avec cet email." }, 409);
      console.error("Signup failed", error);
      return c.json({ error: "Création du compte impossible." }, 500);
    }
  });

  app.post("/api/auth/signin", async (c) => {
    const body = await c.req.json<{ email?: string; password?: string }>();
    const result = await sql<{ id: string; full_name: string; email: string | null; password_hash: string; is_active: boolean }[]>(
      `SELECT id, full_name, email, password_hash, is_active FROM users WHERE email = $1 LIMIT 1`,
      [body.email?.trim().toLowerCase()],
    );
    const user = result[0];
    if (!user || !user.is_active || !(await comparePassword(body.password ?? "", user.password_hash))) {
      return c.json({ error: "Email ou mot de passe incorrect." }, 401);
    }
    const token = await signToken({ sub: user.id, exp: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 7 });
    c.header("Set-Cookie", issueSessionHeader(token), { append: true });
    return c.json({ ok: true });
  });

  app.get("/api/auth/me", async (c) => {
    const payload = await verifyToken(getCookie(c, "chopmboa_session"));
    if (!payload) return c.json({ user: null });
    const result = await sql<{ id: string; full_name: string; email: string | null; global_role: string }[]>(
      `SELECT id, full_name, email, global_role FROM users WHERE id = $1::uuid AND is_active = true`,
      [payload.sub],
    );
    const user = result[0];
    return c.json({ user: user ? { id: user.id, name: user.full_name, email: user.email, role: user.global_role } : null });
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
    const getAuth = async () => verifyToken(getCookie(c, "chopmboa_session"));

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
          const effectiveRole = isOwner ? "owner" : (staffRole || "customer");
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
      const rows = await sql(
        `SELECT r.id, r.name, r.description, r.address, r.phone, r.is_active, r.created_at,
                r.logo_url, r.latitude, r.longitude, r.landmark,
                r.momo_active, r.momo_number, r.momo_name,
                r.om_active, r.om_number, r.om_name,
                r.cash_active, r.payment_instructions,
                (r.owner_id = $1::uuid) as is_owner
         FROM restaurants r
         WHERE (r.owner_id = $1::uuid OR r.id IN (
           SELECT restaurant_id FROM restaurant_staff WHERE user_id = $1::uuid AND deleted_at IS NULL
         )) AND r.deleted_at IS NULL
         ORDER BY r.created_at DESC`,
        [payload.sub]
      );
      return c.json(rows);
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
             updated_at = NOW()
         WHERE id = $32::uuid
         RETURNING id, name, description, address, phone, is_active, created_at, logo_url, latitude, longitude, landmark,
                   momo_active, momo_number, momo_name, om_active, om_number, om_name, cash_active, payment_instructions`,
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
          restaurantId,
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
      const restaurants = await sql<{ id: string; name: string; description: string | null; address: string | null; phone: string | null; is_active: boolean; created_at: string }[]>(
        `SELECT id, name, description, address, phone, is_active, created_at FROM restaurants WHERE owner_id = $1::uuid AND deleted_at IS NULL ORDER BY created_at ASC`,
        [payload.sub]
      );
      if (restaurants.length === 0) {
        return c.json({ summary: { totalRestaurants: 0, totalRevenueAllTime: 0, totalRevenueToday: 0, totalOrdersAllTime: 0, totalOrdersToday: 0, overallAvgTicket: 0, totalTables: 0, totalTablesOccupied: 0, overallOccupancyRate: 0, totalStaff: 0, totalMenuItems: 0 }, highlights: { topByRevenue: null, topByOrders: null, topByAvgTicket: null, topByOccupancy: null }, restaurants: [], chartData: [] });
      }
      const restaurantIds = restaurants.map((r) => r.id);
      const ordersRes = await sql(`SELECT id, restaurant_id, status, total_fcfa, created_at, order_type, payment_method, payment_status FROM orders WHERE restaurant_id = ANY($1::uuid[])`, [restaurantIds]);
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
      for (let i = 6; i >= 0; i--) {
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
        restaurants: enrichedList, chartData,
      });
    }

    /* ── restaurants.listMembers ── */
    if (actionRef === "restaurants.listMembers") {
      const body = await c.req.json<{ restaurantId?: string }>();
      if (!body.restaurantId) return c.json([]);
      const rows = await sql(
        `SELECT 'owner-' || r.owner_id as id, 'owner' as role, u.full_name, u.email, u.phone, u.avatar_url, u.id::text as user_id, true as is_owner
         FROM restaurants r JOIN users u ON r.owner_id = u.id WHERE r.id = $1::uuid
         UNION ALL
         SELECT rs.id::text, rs.role::text, u.full_name, u.email, u.phone, u.avatar_url, u.id::text, false
         FROM restaurant_staff rs JOIN users u ON rs.user_id = u.id JOIN restaurants r ON rs.restaurant_id = r.id
         WHERE rs.restaurant_id = $1::uuid AND rs.deleted_at IS NULL AND rs.user_id != r.owner_id`,
        [body.restaurantId]
      );
      return c.json(rows);
    }

    /* ── restaurants.kpis ── */
    if (actionRef === "restaurants.kpis") {
      const body = await c.req.json<{ restaurantId?: string }>();
      if (!body.restaurantId) return c.json({ revenueTodayFcfa: 0, ordersToday: 0, avgTicketFcfa: 0, activeOrders: 0, menuCount: 0, tableCount: 0, occupiedTables: 0, revenueSeries: [] });
      const resId = body.restaurantId;
      const ordersRes = await sql(`SELECT status, total_fcfa, created_at, payment_method, order_type FROM orders WHERE restaurant_id = $1::uuid`, [resId]);
      const now = new Date();
      const todayStr = now.toISOString().split("T")[0];
      let revenueTodayFcfa = 0, ordersToday = 0, activeOrders = 0, cashCount = 0, momoCount = 0, cashVolume = 0, momoVolume = 0, dineInCount = 0, deliveryCount = 0, takeoutCount = 0;
      const last7Days: { dateStr: string; label: string; totalFcfa: number }[] = [];
      for (let i = 6; i >= 0; i--) {
        const d = new Date();
        d.setDate(d.getDate() - i);
        last7Days.push({ dateStr: d.toISOString().split("T")[0], label: `${d.getDate().toString().padStart(2, "0")}/${(d.getMonth() + 1).toString().padStart(2, "0")}`, totalFcfa: 0 });
      }
      ordersRes.forEach((o: { status: string; total_fcfa: number; created_at: string; payment_method: string; order_type: string }) => {
        const dateStr = new Date(o.created_at).toISOString().split("T")[0];
        const isToday = dateStr === todayStr;
        if (o.status !== "cancelled") {
          const dayMatch = last7Days.find(d => d.dateStr === dateStr);
          if (dayMatch) dayMatch.totalFcfa += Number(o.total_fcfa || 0);
        }
        if (isToday && o.status !== "cancelled") {
          revenueTodayFcfa += Number(o.total_fcfa || 0); ordersToday++;
          if (o.payment_method === "cash") { cashCount++; cashVolume += Number(o.total_fcfa || 0); } else { momoCount++; momoVolume += Number(o.total_fcfa || 0); }
          if (o.order_type === "dine_in") dineInCount++; else if (o.order_type === "delivery") deliveryCount++; else takeoutCount++;
        }
        if (["pending", "confirmed", "in_kitchen", "ready", "out_for_delivery"].includes(o.status)) activeOrders++;
      });
      const menuCountRes = await sql<{ count: number }[]>(`SELECT COUNT(*)::int as count FROM menu_items WHERE restaurant_id = $1::uuid AND deleted_at IS NULL`, [resId]);
      const tableCountRes = await sql<{ count: number; occupied: number }[]>(`SELECT COUNT(*)::int as count, COUNT(*) FILTER (WHERE status = 'occupied')::int as occupied FROM restaurant_tables WHERE restaurant_id = $1::uuid AND deleted_at IS NULL`, [resId]);
      const topItemsRes = await sql(`SELECT mi.name, SUM(oi.quantity)::int as quantity_sold, SUM(oi.subtotal_fcfa)::int as total_revenue FROM order_items oi JOIN menu_items mi ON oi.menu_item_id = mi.id JOIN orders o ON oi.order_id = o.id WHERE o.restaurant_id = $1::uuid AND o.status != 'cancelled' GROUP BY mi.id, mi.name ORDER BY quantity_sold DESC LIMIT 5`, [resId]);
      return c.json({ revenueTodayFcfa, ordersToday, avgTicketFcfa: ordersToday > 0 ? Math.round(revenueTodayFcfa / ordersToday) : 0, activeOrders, menuCount: menuCountRes[0]?.count || 0, tableCount: tableCountRes[0]?.count || 0, occupiedTables: tableCountRes[0]?.occupied || 0, revenueSeries: last7Days.map(d => ({ day: d.label, totalFcfa: d.totalFcfa })), paymentMethodBreakdown: { cash: cashCount, momo: momoCount, cashVolume, momoVolume }, orderTypeBreakdown: { dine_in: dineInCount, delivery: deliveryCount, takeout: takeoutCount }, topItems: topItemsRes });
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

    /* ── tables ── */
    if (actionRef === "tables.list") {
      const body = await c.req.json<{ restaurantId?: string }>();
      if (!body.restaurantId) return c.json([]);
      return c.json(await sql(`SELECT id, table_number, qr_code_token, capacity, status FROM restaurant_tables WHERE restaurant_id = $1::uuid AND deleted_at IS NULL ORDER BY table_number ASC`, [body.restaurantId]));
    }
    if (actionRef === "tables.create") {
      const body = await c.req.json<{ restaurantId?: string; tableNumber?: string; capacity?: number }>();
      if (!body.restaurantId || !body.tableNumber?.trim()) return c.json({ error: "Numéro de table requis" }, 400);
      const result = await sql(`INSERT INTO restaurant_tables (restaurant_id, table_number, capacity) VALUES ($1::uuid, $2, $3) RETURNING id, table_number, qr_code_token, capacity, status`, [body.restaurantId, body.tableNumber.trim(), body.capacity || 4]);
      return c.json(result[0]);
    }
    if (actionRef === "tables.cycleStatus") {
      return c.json({ error: "La modification manuelle de l'état des tables est désactivée." }, 400);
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
      return c.json({ count: countRes[0]?.count || 0, max: -1, canAdd: true });
    }
    if (actionRef === "tables.resolveByToken") {
      const body = await c.req.json<{ token?: string }>();
      if (!body.token) return c.json(null);
      const rows = await sql(
        `SELECT t.id as table_id, t.table_number, r.id as restaurant_id, r.name as restaurant_name,
                t.id as "tableId", t.table_number as "tableNumber",
                r.id as "restaurantId", r.name as "restaurantName",
                r.description as "restaurantDescription", r.address as "restaurantAddress",
                r.phone as "restaurantPhone", r.logo_url as "logoUrl", r.logo_url,
                r.latitude, r.longitude, r.landmark,
                r.momo_active as "momoActive", r.momo_number as "momoNumber", r.momo_name as "momoName",
                r.om_active as "omActive", r.om_number as "omNumber", r.om_name as "omName",
                r.cash_active as "cashActive", r.payment_instructions as "paymentInstructions"
         FROM restaurant_tables t JOIN restaurants r ON t.restaurant_id = r.id
         WHERE t.qr_code_token = $1::uuid AND t.deleted_at IS NULL AND r.deleted_at IS NULL`,
        [body.token]
      );
      return c.json(rows[0] || null);
    }

    /* ── orders ── */
    if (actionRef === "orders.listRecent") {
      const body = await c.req.json<{ restaurantId?: string; limit?: number }>();
      if (!body.restaurantId) return c.json([]);
      return c.json(await sql(
        `SELECT id, order_type, status, subtotal_fcfa, total_fcfa, payment_method, payment_status, customer_name, created_at, 'CMD-' || UPPER(SUBSTRING(id::text, 1, 4)) AS order_number FROM orders WHERE restaurant_id = $1::uuid ORDER BY created_at DESC LIMIT $2`,
        [body.restaurantId, body.limit || 50]
      ));
    }
    if (actionRef === "orders.activeWithItems") {
      const body = await c.req.json<{ restaurantId?: string; limit?: number }>();
      if (!body.restaurantId) return c.json([]);
      return c.json(await sql(
        `SELECT o.id, 'CMD-' || UPPER(SUBSTRING(o.id::text, 1, 4)) AS order_number, o.order_type, o.status, o.subtotal_fcfa, o.total_fcfa, o.payment_method, o.payment_status, o.customer_name, o.delivery_address, o.created_at, o.table_id, o.waiter_id, o.waiter_name, o.waiter_avatar, rt.table_number,
         COALESCE(json_agg(json_build_object('id', oi.id, 'quantity', oi.quantity, 'item_name', mi.name, 'menu_item_id', oi.menu_item_id, 'price_fcfa', mi.price_fcfa, 'notes', NULL)) FILTER (WHERE oi.id IS NOT NULL), '[]'::json) AS items
         FROM orders o LEFT JOIN order_items oi ON o.id = oi.order_id LEFT JOIN menu_items mi ON oi.menu_item_id = mi.id LEFT JOIN restaurant_tables rt ON o.table_id = rt.id
         WHERE o.restaurant_id = $1::uuid
         GROUP BY o.id, o.order_type, o.status, o.subtotal_fcfa, o.total_fcfa, o.payment_method, o.payment_status, o.customer_name, o.delivery_address, o.created_at, o.table_id, o.waiter_id, o.waiter_name, o.waiter_avatar, rt.table_number
         ORDER BY o.created_at DESC LIMIT $2`,
        [body.restaurantId, body.limit || 50]
      ));
    }
    if (actionRef === "orders.create" || actionRef === "orders.createByQr") {
      const body = await c.req.json<{ restaurantId?: string; orderType?: string; tableId?: string; tableToken?: string; items?: { menuItemId: string; quantity: number; unitPriceFcfa?: number }[]; customerName?: string; customerPhone?: string; paymentMethod?: string }>();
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
      const items = body.items || [];
      if (items.length === 0) return c.json({ error: "La commande doit contenir au moins un article." }, 400);
      const dbItemsRes = await sql(`SELECT id, price_fcfa FROM menu_items WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL`, [items.map(i => i.menuItemId)]);
      const dbItemsMap = new Map<string, number>();
      dbItemsRes.forEach((row: { id: string; price_fcfa: number }) => dbItemsMap.set(row.id, Number(row.price_fcfa)));
      let total = 0;
      const resolvedItems = items.map(i => { const price = dbItemsMap.get(i.menuItemId) || Number(i.unitPriceFcfa) || 0; total += i.quantity * price; return { menuItemId: i.menuItemId, quantity: i.quantity, unitPriceFcfa: price }; });
      const orderRes = await sql(
        `INSERT INTO orders (restaurant_id, order_type, table_id, customer_name, subtotal_fcfa, total_fcfa, payment_method, status)
         VALUES ($1::uuid, $2::order_type, $3, $4, $5, $5, $6::payment_method, 'pending')
         RETURNING id, order_type, status, total_fcfa, payment_method, payment_status, customer_name, created_at, 'CMD-' || UPPER(SUBSTRING(id::text, 1, 4)) AS order_number`,
        [restaurantId, body.orderType || (tableId ? "dine_in" : "delivery"), tableId || null, body.customerName?.trim() || "Client", total, body.paymentMethod || "cash"]
      );
      const order = orderRes[0];
      if (tableId && (actionRef === "orders.createByQr" || body.tableToken)) await sql(`UPDATE restaurant_tables SET status = 'occupied' WHERE id = $1::uuid`, [tableId]);
      for (const item of resolvedItems) await sql(`INSERT INTO order_items (order_id, menu_item_id, quantity, unit_price_fcfa, subtotal_fcfa) VALUES ($1::uuid, $2::uuid, $3, $4, $5)`, [order.id, item.menuItemId, item.quantity, item.unitPriceFcfa, item.quantity * item.unitPriceFcfa]);
      return c.json(order);
    }
    if (actionRef === "orders.setStatus") {
      const body = await c.req.json<{ orderId?: string; status?: string }>();
      if (!body.orderId || !body.status) return c.json({ error: "Paramètres manquants" }, 400);
      const result = await sql(`UPDATE orders SET status = $1::order_status, updated_at = NOW() WHERE id = $2::uuid RETURNING id, status, restaurant_id, waiter_id, customer_name`, [body.status, body.orderId]);
      const order = result[0];
      if (!order) return c.json({ error: "Commande introuvable" }, 404);
      void sendOrderStatusPush(order.id, order.status, order.restaurant_id, order.waiter_id ?? null, order.customer_name ?? null);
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
      await sql(`INSERT INTO push_subscriptions (user_id, restaurant_id, endpoint, p256dh, auth) VALUES ($1::uuid, $2, $3, $4, $5) ON CONFLICT (endpoint) DO UPDATE SET user_id = $1::uuid, restaurant_id = $2, p256dh = $4, auth = $5`, [payload.sub, body.restaurantId || null, body.endpoint, body.p256dh, body.auth]);
      return c.json({ ok: true });
    }
    if (actionRef === "push.unsubscribe") {
      const body = await c.req.json<{ endpoint?: string }>();
      if (body.endpoint) await sql(`DELETE FROM push_subscriptions WHERE endpoint = $1`, [body.endpoint]);
      return c.json({ ok: true });
    }

    /* ── staff ── */
    if (actionRef === "staff.createAndAssign") {
      const body = await c.req.json<{ restaurantId?: string; fullName?: string; email?: string; password?: string; phone?: string | null; role?: string; avatarUrl?: string | null }>();
      if (!body.restaurantId || !body.fullName?.trim() || !body.email?.trim()) return c.json({ error: "Nom, email et restaurant requis" }, 400);
      const cleanEmail = body.email.trim().toLowerCase();
      const cleanName = body.fullName.trim();
      const cleanRole = body.role || "waiter";
      const cleanAvatar = body.avatarUrl?.trim() || null;
      const cleanPhone = body.phone?.trim() || null;
      let userId: string;
      let accountCreated = false;
      const existingUser = await sql<{ id: string }[]>(`SELECT id FROM users WHERE email = $1 LIMIT 1`, [cleanEmail]);
      if (existingUser.length > 0) {
        userId = existingUser[0].id;
        await sql(`UPDATE users SET avatar_url = COALESCE($1, avatar_url), phone = COALESCE($2, phone) WHERE id = $3::uuid`, [cleanAvatar, cleanPhone, userId]);
      } else {
        const passwordHash = await hashPassword(body.password?.trim() || "ChopMboa2026!");
        const newUser = await sql<{ id: string }[]>(`INSERT INTO users (full_name, email, password_hash, global_role, avatar_url, phone) VALUES ($1, $2, $3, 'customer'::global_role, $4, $5) RETURNING id`, [cleanName, cleanEmail, passwordHash, cleanAvatar, cleanPhone]);
        userId = newUser[0].id;
        accountCreated = true;
      }
      const existingStaff = await sql<{ id: string }[]>(`SELECT id FROM restaurant_staff WHERE restaurant_id = $1::uuid AND user_id = $2::uuid LIMIT 1`, [body.restaurantId, userId]);
      let staffId: string;
      if (existingStaff.length > 0) {
        const updated = await sql<{ id: string; role: string }[]>(`UPDATE restaurant_staff SET role = $1::staff_role, deleted_at = NULL WHERE id = $2::uuid RETURNING id, role`, [cleanRole, existingStaff[0].id]);
        staffId = updated[0].id;
      } else {
        const inserted = await sql<{ id: string; role: string }[]>(`INSERT INTO restaurant_staff (restaurant_id, user_id, role) VALUES ($1::uuid, $2::uuid, $3::staff_role) RETURNING id, role`, [body.restaurantId, userId, cleanRole]);
        staffId = inserted[0].id;
      }
      const authPayload = await getAuth();
      if (authPayload) await sql(`INSERT INTO audit_logs (restaurant_id, user_id, action, target_entity, metadata) VALUES ($1::uuid, $2::uuid, 'ADD_STAFF', 'restaurant_staff', $3)`, [body.restaurantId, authPayload.sub, JSON.stringify({ fullName: cleanName, email: cleanEmail, phone: cleanPhone, role: cleanRole, accountCreated })]);
      return c.json({ id: staffId, role: cleanRole, accountCreated });
    }
    if (actionRef === "staff.changeRole") {
      const body = await c.req.json<{ staffId?: string; role?: string; restaurantId?: string }>();
      if (!body.staffId || !body.role) return c.json({ error: "Paramètres requis" }, 400);
      if (body.staffId.startsWith("owner-")) return c.json({ error: "Impossible de modifier le rôle du propriétaire" }, 400);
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
      if (body.staffId && !body.staffId.startsWith("owner-")) {
        await sql(`UPDATE restaurant_staff SET deleted_at = NOW() WHERE id = $1::uuid`, [body.staffId]);
        const authPayload = await getAuth();
        if (authPayload && body.restaurantId) await sql(`INSERT INTO audit_logs (restaurant_id, user_id, action, target_entity, metadata) VALUES ($1::uuid, $2::uuid, 'REMOVE_STAFF', 'restaurant_staff', $3)`, [body.restaurantId, authPayload.sub, JSON.stringify({ staffId: body.staffId })]);
      }
      return c.json({ ok: true });
    }

    /* ── delivery ── */
    if (actionRef === "delivery.updateLocation") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Unauthorized" }, 401);
      const body = await c.req.json<{ restaurantId: string; lat: number; lng: number }>();
      if (!body.restaurantId || body.lat == null || body.lng == null) return c.json({ error: "restaurantId, lat, lng requis" }, 400);
      await sql(`INSERT INTO driver_locations (user_id, restaurant_id, lat, lng, updated_at) VALUES ($1::uuid, $2::uuid, $3, $4, NOW()) ON CONFLICT (user_id) DO UPDATE SET restaurant_id = EXCLUDED.restaurant_id, lat = EXCLUDED.lat, lng = EXCLUDED.lng, updated_at = NOW()`, [payload.sub, body.restaurantId, body.lat, body.lng]);
      return c.json({ ok: true });
    }
    if (actionRef === "delivery.listDriverLocations") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Unauthorized" }, 401);
      const body = await c.req.json<{ restaurantId: string }>();
      if (!body.restaurantId) return c.json([]);
      const locRes = await sql(`SELECT dl.user_id::text, u.full_name, u.avatar_url, dl.lat, dl.lng, dl.updated_at FROM driver_locations dl JOIN users u ON u.id = dl.user_id WHERE dl.restaurant_id = $1::uuid AND dl.updated_at > NOW() - INTERVAL '5 minutes'`, [body.restaurantId]);
      const result = await Promise.all(locRes.map(async (driver: { user_id: string; full_name: string; avatar_url: string | null; lat: number; lng: number; updated_at: string }) => {
        const ordRes = await sql(`SELECT id::text, order_number, status, customer_name, delivery_address, total_fcfa FROM orders WHERE restaurant_id = $1::uuid AND order_type = 'delivery' AND status IN ('ready', 'out_for_delivery') AND waiter_id = $2::uuid`, [body.restaurantId, driver.user_id]);
        return { userId: driver.user_id, fullName: driver.full_name, avatarUrl: driver.avatar_url, lat: Number(driver.lat), lng: Number(driver.lng), updatedAt: driver.updated_at, activeOrders: ordRes.map((o: { id: string; order_number: string; status: string; customer_name: string; delivery_address: string; total_fcfa: number }) => ({ id: o.id, orderNumber: o.order_number, status: o.status, customerName: o.customer_name, deliveryAddress: o.delivery_address, totalFcfa: Number(o.total_fcfa) })) };
      }));
      return c.json(result);
    }

    /* ── plans ── */
    if (actionRef === "plans.ensureDefaults" || actionRef === "plans.ensure" || actionRef === "plans.sync") return c.json({});
    if (actionRef === "plans.startTrialIfMissing") {
      const payload = await getAuth();
      if (payload) {
        const existing = await sql(`SELECT id FROM subscriptions WHERE owner_id = $1::uuid`, [payload.sub]);
        if (existing.length === 0) {
          const businessPlan = await sql(`SELECT id FROM subscription_plans WHERE code = 'business' LIMIT 1`);
          if (businessPlan.length > 0) {
            const trialEndsAt = new Date();
            trialEndsAt.setDate(trialEndsAt.getDate() + 14);
            await sql(`INSERT INTO subscriptions (owner_id, plan_id, status, trial_ends_at) VALUES ($1::uuid, $2::uuid, 'trial', $3)`, [payload.sub, businessPlan[0].id, trialEndsAt]);
          }
        }
      }
      return c.json({});
    }
    if (actionRef === "plans.effective") {
      const payload = await getAuth();
      if (payload) {
        const result = await sql(`SELECT p.code, p.name, p.max_restaurants, p.max_tables_per_restaurant, s.status, s.trial_ends_at FROM subscriptions s JOIN subscription_plans p ON s.plan_id = p.id WHERE s.owner_id = $1::uuid ORDER BY s.created_at DESC LIMIT 1`, [payload.sub]);
        if (result.length > 0) {
          const sub = result[0] as { code: string; name: string; max_restaurants: number | null; max_tables_per_restaurant: number | null; status: string; trial_ends_at: string | null };
          const now = new Date();
          const trialEndsAt = sub.trial_ends_at ? new Date(sub.trial_ends_at) : null;
          const inTrial = sub.status === "trial" && trialEndsAt != null && trialEndsAt > now;
          const trialDaysLeft = inTrial && trialEndsAt ? Math.ceil((trialEndsAt.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)) : 0;
          return c.json({ planCode: sub.code, planName: sub.name, maxRestaurants: sub.max_restaurants === null ? -1 : sub.max_restaurants, maxTablesPerRestaurant: sub.max_tables_per_restaurant === null ? -1 : sub.max_tables_per_restaurant, status: sub.status, inTrial, trialEndsAt: trialEndsAt ? trialEndsAt.getTime() : undefined, trialDaysLeft });
        }
      }
      return c.json({ planCode: "free", planName: "FREE", maxRestaurants: 1, maxTablesPerRestaurant: 5, status: "active", inTrial: false });
    }
    if (actionRef === "plans.activate") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const body = await c.req.json<{ planCode?: string }>();
      if (!body.planCode) return c.json({ error: "Plan requis" }, 400);
      const planRes = await sql(`SELECT id FROM subscription_plans WHERE code = $1 LIMIT 1`, [body.planCode]);
      if (planRes.length > 0) await sql(`INSERT INTO subscriptions (owner_id, plan_id, status) VALUES ($1::uuid, $2::uuid, 'active')`, [payload.sub, planRes[0].id]);
      return c.json({ ok: true });
    }

    /* ── demoSeed ── */
    if (actionRef === "demoSeed.seedForCurrentUser") {
      const payload = await getAuth();
      if (!payload) return c.json({ error: "Non autorisé" }, 401);
      const userRows = await sql<{ global_role: string }[]>(`SELECT global_role FROM users WHERE id = $1::uuid`, [payload.sub]);
      if (!userRows[0] || userRows[0].global_role !== "owner") return c.json({ error: "Seul le propriétaire peut charger les données de démonstration." }, 403);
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

/* ======================================================================
   Mode Node.js standalone (dev local)
   Lance le serveur uniquement quand exécuté directement
   ====================================================================== */
if (typeof process !== "undefined" && process.argv[1]?.includes("server/index")) {
  const databaseUrl = process.env.DATABASE_URL;
  const jwtSecret = process.env.JWT_SECRET;
  if (!databaseUrl || !jwtSecret) {
    console.error("DATABASE_URL and JWT_SECRET are required");
    process.exit(1);
  }
  const env: import("./index.ts").Env = {
    DATABASE_URL: databaseUrl,
    JWT_SECRET: jwtSecret,
    VAPID_PUBLIC_KEY: process.env.VAPID_PUBLIC_KEY,
    VAPID_PRIVATE_KEY: process.env.VAPID_PRIVATE_KEY,
    VAPID_EMAIL: process.env.VAPID_EMAIL,
  };
  const { app, ensureSchema } = createApp(env);
  void ensureSchema();

  // Servir les fichiers statiques du build Vite en mode standalone
  import("@hono/node-server/serve-static").then(({ serveStatic }) => {
    app.use("/*", serveStatic({ root: "./dist" }));
    app.get("*", serveStatic({ path: "./dist/index.html" }));
  });

  import("@hono/node-server").then(({ serve }) => {
    const serverPort = Number(process.env.PORT ?? 3000);
    serve({ fetch: app.fetch, port: serverPort, hostname: "0.0.0.0" }, (info) => {
      console.log(`ChopMboa API running on http://localhost:${info.port}`);
    });
  });
}
