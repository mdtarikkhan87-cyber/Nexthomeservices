"use client";

import { Button } from "@/components/ui/Button";
import type { BillingRefund } from "@/lib/admin-billing-client";

// Shown ONLY on a refund the server says can be retried (a failed one). It only asks: the
// confirmation (RefundRetryDialog) comes first, because retrying sends real money through Paystack.
export function RefundRetryButton({ refund, onRetry }: { refund: BillingRefund; onRetry: (refund: BillingRefund) => void }) {
  if (!refund.canRetry) return null;
  // Many rows can show this button: the name says which one it is for.
  const who = refund.user.deleted ? "a deleted account" : refund.user.name;
  return (
    <Button variant="secondary" size="dense" aria-label={`Retry refund for ${who}`} onClick={() => onRetry(refund)}>
      Retry refund
    </Button>
  );
}
