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
  refunds: RefundInfo[];
  contactEmail: string;
}

export interface PaymentStatus {
  reference: string;
  status: "pending" | "confirmed" | "failed";
  amount: number;
  plan: string;
  intent: string | null;
}

export const fetchSubscriptionOverview = () => authedRequest<SubscriptionOverview>("/payments/subscription");

/** Starts a checkout; the browser is then sent to `authorizationUrl` (Paystack's hosted page). */
export const startCheckout = (plan: PlanKey) =>
  authedRequest<{ reference: string; authorizationUrl: string; amount: number; intent: string }>("/payments/initialize", {
    method: "POST",
    body: JSON.stringify({ plan }),
  });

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
