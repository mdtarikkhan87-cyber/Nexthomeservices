# nexthome-api

Express 5 + Prisma (PostgreSQL) backend for NextHome: auth, listings, services, ads,
messaging (Socket.IO), trust-layer verification, ratings, complaints and admin tooling.
Plain CommonJS JavaScript — no NestJS, no build step.

## Run it

```bash
cp .env.example .env        # fill in the values — see the legend inside
npm install                 # also runs `prisma generate`
npx prisma migrate deploy   # apply migrations to DATABASE_URL
npm run dev                 # nodemon, http://localhost:4000
npm start                   # production: node src/server.js
```

### Local database

`DATABASE_URL` in your local `.env` must point at a database on your own machine, never
at production (production's URL lives in Railway). `scripts/seed-dev.js` refuses to run
against anything that is not `localhost`.

```bash
# 1. start the local Postgres (leave it running): lives outside the repo
cd C:/Users/amish/nexthome-local-db && npm start     # postgresql://postgres:postgres@localhost:5432/nexthome_dev
# 2. in this folder
npx prisma migrate deploy      # schema up to date
node scripts/seed-dev.js       # demo accounts and listings (password for all: password123)
```

Demo accounts: `admin@`, `tenant@`, `landlord@` (verified, subscription active),
`landlord.new@` (not verified yet), `provider@`, `advertiser@`, `multi@` (several
roles), `serviceuser@` (Service User only: no saving homes or messaging landlords) and
`serviceuser.renter@` (Service User + Renter / Buyer), all `@demo.test`. Re-running the seed resets them.

### Deploying a schema change (production)

Nothing in this repo runs migrations on deploy: the Dockerfile starts the server
with `node src/server.js` and there is no `railway.json`. Unless a **Pre-deploy
Command** is set on the Railway service (Settings, Deploy), run them by hand,
and run them BEFORE pushing the code that needs them:

```bash
cd nexthome-api
# DATABASE_URL = the production database's PUBLIC connection URL (not the
# railway.internal one), set in this shell only. Never put it in .env.
npx prisma migrate status    # read-only: lists what is pending
npx prisma migrate deploy    # applies only what is pending
```

Additive migrations (a new table, column or enum value) are safe to apply while
the old code is still running, which is why the order is migrate first, then
deploy the code.

The server validates its environment at boot (`src/lib/env.js`) and exits with a clear
message if anything required is missing. `.env.example` lists every variable.
`GET /health` returns `{ "status": "ok" }`.

> Note: the Prisma client auto-loads `.env` from this directory, so values there are used
> even when you run scripts from elsewhere. Pre-set a variable (even to empty) in your
> shell to override it.

## Layout

```
src/
  server.js        boot: assertEnv(), HTTP server, Socket.IO
  app.js           middleware (helmet, CORS, cookies, rate limits) and route mounting
  routes/          one file per resource (auth, listings, services, ads, admin, ...)
  middleware/      authenticate / requireRole / requireAdmin
  lib/
    env.js           boot-time env validation
    refresh-tokens.js  refresh-token issue / rotate / revoke + cookie helpers
    rate-limit.js    express-rate-limit presets
    s3.js, email.js, twilio.js (phone OTP via Twilio Verify), socket.js, cors-origins.js
prisma/            schema.prisma and migrations
```

## Auth model

- **Access token**: short-lived JWT (15m), returned in the JSON body, sent as
  `Authorization: Bearer`.
- **Refresh token**: opaque random string in an httpOnly `nh_refresh` cookie (path `/auth`),
  stored hashed in `refresh_tokens`. `POST /auth/refresh` rotates it on every use; presenting
  an already-rotated token revokes the whole session family. `POST /auth/logout` revokes the
  session server-side. A password reset revokes all of a user's sessions.
- Cross-site cookies: production defaults to `SameSite=None; Secure`. Safari blocks these as
  third-party, so serve the API from a subdomain of the frontend's domain and set
  `REFRESH_COOKIE_SAMESITE=lax`.

## Rate limits (per IP)

Global 600 / 15 min · login 10 failures / 15 min · delete-account 10 failures / 15 min (keyed
by account when the request carries a valid token, so rotating IPs doesn't help) · OTP /
verification-email sends 5 / hour · OTP code checks 20 / 15 min · register, forgot-password
20 / hour. Behind Railway's proxy (`trust proxy` = 1) so the limits key on the real client IP.

## Account deletion

A soft delete with a **30-day grace period** (`GRACE_DAYS` in `src/lib/account-deletion.js`).

1. **Request** (`POST /auth/delete-account`, password re-checked, admins refused): the account
   is marked (`deletionRequestedAt`, `deletionScheduledFor`), every listing, service and ad it
   owns is unpublished (`isPublished = false`, rows kept), and all sessions are revoked.
2. **While pending**, the account can log in but only see itself, cancel, refresh and log out
   (`middleware/restrict-pending-deletion.js`); everything else is a 403 with
   `code: "ACCOUNT_PENDING_DELETION"`. Public pages stop showing its content immediately.
3. **Cancel** (`POST /auth/cancel-deletion`, only while the grace period is running): the
   account is restored. Its content is NOT republished; the owner does that item by item.
4. **Purge** (`scripts/purge-deleted-accounts.js`), for accounts whose date has passed: deletes
   the account's files from S3, then its content, and anonymises the user row. Details of what
   is deleted, kept and why are at the top of `src/lib/account-purge.js`. In short: messages,
   ratings (given and received) and payment records are kept, and the person reads as
   "Deleted user"; the real email, phone, password hash, maiden name, date of birth and company
   name are destroyed, and a company's CAC certificate and proof of address are deleted. The
   purge also deletes the signup OTP rows for the account's phone number and renames the admin
   audit-log entries about the account to "Deleted user". Audit entries carry a nullable
   `userId` (the one account an entry is about, set by `logAudit` in `admin.routes.js` on every
   new entry), and the purge matches by that id first, so an entry written under an earlier
   name is found too. Only legacy entries with no `userId` (written before the column existed
   and not traceable by the migration, which links only entries whose own text holds an account
   id) fall back to matching the current name and role, skipping a name another live account
   shares ("ambiguous"). The purge report and script output give the three counts separately.
   When a user changes their phone number (`PATCH /auth/me`), the signup OTP rows for the OLD
   number are deleted in the same transaction, so none is left that the purge could not find, and
   once the change is committed the files left in the old number's signup folder
   (`documents/pending-<sha256 of the old phone>/`) are deleted too. That second step is best
   effort: a storage failure is logged and never fails the phone change, and a file a role or company
   paper still points at is kept (the purge removes it through that stored key). Trust
   documents are swept from both `documents/<userId>/` and the signup folder
   `documents/pending-<sha256 of phone>/`, so replaced, abandoned and rejected uploads go too.

### Running the purge

```bash
node scripts/purge-deleted-accounts.js                 # DRY RUN: reports only (the default)
node scripts/purge-deleted-accounts.js --execute       # really purge (local database only)
node scripts/purge-deleted-accounts.js --execute --allow-remote-database   # production
# --now=<ISO date> simulates grace expiry (on production: dry run only), --user-id=<id> limits it to one account
```

Against a non-local database `--now` works in a dry run only; `--execute` with `--now` is refused.
The script exits 1 if any account was skipped
(for example a file couldn't be deleted from S3; that account is left untouched and retried on
the next run), so a scheduler shows the run as failed.

### Scheduling it (Railway cron)

Nothing in the API process runs the purge. Add a **separate Railway service** from this same
repo and folder (so it shares the image and the same `DATABASE_URL` / `AWS_*` variables), with:

- Start command: `node scripts/purge-deleted-accounts.js --execute --allow-remote-database`
- Cron schedule: `0 3 * * *` (daily, 03:00 UTC). The grace period is measured in days, so daily is plenty.
- Restart policy: never. A cron service must exit after each run, and this script does.

Do a **dry run in production first** (same command without `--execute`) and read what it reports.

### Required S3 permissions

The IAM user needs, in addition to what uploads already use:

```json
{
  "Effect": "Allow",
  "Action": "s3:DeleteObject",
  "Resource": [
    "arn:aws:s3:::YOUR_BUCKET/documents/*",
    "arn:aws:s3:::YOUR_BUCKET/listings/*",
    "arn:aws:s3:::YOUR_BUCKET/ads/*",
    "arn:aws:s3:::YOUR_BUCKET/ads-pending/*"
  ]
},
{
  "Effect": "Allow",
  "Action": "s3:ListBucket",
  "Resource": "arn:aws:s3:::YOUR_BUCKET",
  "Condition": { "StringLike": { "s3:prefix": ["documents/*"] } }
}
```

`s3:ListBucket` is on the BUCKET (no `/*`) and is limited here to the `documents/` prefix, the only
place the purge lists. Without these the purge skips every account rather than leave files behind.
Granting `ListBucket` also means a missing object returns 404 instead of 403.

### Deploying this feature (order matters)

The migration adds columns to `users`, `service_listings` and `advertisements`, and the new code
reads them. Run `prisma migrate deploy` against production **before** deploying (see above);
the new columns are nullable or default to "published", so the old code keeps working meanwhile.

## Message retention (archiving)

Terms 4.9: messages are **archived, not deleted,** once they are more than 60 days old, counted
from when they were sent. An archived message (`messages.archivedAt` set):

- is hidden from the two people in the conversation (`GET /conversations` and
  `GET /conversations/:id/messages` only read `archivedAt IS NULL`; the inbox preview is the newest
  visible message, and a conversation whose messages are all archived stays listed, empty);
- stays in the database and is readable by an admin: `GET /admin/conversations?userId=<id>` finds a
  user's conversations (with archived counts) and `GET /admin/conversations/:id/messages`
  returns every message, archived ones marked (`?archived=all|only|exclude`). Both are logged in the
  audit log by id only, never by name.

```bash
node scripts/archive-old-messages.js                 # DRY RUN: counts only (the default)
node scripts/archive-old-messages.js --execute       # really archive (local database only)
node scripts/archive-old-messages.js --execute --allow-remote-database   # production
# --now=<ISO date> simulates the date (on production: dry run only), --json prints the full report
```

It prints a before/after table (all / visible / archived), is safe to run repeatedly, works in
batches, and never deletes anything. Same safety rules as the purge: dry-run by default,
`--allow-remote-database` for a non-local database, `--execute` with `--now` refused on a
non-local database. Nothing runs it automatically: like the purge it needs its own **Railway cron
service** (start command `node scripts/archive-old-messages.js --execute --allow-remote-database`,
for example `30 3 * * *`). The code that decides what is archived is `src/lib/message-archive.js`;
there is no "under investigation" flag on a message or conversation today, so nothing is exempt.

**Deploying (order matters):** run `prisma migrate deploy` (migration `add_message_archiving`) against
production **before** deploying the code, which selects the new column; then do a dry run in
production and read it before creating the cron service.

## Uploads

Presigned S3 PUT URLs (`POST /uploads/presign`). S3 is mandatory in production. Outside
production, if no AWS variables are set, uploads fall back to local disk under `uploads/`
(`/dev-fake-upload`, `/dev-fake-file`) — never registered in production.

## Checks

```bash
npx oxlint src          # lint
npx prisma validate     # schema
```

## Payments (Paystack) — first pass, PLACEHOLDER pricing

One placeholder plan proves the plumbing end to end. The real tiers and prices are not decided; they
go in `src/lib/payment-plans.js` (the only place that sets what a customer is charged) and nothing
else has to change. The amount is always read from there on the server, never from the request.

Environment (see `.env.example`): `PAYSTACK_SECRET_KEY` (server only, never logged or returned),
`PAYSTACK_PUBLIC_KEY` (safe for the browser), optional `PAYSTACK_CALLBACK_URL`. Use the `sk_test_` /
`pk_test_` pair locally. Without the secret key every `/payments` route answers 503 and webhooks are
refused. In the Paystack dashboard (Settings, API Keys & Webhooks) set the webhook URL to
`https://<api-host>/webhooks/paystack`.

| Route | What it does |
|---|---|
| `POST /payments/initialize` (signed in) | Creates a `pending` payment with our own unique `reference`, calls Paystack's Initialize Transaction, returns `{ reference, authorizationUrl, accessCode, publicKey, amount, currency, plan }`. Send the user to `authorizationUrl` (or open the inline popup with `publicKey` + `accessCode`). |
| `POST /webhooks/paystack` (Paystack only) | Verifies `x-paystack-signature` (HMAC-SHA512 of the exact raw body with the secret key, constant-time) BEFORE reading anything; bad or missing signature is a 401. `charge.success` confirms the payment; other events are acknowledged and ignored. |
| `GET /payments/:reference` (owner only) | The payment's status from OUR database. While it is still `pending` it asks Paystack directly (verify) and applies the answer, so the page the customer returns to is right even if the webhook is late. |
| `GET /payments/subscription` | `none`, `active` or `expired`, with the period dates. |

**Source of truth.** `payments` rows. A payment becomes `confirmed` only from Paystack's own word (a
verified webhook, or the server's own verify call), and only if the amount and currency equal what we
asked for; a "success" for different money is marked `failed` (`amount_mismatch`) and logged.
**Idempotency.** `payments.reference` is unique and is the dedupe key. Confirming is one conditional
`UPDATE ... WHERE status <> 'confirmed'`, so when Paystack retries (or delivers twice at once) exactly one
delivery wins and extends the subscription, in the same transaction; every other delivery changes nothing
and still gets a 200. **Subscription.** One row per user (`subscriptions`); `none` = no row; a confirmed
payment starts it or extends it by the plan's days (from the current end if still active, from now if
not). `expired` is read from `currentPeriodEnd`, so no job flips it. Deleting an account deletes its
subscription and keeps its payment records.
