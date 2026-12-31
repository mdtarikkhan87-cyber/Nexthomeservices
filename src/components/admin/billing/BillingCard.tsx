import { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { StatusBadge, StatusKind } from "@/components/ui/StatusBadge";
import { formatKobo } from "@/lib/subscription-client";
import type { BillingUser } from "@/lib/admin-billing-client";

// The pieces every billing row is made of, so the three lists look and read the same.

/** One row: a card, like the Users page. */
export function BillingCard({ children }: { children: ReactNode }) {
  return (
    <li className="rounded-[var(--radius-card)] border border-[var(--color-border-hairline)] bg-[var(--color-surface-raised)] p-5 shadow-[var(--elevation-xs)]">
      {children}
    </li>
  );
}

/** The top line of a row: who, how much, and the status. */
export function BillingCardHeader({ user, amount, badge }: { user: BillingUser; amount: string; badge: ReactNode }) {
  return (
    <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
      <BillingPerson user={user} />
      <p className="shrink-0 font-bold text-[var(--color-text-primary)]">{amount}</p>
      {badge}
    </div>
  );
}

/** Name and e-mail. A deleted account is "Deleted user" with no e-mail at all. */
export function BillingPerson({ user }: { user: BillingUser }) {
  return (
    <div className="min-w-0 flex-1">
      <p className="font-bold text-[var(--color-text-primary)]">{user.deleted ? "Deleted user" : user.name}</p>
      {!user.deleted && user.email && <p className="break-all text-sm text-[var(--color-text-secondary)]">{user.email}</p>}
    </div>
  );
}

/** The labelled facts of a row. One column on a phone, two from `sm`, three from `xl`. */
export function DetailList({ children }: { children: ReactNode }) {
  return <dl className="mt-4 grid gap-x-6 gap-y-3 sm:grid-cols-2 xl:grid-cols-3">{children}</dl>;
}

export function Detail({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div className={cn("min-w-0", className)}>
      <dt className="text-xs font-bold uppercase tracking-wide text-[var(--color-text-secondary)]">{label}</dt>
      <dd className="mt-0.5 break-words text-sm text-[var(--color-text-primary)]">{children}</dd>
    </div>
  );
}

/** An id or reference: selectable, and allowed to wrap anywhere so it never pushes the page wider. */
export function Ref({ value }: { value: string | null | undefined }) {
  return value ? <span className="break-all font-mono text-[0.8125rem]">{value}</span> : <>—</>;
}

/** Naira from kobo. Another currency is shown with its code, not as naira. */
export function formatBillingAmount(kobo: number, currency: string | null | undefined): string {
  if (!currency || currency === "NGN") return formatKobo(kobo);
  return `${currency} ${(kobo / 100).toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

// ---- Status badges: icon + words, never colour alone -----------------------------------------------------

type BadgeSpec = { kind: StatusKind; label: string };

const PAYMENT: Record<string, BadgeSpec> = {
  confirmed: { kind: "success", label: "Paid" },
  pending: { kind: "pending", label: "Pending" },
  failed: { kind: "rejected", label: "Failed" },
};
const SUBSCRIPTION: Record<string, BadgeSpec> = {
  active: { kind: "success", label: "Active" },
  expired: { kind: "unavailable", label: "Expired" },
  cancelled: { kind: "rejected", label: "Cancelled" },
};
const REFUND: Record<string, BadgeSpec> = {
  pending: { kind: "pending", label: "Pending" },
  processed: { kind: "success", label: "Processed" },
  failed: { kind: "rejected", label: "Failed" },
};

function badge(table: Record<string, BadgeSpec>, status: string, prefix = "") {
  // A status this screen doesn't know yet is shown as it is, never hidden.
  const spec = table[status] ?? { kind: "unavailable" as const, label: status };
  return <StatusBadge kind={spec.kind} label={`${prefix}${spec.label}`} dense />;
}

export const PaymentStatusBadge = ({ status }: { status: string }) => badge(PAYMENT, status);
export const SubscriptionStatusBadge = ({ status }: { status: string }) => badge(SUBSCRIPTION, status);
export const RefundStatusBadge = ({ status, prefix }: { status: string; prefix?: string }) => badge(REFUND, status, prefix);
