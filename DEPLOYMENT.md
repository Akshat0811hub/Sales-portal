# Deploying Orbit Sales on Vercel and Hostinger

This is a Node.js application with a browser frontend. Both hosts use the same `server.js` request handler and the same database format. The `public` directory alone cannot run login or save CRM data.

## Hostinger settings

Use a Hostinger plan with Node.js web apps, or a VPS with a Node process manager and HTTPS reverse proxy. Select **Other** when framework detection does not recognise this plain Node application. Hostinger documents support for custom Node apps in its [framework announcement](https://www.hostinger.com/changelog/nodejs-hosting-now-supports-applications-without-a-detected-framework).

| Setting | Value |
| --- | --- |
| Node version | 22.x |
| Project/root directory | Repository root |
| Install command | `npm ci` |
| Build command | `npm run build` |
| Application/output directory, if requested for the Node app | `.` (repository root) |
| Entry file | `server.js` |
| Start command, if requested | `npm start` |
| Health path | `/api/health` |

`npm run build` checks JavaScript syntax, assets and page rewrites. This project has no bundler and produces no `dist` folder. Keep `server.js`, `lib`, `api`, `public`, `scripts` and package/configuration files together. Do not publish the repository root as a static document directory; only the Node handler should serve it.

Add these runtime variables in hPanel (for either **Turso 5 GB SQLite** or **existing Upstash Redis**):

```dotenv
NODE_ENV=production
HOST=0.0.0.0
CRM_STORAGE=auto
# Either Turso (5 GB free, recommended):
TURSO_DATABASE_URL=<libsql://your-db-name.turso.io>
TURSO_AUTH_TOKEN=<your turso auth token>
# Or existing Upstash Redis (256 MB, auto gzip-compressed > 32 KB):
# UPSTASH_REDIS_REST_URL=<the existing store's HTTPS REST URL>
# UPSTASH_REDIS_REST_TOKEN=<the existing store's REST token>
# CRM_KV_KEY=orbit-sales-db
SESSION_SECRET=<a random secret of at least 32 characters>
APP_ORIGIN=https://sales.example.com
COOKIE_SECURE=true
TRUST_PROXY=true
```

Replace `APP_ORIGIN` with the exact HTTPS origin used by the browser, without a trailing slash or path. The `KV_REST_API_URL` / `KV_REST_API_TOKEN` names also work; use one complete pair. Let Hostinger supply `PORT`. Set `TRUST_PROXY=true` only if the proxy overwrites untrusted forwarded headers. The default also throttles by account, so login protection works without trusting these headers.

Production cookies are always Secure. Production startup rejects a missing/short session secret, incomplete Redis credentials, and an implicit local database directory. If changing `SESSION_SECRET`, users must sign in again.

## Move the existing Vercel workspace

1. Back up the current cloud database with `node --env-file=.env.local scripts/backup.js` if the existing cloud variables are in `.env.local`. Otherwise configure a private `.env` and run `npm run db:backup`. Backups contain customer data and password hashes; keep them outside public directories and source control.
2. Use the **same Redis store, key and session secret** on Hostinger. There is no need to create accounts again or import an old local database. `npm run db:push` intentionally refuses to overwrite an existing Redis key.
3. If older call/message history exists only in local `data/sales`, back up first, set the cloud environment and run `node --env-file=.env.local scripts/import-legacy.js`. This merges legacy lead IDs and history into the configured database and keeps an additional before-import backup. Repeated imports do not duplicate the same IDs. Keep original recordings separately; recording playback is not implemented.
4. Publish this corrected version to Vercel before sharing the database with a second deployment, or pause writes to the old deployment during the move. The previous version did not protect concurrent writes. Do not run old and new writers simultaneously against one store.
5. Deploy the Node application to Hostinger. Set `APP_ORIGIN` to the temporary test domain while checking it, then to the final domain at cutover. Use the full origin, including `https://`.
6. Check health (`status: "ok"`, `setupRequired: false`), sign in, open every page directly, reload a page, create/edit a disposable lead, log an activity, complete its follow-up, archive/restore it, and verify permissions using a sales account. Restart the app and check that records remain. Sign out and verify the old session no longer works.
7. Switch the domain only after these checks pass. Verify HTTPS, login and writes on the final domain. Stop using the old deployment for writes. A rollback must continue to use the current database; do not overwrite it with a pre-migration backup after new records have been created.

No production site, DNS record, hosting setting or live database is changed by running the tests in this repository.

## Vercel settings

Use Node 22.x, framework **Other**, `npm run build`, and output directory `public`. Keep `api/index.js` at the repository root under `api/`; Vercel packages it as the backend function. `vercel.json` routes `/api/*` to that function and all named application pages to the browser entry point. Static files receive the same security policy as the Node server. API responses use `Cache-Control: no-store`.

Configure the same Redis variables and `SESSION_SECRET`. Vercel cannot use the JSON file store; `/tmp` is not durable. Set `APP_ORIGIN` separately for the intended production/preview origin, or omit it to validate against the incoming Host header. Do not point automated tests or an unrelated preview at production Redis; use a separate store or a separate `CRM_KV_KEY` and initialize it explicitly.

## File storage on a persistent server

Redis is the simplest way to retain the current Vercel data when moving. File storage is an alternative only when the host provides a private directory that survives restarts and redeploys:

```dotenv
NODE_ENV=production
HOST=0.0.0.0
CRM_STORAGE=file
CRM_DATA_DIR=/absolute/private/persistent/orbit-sales
SESSION_SECRET=<a random secret of at least 32 characters>
APP_ORIGIN=https://sales.example.com
```

Use one Node process/replica (`pm2 start ecosystem.config.cjs --env production` on a VPS), not PM2 cluster mode. Verify that the directory is durable with the hosting provider (Hostinger **KVM VPS** has persistent NVMe disk; Hostinger **Managed Web Apps** can reset local folders on redeploy, so use Turso or Redis there). It must be outside the checkout and public document root. Copy a verified database backup to `CRM_DATA_DIR/database.json` while the app is stopped; do not run setup over existing data. Configure backups to separate durable storage and test restoration. This app does not provision a volume or schedule backups automatically.

## Upgrade storage to 5 GB free (Turso)

Upstash Redis free tier is capped at 256 MB. By default, Redis saves above 32 KB automatically enable gzip compression (`CRM_REDIS_COMPRESS=auto`), increasing effective JSON capacity ~4–5x inside the same 256 MB store. For up to **5 GB free** (and row-level SQL writes across both Vercel and Hostinger):

1. Provision Turso (`vercel install tursocloud/database --billing-plan starter --meta region=bom1`, or create a free database at Turso in Mumbai `bom1`).
2. Put both `TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN` and the old `KV_REST_API_URL` / `KV_REST_API_TOKEN` in a private `.env` file.
3. Run `node --env-file=.env scripts/migrate-storage.js --from=redis --to=turso` (automatically creates a backup in `backups/` first and refuses to overwrite non-empty destinations).
4. Set `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`, and `CRM_STORAGE=turso` on Vercel and/or Hostinger.

## New workspace only

Copy `.env.example` to `.env`, choose the storage configuration, and set `CRM_ADMIN_EMAIL`, `CRM_ADMIN_PASSWORD` (12–200 characters), and optionally `CRM_ADMIN_NAME`. Run `npm run setup` once. It initializes the configured file or Redis store and refuses a database with existing users. Remove the bootstrap password from the environment afterwards.

## Verification commands

```sh
npm ci
npx playwright install chromium
npm run check
```

The tests use disposable data, test accounts, and a local Redis REST test double. They cover routing, role/ownership enforcement, sessions, stale updates, concurrent saves, production startup, migration safeguards, and browser flows. Local checks do not confirm an actual Hostinger plan, its disk persistence, DNS, TLS, or the live Vercel/Redis configuration. Complete the target-host checks above when deploying.
