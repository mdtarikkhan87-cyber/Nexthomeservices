"use client";

import { useState } from "react";
import { StatusBanner } from "@/components/ui/StatusBanner";
import { Button } from "@/components/ui/Button";
import { BillingRefund, RefundRetryResult } from "@/lib/admin-billing-client";
import { formatBillingAmount } from "./BillingCard";
import { BillingTabShell } from "./BillingTabShell";
import { RefundRetryDialog } from "./RefundRetryDialog";
import { RefundsList } from "./RefundsList";

// The confirmation dialog and the "what happened" notice live HERE, not in a row: a quiet refresh can
// remove the Retry button from its row, and neither may disappear with it.
export function RefundsTab() {
  const [retrying, setRetrying] = useState<BillingRefund | null>(null);
  const [notice, setNotice] = useState<{ title: string; description: string } | null>(null);

  const retried = (refund: BillingRefund, result: RefundRetryResult) => {
    const who = refund.user.deleted ? "a deleted account" : refund.user.name;
    const amount = formatBillingAmount(refund.amountKobo, refund.payment.currency);
    setNotice(
      result.status === "processed"
        ? { title: "Refund sent.", description: `${amount} went back to ${who}.` }
        : { title: "Refund requested.", description: `Paystack is processing ${amount} for ${who}. It usually takes up to 7 working days.` },
    );
    setRetrying(null);
  };

  const openRetry = (refund: BillingRefund) => {
    setNotice(null);
    setRetrying(refund);
  };

  return (
    <BillingTabShell
      tab="refunds"
      what="refunds"
      noun="refund"
      renderAbove={() =>
        notice && (
          <StatusBanner
            kind="pending"
            className="mt-4"
            title={notice.title}
            description={notice.description}
            action={
              <Button variant="text" size="dense" onClick={() => setNotice(null)}>
                Dismiss
              </Button>
            }
          />
        )
      }
      renderItems={(items) => <RefundsList items={items} onRetry={openRetry} />}
      renderDialogs={({ refresh }) => (
        <RefundRetryDialog refund={retrying} onClose={() => setRetrying(null)} onRetried={retried} onAttempted={refresh} />
      )}
    />
  );
}
