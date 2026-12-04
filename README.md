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

The Node.js server creates the `password_reset_tokens` table at startup. Before
deploying to Cloudflare, run [`server/password-reset-migration.sql`](./server/password-reset-migration.sql)
against the Neon database once.

## Vercel deployment

The Vercel function in [`api/[...path].ts`](./api/[...path].ts) serves the Hono
API under `/api/*`; `vercel.json` sends client-side routes to the Vite SPA
without intercepting API requests. Configure `DATABASE_URL` and `JWT_SECRET`
as Vercel environment variables. Set `RESEND_API_KEY`, `EMAIL_FROM`, and
`APP_URL` as well to enable password reset emails.

## Neon connection resilience

The API retries transient network failures twice, with a short backoff, for
read-only `SELECT` queries. Writes are deliberately not retried automatically:
after a network timeout, the database may already have committed a write.
If Neon is still unreachable, the API responds with HTTP 503 so the client can
retry after connectivity is restored. This handles brief interruptions, but
cannot compensate for a sustained outage or a firewall blocking HTTPS to Neon.
