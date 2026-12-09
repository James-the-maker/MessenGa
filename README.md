# MessenGa

A social app with a responsive static HTML/CSS/JavaScript frontend, a Node.js API, and PostgreSQL. Members can create profiles, discover and follow people, share and discuss posts, and exchange direct messages by username.

## Run locally

Requirements: Node.js 22 or newer and npm.

```sh
npm ci
npm run dev
```

The local API uses an in-memory PostgreSQL-compatible database for development and listens on `http://localhost:4173`. Its data disappears when the process stops. Serve the static frontend from a second terminal:

```sh
npm run frontend
```

Keep both processes running, then open `http://127.0.0.1:8000`. The header reports whether the API is reachable; account creation and sign-in cannot work while it is offline. The development API secret is local-only; never reuse it in a deployment. The local static server binds only to loopback.

Run the API tests with `npm test`. With the development server running, run the bounded local-only stress test with `npm run stress`. It defaults to 120 requests at up to 12 concurrent workers. To choose another bound, set `STRESS_REQUESTS` (1–1000) and `STRESS_CONCURRENCY` (1–25). The script rejects non-loopback hosts.

## Deploy the backend to Render

1. Push this project to a GitHub repository and create a Render Blueprint from it using `render.yaml`.
2. The blueprint provisions a Node web service and PostgreSQL database. Render generates `JWT_SECRET`; keep it private and stable.
3. Replace `YOUR_GITHUB_USERNAME` in `FRONTEND_ORIGINS` with the exact GitHub Pages origin, such as `https://example.github.io` (include the repository path only in the frontend URL, not the origin).
4. Configure the GitHub Pages source to use GitHub Actions. The workflow at `.github/workflows/pages.yml` publishes the `frontend` folder on pushes to `main`.
5. Set `frontend/config.js`'s `apiBaseUrl` to the Render API origin, such as `https://messenga-api.onrender.com`, and push the change. This URL is public configuration, not a secret.

Render's free service/database availability, limits, and persistence depend on the current Render plan. The checked-in blueprint uses free tiers as a no-cost starting point, not a production plan. A hosted deployment is not created by this repository alone; it requires GitHub/Render accounts and completing their setup.

## Configuration and security

- Production requires `DATABASE_URL` and a private `JWT_SECRET` of at least 32 characters. Render generates the secret and supplies the database connection.
- `FRONTEND_ORIGINS` is a comma-separated allowlist of browser origins. The API defaults to local development origins.
- `TRUST_PROXY=1` enables one trusted proxy hop for Render's forwarded client IPs and rate limiting.
- Render's internal Postgres endpoint uses self-signed TLS. The blueprint sets `PGSSLMODE=require`, which encrypts the connection but does not validate that certificate; Render documents that internal endpoints do not support certificate-verifying SSL modes.
- Passwords are hashed with bcrypt; API validation limits passwords to 72 UTF-8 bytes to match bcrypt's effective input limit. Signed bearer tokens expire after seven days and are revocable. Authentication, general API, and messaging routes have rate limits.
- Use HTTPS for the hosted frontend and API. Do not commit credentials or tokens.
- GitHub Pages hosts only the static client; the API and PostgreSQL database run separately.

## Included features

- Username registration/login, bcrypt password hashes, seven-day revocable server-side sessions, profile display name and bio.
- Public feed with an everyone/following filter, post creation/deletion, likes, and comments.
- Username prefix discovery, public profiles, follow/unfollow, direct-message conversations, and an inbox.
- Input bounds, parameterized SQL, origin allowlisting, security headers, API/auth/message rate limits, and database health checks.

## Before a public production launch

This is a deployable product foundation, not a fully operated production service. Complete and verify these items for the chosen hosting provider before inviting users:

- Replace the Render free plans with a durable paid database and an always-on API plan; enable automated backups and test recovery. Free-tier sleep/expiry/availability make it unsuitable for a production service.
- Set the exact Pages origin in `FRONTEND_ORIGINS`, configure the real Render API URL in `frontend/config.js`, and verify both hosted services over HTTPS.
- Add email verification and account recovery with a configured mail provider; this project intentionally does not collect email addresses.
- Add an object-storage service and media moderation before adding user-uploaded photos/videos; uploads are not supported.
- Add abuse reporting/moderation workflows, privacy/legal policies, operational monitoring/alerting, and a shared rate-limit store before scaling to multiple API instances. Current rate limits are process-local.
- Test with a real managed PostgreSQL instance and the provider's actual deployment environment; the automated API tests use an in-memory PostgreSQL emulator.

No hosting account, credentials, managed database, or live deployment was available in this workspace, so the app has not been published or verified on GitHub Pages or Render.
