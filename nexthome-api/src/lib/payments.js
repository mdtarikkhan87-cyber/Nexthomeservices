const crypto = require("crypto");

const prisma = require("./prisma");
const paystack = require("./paystack");
const billing = require("./billing");
const { PLANS, ADDONS, PLACEHOLDER_CANCELLATION_FEE_KOBO, CANCELLATION_WINDOW_DAYS, CONTACT_EMAIL } = require("./payment-plans");
const { getListingAllowance } = require("./listing-allowance");
const { settleExpiredSubscriptions } = require("./subscription-settle");
const { publishRoleChange, publishListingChange, ACTOR } = require("./realtime");
const { sendEmail } = require("./email");
const { captureError } = require("./monitoring");

// PAYMENT RECORDS ARE THE SOURCE OF TRUTH for "did this user actually pay". A payment becomes
// `confirmed` only here, from Paystack's own word (a signature-verified webhook, or a verify
// call this server makes itself), never from anything the browser says. What a payment is worth
// (a new period, an upgrade) was fixed when the checkout started, from lib/billing.js.
//
// IDEMPOTENCY. Paystack retries webhooks, and the same event can arrive twice at once. The
// dedupe key is the payment's unique `reference`, and the whole decision is ONE conditional
// UPDATE ("set confirmed WHERE this row is not confirmed yet"): Postgres lets exactly one
// caller win it. Only the winner changes the subscription, in the same transaction. Every other
// delivery finds the row already confirmed and changes nothing.

const newReference = () => `nh-${crypto.randomUUID().replace(/-/g, "")}`;

/**
 * Starts a checkout: works out what this plan costs THIS account right now (lib/billing.js),
 * and writes the pending record BEFORE Paystack is called, so a fast webhook always finds it.
 * Returns { ok: true, payment } or { ok: false, code, message } when the plan can't be bought now.
 */
async function createPendingPayment({ userId, planKey, now = new Date() }) {
  const current = await prisma.subscription.findUnique({ where: { userId } });
  const quote = billing.quotePurchase({ current, targetKey: planKey, now });
  if (!quote.ok) return quote;
  const plan = PLANS[planKey];
  const payment = await prisma.payment.create({
    data: {
      userId,
      method: "paystack",
      amount: quote.amountKobo,
      currency: plan.currency,
      purpose: planKey,
      status: "pending",
      reference: newReference(),
      intent: quote.intent,
      creditKobo: quote.creditKobo,
      basePeriodEnd: quote.basePeriodEnd,
    },
  });
  return { ok: true, payment, quote };
}

// ---------------------------------------------------------------------------------------------
// ADD-ONS (a Bold Ad). Bought per listing, separate from the subscription: a confirmed add-on
// payment only ever changes that listing's `boldUntil`, never the Subscription or the access flag.
// ---------------------------------------------------------------------------------------------

// Why an add-on can't be bought or applied right now, or null when it can. Used both when the
// checkout starts and again when the payment confirms (things change in between).
function addonProblem({ role, listing, userId }) {
  if (!role || role.subscriptionState !== "active") return { code: "needs_paid_plan", message: "Bold Ads are for members on an active paid plan. Upgrade your plan first." };
  if (!listing || listing.landlordId !== userId) return { code: "listing_not_found", message: "That listing wasn't found on your account." };
  if (listing.status !== "live" || !listing.isPublished || listing.availability !== "available")
    return { code: "listing_not_live", message: "Only a live, published ad that is still available can be made Bold." };
  return null;
}

/** Starts an add-on checkout. Returns { ok: true, payment } or { ok: false, code, message }. */
async function createPendingAddonPayment({ userId, addonKey, listingId, now = new Date() }) {
  const addon = ADDONS[addonKey];
  if (!addon) return { ok: false, code: "unknown_addon", message: "Unknown add-on." };
  await settleExpiredSubscriptions({ userId, now });
  const [role, listing] = await Promise.all([
    prisma.userRole.findUnique({ where: { userId_role: { userId, role: "landlord" } }, select: { subscriptionState: true } }),
    prisma.listing.findUnique({ where: { id: String(listingId) } }),
  ]);
  const problem = addonProblem({ role, listing, userId });
  if (problem) return { ok: false, ...problem };
  const payment = await prisma.payment.create({
    data: { userId, method: "paystack", amount: addon.amountKobo, currency: addon.currency, purpose: addonKey, status: "pending", reference: newReference(), intent: "addon", listingId: listing.id },
  });
  return { ok: true, payment, addon };
}

// none / active / expired / cancelled, from the row and the clock.
function effectiveSubscription(sub, now = new Date()) {
  if (!sub) return { status: "none", plan: null, currentPeriodStart: null, currentPeriodEnd: null };
  const status = sub.status === "cancelled" ? "cancelled" : billing.isRunning(sub, now) ? "active" : "expired";
  return { status, plan: sub.plan, currentPeriodStart: sub.currentPeriodStart, currentPeriodEnd: sub.currentPeriodEnd };
}

// The role's access flag follows the subscription, using the field every existing check reads.
// An admin comp (active, no expiry) is never shortened or replaced by a payment.
async function grantAccess(tx, userId, periodEnd) {
  const role = await tx.userRole.findUnique({ where: { userId_role: { userId, role: "landlord" } } });
  if (!role) return null;
  const comp = role.subscriptionState === "active" && role.subscriptionExpiresAt === null;
  if (comp) return role;
  return tx.userRole.update({ where: { id: role.id }, data: { subscriptionState: "active", subscriptionExpiresAt: periodEnd } });
}

// Ends payment-sourced access now (a cancellation inside the window). A comp stays.
async function revokePaidAccess(tx, userId) {
  const role = await tx.userRole.findUnique({ where: { userId_role: { userId, role: "landlord" } } });
  if (!role || role.subscriptionExpiresAt === null) return role;
  return tx.userRole.update({ where: { id: role.id }, data: { subscriptionState: "inactive", subscriptionExpiresAt: null } });
}

// A confirmed payment that no longer fits the account's situation (the quote went stale between
// starting the checkout and paying: the plan was cancelled, ended, or bought elsewhere meanwhile).
// The customer paid, so the money goes back instead of buying the wrong thing.
function staleReason(payment, current, now) {
  if (payment.intent === "upgrade") {
    const same = current && billing.isRunning(current, now) && payment.basePeriodEnd && current.currentPeriodEnd.getTime() === payment.basePeriodEnd.getTime();
    return same ? null : "stale_upgrade";
  }
  return billing.isRunning(current, now) ? "stale_purchase" : null;
}

/**
 * Applies what Paystack reports about one transaction (a webhook's `data`, or a verify answer).
 * Safe to call any number of times, concurrently, for the same transaction.
 *
 * Returns { outcome }, one of:
 *   "confirmed"           this call confirmed the payment and started/changed the subscription
 *   "already-confirmed"   it was confirmed before; nothing changed
 *   "refunded-stale"      confirmed, but it no longer fitted the account: a full refund was started
 *   "unknown-reference"   not one of our payments; ignored
 *   "mismatch"            Paystack reports success for a different amount/currency than we asked
 *                         for: NOT confirmed, marked failed, logged for a human
 *   "failed"              Paystack reports the attempt failed; recorded
 *   "pending"             not finished (e.g. abandoned); left as it is
 */
async function applyTransaction(data, { now = new Date() } = {}) {
  const reference = typeof data?.reference === "string" ? data.reference : null;
  if (!reference) return { outcome: "unknown-reference" };
  const payment = await prisma.payment.findUnique({ where: { reference } });
  if (!payment) return { outcome: "unknown-reference" };
  if (payment.status === "confirmed") return { outcome: "already-confirmed", payment };

  if (data.status === "failed") {
    await prisma.payment.updateMany({ where: { id: payment.id, status: "pending" }, data: { status: "failed", failureReason: "declined" } });
    return { outcome: "failed" };
  }
  if (data.status !== "success") return { outcome: "pending" };

  // Never trust a "success" for the wrong money. The expected amount is OUR record.
  if (data.amount !== payment.amount || data.currency !== payment.currency) {
    await prisma.payment.updateMany({ where: { id: payment.id, status: { not: "confirmed" } }, data: { status: "failed", failureReason: "amount_mismatch" } });
    console.error(`[payments] Paystack reported a success for ${payment.reference} that doesn't match the amount we asked for. Not confirmed; needs a look.`);
    return { outcome: "mismatch" };
  }
  if (!(payment.intent === "addon" ? ADDONS[payment.purpose] : PLANS[payment.purpose])) {
    // A plan that no longer exists in the table: don't guess how much access it bought.
    await prisma.payment.updateMany({ where: { id: payment.id, status: { not: "confirmed" } }, data: { status: "failed", failureReason: "unknown_plan" } });
    console.error(`[payments] ${payment.reference} was paid for a plan that no longer exists. Not confirmed; needs a look.`);
    return { outcome: "mismatch" };
  }

  const paidAt = data.paid_at ? new Date(data.paid_at) : now;
  const result = await prisma.$transaction(async (tx) => {
    // The ONE decision. Exactly one concurrent caller gets count 1.
    const claimed = await tx.payment.updateMany({
      where: { id: payment.id, status: { not: "confirmed" } },
      data: { status: "confirmed", paidAt: Number.isNaN(paidAt.getTime()) ? now : paidAt, externalRef: data.id != null ? String(data.id) : null, failureReason: null },
    });
    if (claimed.count === 0) return { kind: "lost" };

    // Serialise subscription changes per user (two different payments for one person).
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${payment.userId} FOR UPDATE`;

    // An add-on touches only its listing. Same per-user lock, so two Bold payments for one ad
    // stack one after the other instead of overwriting each other.
    if (payment.intent === "addon") {
      const [role, listing] = await Promise.all([
        tx.userRole.findUnique({ where: { userId_role: { userId: payment.userId, role: "landlord" } }, select: { subscriptionState: true } }),
        payment.listingId ? tx.listing.findUnique({ where: { id: payment.listingId } }) : null,
      ]);
      if (addonProblem({ role, listing, userId: payment.userId })) {
        const refund = await tx.refund.create({ data: { paymentId: payment.id, userId: payment.userId, amountKobo: payment.amount, reason: "stale_addon", status: "pending" } });
        return { kind: "stale", refundId: refund.id };
      }
      const from = listing.boldUntil && listing.boldUntil.getTime() > now.getTime() ? listing.boldUntil : now;
      const boldUntil = new Date(from.getTime() + ADDONS[payment.purpose].periodDays * billing.DAY_MS);
      // Conditional: only if the ad is still visible and its Bold period is what was read. If it was
      // hidden (and its Bold time paused) a moment ago, the purchase can't be applied: full refund,
      // exactly as if it had been hidden before the payment confirmed.
      const applied = await tx.listing.updateMany({
        where: { id: listing.id, status: "live", isPublished: true, availability: "available", boldUntil: listing.boldUntil, boldPausedSeconds: null },
        data: { boldUntil },
      });
      if (applied.count === 0) {
        const refund = await tx.refund.create({ data: { paymentId: payment.id, userId: payment.userId, amountKobo: payment.amount, reason: "stale_addon", status: "pending" } });
        return { kind: "stale", refundId: refund.id };
      }
      const updated = await tx.listing.findUnique({ where: { id: listing.id } });
      return { kind: "addon", listing: updated, boldUntil };
    }

    const current = await tx.subscription.findUnique({ where: { userId: payment.userId } });

    const stale = staleReason(payment, current, now);
    if (stale) {
      const refund = await tx.refund.create({ data: { paymentId: payment.id, userId: payment.userId, amountKobo: payment.amount, reason: stale, status: "pending" } });
      return { kind: "stale", refundId: refund.id };
    }

    // THE CONTRACT IS FORMED HERE, at the moment of confirmation (Terms 5.5): the 3-day window and
    // the days-used count both run from `now`.
    const next = billing.nextSubscription({ current, payment, now });
    await tx.subscription.upsert({
      where: { userId: payment.userId },
      create: { userId: payment.userId, lastPaymentId: payment.id, ...next },
      update: { lastPaymentId: payment.id, ...next },
    });
    const role = await grantAccess(tx, payment.userId, next.currentPeriodEnd);
    return { kind: "confirmed", role, next };
  });

  if (result.kind === "lost") return { outcome: "already-confirmed" };
  if (result.kind === "stale") {
    console.error(`[payments] ${payment.reference} was paid for something that no longer fits the account; refunding it in full.`);
    await processRefund(result.refundId);
    return { outcome: "refunded-stale" };
  }
  console.log(`[payments] confirmed ${payment.reference}`);
  if (result.kind === "addon") {
    await publishListingChange(result.listing, ACTOR.SELF).catch((err) => console.error("[payments] listing update broadcast failed:", err?.message || err));
    sendAddonConfirmation(payment, result.listing, result.boldUntil).catch((err) => console.error("[payments] confirmation email failed:", err?.message || err));
    return { outcome: "confirmed" };
  }
  if (result.role) publishRoleChange(payment.userId, result.role, ACTOR.SELF);
  sendPurchaseConfirmation(payment, result.next).catch((err) => console.error("[payments] confirmation email failed:", err?.message || err));
  return { outcome: "confirmed" };
}

// Terms 5.5: the customer is told their purchase is confirmed. Best effort: a mail outage must
// never undo a confirmed payment.
async function sendPurchaseConfirmation(payment, next) {
  const user = await prisma.user.findUnique({ where: { id: payment.userId }, select: { email: true, name: true } });
  if (!user) return;
  const plan = PLANS[payment.purpose];
  const naira = (k) => `₦${(k / 100).toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const manage = `${process.env.FRONTEND_URL || ""}/dashboard/subscription#manage`;
  const cancel = plan.cancellable
    ? `You can cancel within ${CANCELLATION_WINDOW_DAYS} days of this email from Subscription in your account; the refund depends on how long you have had the plan, less an admin fee (Terms 5.5).`
    : "Annual plans can't be cancelled or downgraded (Terms 5.9).";
  await sendEmail({
    to: user.email,
    subject: `Your ${plan.label} plan is active`,
    html: `<p>Hi ${user.name},</p><p>Thank you. We received ${naira(payment.amount)} and your <strong>${plan.label}</strong> plan is now active until <strong>${next.currentPeriodEnd.toDateString()}</strong>. It does not renew automatically.</p><p>${cancel}</p><p>Manage your plan, cancel, or follow a refund: <a href="${manage}">${manage}</a></p><p>Questions: ${CONTACT_EMAIL}</p>`,
  });
}

async function sendAddonConfirmation(payment, listing, boldUntil) {
  const user = await prisma.user.findUnique({ where: { id: payment.userId }, select: { email: true, name: true } });
  if (!user) return;
  const addon = ADDONS[payment.purpose];
  const naira = (k) => `₦${(k / 100).toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const link = `${process.env.FRONTEND_URL || ""}/dashboard/subscription#manage`;
  await sendEmail({
    to: user.email,
    subject: `Your ${addon.label} is live`,
    html: `<p>Hi ${user.name},</p><p>Thank you. We received ${naira(payment.amount)} and your ad <strong>${listing.title}</strong> is now a <strong>${addon.label}</strong> until <strong>${boldUntil.toDateString()}</strong> while it stays visible. It is highlighted and listed above ordinary ads on the same page. If you unpublish the ad, mark it rented or sold, or it goes back to review after an edit, the Bold time left is paused and starts again when the ad is visible again. Add-ons are not refundable once applied.</p><p>Your plan and billing: <a href="${link}">${link}</a></p><p>Questions: ${CONTACT_EMAIL}</p>`,
  });
}

/** For a payment still pending, asks Paystack directly and applies the answer. Never throws. */
async function reconcilePending(payment) {
  if (payment.status !== "pending" || !payment.reference || !paystack.isConfigured()) return payment;
  try {
    await applyTransaction(await paystack.verifyTransaction(payment.reference));
  } catch (err) {
    // A transaction Paystack has no record of yet (the customer hasn't opened checkout) is a normal "not yet".
    if (!(err instanceof paystack.PaystackError)) {
      console.error("[payments] reconcile failed:", err?.name || err);
      captureError(err, "payments-reconcile");
    }
  }
  return prisma.payment.findUnique({ where: { id: payment.id } });
}

// ---------------------------------------------------------------------------------------------
// CANCELLATION. The decision is billing.computeCancellation (Terms 5.5-5.11); this applies it.
// ---------------------------------------------------------------------------------------------

const publicRefund = (r) =>
  r && {
    id: r.id,
    status: r.status,
    amountKobo: r.amountKobo,
    reason: r.reason,
    daysCharged: r.daysCharged,
    chargedKobo: r.chargedKobo,
    feeKobo: r.feeKobo,
    requestedAt: r.createdAt,
    expectedAt: r.expectedAt,
    processedAt: r.processedAt,
  };

const REFUSALS = {
  annual_not_cancellable: "Annual plans can't be cancelled or downgraded.",
  expired: "Your plan has already ended, so there is nothing to cancel and no refund is due.",
  already_cancelled: "This subscription was already cancelled.",
};

/**
 * Cancels the user's subscription as Terms 5.5 allows. Returns
 *   { ok: false, code, message }                 refused (annual, already ended, already cancelled, none)
 *   { ok: true, outcome: "cancelled", refund }   cancelled inside the 3 days; `refund` is null when nothing is due
 *   { ok: true, outcome: "no_refund", ... }      asked after the 3 days: no refund, access runs to the period end
 * The cancellation and the refund RECORD are one transaction; Paystack is called only after it
 * commits, so a failure there leaves a refund that can be retried, never a lost one.
 */
async function cancelSubscription(userId, { now = new Date() } = {}) {
  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
    const sub = await tx.subscription.findUnique({ where: { userId } });
    if (!sub) return { ok: false, code: "none", message: "You don't have a subscription to cancel." };
    const decision = billing.computeCancellation(sub, now);
    if (!decision.allowed) return { ok: false, code: decision.reason, message: REFUSALS[decision.reason] ?? "This can't be cancelled." };

    if (!decision.inWindow) {
      await tx.subscription.update({ where: { userId }, data: { cancelRequestedAt: sub.cancelRequestedAt ?? now } });
      return { ok: true, outcome: "no_refund", accessUntil: sub.currentPeriodEnd, decision };
    }

    await tx.subscription.update({ where: { userId }, data: { status: "cancelled", cancelledAt: now, cancelRequestedAt: now, scheduledPlan: null } });
    const role = await revokePaidAccess(tx, userId);
    let refund = null;
    const payment = sub.lastPaymentId ? await tx.payment.findUnique({ where: { id: sub.lastPaymentId } }) : null;
    const amountKobo = payment ? Math.min(decision.refundKobo, payment.amount) : 0;
    if (payment && amountKobo > 0) {
      refund = await tx.refund.create({
        data: { paymentId: payment.id, userId, amountKobo, status: "pending", reason: "cancellation", daysCharged: decision.daysCharged, chargedKobo: decision.chargedKobo, feeKobo: decision.feeKobo },
      });
    }
    return { ok: true, outcome: "cancelled", refund, role, decision };
  });

  if (!result.ok) return result;
  if (result.role) publishRoleChange(userId, result.role, ACTOR.SELF);
  let refund = result.refund ?? null;
  if (refund) {
    await processRefund(refund.id);
    refund = await prisma.refund.findUnique({ where: { id: refund.id } });
  }
  return { ok: true, outcome: result.outcome, accessUntil: result.accessUntil, decision: result.decision, refund: publicRefund(refund) ?? null };
}

/** Records a downgrade request (Terms 5.6): no refund, the lower plan starts when the paid period ends. */
async function scheduleDowngrade(userId, targetKey, { now = new Date() } = {}) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
    const current = await tx.subscription.findUnique({ where: { userId } });
    const quote = billing.quoteDowngrade({ current, targetKey, now });
    if (!quote.ok) return quote;
    await tx.subscription.update({ where: { userId }, data: { scheduledPlan: quote.targetKey } });
    return quote;
  });
}

// ---------------------------------------------------------------------------------------------
// REFUNDS, tracked like payments: our row first, then Paystack's refund API, then its webhooks.
// ---------------------------------------------------------------------------------------------

// Paystack's refund states: pending, processing, processed, failed, needs-attention.
const mapRefundStatus = (s) => (s === "processed" ? "processed" : s === "failed" ? "failed" : "pending");

// Only moves forward: a processed refund is final.
async function setRefundFromPaystack(refund, ps) {
  if (refund.status === "processed") return refund;
  const status = mapRefundStatus(ps.status);
  return prisma.refund.update({
    where: { id: refund.id },
    data: {
      status,
      paystackRefundId: ps.id != null ? String(ps.id) : refund.paystackRefundId,
      expectedAt: ps.expected_at ? new Date(ps.expected_at) : refund.expectedAt,
      processedAt: status === "processed" ? refund.processedAt ?? new Date(ps.refunded_at ?? Date.now()) : refund.processedAt,
      failureReason: status === "failed" ? String(ps.failure_reason ?? ps.status ?? "failed").slice(0, 200) : null,
    },
  });
}

/**
 * Sends a pending (or failed) refund to Paystack. Safe to call again: it only ever sends one
 * refund per payment.
 *   1. Claim it (compare-and-swap on `attempts`), so two callers can't both send.
 *   2. Ask Paystack whether it already holds a refund for that transaction (a previous attempt may
 *      have got through and only the answer was lost), and adopt it if so.
 *   3. Otherwise create it. A refused or unreachable call leaves the row `failed` with the reason,
 *      for a retry; it is never marked refunded without Paystack saying it accepted one.
 */
async function processRefund(refundId) {
  const refund = await prisma.refund.findUnique({ where: { id: refundId }, include: { payment: true } });
  // Nothing to send when it is done, or when Paystack already holds it and it hasn't failed.
  if (!refund || refund.status === "processed" || (refund.paystackRefundId && refund.status === "pending")) return refund;
  const claim = await prisma.refund.updateMany({
    where: { id: refund.id, status: { in: ["pending", "failed"] }, attempts: refund.attempts },
    data: { attempts: { increment: 1 }, status: "pending", failureReason: null },
  });
  if (claim.count === 0) return prisma.refund.findUnique({ where: { id: refund.id } }); // someone else is on it

  const fail = (reason) => prisma.refund.update({ where: { id: refund.id }, data: { status: "failed", failureReason: String(reason).slice(0, 200) } });
  if (!paystack.isConfigured()) return fail("payments_not_configured");
  if (!refund.payment.externalRef || !refund.payment.reference) return fail("missing_transaction_id");

  try {
    const existing = await paystack.listRefundsForTransaction(refund.payment.externalRef);
    const live = (existing ?? []).find((r) => r.status !== "failed");
    if (live) return setRefundFromPaystack(refund, live);
    const created = await paystack.createRefund({
      transactionReference: refund.payment.reference,
      amountKobo: refund.amountKobo,
      currency: refund.payment.currency,
      customerNote: refund.reason === "cancellation" ? "Cancellation of your subscription" : "Your payment could not be applied",
      merchantNote: `refund ${refund.id}`,
    });
    return setRefundFromPaystack(refund, created);
  } catch (err) {
    console.error(`[refunds] Paystack did not accept refund ${refund.id}:`, err instanceof paystack.PaystackError ? err.message : err?.name || "unexpected error");
    captureError(err, "refund-create");
    return fail(err instanceof paystack.PaystackError ? err.message : "could_not_reach_paystack");
  }
}

/** A refund webhook (refund.pending / processing / processed / failed). Matched by the original transaction's reference. */
async function applyRefundEvent(data) {
  const ref = typeof data?.transaction_reference === "string" ? data.transaction_reference : null;
  if (!ref) return { outcome: "unknown-refund" };
  const refund = await prisma.refund.findFirst({ where: { payment: { reference: ref } } });
  if (!refund) return { outcome: "unknown-refund" };
  const before = refund.status;
  // A late event about an EARLIER refund attempt (one Paystack failed, since replaced) is not about this one.
  if (refund.paystackRefundId && data.id != null && String(data.id) !== refund.paystackRefundId) return { outcome: "other-refund" };
  const after = await setRefundFromPaystack(refund, { ...data, id: data.id });
  return { outcome: before === after.status ? "unchanged" : "updated", status: after.status };
}

/** Asks Paystack where a refund stands (for a refund we hold an id for) and updates our row. Never throws. */
async function refreshRefund(refund) {
  if (!refund || !refund.paystackRefundId || refund.status === "processed" || !paystack.isConfigured()) return refund;
  try {
    return await setRefundFromPaystack(refund, await paystack.fetchRefund(refund.paystackRefundId));
  } catch {
    return refund;
  }
}

// ---------------------------------------------------------------------------------------------
// What the "Subscription" page shows: everything in one answer.
// ---------------------------------------------------------------------------------------------
async function getSubscriptionOverview(userId, { now = new Date() } = {}) {
  await settleExpiredSubscriptions({ userId, now });
  const [sub, role, allowance, refundRows] = await Promise.all([
    prisma.subscription.findUnique({ where: { userId } }),
    prisma.userRole.findUnique({ where: { userId_role: { userId, role: "landlord" } }, select: { subscriptionState: true, subscriptionExpiresAt: true } }),
    getListingAllowance(userId, { now }),
    prisma.refund.findMany({ where: { userId }, orderBy: { createdAt: "desc" }, take: 10 }),
  ]);
  const refunds = [];
  for (const r of refundRows) refunds.push(publicRefund(await refreshRefund(r)));

  const eff = effectiveSubscription(sub, now);
  const accessOn = role?.subscriptionState === "active";
  const decision = sub && eff.status === "active" ? billing.computeCancellation(sub, now) : null;
  const windowEndsAt = sub ? new Date(sub.contractStartedAt.getTime() + CANCELLATION_WINDOW_DAYS * billing.DAY_MS) : null;
  const plans = Object.values(PLANS).map((p) => {
    const q = billing.quotePurchase({ current: sub, targetKey: p.key, now });
    return {
      key: p.key,
      label: p.label,
      amountKobo: p.amountKobo,
      currency: p.currency,
      periodDays: p.periodDays,
      slots: p.slots,
      cancellable: p.cancellable,
      isCurrent: eff.status === "active" && sub.plan === p.key,
      quote: q.ok ? { ok: true, intent: q.intent, amountKobo: q.amountKobo, creditKobo: q.creditKobo } : { ok: false, code: q.code, message: q.message },
    };
  });

  return {
    status: eff.status,
    plan: eff.plan,
    planLabel: eff.plan && PLANS[eff.plan] ? PLANS[eff.plan].label : null,
    currentPeriodStart: eff.currentPeriodStart,
    currentPeriodEnd: eff.currentPeriodEnd,
    contractStartedAt: sub?.contractStartedAt ?? null,
    scheduledPlan: sub?.scheduledPlan ?? null,
    cancelRequestedAt: sub?.cancelRequestedAt ?? null,
    access: { active: accessOn, source: !accessOn ? "none" : role.subscriptionExpiresAt ? "payment" : "admin" },
    allowance,
    cancellation: decision
      ? {
          allowed: decision.allowed,
          reason: decision.reason,
          inWindow: Boolean(decision.inWindow),
          windowEndsAt,
          daysCharged: decision.daysCharged ?? null,
          chargedKobo: decision.chargedKobo ?? null,
          feeKobo: decision.inWindow ? decision.feeKobo : PLACEHOLDER_CANCELLATION_FEE_KOBO,
          refundKobo: decision.refundKobo,
        }
      : null,
    plans,
    addons: {
      bold: {
        label: ADDONS.bold.label,
        amountKobo: ADDONS.bold.amountKobo,
        currency: ADDONS.bold.currency,
        periodDays: ADDONS.bold.periodDays,
        refundable: ADDONS.bold.refundable,
        // Needs an active paid plan; the specific listing is checked when it is chosen.
        available: accessOn,
      },
    },
    refunds,
    contactEmail: CONTACT_EMAIL,
  };
}

module.exports = {
  createPendingPayment,
  createPendingAddonPayment,
  applyTransaction,
  applyRefundEvent,
  reconcilePending,
  cancelSubscription,
  scheduleDowngrade,
  processRefund,
  refreshRefund,
  getSubscriptionOverview,
  effectiveSubscription,
  publicRefund,
  newReference,
};
