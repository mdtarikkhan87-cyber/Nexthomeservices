import { authedRequest } from "./backend-client";

// ---------------------------------------------------------------------------
// Admin billing: the READ-ONLY lists of payments, subscriptions and refunds
// (nexthome-api/src/routes/admin-billing.routes.js), plus the one write the screen
// can do, retrying a FAILED refund (POST /admin/refunds/:id/retry in admin.routes.js).
//
// Money is in KOBO everywhere; format it with formatKobo (subscription-client.ts).
// Nothing here ever holds a key, a secret or a raw payload: the server never sends one.
// There are no totals or sums of money: `total` is a count of rows.
// ---------------------------------------------------------------------------

export type BillingTab = "payments" | "subscriptions" | "refunds";
export const BILLING_TABS: readonly BillingTab[] = ["payments", "subscriptions", "refunds"];
export const DEFAULT_BILLING_TAB: BillingTab = "payments";

export const BILLING_PAGE_SIZE = 25;
/** The server refuses a longer search (400). */
export const MAX_SEARCH_LENGTH = 100;
/** The server refuses a bigger page number (400). */
export const MAX_PAGE = 1_000_000;

// ---- What the endpoints answer -------------------------------------------------

export interface BillingUser {
  id: string;
  name: string;
  /** null for a deleted account: the server never sends the placeholder address. */
  email: string | null;
  deleted: boolean;
}

export interface BillingPaymentRefund {
  id: string;
  status: "pending" | "processed" | "failed";
}

export interface BillingPayment {
  id: string;
  /** Our own reference. Null only on rows that predate Paystack. */
  reference: string | null;
  /** Paystack's transaction id: set only once Paystack has confirmed the payment. */
  paystackTransactionId: string | null;
  status: "pending" | "confirmed" | "failed";
  method: string;
  amountKobo: number;
  creditKobo: number;
  currency: string;
  /** A plan key ("monthly", "annual") or an add-on key ("bold"). Older rows can carry a key that no longer exists. */
  plan: string;
  planLabel: string | null;
  /** "new" | "upgrade" | "addon", or null on older rows. */
  intent: string | null;
  listingId: string | null;
  failureReason: string | null;
  paidAt: string | null;
  createdAt: string;
  user: BillingUser;
  refund: BillingPaymentRefund | null;
}

export interface BillingSubscription {
  id: string;
  user: BillingUser;
  plan: string;
  planLabel: string | null;
  /** Worked out from the dates by the server: "active", "expired" or "cancelled". */
  status: "active" | "expired" | "cancelled";
  /** The stored column. It can still say "active" for a plan whose period has ended. */
  storedStatus: "active" | "expired" | "cancelled";
  currentPeriodStart: string;
  currentPeriodEnd: string;
  contractStartedAt: string | null;
  amountPaidKobo: number;
  cancelRequestedAt: string | null;
  cancelledAt: string | null;
  scheduledPlan: string | null;
  lastPayment: { reference: string | null; paystackTransactionId: string | null } | null;
  createdAt: string;
}

export interface BillingRefund {
  id: string;
  status: "pending" | "processed" | "failed";
  amountKobo: number;
  /** A short code such as "cancellation" or "stale_upgrade". It is a free string on the server. */
  reason: string;
  daysCharged: number | null;
  chargedKobo: number | null;
  feeKobo: number | null;
  failureReason: string | null;
  attempts: number;
  paystackRefundId: string | null;
  expectedAt: string | null;
  processedAt: string | null;
  createdAt: string;
  user: BillingUser;
  payment: { reference: string | null; paystackTransactionId: string | null; amountKobo: number; currency: string };
  /** Whether to offer the Retry button. The server enforces the real rule. */
  canRetry: boolean;
}

export interface BillingPage<T> {
  items: T[];
  page: number;
  pageSize: number;
  /** A count of rows, never a sum of money. */
  total: number;
  totalPages: number;
}

export interface BillingItemByTab {
  payments: BillingPayment;
  subscriptions: BillingSubscription;
  refunds: BillingRefund;
}

// ---- Filters ---------------------------------------------------------------------
//
// The endpoints do not list their plans or reasons, so the choices are written here. A value stored
// in the database that is not in these lists is still shown as it is stored: it just can't be chosen.

export interface FilterOption {
  value: string;
  label: string;
}

export type FilterField =
  | { key: string; label: string; type: "select"; options: FilterOption[]; allLabel: string }
  | { key: string; label: string; type: "date" };

const PLAN_OPTIONS: FilterOption[] = [
  { value: "monthly", label: "Monthly" },
  { value: "annual", label: "Annual" },
];

export const REFUND_REASON_LABELS: Record<string, string> = {
  cancellation: "Cancellation",
  stale_purchase: "Stale purchase",
  stale_upgrade: "Stale upgrade",
  stale_addon: "Stale add-on",
};

export const BILLING_FILTERS: Record<BillingTab, FilterField[]> = {
  payments: [
    {
      key: "status",
      label: "Status",
      type: "select",
      allLabel: "All statuses",
      options: [
        { value: "confirmed", label: "Paid" },
        { value: "pending", label: "Pending" },
        { value: "failed", label: "Failed" },
      ],
    },
    {
      key: "intent",
      label: "Type",
      type: "select",
      allLabel: "All types",
      options: [
        { value: "new", label: "New or renewed" },
        { value: "upgrade", label: "Upgrade" },
        { value: "addon", label: "Add-on" },
      ],
    },
    { key: "plan", label: "Plan", type: "select", allLabel: "All plans", options: [...PLAN_OPTIONS, { value: "bold", label: "Bold Ad" }] },
    { key: "from", label: "From (UTC date)", type: "date" },
    { key: "to", label: "To (UTC date)", type: "date" },
  ],
  subscriptions: [
    {
      key: "status",
      label: "Status",
      type: "select",
      allLabel: "All statuses",
      options: [
        { value: "active", label: "Active" },
        { value: "expired", label: "Expired" },
        { value: "cancelled", label: "Cancelled" },
      ],
    },
    { key: "plan", label: "Plan", type: "select", allLabel: "All plans", options: PLAN_OPTIONS },
  ],
  refunds: [
    {
      key: "status",
      label: "Status",
      type: "select",
      allLabel: "All statuses",
      options: [
        { value: "failed", label: "Failed" },
        { value: "pending", label: "Pending" },
        { value: "processed", label: "Processed" },
      ],
    },
    {
      key: "reason",
      label: "Reason",
      type: "select",
      allLabel: "All reasons",
      options: Object.entries(REFUND_REASON_LABELS).map(([value, label]) => ({ value, label })),
    },
  ],
};

export const BILLING_SEARCH: Record<BillingTab, { label: string; placeholder: string }> = {
  payments: { label: "Search payments", placeholder: "Reference, Paystack ID, name or email" },
  subscriptions: { label: "Search subscriptions", placeholder: "Name, email or last payment reference" },
  refunds: { label: "Search refunds", placeholder: "Name, email, payment reference, Paystack or refund ID" },
};

// ---- The query (what the URL holds) -------------------------------------------------

export interface BillingQuery {
  page: number;
  /** Trimmed, at most MAX_SEARCH_LENGTH characters. Empty means no search. */
  q: string;
  /** Only the keys of this tab's filters that have a value. */
  filters: Record<string, string>;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const isRealDate = (v: string) => DATE_ONLY.test(v) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;

export function isBillingTab(value: string | null | undefined): value is BillingTab {
  return BILLING_TABS.includes(value as BillingTab);
}

/**
 * Reads a tab's query out of a URL. Anything that is not valid is dropped silently, so a hand-edited or
 * old link can never make the screen send a request the server would refuse.
 */
export function parseBillingQuery(tab: BillingTab, params: { get(name: string): string | null }): BillingQuery {
  const rawPage = params.get("page") ?? "";
  const page = /^\d{1,7}$/.test(rawPage) && Number(rawPage) >= 1 && Number(rawPage) <= MAX_PAGE ? Number(rawPage) : 1;
  const q = (params.get("q") ?? "").trim().slice(0, MAX_SEARCH_LENGTH);
  const filters: Record<string, string> = {};
  for (const field of BILLING_FILTERS[tab]) {
    const value = params.get(field.key) ?? "";
    if (!value) continue;
    if (field.type === "select" ? field.options.some((o) => o.value === value) : isRealDate(value)) filters[field.key] = value;
  }
  return { page, q, filters };
}

/** The part of the URL after "?" for this tab and query (the page number only when it is not the first). */
export function billingQueryToSearch(tab: BillingTab, query: BillingQuery): string {
  const out = new URLSearchParams({ tab });
  for (const field of BILLING_FILTERS[tab]) {
    const value = query.filters[field.key];
    if (value) out.set(field.key, value);
  }
  if (query.q) out.set("q", query.q);
  if (query.page > 1) out.set("page", String(query.page));
  return out.toString();
}

/** A problem with the chosen filters that stops the request being sent, or null. */
export function billingFilterProblem(tab: BillingTab, query: BillingQuery): string | null {
  if (tab === "payments" && query.filters.from && query.filters.to && query.filters.from > query.filters.to) {
    return "“From” must not be after “To”.";
  }
  return null;
}

// ---- Requests -------------------------------------------------------------------------

export function fetchBillingPage<T extends BillingTab>(
  tab: T,
  query: BillingQuery,
  /** Only when a caller wants a different page size, e.g. 1 when all it needs is `total`. */
  options: { pageSize?: number } = {},
): Promise<BillingPage<BillingItemByTab[T]>> {
  const qs = new URLSearchParams({ page: String(query.page), pageSize: String(options.pageSize ?? BILLING_PAGE_SIZE) });
  for (const [key, value] of Object.entries(query.filters)) if (value) qs.set(key, value);
  if (query.q) qs.set("q", query.q);
  return authedRequest<BillingPage<BillingItemByTab[T]>>(`/admin/billing/${tab}?${qs.toString()}`);
}

export interface RefundRetryResult {
  id: string;
  status: "pending" | "processed" | "failed";
  failureReason: string | null;
}

/**
 * Asks the server to send a FAILED refund again, through Paystack. Real money.
 * A 200 does NOT mean it worked: Paystack can refuse again, and the answer then says status "failed".
 */
export function retryRefund(refundId: string): Promise<RefundRetryResult> {
  return authedRequest<RefundRetryResult>(`/admin/refunds/${encodeURIComponent(refundId)}/retry`, { method: "POST" });
}

// ---- Wording ----------------------------------------------------------------------------

/** "could_not_reach_paystack" -> "Could not reach paystack". Failure reasons are short codes or short sentences. */
export function describeFailureReason(reason: string | null | undefined): string {
  const text = (reason ?? "").replace(/_/g, " ").replace(/\s+/g, " ").trim();
  if (!text) return "No reason was given.";
  const shortened = text.length > 200 ? `${text.slice(0, 199).trimEnd()}…` : text;
  return shortened.charAt(0).toUpperCase() + shortened.slice(1);
}

export function refundReasonLabel(reason: string): string {
  return REFUND_REASON_LABELS[reason] ?? reason.replace(/_/g, " ");
}
