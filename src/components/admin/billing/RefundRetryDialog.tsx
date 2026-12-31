"use client";

import { ConfirmationDialog } from "@/components/ui/ConfirmationDialog";
import { AdminActionError } from "@/lib/admin-action-error";
import { BillingRefund, RefundRetryResult, describeFailureReason, retryRefund } from "@/lib/admin-billing-client";
import { useAdminAction } from "@/lib/use-admin-action";
import { formatBillingAmount } from "./BillingCard";

// The confirmation before a refund is sent again. This moves REAL money through Paystack, so it names who gets
// it and how much, and stays open until the server has answered.
//
// What the answer means (the route answers 200 even when Paystack says no, so the status is what counts):
//   "processed" / "pending"  -> done: the dialog closes and the page says what happened (onRetried);
//   "failed"                 -> NOT done: the dialog stays open and says "Paystack refused it again: <reason>";
//   the request itself fails -> the dialog stays open with the server's short message (a 409 if it is no longer failed...).
// In every case the list is asked again quietly (onAttempted), because the server may have changed the row.
//
// The dialog is owned by the page, not by the row: a quiet refresh can remove the Retry button from the row
// (the refund is no longer failed) and the message here must not vanish with it.

export function RefundRetryDialog({
  refund,
  onClose,
  onRetried,
  onAttempted,
}: {
  refund: BillingRefund | null;
  onClose: () => void;
  onRetried: (refund: BillingRefund, result: RefundRetryResult) => void;
  onAttempted: () => void;
}) {
  const action = useAdminAction();

  const who = refund ? (refund.user.deleted ? "the account that paid (a deleted account)" : refund.user.name) : "";
  const amount = refund ? formatBillingAmount(refund.amountKobo, refund.payment.currency) : "";

  return (
    <ConfirmationDialog
      open={refund !== null}
      title={refund ? `Retry the refund for ${refund.user.deleted ? "a deleted account" : refund.user.name}?` : ""}
      description={
        refund
          ? `This sends ${amount} back to ${who} through Paystack, for payment ${refund.payment.reference ?? "(no reference)"}. Only continue if the money should go back.`
          : ""
      }
      confirmLabel="Send refund again"
      busy={action.busy}
      error={action.error}
      onCancel={() => {
        action.reset();
        onClose();
      }}
      onConfirm={async () => {
        if (!refund) return;
        let result: RefundRetryResult | null = null;
        const ok = await action.run(async () => {
          try {
            result = await retryRefund(refund.id);
          } catch (err) {
            onAttempted();
            throw err;
          }
          onAttempted();
          if (result.status === "failed") {
            throw new AdminActionError(`Paystack refused it again: ${describeFailureReason(result.failureReason)}`);
          }
        });
        if (ok && result) onRetried(refund, result);
      }}
    />
  );
}
