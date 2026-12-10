# Orbit Sales CRM

Standalone sales workspace extracted from Recruiter-portal. Node.js 22.x, no runtime packages required. Runs at http://localhost:3100. Vercel and Hostinger use the same backend and routes; see [DEPLOYMENT.md](DEPLOYMENT.md) for settings and the migration procedure.

## Included

- Candidate/client lead creation, editing, search and stage/owner filters.
- Seven-stage pipeline, deal values, priorities, assignments and revenue summaries.
- Dated follow-ups, overdue queue, next actions and completion history.
- Notes, call/email/meeting activity logging, archive/restore and CSV export.
- Admin visibility across all leads, team account creation and access deactivation.
- Server-side sales ownership enforcement, password hashing, HttpOnly sessions, login throttling and audit history.
- Read-only imported call and message history with owner-based access.
- Responsive forest-green and ivory workspace with keyboard-accessible dialogs.

## Run the migrated local workspace

```powershell
cd C:\Users\D552266\Desktop\Sales-portal
npm start
```

The local migration retained 5 accounts and 8 leads. Use the existing Sales email and password. Old hard-coded password overrides are not supported. Admin and salesperson access share a login screen; administrators receive Team, Activity and all-lead visibility. Accounts and customer records are intentionally excluded from Git.

## Set up a clean clone

Run `npm ci`, copy `.env.example` to `.env`, and set `CRM_ADMIN_EMAIL` and `CRM_ADMIN_PASSWORD` (12–200 characters), optionally `CRM_ADMIN_NAME`. Then run `npm run setup` and `npm start`. Setup initializes the configured file or Redis store and refuses existing accounts. Do not put real passwords in committed files. `PORT` defaults to 3100. Production requires a stable `SESSION_SECRET` of at least 32 characters and always uses Secure cookies. `.env.local` is not loaded automatically; to use an existing file, run `node --env-file=.env.local server.js`.

For an existing legacy dataset, copy it to `data/sales`, run `node --env-file-if-exists=.env scripts/migrate-accounts.js` only in a fresh workspace, then `npm run import:legacy`. Import merges leads plus call/message history into the configured store, is repeatable without duplicate legacy IDs, and backs up the destination before importing. Owner names are matched to migrated accounts; unmatched leads go to the administrator for review. Original records remain intact in `data/sales`. Do not rerun migration or setup to move an existing cloud workspace: reuse its Redis connection.

## Administrator controls

Open **Team → Edit account & access** to edit a user's name/email, change the admin/sales role, activate or deactivate access, reset a password, or sign out all their sessions. Leave the password blank to keep it. Password resets require 12–200 characters and confirmation. Passwords are never returned by the account APIs or written into the audit trail. Your own administrator account cannot be deactivated or demoted through this screen.

Sales permissions separately control lead creation, candidate editing, archive/restore, and activity logging/follow-up completion. These restrictions are enforced by the server. Administrators retain full access, including editing and reassigning all candidates, even when the current owner is inactive. Account access changes revoke existing sessions. Renaming an account preserves its imported call/message ownership.

## Storage

Local development defaults to `data/crm/database.json`. File writes use a temporary file and atomic rename, with stale-save detection within a single Node process. Production file mode requires an absolute `CRM_DATA_DIR` outside the deployment/public directory; run only one process/replica. Use Redis for Vercel or multiple instances. Redis saves use atomic compare-and-set, so conflicting changes return HTTP 409 instead of overwriting records. Refresh before retrying a conflict.

Redis is selected when a complete `KV_REST_API_URL`/`KV_REST_API_TOKEN` or `UPSTASH_REDIS_REST_URL`/`UPSTASH_REDIS_REST_TOKEN` pair is configured. `CRM_STORAGE=redis` or `file` selects explicitly; the default is `auto`. `CRM_KV_KEY` defaults to `orbit-sales-db`, preserving the existing deployment's key. `npm run db:backup` exports the active store. `npm run db:push` copies a local database only to an empty Redis key.

Signed sessions last 12 hours, survive restarts with the same configured secret, and are revoked individually on logout. Password/access changes revoke all sessions for that account. Production binds to `0.0.0.0`; local development defaults to loopback. Set `HOST` when needed and serve production through HTTPS. Back up the private database and any separate legacy recordings to durable storage.

## Page routes

Overview `/`, Leads `/leads`, Pipeline `/pipeline`, Follow-ups `/follow-ups`, History `/history`, Team `/team`, Activity `/activity`. Team and Activity are administrator-only. `/sales`, `/admin` and `/index.html` remain supported entry aliases. Page selection survives reload, direct links and browser back/forward. Unknown API paths return 404 and unsupported methods return 405.

The old Recruiter `/sales` link redirects to this application. Set `SALES_PORTAL_URL` on the Recruiter server to the actual Sales deployment URL when hosting remotely.

## Legacy integration boundary

All original sales backend, browser extension, Android and MacroDroid sources are preserved under `legacy/`. They are reference code, not loaded by this server. Existing messages and calls can be viewed in History; new calls, emails and meetings can be logged manually on each lead. Automatic WhatsApp/Gmail ingestion, device call sync, recording playback and cloud relays require an authenticated adapter before they can run with this new session model. They are not claimed as connected or device-tested. The old backend should not be exposed publicly as-is.

## Verification

`npm run build` checks JavaScript syntax, route rewrites and assets. `npm test` checks the backend, deployment configuration, storage and migrations using isolated fixtures. `npm run test:e2e` checks real Chromium flows with disposable accounts and records (install the browser first with `npx playwright install chromium`). `npm run check` runs all three. Production deployment and physical-device integrations require separate verification.
