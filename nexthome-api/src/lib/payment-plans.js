// WHAT CAN BE BOUGHT. EVERY NUMBER IN THIS FILE IS A PLACEHOLDER.
//
// The client has not confirmed the real tiers, prices, allowances or fees. They all live HERE and
// nowhere else: the server always charges and counts from this table, never from the request, so
// swapping in the real numbers later is an edit to this file, not new code.
//
// Money is in KOBO (1 naira = 100 kobo), which is what Paystack expects.

// ---- Free ("basic service", Terms 5.3) -------------------------------------------------------
// PLACEHOLDER. PRD section 6.5 says "no free listing tier"; the Terms (4.2, 5.3) and the phase 1
// brief describe a basic service with one ad. Set this to 0 to go back to "a subscription is
// required before the first listing".
const PLACEHOLDER_FREE_SLOTS = 1;

// ---- Paid monthly ----------------------------------------------------------------------------
const PLACEHOLDER_MONTHLY_PRICE_KOBO = 500000; // PLACEHOLDER: ₦5,000 per month.
const PLACEHOLDER_MONTHLY_SLOTS = 5; // PLACEHOLDER: listings at once.
const MONTHLY_PERIOD_DAYS = 30; // A "month" is a fixed 30 days (Terms say "month" without defining it).

// ---- Paid annual -----------------------------------------------------------------------------
// PLACEHOLDER RATIO, to be confirmed by the client: 10 months' price for 12 months.
const PLACEHOLDER_ANNUAL_MONTHS_CHARGED = 10;
const PLACEHOLDER_ANNUAL_PRICE_KOBO = PLACEHOLDER_ANNUAL_MONTHS_CHARGED * PLACEHOLDER_MONTHLY_PRICE_KOBO;
const ANNUAL_PERIOD_DAYS = 365;

// ---- Cancellation (Terms 5.5) ----------------------------------------------------------------
const CANCELLATION_WINDOW_DAYS = 3;
const PLACEHOLDER_CANCELLATION_FEE_KOBO = 50000; // PLACEHOLDER: flat ₦500 "cancellation admin fee".

// ---- Listing allowance (Terms 5.1) -----------------------------------------------------------
// A listing uses up one slot for this many days from the day it was created.
const ALLOWANCE_WINDOW_DAYS = 28;

// Paystack will not charge less than this (₦50). An upgrade whose pro-rated difference comes out
// below it is rounded UP to it.
const MIN_CHARGE_KOBO = 5000;

const CONTACT_EMAIL = "admin@next-homeservices.com";

// `rank` orders the paid plans for upgrade/downgrade. `cancellable: false` is Terms 5.9.
const PLANS = {
  monthly: {
    key: "monthly",
    label: "Monthly",
    amountKobo: PLACEHOLDER_MONTHLY_PRICE_KOBO,
    currency: "NGN",
    periodDays: MONTHLY_PERIOD_DAYS,
    slots: PLACEHOLDER_MONTHLY_SLOTS,
    cancellable: true,
    rank: 1,
  },
  annual: {
    key: "annual",
    label: "Annual",
    amountKobo: PLACEHOLDER_ANNUAL_PRICE_KOBO,
    currency: "NGN",
    periodDays: ANNUAL_PERIOD_DAYS,
    slots: PLACEHOLDER_MONTHLY_SLOTS,
    cancellable: false,
    rank: 2,
  },
};

const FREE_PLAN = { key: "free", label: "Free", slots: PLACEHOLDER_FREE_SLOTS, rank: 0 };
const DEFAULT_PLAN = "monthly";

// ---- Add-ons: bought per ad, on top of a plan (Terms 4.3) -------------------------------------
// A Bold Ad is highlighted and listed above ordinary ads on the same results page. It is a
// SEPARATE purchase from the subscription: it does not start, extend, or change a plan, and
// it needs an account whose plan is currently active (4.3: "members who have paid to upgrade").
// Buying it again while it runs adds another period on the end.
// PLACEHOLDERS, not the client's numbers:
const PLACEHOLDER_BOLD_PRICE_KOBO = 100000; // ₦1,000 flat per ad per period.
const PLACEHOLDER_BOLD_DAYS = 28; // Matches the listing-allowance window.
const ADDONS = {
  bold: {
    key: "bold",
    label: "Bold Ad",
    amountKobo: PLACEHOLDER_BOLD_PRICE_KOBO,
    currency: "NGN",
    periodDays: PLACEHOLDER_BOLD_DAYS,
    // The Terms do not say whether add-ons are refundable. Treated as NOT refundable once applied
    // (flagged for the client); a purchase that cannot be applied is refunded in full.
    refundable: false,
  },
};

module.exports = {
  PLANS,
  ADDONS,
  PLACEHOLDER_BOLD_PRICE_KOBO,
  PLACEHOLDER_BOLD_DAYS,
  FREE_PLAN,
  DEFAULT_PLAN,
  PLACEHOLDER_FREE_SLOTS,
  PLACEHOLDER_MONTHLY_PRICE_KOBO,
  PLACEHOLDER_MONTHLY_SLOTS,
  PLACEHOLDER_ANNUAL_PRICE_KOBO,
  PLACEHOLDER_ANNUAL_MONTHS_CHARGED,
  PLACEHOLDER_CANCELLATION_FEE_KOBO,
  CANCELLATION_WINDOW_DAYS,
  ALLOWANCE_WINDOW_DAYS,
  MIN_CHARGE_KOBO,
  CONTACT_EMAIL,
};
