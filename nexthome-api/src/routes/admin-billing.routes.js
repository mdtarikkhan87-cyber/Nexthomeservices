const express = require("express");
const { query, validationResult } = require("express-validator");

const prisma = require("../lib/prisma");
const { PLANS, ADDONS } = require("../lib/payment-plans");
const { isRunning } = require("../lib/billing");
const { authenticate, requireAdmin } = require("../middleware/auth.middleware");

// ADMIN BILLING: a READ-ONLY view of payments, subscriptions and refunds, for the admin panel.
//
//   GET /admin/billing/payments       GET /admin/billing/subscriptions       GET /admin/billing/refunds
//
// What this file will never do:
//   * write anything: there is no POST/PATCH/DELETE here, and nothing below calls a function that writes
//     (in particular NOT settleExpiredSubscriptions, which GET /admin/users uses: it updates rows. The
//     "expired" state is worked out from the dates instead, the same rule as lib/billing.js isRunning);
//   * return a secret or a raw payload. Every item is built field by field from an explicit `select`, never
//     by spreading a row, so a column added to a table later cannot leak by accident;
//   * add up money. `total` is a count of rows, never a sum of amounts.
// Refunds are still retried with the existing POST /admin/refunds/:id/retry in admin.routes.js (untouched).
//
// Mounted in app.js at /admin/billing. It protects itself (authenticate + requireAdmin below) rather than
// relying on where it is mounted. Reading this data is NOT written to the audit log (decided with the admin
// panel owner: it is financial metadata, not private messages, and one entry per page flip would bury Activity).

const router = express.Router();

// Rows carry names and e-mail addresses: never cache them anywhere. Set first, so even a 401/403 carries it.
router.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});
router.use(authenticate, requireAdmin);

// Same answer shape as the other admin routes: 400 { errors: [...] }.
function checkValidation(req, res) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    res.status(400).json({ errors: errors.array() });
    return false;
  }
  return true;
}

// ---- Query parameters -------------------------------------------------------------------------------------------------

const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 100;
// Keeps (page - 1) * pageSize inside Postgres's 32-bit integer range (a huge OFFSET was a 500 once before).
const MAX_PAGE = 1_000_000;
const MAX_Q_LENGTH = 100;

const PAYMENT_STATUSES = ["pending", "confirmed", "failed"];
const PAYMENT_INTENTS = ["new", "upgrade", "addon"];
const SUBSCRIPTION_STATUSES = ["active", "expired", "cancelled"];
const REFUND_STATUSES = ["pending", "processed", "failed"];
// plan (a plan or add-on key) and reason are checked as a short lowercase slug, not against a fixed list: older rows
// can carry keys that are no longer in the plan table, and refund.reason is a free string in the schema.
const SLUG = /^[a-z0-9_]{1,40}$/;

// Every filter is optional; an empty value (?status=) means "not set", so an "All" choice in a form just works.
const optional = (name) => query(name).optional({ values: "falsy" });
// A repeated parameter (?status=a&status=b) arrives as an array. Refuse it rather than guess which one was meant.
const once = (name) => optional(name).custom((v) => typeof v === "string").withMessage(`Send ${name} once.`).bail();
const oneOf = (name, values) => once(name).isIn(values).withMessage(`${name} must be one of: ${values.join(", ")}.`);
const slug = (name) => once(name).matches(SLUG).withMessage(`${name} must be a short lowercase key such as "monthly".`);

const paging = [
  once("page").isInt({ min: 1, max: MAX_PAGE }).withMessage(`page must be a whole number from 1 to ${MAX_PAGE}.`),
  once("pageSize").isInt({ min: 1, max: MAX_PAGE_SIZE }).withMessage(`pageSize must be a whole number from 1 to ${MAX_PAGE_SIZE}.`),
  once("q")
    .custom((v) => v.trim().length <= MAX_Q_LENGTH)
    .withMessage(`q must be at most ${MAX_Q_LENGTH} characters.`),
];

const dateParam = (name) => once(name).isISO8601({ strict: true, strictSeparator: true }).withMessage(`${name} must be an ISO date such as 2026-12-31.`).bail();

function pagingOf(req) {
  const page = req.query.page ? parseInt(req.query.page, 10) : 1;
  const pageSize = req.query.pageSize ? parseInt(req.query.pageSize, 10) : DEFAULT_PAGE_SIZE;
  return { page, pageSize, skip: (page - 1) * pageSize, take: pageSize };
}

function paged(items, total, { page, pageSize }) {
  return { items, page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
}

// ---- Search -------------------------------------------------------------------------------------------------------------

// Prisma's `contains` / `mode: "insensitive"` is LIKE / ILIKE, where % and _ are wildcards (see the note on
// services.routes.js: ?category=% once matched everything). Backslash is Postgres's default LIKE escape character,
// so escaping these three makes the search text literal.
const escapeLike = (text) => text.replace(/[\\%_]/g, (c) => `\\${c}`);
const has = (field, text) => ({ [field]: { contains: text, mode: "insensitive" } });

// The search text, trimmed, or null when there is none.
function searchText(req) {
  const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
  return q ? escapeLike(q) : null;
}

// ---- What an admin may see of a person and of a plan ---------------------------------------------------------------------

const USER_SELECT = { id: true, name: true, email: true, anonymizedAt: true };

// A purged account is an empty "Deleted user" whose e-mail is a made-up placeholder (lib/account-purge.js): say so
// instead of showing the placeholder.
const userView = (u) => ({ id: u.id, name: u.name, email: u.anonymizedAt ? null : u.email, deleted: Boolean(u.anonymizedAt) });

const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
// A plan or add-on key as a label. A key that is not in the table (an older row) is shown as it is stored.
const planLabel = (key) => (!key ? null : own(PLANS, key) ? PLANS[key].label : own(ADDONS, key) ? ADDONS[key].label : key);

// ---- GET /admin/billing/payments -------------------------------------------------------------------------------------------
//
// Money is in KOBO. paystackTransactionId is only set once Paystack has confirmed the payment, so a pending or
// failed payment has none. plan is the plan key, or the add-on key ("bold") for a Bold Ad purchase.

const PAYMENT_SELECT = {
  id: true,
  reference: true,
  externalRef: true,
  status: true,
  method: true,
  amount: true,
  creditKobo: true,
  currency: true,
  purpose: true,
  intent: true,
  listingId: true,
  failureReason: true,
  paidAt: true,
  createdAt: true,
  user: { select: USER_SELECT },
  refund: { select: { id: true, status: true } },
};

const paymentView = (p) => ({
  id: p.id,
  reference: p.reference,
  paystackTransactionId: p.externalRef,
  status: p.status,
  method: p.method,
  amountKobo: p.amount,
  creditKobo: p.creditKobo,
  currency: p.currency,
  plan: p.purpose,
  planLabel: planLabel(p.purpose),
  intent: p.intent,
  listingId: p.listingId,
  failureReason: p.failureReason,
  paidAt: p.paidAt,
  createdAt: p.createdAt,
  user: userView(p.user),
  refund: p.refund ? { id: p.refund.id, status: p.refund.status } : null,
});

// A date alone ("2026-12-31") means that whole day in UTC; a full timestamp is taken as it is.
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const startOf = (v) => new Date(DATE_ONLY.test(v) ? `${v}T00:00:00.000Z` : v);
const endOf = (v) => new Date(DATE_ONLY.test(v) ? `${v}T23:59:59.999Z` : v);

router.get(
  "/payments",
  [
    ...paging,
    oneOf("status", PAYMENT_STATUSES),
    oneOf("intent", PAYMENT_INTENTS),
    slug("plan"),
    dateParam("from"),
    dateParam("to").custom((to, { req }) => !req.query.from || typeof req.query.from !== "string" || startOf(req.query.from) <= endOf(to)).withMessage("from must not be after to."),
  ],
  async (req, res) => {
    if (!checkValidation(req, res)) return;
    try {
      const { status, intent, plan, from, to } = req.query;
      const q = searchText(req);
      const createdAt = from || to ? { ...(from && { gte: startOf(from) }), ...(to && { lte: endOf(to) }) } : undefined;
      const where = {
        ...(status && { status }),
        ...(intent && { intent }),
        ...(plan && { purpose: plan }),
        ...(createdAt && { createdAt }),
        ...(q && { OR: [has("reference", q), has("externalRef", q), { user: has("name", q) }, { user: has("email", q) }] }),
      };
      const p = pagingOf(req);
      const [total, rows] = await Promise.all([
        prisma.payment.count({ where }),
        prisma.payment.findMany({ where, select: PAYMENT_SELECT, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: p.skip, take: p.take }),
      ]);
      res.json(paged(rows.map(paymentView), total, p));
    } catch (err) {
      console.error("[admin-billing] Failed to list payments:", err?.name || "unexpected error");
      res.status(500).json({ message: "Couldn't load payments." });
    }
  },
);

// ---- GET /admin/billing/subscriptions ------------------------------------------------------------------------------------
//
// One row per account that has (or had) a paid plan. An admin COMP is not a subscription: it is a flag on the
// account's landlord role and has no row here.
//
// status is the EFFECTIVE status, worked out from the dates and never written back: "cancelled" (cancelled inside the
// 3-day window), "active" (running now), or "expired" (the paid period has ended, whether or not the stored status has
// been updated yet). storedStatus is the column as it is.

const SUBSCRIPTION_SELECT = {
  id: true,
  plan: true,
  status: true,
  currentPeriodStart: true,
  currentPeriodEnd: true,
  contractStartedAt: true,
  amountPaidKobo: true,
  cancelRequestedAt: true,
  cancelledAt: true,
  scheduledPlan: true,
  createdAt: true,
  user: { select: USER_SELECT },
  lastPayment: { select: { reference: true, externalRef: true } },
};

const effectiveStatus = (sub, now) => (sub.status === "cancelled" ? "cancelled" : isRunning(sub, now) ? "active" : "expired");

const subscriptionView = (s, now) => ({
  id: s.id,
  user: userView(s.user),
  plan: s.plan,
  planLabel: planLabel(s.plan),
  status: effectiveStatus(s, now),
  storedStatus: s.status,
  currentPeriodStart: s.currentPeriodStart,
  currentPeriodEnd: s.currentPeriodEnd,
  contractStartedAt: s.contractStartedAt,
  amountPaidKobo: s.amountPaidKobo,
  cancelRequestedAt: s.cancelRequestedAt,
  cancelledAt: s.cancelledAt,
  scheduledPlan: s.scheduledPlan,
  lastPayment: s.lastPayment ? { reference: s.lastPayment.reference, paystackTransactionId: s.lastPayment.externalRef } : null,
  createdAt: s.createdAt,
});

// The same three states as effectiveStatus, as a database filter.
const statusWhere = (status, now) =>
  status === "active"
    ? { status: "active", currentPeriodEnd: { gt: now } }
    : status === "cancelled"
      ? { status: "cancelled" }
      : { OR: [{ status: "expired" }, { status: "active", currentPeriodEnd: { lte: now } }] };

router.get("/subscriptions", [...paging, oneOf("status", SUBSCRIPTION_STATUSES), slug("plan")], async (req, res) => {
  if (!checkValidation(req, res)) return;
  try {
    const now = new Date();
    const { status, plan } = req.query;
    const q = searchText(req);
    const and = [
      ...(status ? [statusWhere(status, now)] : []),
      ...(plan ? [{ plan }] : []),
      ...(q ? [{ OR: [{ user: has("name", q) }, { user: has("email", q) }, { lastPayment: has("reference", q) }] }] : []),
    ];
    const where = and.length ? { AND: and } : {};
    const p = pagingOf(req);
    const [total, rows] = await Promise.all([
      prisma.subscription.count({ where }),
      prisma.subscription.findMany({ where, select: SUBSCRIPTION_SELECT, orderBy: [{ updatedAt: "desc" }, { id: "desc" }], skip: p.skip, take: p.take }),
    ]);
    res.json(paged(rows.map((s) => subscriptionView(s, now)), total, p));
  } catch (err) {
    console.error("[admin-billing] Failed to list subscriptions:", err?.name || "unexpected error");
    res.status(500).json({ message: "Couldn't load subscriptions." });
  }
});

// ---- GET /admin/billing/refunds -----------------------------------------------------------------------------------------------
//
// failureReason is a short reason (at most 200 characters) from us or from Paystack's refund answer, never a payload.
// canRetry only tells the screen whether to offer the button; the rule itself is enforced by POST /admin/refunds/:id/retry.

const REFUND_SELECT = {
  id: true,
  status: true,
  amountKobo: true,
  reason: true,
  daysCharged: true,
  chargedKobo: true,
  feeKobo: true,
  failureReason: true,
  attempts: true,
  paystackRefundId: true,
  expectedAt: true,
  processedAt: true,
  createdAt: true,
  user: { select: USER_SELECT },
  payment: { select: { reference: true, externalRef: true, amount: true, currency: true } },
};

const refundView = (r) => ({
  id: r.id,
  status: r.status,
  amountKobo: r.amountKobo,
  reason: r.reason,
  daysCharged: r.daysCharged,
  chargedKobo: r.chargedKobo,
  feeKobo: r.feeKobo,
  failureReason: r.failureReason,
  attempts: r.attempts,
  paystackRefundId: r.paystackRefundId,
  expectedAt: r.expectedAt,
  processedAt: r.processedAt,
  createdAt: r.createdAt,
  user: userView(r.user),
  payment: { reference: r.payment.reference, paystackTransactionId: r.payment.externalRef, amountKobo: r.payment.amount, currency: r.payment.currency },
  canRetry: r.status === "failed",
});

router.get("/refunds", [...paging, oneOf("status", REFUND_STATUSES), slug("reason")], async (req, res) => {
  if (!checkValidation(req, res)) return;
  try {
    const { status, reason } = req.query;
    const q = searchText(req);
    const where = {
      ...(status && { status }),
      ...(reason && { reason }),
      ...(q && {
        OR: [{ payment: has("reference", q) }, { payment: has("externalRef", q) }, has("paystackRefundId", q), { user: has("name", q) }, { user: has("email", q) }],
      }),
    };
    const p = pagingOf(req);
    const [total, rows] = await Promise.all([
      prisma.refund.count({ where }),
      prisma.refund.findMany({ where, select: REFUND_SELECT, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: p.skip, take: p.take }),
    ]);
    res.json(paged(rows.map(refundView), total, p));
  } catch (err) {
    console.error("[admin-billing] Failed to list refunds:", err?.name || "unexpected error");
    res.status(500).json({ message: "Couldn't load refunds." });
  }
});

module.exports = router;
