import { formatDate, formatKobo } from "@/lib/subscription-client";
import { BillingSubscription } from "@/lib/admin-billing-client";
import { BillingCard, BillingCardHeader, Detail, DetailList, Ref, SubscriptionStatusBadge } from "./BillingCard";

export function SubscriptionsList({ items }: { items: BillingSubscription[] }) {
  return (
    <ul aria-label="Subscriptions" className="mt-4 flex flex-col gap-3">
      {items.map((s) => (
        <BillingCard key={s.id}>
          {/* Subscriptions carry no currency of their own: plans are charged in naira. */}
          <BillingCardHeader user={s.user} amount={formatKobo(s.amountPaidKobo)} badge={<SubscriptionStatusBadge status={s.status} />} />
          <DetailList>
            <Detail label="Plan">{s.planLabel ?? s.plan}</Detail>
            <Detail label="Current period">
              {formatDate(s.currentPeriodStart)} to {formatDate(s.currentPeriodEnd)}
            </Detail>
            <Detail label="Contract started">{formatDate(s.contractStartedAt)}</Detail>
            {s.status !== s.storedStatus && (
              // The server works "expired" out from the dates; the stored column is only updated later.
              <Detail label="Stored status">{s.storedStatus} (not updated yet; the period has ended)</Detail>
            )}
            {s.cancelRequestedAt && <Detail label="Cancellation requested">{formatDate(s.cancelRequestedAt, true)}</Detail>}
            {s.cancelledAt && <Detail label="Cancelled">{formatDate(s.cancelledAt, true)}</Detail>}
            {s.scheduledPlan && <Detail label="Switches to">{s.scheduledPlan}</Detail>}
            <Detail label="Last payment reference">
              <Ref value={s.lastPayment?.reference} />
            </Detail>
            <Detail label="Last payment Paystack ID">
              <Ref value={s.lastPayment?.paystackTransactionId} />
            </Detail>
          </DetailList>
        </BillingCard>
      ))}
    </ul>
  );
}
