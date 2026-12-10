# Orbit Sales CRM

Standalone sales workspace extracted from Recruiter-portal. Node.js 22+, no runtime packages required. Runs at http://localhost:3100.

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

Set `CRM_ADMIN_EMAIL` and `CRM_ADMIN_PASSWORD` (minimum 12 characters), optionally `CRM_ADMIN_NAME`, in your environment, then run `npm run setup` and `npm start`. Do not put real passwords in committed files. `PORT` defaults to 3100. `CRM_DATA_DIR` can point to a persistent private directory. `COOKIE_SECURE=true` is required when serving behind HTTPS in production.

For an existing legacy dataset, copy it to `data/sales`, run `node scripts/migrate-accounts.js` only in a fresh workspace, then `npm run import:legacy`. Import is repeatable without duplicate legacy IDs and backs up the destination database before importing. Owner names are matched to migrated accounts; unmatched leads go to the administrator for review. Original records remain intact in `data/sales`.

## Administrator controls

Open **Team → Edit account & access** to edit a user's name/email, change the admin/sales role, activate or deactivate access, reset a password, or sign out all their sessions. Leave the password blank to keep it. Password resets require 12–200 characters and confirmation. Passwords are never returned by the account APIs or written into the audit trail. Your own administrator account cannot be deactivated or demoted through this screen.

Sales permissions separately control lead creation, candidate editing, archive/restore, and activity logging/follow-up completion. These restrictions are enforced by the server. Administrators retain full access, including editing and reassigning all candidates, even when the current owner is inactive. Account access changes revoke existing sessions. Renaming an account preserves its imported call/message ownership.

## Storage

`data/crm/database.json` holds CRM records and password hashes. Writes use a temporary file and atomic rename. Run one Node process against a data directory; this file store is not designed for multiple replicas or ephemeral serverless hosting. Back up the entire private `data` directory, including legacy recordings, to durable storage. Server sessions last 12 hours and are invalidated on restart. Binding defaults to loopback; use an HTTPS reverse proxy for external hosting.

The old Recruiter `/sales` link redirects to this application. Set `SALES_PORTAL_URL` on the Recruiter server to the actual Sales deployment URL when hosting remotely.

## Legacy integration boundary

All original sales backend, browser extension, Android and MacroDroid sources are preserved under `legacy/`. They are reference code, not loaded by this server. Existing messages and calls can be viewed in History; new calls, emails and meetings can be logged manually on each lead. Automatic WhatsApp/Gmail ingestion, device call sync, recording playback and cloud relays require an authenticated adapter before they can run with this new session model. They are not claimed as connected or device-tested. The old backend should not be exposed publicly as-is.

## Verification

`npm test` exercises login, forged-header rejection, lead ownership, reassignment restrictions, stale-update protection, validation, lifecycle, follow-up completion, archive/restore, team creation, deactivation, audit, persistence, CSRF and logout. Browser verification used a separate disposable data directory to create a lead, schedule and complete a follow-up, record an activity and verify persistence after reload. Production deployment and physical-device integrations are not verified.
