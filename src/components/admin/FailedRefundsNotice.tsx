"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { StatusBanner } from "@/components/ui/StatusBanner";
import { fetchBillingPage } from "@/lib/admin-billing-client";

// Overview's one line about money: refunds that failed and are waiting for an admin. It is a COUNT of rows,
// never an amount, and it only asks for one row because `total` is all it reads.
//
// It shows nothing while loading, when there are none, and when the request fails: Overview must not depend
// on the billing API, and the Billing page has its own loading and error states.
//
// It is only ever mounted inside AdminGate (app/admin/layout.tsx), so a non-admin never sends this request.
export function FailedRefundsNotice({ className }: { className?: string }) {
  const [count, setCount] = useState(0);

  useEffect(() => {
    // No AbortSignal: that would switch off authedRequest's 30-second timeout. A late answer is ignored instead.
    let cancelled = false;
    fetchBillingPage("refunds", { page: 1, q: "", filters: { status: "failed" } }, { pageSize: 1 })
      .then((result) => {
        if (!cancelled) setCount(result.total);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  if (!(count > 0)) return null;

  return (
    <StatusBanner
      kind="rejected"
      className={className}
      title={`${count} ${count === 1 ? "refund" : "refunds"} failed`}
      description="These refunds didn't go through. Check each one and send it again if the money should go back."
      action={
        <Link href="/admin/billing?tab=refunds&status=failed" className="text-sm font-bold text-[var(--color-brand-primary)] hover:underline">
          Review failed refunds
        </Link>
      }
    />
  );
}
