const crypto = require("crypto");

const prisma = require("./prisma");
const paystack = require("./paystack");
const { PLANS } = require("./payment-plans");

const DAY_MS = 24 * 60 * 60 * 1000;

// PAYMENT RECORDS ARE THE SOURCE OF TRUTH for "did this user actually pay". A payment becomes
// `confirmed` only here, from Paystack's own word (a signature-verified webhook, or a verify
// call this server makes itself), never from anything the browser says.
//
// IDEMPOTENCY. Paystack retries webhooks, and the same event can arrive twice at once. The
// dedupe key is the payment's unique `reference`, and the whole decision is ONE conditional
// UPDATE ("set confirmed WHERE this row is not confirmed yet"): Postgres lets exactly one
// caller win it. Only the winner extends the subscription, in the same transaction. Every other
// delivery finds the row already confirmed and changes nothing.

/** A fresh reference. Paystack allows only letters, digits, "-", "." and "=". */
const newReference = () => `nh-${crypto.randomUUID().replace(/-/g, "")}`;

/** Creates the pending record BEFORE Paystack is called, so a fast webhook always finds it. */
async function createPendingPayment({ userId, planKey }) {
  const plan = PLANS[planKey];
  return prisma.payment.create({
    data: { userId, method: "paystack", amount: plan.amountKobo, currency: plan.currency, purpose: planKey, status: "pending", reference: newReference() },
  });
}

// None / active / expired, from the row and the clock.
function effectiveSubscription(sub, now = new Date()) {
  if (!sub) return { status: "none", currentPeriodStart: null, currentPeriodEnd: null };
  const live = sub.status === "active" && sub.currentPeriodEnd > now;
  return { status: live ? "active" : "expired", currentPeriodStart: sub.currentPeriodStart, currentPeriodEnd: sub.currentPeriodEnd };
}

/**
 * Applies what Paystack reports about one transaction (a webhook's `data`, or a verify answer).
 * Safe to call any number of times, concurrently, for the same transaction.
 *
 * Returns { outcome }, one of:
 *   "confirmed"           this call confirmed the payment and started/extended the subscription
 *   "already-confirmed"   it was confirmed before; nothing changed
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

  const plan = PLANS[payment.purpose];
  if (!plan) {
    // A plan that no longer exists in the table: don't guess how much access it bought.
    await prisma.payment.updateMany({ where: { id: payment.id, status: { not: "confirmed" } }, data: { status: "failed", failureReason: "unknown_plan" } });
    console.error(`[payments] ${payment.reference} was paid for a plan that no longer exists. Not confirmed; needs a look.`);
    return { outcome: "mismatch" };
  }

  const paidAt = data.paid_at ? new Date(data.paid_at) : now;
  const won = await prisma.$transaction(async (tx) => {
    // The ONE decision. Exactly one concurrent caller gets count 1.
    const claimed = await tx.payment.updateMany({
      where: { id: payment.id, status: { not: "confirmed" } },
      data: { status: "confirmed", paidAt: Number.isNaN(paidAt.getTime()) ? now : paidAt, externalRef: data.id != null ? String(data.id) : null, failureReason: null },
    });
    if (claimed.count === 0) return false;

    // Serialise subscription changes per user (two different payments for one person).
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${payment.userId} FOR UPDATE`;
    const existing = await tx.subscription.findUnique({ where: { userId: payment.userId } });
    const stillActive = existing && existing.status === "active" && existing.currentPeriodEnd > now;
    const start = stillActive ? existing.currentPeriodStart : now;
    const end = new Date((stillActive ? existing.currentPeriodEnd : now).getTime() + plan.periodDays * DAY_MS);
    await tx.subscription.upsert({
      where: { userId: payment.userId },
      create: { userId: payment.userId, status: "active", currentPeriodStart: start, currentPeriodEnd: end, lastPaymentId: payment.id },
      update: { status: "active", currentPeriodStart: start, currentPeriodEnd: end, lastPaymentId: payment.id },
    });
    return true;
  });
  if (!won) return { outcome: "already-confirmed" };
  console.log(`[payments] confirmed ${payment.reference}`);
  return { outcome: "confirmed" };
}

/** For a payment still pending, asks Paystack directly and applies the answer. Never throws. */
async function reconcilePending(payment) {
  if (payment.status !== "pending" || !payment.reference || !paystack.isConfigured()) return payment;
  try {
    await applyTransaction(await paystack.verifyTransaction(payment.reference));
  } catch (err) {
    // A transaction Paystack has no record of yet (the customer hasn't opened checkout) is a normal "not yet".
    if (!(err instanceof paystack.PaystackError)) console.error("[payments] reconcile failed:", err?.name || err);
  }
  return prisma.payment.findUnique({ where: { id: payment.id } });
}

module.exports = { createPendingPayment, applyTransaction, reconcilePending, effectiveSubscription, newReference };
