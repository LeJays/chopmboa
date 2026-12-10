<div align="center">
<img width="1200" height="475" alt="GHBanner" src="https://ai.google.dev/static/site-assets/images/share-ais-513315318.png" />
</div>

# Run and deploy your AI Studio app

This contains everything you need to run your app locally.

View your app in AI Studio: https://ai.studio/apps/8136c927-b228-4111-a898-87c0346db371

## Run Locally

**Prerequisites:**  Node.js


1. Install dependencies:
   `npm install`
2. Set the `GEMINI_API_KEY` in [.env.local](.env.local) to your Gemini API key
3. Run the app:
   `npm run dev`

## Password reset emails

Password reset links are sent through [Resend](https://resend.com/). Configure
`RESEND_API_KEY`, `EMAIL_FROM` (a sender verified in Resend), and `APP_URL` in
`.env` for local development and in the deployment environment. For local
development, `APP_URL` is usually `http://localhost:3000`; production must use
the public HTTPS URL of the app.

The local Node.js server applies additive schema updates once at startup. Cloudflare
deployments must apply [`server/password-reset-migration.sql`](./server/password-reset-migration.sql)
and the other documented SQL migrations to the Neon branch used by the app.

## Vercel deployment

The Vercel function in [`api/index.ts`](./api/index.ts) serves the Hono API;
`vercel.json` routes `/api/*` requests through it and sends client-side routes
to the Vite SPA. Configure `DATABASE_URL` and `JWT_SECRET` as Vercel
environment variables. Set `RESEND_API_KEY`, `EMAIL_FROM`, and `APP_URL` as
well to enable password reset emails.

Vercel functions do not run schema migrations while handling requests. Before
the first deployment of schema changes, pull the production environment and run
the migration command once against the same Neon branch configured in Vercel:

```sh
vercel env pull .env.vercel.local --environment=production
npm run db:migrate:vercel
```

The Vercel adapter reuses a small PostgreSQL pool within each warm Node.js
function instance and closes idle connections after five seconds. Functions can
still scale down, so the pool is not a single permanent connection shared by all
instances. The Cloudflare adapter continues to use Neon's HTTP serverless driver.

## Super-admin

Set `SUPER_ADMIN_EMAILS` to the comma-separated allowlist of super-admin email
addresses in the server environment. For first-time setup, also set
`SUPER_ADMIN_SETUP_TOKEN` to a random secret of at least 32 characters. Generate
one locally with:

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

After deploying those variables, open `/admin` and create the account using an
allowlisted email, the setup token, and a unique password of at least 12
characters. Bootstrap is one-time and serialized by the database. Once the
account is created, remove `SUPER_ADMIN_SETUP_TOKEN` from the server environment
and redeploy; keep `SUPER_ADMIN_EMAILS` configured. Only active allowlisted
accounts can use `/admin`; authorization is checked by the API, and their
accounts are blocked from restaurant operational actions. The regular signup
endpoint cannot register an allowlisted super-admin email.

Before deploying the super-admin and subscription features to Cloudflare, apply
[`server/super-admin-migration.sql`](./server/super-admin-migration.sql), then
[`server/subscription-plans-migration.sql`](./server/subscription-plans-migration.sql),
to Neon. The Vercel migration command applies the additive schema and seeds the
plans outside request handling.
The admin area manages owner accounts, restaurant metadata and GPS locations,
subscriptions, per-owner restaurant/table/user limits, aggregated daily API
usage, and an audit trail. Its home dashboard summarizes SaaS growth, active
and expiring subscriptions, manually confirmed subscription revenue, and
administrative activity. It does not expose order, menu, customer, or restaurant
sales details. The revenue tab tracks SaaS subscription payments recorded and
confirmed manually by an administrator; it does not read restaurant sales.

## SaaS subscription plans

The monthly plans are Découverte (5,000 FCFA), Pro (10,000 FCFA), and Business
(starting at 30,000 FCFA). New owner accounts created by signup or by the
super-admin receive a 14-day Business trial. Existing accounts do not receive a
new trial retroactively; the super-admin must assign them a plan.
When the trial or a paid term expires, the restaurant account becomes read-only
until an administrator activates a plan. The super-admin should set a paid
subscription to **Active only after confirming payment**. In the owner details,
the super-admin can adjust features and quotas, set an owner-specific monthly
price, choose a term of 1–120 months (one month by default), and see the total
before saving. Empty price and quota fields inherit the selected plan. The
custom price and entitlements expire with the subscription term; activating the
account again later starts with the base plan unless the administrator
customizes it again. The plan's public price is not changed.
No payment gateway is currently integrated, so the saved period total is an
administrative amount, not proof that payment or renewal was processed.
Administrators can record a payment only after confirming receipt. The
subscription revenue view separates these recorded receipts from the forecast
for currently active paid periods; forecast amounts are not treated as
collected revenue.

Existing active subscriptions without a period end are preserved during this
migration to avoid unexpectedly locking existing restaurants. Review those
legacy subscriptions in the super-admin area; new administrator activations
always have a one-month period end.

The migration retires the old `free` plan and marks existing free subscriptions
expired rather than silently converting them to a paid tier. Existing restaurant
data is retained. The API enforces restaurant, table, user, delivery, report
window, and expired-account limits; the three-day Découverte report is
restricted server-side. Inventory, AI suggestions, advanced KDS, and custom
permissions are identified as future modules in the pricing UI; they are not
implemented in the current application yet.

## Neon connection resilience

The API retries transient network failures twice, with a short backoff, for
read-only `SELECT` queries. Writes are deliberately not retried automatically:
after a network timeout, the database may already have committed a write.
If Neon is still unreachable, the API responds with HTTP 503 so the client can
retry after connectivity is restored. This handles brief interruptions, but
cannot compensate for a sustained outage or a firewall blocking HTTPS to Neon.
