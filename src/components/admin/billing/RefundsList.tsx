import { formatDate } from "@/lib/subscription-client";
import { BillingRefund, describeFailureReason, refundReasonLabel } from "@/lib/admin-billing-client";
import { BillingCard, BillingCardHeader, Detail, DetailList, Ref, RefundStatusBadge, formatBillingAmount } from "./BillingCard";
import { RefundRetryButton } from "./RefundRetryButton";

export function RefundsList({ items, onRetry }: { items: BillingRefund[]; onRetry: (refund: BillingRefund) => void }) {
  return (
    <ul aria-label="Refunds" className="mt-4 flex flex-col gap-3">
      {items.map((r) => (
        <BillingCard key={r.id}>
          <BillingCardHeader user={r.user} amount={formatBillingAmount(r.amountKobo, r.payment.currency)} badge={<RefundStatusBadge status={r.status} />} />
          <DetailList>
            <Detail label="Reason">{refundReasonLabel(r.reason)}</Detail>
            <Detail label="Payment reference">
              <Ref value={r.payment.reference} />
            </Detail>
            <Detail label="Payment Paystack ID">
              <Ref value={r.payment.paystackTransactionId} />
            </Detail>
            <Detail label="Original payment">{formatBillingAmount(r.payment.amountKobo, r.payment.currency)}</Detail>
            <Detail label="Paystack refund ID">
              <Ref value={r.paystackRefundId} />
            </Detail>
            <Detail label="Attempts">{r.attempts}</Detail>
            {r.daysCharged !== null && r.chargedKobo !== null && r.feeKobo !== null && (
              <Detail label="How it was worked out">
                {r.daysCharged} day{r.daysCharged === 1 ? "" : "s"} used ({formatBillingAmount(r.chargedKobo, r.payment.currency)}) and a{" "}
                {formatBillingAmount(r.feeKobo, r.payment.currency)} fee kept
              </Detail>
            )}
            <Detail label="Requested">{formatDate(r.createdAt, true)}</Detail>
            {r.expectedAt && <Detail label="Expected by">{formatDate(r.expectedAt)}</Detail>}
            {r.processedAt && <Detail label="Processed">{formatDate(r.processedAt, true)}</Detail>}
            {r.failureReason && (
              <Detail label="Why it failed" className="sm:col-span-2 xl:col-span-3">
                {describeFailureReason(r.failureReason)}
              </Detail>
            )}
          </DetailList>
          {r.canRetry && (
            <div className="mt-4">
              <RefundRetryButton refund={r} onRetry={onRetry} />
            </div>
          )}
        </BillingCard>
      ))}
    </ul>
  );
}
