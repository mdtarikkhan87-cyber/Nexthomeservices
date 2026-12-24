// WHAT CAN BE BOUGHT. PLACEHOLDER ONLY.
//
// The client has not decided the real subscription tiers or prices yet. This first pass proves
// the payment plumbing (checkout, webhook, payment record, subscription) with ONE made-up plan.
// When the real numbers arrive, they go in this table and nothing else changes: the amount the
// customer is charged is always read from here on the server, never from the request.
//
// Amounts are in KOBO (1 naira = 100 kobo), which is what Paystack expects.
const PLACEHOLDER_UPGRADE_PRICE_KOBO = 500000; // PLACEHOLDER: ₦5,000. NOT a real price.
const PLACEHOLDER_UPGRADE_DAYS = 30; // PLACEHOLDER length of access.

const PLANS = {
  placeholder_upgrade: {
    label: "Placeholder upgrade (not a real plan)",
    amountKobo: PLACEHOLDER_UPGRADE_PRICE_KOBO,
    currency: "NGN",
    periodDays: PLACEHOLDER_UPGRADE_DAYS,
  },
};

const DEFAULT_PLAN = "placeholder_upgrade";

module.exports = { PLANS, DEFAULT_PLAN, PLACEHOLDER_UPGRADE_PRICE_KOBO, PLACEHOLDER_UPGRADE_DAYS };
