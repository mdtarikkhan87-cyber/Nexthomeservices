// THE MONEY RULES, as pure functions (no database, no clock, no network): everything that decides
// how much to charge, how much to refund, or how many listings an account may have is here, takes
// the plan table and "now" as arguments, and is unit-tested at every boundary
// (see the billing unit tests). The routes and lib/payments.js only apply what these return.
//
// The rules come from Terms clauses 4.2 and 5.1-5.11 (src/lib/terms-text.ts). Where the wording is
// ambiguous, the choice made is written next to the code and listed in the phase 1 report.

const DAY_MS = 24 * 60 * 60 * 1000;
const {
  PLANS,
  NO_PLAN_SLOTS,
  CANCELLATION_WINDOW_DAYS,
  PLACEHOLDER_CANCELLATION_FEE_KOBO,
  ALLOWANCE_WINDOW_DAYS,
  MIN_CHARGE_KOBO,
} = require("./payment-plans");

const ceilDays = (ms) => Math.ceil(ms / DAY_MS);

// "Is this subscription running right now?" `sub` is a row from `subscriptions` (or null).
const isRunning = (sub, now) => Boolean(sub) && sub.status === "active" && sub.currentPeriodEnd > now;

// ---------------------------------------------------------------------------------------------
// CANCELLATION AND REFUND (Terms 5.5, 5.5.1-5.5.5, 5.9, 5.11)
//
//   * Annual plans cannot be cancelled at all (5.9).
//   * Once the paid period has ended there is nothing left to cancel and no refund of any kind
//     (5.5.1, 5.11).
//   * A "day" is a complete 24 hours counted from the moment the contract was formed (5.5.2).
//     Asking in the first 24 hours is charged as 1 day, after 24 and before 48 as 2 days, and so on
//     (5.5.3); "day or part of a day" (5.5.1) means any started day counts: ceil(elapsed / 24h).
//     AMBIGUITY: the Terms don't say which side owns an exact boundary. Chosen: a request at EXACTLY
//     24:00:00 is still "in the first 24 hours" (1 day), at 24:00:00.001 it is day 2; and a request
//     at EXACTLY 72:00:00 is still inside the 3 days (3 days charged), 72:00:00.001 is after.
//   * The charge for the days used is pro rata over the length of the contract. The refund is what
//     is left after that charge AND the flat cancellation admin fee, never negative, and never more
//     than the payment it is paid back to (Paystack refuses to refund more than was paid).
//   * After the 3 days: no refund, "the full cost of the subscription" is kept (5.5.4).
// ---------------------------------------------------------------------------------------------
function computeCancellation(sub, now, { plans = PLANS, feeKobo = PLACEHOLDER_CANCELLATION_FEE_KOBO, windowDays = CANCELLATION_WINDOW_DAYS } = {}) {
  const plan = plans[sub.plan];
  if (sub.status === "cancelled") return { allowed: false, reason: "already_cancelled", refundKobo: 0 };
  if (plan && plan.cancellable === false) return { allowed: false, reason: "annual_not_cancellable", refundKobo: 0 };
  if (!isRunning(sub, now)) return { allowed: false, reason: "expired", refundKobo: 0 };

  const elapsedMs = now.getTime() - sub.contractStartedAt.getTime();
  const contractDays = Math.max(1, Math.round((sub.currentPeriodEnd.getTime() - sub.contractStartedAt.getTime()) / DAY_MS));
  if (elapsedMs > windowDays * DAY_MS) {
    // Past the 3 days: nothing comes back and the access (already paid for) runs to its end.
    return { allowed: true, inWindow: false, reason: "window_closed", daysCharged: contractDays, chargedKobo: sub.amountPaidKobo, feeKobo: 0, refundKobo: 0 };
  }
  const daysCharged = Math.min(Math.max(1, ceilDays(elapsedMs)), contractDays);
  const chargedKobo = Math.min(sub.amountPaidKobo, Math.round((sub.amountPaidKobo * daysCharged) / contractDays));
  const refundKobo = Math.max(0, sub.amountPaidKobo - chargedKobo - feeKobo);
  return { allowed: true, inWindow: true, reason: "in_window", daysCharged, chargedKobo, feeKobo, refundKobo };
}

// ---------------------------------------------------------------------------------------------
// BUYING AND UPGRADING (Terms 5.2, 5.3, 5.4, 5.7, 5.8, 5.9)
//
// What does it cost this account to start `targetKey` right now? `current` is the account's
// subscription row (or null). Returns { ok: true, intent, amountKobo, creditKobo, basePeriodEnd }
// or { ok: false, code, message }.
//
//   * No running paid plan (never had one, or it ended/was cancelled): the full price, a fresh
//     period starting at confirmation. There is no auto-renewal (5.4): this is also how a lapsed
//     plan is renewed, and only the user starts it.
//   * A running monthly plan, buying the same plan again: refused. Renewal starts when the paid
//     period ends. (CHOICE: the Terms don't say whether you may pay early to extend; allowing it
//     would let two contracts overlap, each with its own cancellation window.)
//   * A running ANNUAL plan: nothing can be bought or changed (5.9).
//   * A running plan, buying a higher-ranked one = an UPGRADE, in effect at once:
//       same period length (e.g. a bigger monthly tier): the pro-rated DIFFERENCE for the days left
//         in this period (5.7); the period end is unchanged; the full new price is what the next
//         renewal costs (5.8; "billed from the beginning of the new month" can only mean the next
//         renewal, because there is no auto-renewal).
//       different period length (monthly -> annual): 5.7 talks about "that month" and cannot apply to
//         a 12-month period. CHOICE: the unused part of what was paid is credited against the new
//         plan, and a fresh period of the new plan starts now:
//         credit = paid * remainingDays / contractDays, due now = new price - credit.
//   * Remaining days count a started day as a day (ceil), consistently with 5.5.1.
// ---------------------------------------------------------------------------------------------
function quotePurchase({ current, targetKey, now, plans = PLANS }) {
  const target = plans[targetKey];
  if (!target) return { ok: false, code: "unknown_plan", message: "Unknown plan." };

  if (!isRunning(current, now)) {
    return { ok: true, intent: "new", amountKobo: target.amountKobo, creditKobo: 0, basePeriodEnd: null };
  }

  const have = plans[current.plan];
  const endsOn = current.currentPeriodEnd.toISOString().slice(0, 10);
  if (!have || have.cancellable === false) {
    return { ok: false, code: "annual_locked", message: `Your annual plan runs until ${endsOn} and can't be changed or cancelled. You can renew once it ends.` };
  }
  if (target.key === have.key) {
    return { ok: false, code: "already_active", message: `Your ${have.label.toLowerCase()} plan is active until ${endsOn}. You can renew once it ends.` };
  }
  if (target.rank < have.rank) {
    return { ok: false, code: "downgrade", message: "That is a downgrade: it takes effect when your current period ends. Use the downgrade option." };
  }

  const remainingMs = current.currentPeriodEnd.getTime() - now.getTime();
  const contractDays = Math.max(1, Math.round((current.currentPeriodEnd.getTime() - current.contractStartedAt.getTime()) / DAY_MS));
  const remainingDays = Math.min(ceilDays(remainingMs), contractDays);
  let amountKobo;
  let creditKobo = 0;
  if (target.periodDays === have.periodDays) {
    amountKobo = Math.round(((target.amountKobo - have.amountKobo) * remainingDays) / have.periodDays);
  } else {
    creditKobo = Math.round((current.amountPaidKobo * remainingDays) / contractDays);
    amountKobo = target.amountKobo - creditKobo;
  }
  amountKobo = Math.max(amountKobo, MIN_CHARGE_KOBO);
  return { ok: true, intent: "upgrade", amountKobo, creditKobo, basePeriodEnd: current.currentPeriodEnd };
}

// What the subscription row becomes when a payment for `intent` is CONFIRMED at `now`.
// `payment` is { amount, intent, creditKobo, purpose } as stored when the checkout started.
function nextSubscription({ current, payment, now, plans = PLANS }) {
  const target = plans[payment.purpose];
  const reset = { status: "active", cancelRequestedAt: null, cancelledAt: null, scheduledPlan: null };
  if (payment.intent === "upgrade" && isRunning(current, now) && target.periodDays === plans[current.plan].periodDays) {
    // Same period, bigger plan: the period end stays; the contract now covers the days left, at the
    // new plan's rate (credit for the old plan's unused days + the pro-rated difference just paid).
    const remainingMs = current.currentPeriodEnd.getTime() - now.getTime();
    const remainingDays = Math.min(ceilDays(remainingMs), target.periodDays);
    return {
      ...reset,
      plan: target.key,
      currentPeriodStart: current.currentPeriodStart,
      currentPeriodEnd: current.currentPeriodEnd,
      amountPaidKobo: Math.round((target.amountKobo * remainingDays) / target.periodDays),
      contractStartedAt: now,
    };
  }
  return {
    ...reset,
    plan: target.key,
    currentPeriodStart: now,
    currentPeriodEnd: new Date(now.getTime() + target.periodDays * DAY_MS),
    // An upgrade's credit is money already paid for the days not used: it counts toward this contract.
    amountPaidKobo: payment.amount + (payment.creditKobo || 0),
    contractStartedAt: now,
  };
}

// ---------------------------------------------------------------------------------------------
// DOWNGRADING (Terms 5.6, 5.9). Never a refund; the lower plan starts when the paid period ends.
// With no auto-renewal "the lower plan" is simply what the account falls back to, so this only
// RECORDS the request. Annual plans cannot be downgraded.
// ---------------------------------------------------------------------------------------------
function quoteDowngrade({ current, targetKey, now, plans = PLANS }) {
  if (!isRunning(current, now)) return { ok: false, code: "nothing_to_downgrade", message: "You don't have a running paid plan." };
  const have = plans[current.plan];
  if (!have || have.cancellable === false) {
    return { ok: false, code: "annual_locked", message: "Annual plans can't be cancelled or downgraded." };
  }
  // There is no free tier to drop to (PRD 6.5), so the only possible target is a lower PAID plan.
  const target = plans[targetKey];
  if (!target) return { ok: false, code: "unknown_plan", message: "Unknown plan." };
  if (target.rank >= have.rank) return { ok: false, code: "not_a_downgrade", message: "That is not a lower plan." };
  return { ok: true, targetKey: target.key, effectiveAt: current.currentPeriodEnd, refundKobo: 0 };
}

// ---------------------------------------------------------------------------------------------
// LISTING ALLOWANCE (Terms 4.2, 5.1, 5.4)
//
// slots   what the account's current plan allows: the paid plan's (or the paid default for an
//         admin comp). With no active plan it is NO_PLAN_SLOTS (0): there is no free tier.
// used    listings created in the rolling ALLOWANCE_WINDOW_DAYS ending now (each one occupies a slot
//         for 28 days from ITS OWN creation date, so there is no calendar reset).
// remaining = slots - used, never below zero. An account over its allowance after a downgrade keeps
// every listing it has; it just cannot post another until enough of them are older than 28 days
// or the plan goes back up.
// ---------------------------------------------------------------------------------------------
function slotsFor({ roleActive, sub, now, plans = PLANS, paidFallbackSlots }) {
  if (!roleActive) return NO_PLAN_SLOTS;
  // Access is on. A running paid plan says how many; an admin comp (no running plan) gets the paid default.
  if (isRunning(sub, now) && plans[sub.plan]) return plans[sub.plan].slots;
  return paidFallbackSlots ?? plans.monthly.slots;
}

function allowanceFrom({ slots, listingCreatedAts, now, windowDays = ALLOWANCE_WINDOW_DAYS }) {
  const since = now.getTime() - windowDays * DAY_MS;
  const used = listingCreatedAts.filter((d) => d.getTime() > since).length;
  return { slots, used, remaining: Math.max(0, slots - used) };
}

module.exports = { computeCancellation, quotePurchase, nextSubscription, quoteDowngrade, slotsFor, allowanceFrom, isRunning, DAY_MS };
