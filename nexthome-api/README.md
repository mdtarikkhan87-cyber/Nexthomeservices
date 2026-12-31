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
payment starts it (superseded in phase 1, see the next section: buying while a plan runs is refused,
except an upgrade). `expired` is read from `currentPeriodEnd`, so no job flips it. Deleting an account deletes its
subscription and keeps its payment records.

## Plans, upgrade/downgrade, cancellation and refunds (subscription phase 1) — PLACEHOLDER pricing

Built on the Paystack plumbing above. **Every price, slot count and fee is a placeholder**, defined in
one file, `src/lib/payment-plans.js` (each constant is named `PLACEHOLDER_*`). The rules from the
Terms (sections 4 and 5) live in `src/lib/billing.js` as pure functions (no database, no clock), which
is what makes them testable at every day boundary.

**There is no free tier** (PRD §6.5, confirmed by the client 2026-12-30): a landlord without an active
plan (paid, or an admin comp) has 0 listing slots (`NO_PLAN_SLOTS`), for every landlord account.

| | No plan | Monthly | Annual |
|---|---|---|---|
| Price | — | ₦5,000 (`PLACEHOLDER_MONTHLY_PRICE_KOBO`) | ₦50,000 = 10 months' price for 12 (`PLACEHOLDER_ANNUAL_MONTHS_CHARGED`) |
| Listing slots per rolling 28 days | 0 (`POST /listings` answers `403 PLAN_REQUIRED`) | 5 | 5 |
| Length | — | 30 days | 365 days |
| Cancel | — | yes | **no** (API refuses, no refund path) |

**One permission field.** A confirmed payment sets `UserRole.subscriptionState = 'active'` on the
landlord role, the same field the admin comp sets, so everything that already reads it is unchanged.
A paid period also stamps `UserRole.subscriptionExpiresAt`; an admin comp leaves it `NULL` (no end),
so a comp is never shortened or reverted by a payment or a lapse. When a paid period ends the role
reverts to `inactive` (no plan, so no new listings; existing ones stay): `lib/subscription-settle.js` does this on every read that
matters (login, refresh, `/auth/me`, listing creation, the payments routes, the admin user list), and
`scripts/expire-subscriptions.js` sweeps the rest (dry run by default; `--execute`; a non-local
database also needs `--allow-remote-database`).

**Listing allowance.** `POST /listings` counts the landlord's listings created in the last 28 days
(rejected ones don't count) against their slots, under a per-user advisory lock, and answers
`403 LISTING_ALLOWANCE_REACHED` with the allowance; with no active plan at all it answers
`403 PLAN_REQUIRED`. Over-allowance listings are never deleted; the account just can't add more.
No plan = 0, paid plan = its slots, admin comp = the paid-plan slots.

**Contract and cancellation.** The contract starts when OUR server confirms the payment. For 3 days
from then (`CANCELLATION_WINDOW_DAYS`) `POST /payments/subscription/cancel` cancels it, ends access
immediately and refunds `price − days used − fee`, where a "day" is a complete 24 hours from the
confirmation (a started day counts as a day: 23h59m = 1 day, 24h01m = 2, exactly 24h00m00s = 1;
72h00m00s is still inside the window, 72h00m01s is not) and the flat fee is
`PLACEHOLDER_CANCELLATION_FEE_KOBO`. Afterwards there is no refund (the plan runs to its end and
never renews). Already-ended plans: 409, no refund. Annual: 409 `annual_not_cancellable`.
`POST /payments/subscription/downgrade {plan}` records a downgrade to a lower PAID plan for the
period end (no refund); there is no free tier to drop to, so with today's two plans nothing qualifies. Buying a plan while one runs is refused, except an **upgrade** (monthly to annual), which is
charged `annual price − credit for the unused days of the current plan`; the quote is stored with the
payment, and a payment whose situation changed before it was confirmed is refunded in full
(`stale_upgrade` / `stale_purchase`) rather than misapplied.

**Refunds** are their own table (`refunds`, one per payment), with their own status
(`pending` / `processed` / `failed`), created in the same transaction as the cancellation and then sent
to Paystack's refund API. A refund is never marked refunded unless Paystack says so: the row is
`pending` once Paystack accepts it (`paystackRefundId` stored), `processed` only from Paystack's
`refund.processed` webhook (or a status check), and `failed` with a reason if Paystack refused or
couldn't be reached. `POST /admin/refunds/:id/retry` re-sends a failed one; before sending, the server
asks Paystack whether it already holds a refund for the transaction and adopts it, so a lost answer
can never cause a double refund. `GET /admin/refunds` lists them. In test mode Paystack leaves refunds
`pending`. Webhooks handled: `charge.success`, `refund.pending|processing|processed|failed`.

`GET /payments/subscription` returns everything the Upgrade page needs (plan, period, allowance,
what each plan would cost this account now, what cancelling would refund now, refunds).

**Deploying this (order matters).** Migration `20261224130000_subscription_phase1` is additive
(`ALTER TYPE ... ADD VALUE 'cancelled'`, new nullable/defaulted columns, one new table); run it by
hand against production BEFORE the code deploys, after `20261224120000_add_paystack_payments`. Existing
admin-comped landlords keep `subscriptionExpiresAt = NULL`, so they stay comped, but they are now
subject to the 5-slot paid allowance. Schedule `scripts/expire-subscriptions.js --execute` (hourly is
plenty) if you want idle accounts settled without anyone reading them.

## Bold Ads, response rate and Renew (phase 2) — PLACEHOLDER numbers

Implements Terms 4.3 (Bold Ads), 4.8 (response rate) and 4.12 (Renew). Every tunable number is a
named constant in `src/lib/ad-rules.js` (rules) or `src/lib/payment-plans.js` (price, period), marked
PLACEHOLDER; none of them is a client decision yet.

**Response rate.** An *enquiry* is a conversation about one of the advertiser's listings in which the
other person has written. It is *answered* once the advertiser has written anything in it afterwards
(a late reply counts). Only enquiries from the last 30 days are looked at, an enquiry counts once it
is answered or 48 hours old, and an enquirer whose account was deleted is ignored. It is worked out
from the `messages` table on each request (`src/lib/response-rate.js`, metadata only, archived
messages still count); nothing is stored, so it can't drift.

**Hidden from search.** With 5 or more counted enquiries and fewer than 30% answered, all of that
advertiser's ads leave `GET /listings`. Direct links still open and the owner still sees them.
Recovery is automatic: there is no stored flag, so replying to the waiting enquiries (or the ignored
ones ageing out of the 30 days) brings the ads back at once. A Bold Ad is exempt while it is Bold
(`BOLD_COUNTS_AS_BOOSTED` in `ad-rules.js`: the one switch that makes Bold and "Boosted" the same
thing for this rule, confirmed by the client 2026-12-31; set it to `false` to remove the exemption, nothing else depends on it).

**Ranking.** Bold Ads first, then everything else; inside each group by
`0.5^(days since posted-or-renewed / 14) × (0.4 + 0.6 × responseScore)`. The response score is the
answered share (a new advertiser starts as if 2 of 2 were answered) scaled down for slow typical
replies (full marks within 24 h, half at 7 days or more). Response rate therefore ranks Bold ads
against each other too.

**Bold Ads** are an add-on payment, not a plan: `POST /payments/initialize {"addon":"bold","listingId"}`
creates a `Payment` with `intent = addon`, `purpose = bold`, `listingId`. Confirming it (webhook or
verify) sets `Listing.boldUntil` (+28 days, stacking if bought while Bold) and touches nothing on the
subscription. It needs an active paid plan and a live, published, available listing of the buyer's own.
A payment that can no longer be applied when it confirms (plan ended, ad deleted) is refunded in
full (`Refund.reason = stale_addon`). Treated as non-refundable once applied.

**Bold time pauses while the ad is hidden** (client, 2026-12-31). The ad is visible when it is
approved, published and available (the same test search uses). When a Bold ad stops being visible
(unpublished, marked rented/sold, sent back to review by an edit, rejected by an admin, or hidden by an
account deletion request) the time left goes into `Listing.boldPausedSeconds` and `boldUntil` is
cleared; when it is visible again `boldUntil = now + that time`. No limit on how long it can stay
paused, and a rejected ad keeps its time (refunds are the client's call). Every such write goes through
`src/lib/listing-write.js`, a conditional update that re-reads and retries on a concurrent change.
Only the owner sees `boldPausedSeconds`.

**Renew.** `POST /listings/:id/renew` sets `Listing.renewedAt = now`, at most once per 24 hours
(including the first 24 hours after posting). It never touches `createdAt`, so "Posted N days ago" is
unchanged and the ad never becomes "New Today". Free; uses no listing slot.

Other endpoints: `GET /listings/mine/response-rate` (the owner's own record and whether it is hiding
their ads), `GET /payments/:reference` now also returns `listingId` and `refund`. List/detail
responses carry `isBold`, `renewedAt` and `landlordResponse` (the public rate); only the owner also
gets `boldUntil` and `nextRenewAt`. `PAYSTACK_CALLBACK_URL` now defaults to
`FRONTEND_URL/dashboard/subscription/return`.

**Deploying this (order matters).** Migration `20261224191536_phase2_bold_renew_response_rate` is
purely additive (two nullable `listings` columns, one nullable `payments` column, one index); run it
by hand against production BEFORE the code deploys. It was rehearsed on a populated database with
`prisma migrate diff` showing no drift.
