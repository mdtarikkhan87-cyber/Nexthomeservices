import { authedRequest } from "./backend-client";

// The plan, allowance, cancellation and refund data behind the Upgrade page. Every amount is in
// KOBO (₦1 = 100 kobo) exactly as the API sends it; `formatKobo` is the one place it becomes ₦.
// All prices and rules are decided by the SERVER (nexthome-api/src/lib/payment-plans.js and
// billing.js). Nothing here sends or decides an amount.

export type PlanKey = "monthly" | "annual";

export interface PlanQuote {
  ok: boolean;
  /** "new" = a fresh period; "upgrade" = credited for the unused part of the current plan. */
  intent?: "new" | "upgrade";
  amountKobo?: number;
  creditKobo?: number;
  /** Why this plan can't be bought right now (already_active, annual_locked, downgrade). */
  code?: string;
  message?: string;
}

export interface PlanInfo {
  key: PlanKey;
  label: string;
  amountKobo: number;
  currency: string;
  periodDays: number;
  slots: number;
  cancellable: boolean;
  isCurrent: boolean;
  quote: PlanQuote;
}

export interface RefundInfo {
  id: string;
  status: "pending" | "processed" | "failed";
  amountKobo: number;
  reason: string;
  requestedAt: string;
  expectedAt: string | null;
  processedAt: string | null;
}

export interface ListingAllowance {
  slots: number;
  used: number;
  remaining: number;
  windowDays: number;
  tier: PlanKey | "comp" | "free";
}

export interface CancellationQuote {
  allowed: boolean;
  reason: string;
  inWindow: boolean;
  windowEndsAt: string | null;
  daysCharged: number | null;
  chargedKobo: number | null;
  feeKobo: number;
  refundKobo: number;
}

export interface SubscriptionOverview {
  status: "none" | "active" | "expired" | "cancelled";
  plan: PlanKey | null;
  planLabel: string | null;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  contractStartedAt: string | null;
  scheduledPlan: string | null;
  cancelRequestedAt: string | null;
  /** "admin" = access granted by our team (no payment, no end date); "payment" = a paid plan. */
  access: { active: boolean; source: "none" | "payment" | "admin" };
  allowance: ListingAllowance;
  freeSlots: number;
  cancellation: CancellationQuote | null;
  plans: PlanInfo[];
  /** Per-ad purchases on top of a plan. Bold Ads need an active paid plan (Terms 4.3). */
  addons: { bold: AddonInfo };
  refunds: RefundInfo[];
  contactEmail: string;
}

export interface AddonInfo {
  label: string;
  amountKobo: number;
  currency: string;
  periodDays: number;
  refundable: boolean;
  available: boolean;
}

export interface PaymentStatus {
  reference: string;
  status: "pending" | "confirmed" | "failed";
  amount: number;
  /** A plan key ("monthly", "annual") or an add-on key ("bold"). */
  plan: string;
  intent: "new" | "upgrade" | "addon" | null;
  /** For an add-on: the listing it was bought for. */
  listingId: string | null;
  /** Set when a confirmed payment could not be applied and was refunded instead. */
  refund: { reason: string; status: "pending" | "processed" | "failed" } | null;
}

export const fetchSubscriptionOverview = () => authedRequest<SubscriptionOverview>("/payments/subscription");

export interface Checkout {
  reference: string;
  authorizationUrl: string;
  amount: number;
  intent: string;
}

/**
 * Starts a checkout. The caller then sends the whole browser to `authorizationUrl` (Paystack's hosted
 * page, a full-page redirect, not a popup). The payment is remembered first, so if the customer
 * comes back some other way than Paystack's redirect, the app can still show where it stands.
 */
function begin(body: object, kind: PendingPayment["kind"], listingId?: string): Promise<Checkout> {
  return authedRequest<Checkout>("/payments/initialize", { method: "POST", body: JSON.stringify(body) }).then((c) => {
    rememberPendingPayment({ reference: c.reference, kind, listingId });
    return c;
  });
}
export const startCheckout = (plan: PlanKey) => begin({ plan }, "plan");
/** Buys a Bold Ad for one listing (separate from the plan). */
export const startBoldCheckout = (listingId: string) => begin({ addon: "bold", listingId }, "bold", listingId);

// ---------------------------------------------------------------------------------------------
// A checkout in flight. Stored in this browser (not secret: a reference only works for the signed-in
// account that started it) so that leaving the page mid-payment never loses track of it.
// ---------------------------------------------------------------------------------------------
export interface PendingPayment {
  reference: string;
  kind: "plan" | "bold";
  listingId?: string;
  startedAt?: number;
}
const PENDING_KEY = "nexthome.pendingPayment";
const PENDING_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function rememberPendingPayment(p: PendingPayment): void {
  try {
    window.localStorage.setItem(PENDING_KEY, JSON.stringify({ ...p, startedAt: Date.now() }));
  } catch {
    /* storage unavailable (private mode): the reference in the return URL is still enough */
  }
}
export function readPendingPayment(): PendingPayment | null {
  try {
    const p = JSON.parse(window.localStorage.getItem(PENDING_KEY) ?? "null") as PendingPayment | null;
    if (!p || typeof p.reference !== "string" || Date.now() - (p.startedAt ?? 0) > PENDING_MAX_AGE_MS) return null;
    return p;
  } catch {
    return null;
  }
}
export function clearPendingPayment(reference?: string): void {
  try {
    const p = JSON.parse(window.localStorage.getItem(PENDING_KEY) ?? "null") as PendingPayment | null;
    if (!reference || p?.reference === reference) window.localStorage.removeItem(PENDING_KEY);
  } catch {
    /* nothing to clear */
  }
}
export const paymentReturnPath = (reference: string) => `/dashboard/subscription/return?reference=${encodeURIComponent(reference)}`;

/** After Paystack sends the customer back: asks our server to check the payment with Paystack. */
export const fetchPaymentStatus = (reference: string) => authedRequest<PaymentStatus>(`/payments/${encodeURIComponent(reference)}`);

export const cancelSubscription = () =>
  authedRequest<{ outcome: "cancelled" | "no_refund"; message: string; accessUntil: string | null; refund: RefundInfo | null }>(
    "/payments/subscription/cancel",
    { method: "POST" },
  );

export const scheduleDowngradeToFree = () =>
  authedRequest<{ scheduledPlan: string; effectiveAt: string; message: string }>("/payments/subscription/downgrade", {
    method: "POST",
    body: JSON.stringify({ plan: "free" }),
  });

export function formatKobo(kobo: number): string {
  const naira = kobo / 100;
  return `₦${new Intl.NumberFormat("en-NG", { minimumFractionDigits: Number.isInteger(naira) ? 0 : 2, maximumFractionDigits: 2 }).format(naira)}`;
}

export function formatDate(iso: string | null | undefined, withTime = false): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString("en-NG", withTime ? { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" } : { day: "numeric", month: "short", year: "numeric" });
}
