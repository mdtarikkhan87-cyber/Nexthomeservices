import Link from "next/link";
import { formatDate } from "@/lib/subscription-client";
import { BillingPayment, describeFailureReason } from "@/lib/admin-billing-client";
import { BillingCard, BillingCardHeader, Detail, DetailList, PaymentStatusBadge, Ref, RefundStatusBadge, formatBillingAmount } from "./BillingCard";

const INTENT_LABELS: Record<string, string> = { new: "New or renewed", upgrade: "Upgrade", addon: "Add-on" };

export function PaymentsList({ items }: { items: BillingPayment[] }) {
  return (
    <ul aria-label="Payments" className="mt-4 flex flex-col gap-3">
      {items.map((p) => (
        <BillingCard key={p.id}>
          <BillingCardHeader user={p.user} amount={formatBillingAmount(p.amountKobo, p.currency)} badge={<PaymentStatusBadge status={p.status} />} />
          <DetailList>
            <Detail label="Plan">
              {p.planLabel ?? p.plan}
              {p.intent && <span className="text-[var(--color-text-secondary)]"> · {INTENT_LABELS[p.intent] ?? p.intent}</span>}
            </Detail>
            <Detail label="Our reference">
              <Ref value={p.reference} />
            </Detail>
            <Detail label="Paystack transaction ID">
              <Ref value={p.paystackTransactionId} />
            </Detail>
            <Detail label="Started">{formatDate(p.createdAt, true)}</Detail>
            <Detail label="Paid">{formatDate(p.paidAt, true)}</Detail>
            {p.creditKobo > 0 && <Detail label="Credit applied">{formatBillingAmount(p.creditKobo, p.currency)}</Detail>}
            {p.failureReason && (
              <Detail label="Why it failed" className="sm:col-span-2 xl:col-span-3">
                {describeFailureReason(p.failureReason)}
              </Detail>
            )}
          </DetailList>
          {p.refund && (
            <div className="mt-4">
              {p.reference ? (
                // To the Refunds tab, searched by this payment's reference.
                <Link
                  href={`/admin/billing?tab=refunds&q=${encodeURIComponent(p.reference)}`}
                  aria-label={`See the refund for payment ${p.reference}`}
                  className="inline-flex rounded-full"
                >
                  <RefundStatusBadge status={p.refund.status} prefix="Refund: " />
                </Link>
              ) : (
                <RefundStatusBadge status={p.refund.status} prefix="Refund: " />
              )}
            </div>
          )}
        </BillingCard>
      ))}
    </ul>
  );
}
