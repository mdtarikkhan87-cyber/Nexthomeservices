"use client";

import { useSearchParams } from "next/navigation";
import { DEFAULT_BILLING_TAB, isBillingTab } from "@/lib/admin-billing-client";
import { BillingTabs } from "./BillingTabs";
import { PaymentsTab } from "./PaymentsTab";
import { RefundsTab } from "./RefundsTab";
import { SubscriptionsTab } from "./SubscriptionsTab";

// /admin/billing: three read-only lists (payments, subscriptions, refunds) chosen by ?tab=, default payments.
// Each tab is keyed, so switching starts it fresh with its own filters and page.
export function BillingView() {
  const raw = useSearchParams().get("tab");
  const tab = isBillingTab(raw) ? raw : DEFAULT_BILLING_TAB;

  return (
    <div>
      <h1 className="text-2xl font-bold tracking-tight text-[var(--color-text-primary)]">Billing</h1>
      <p className="mt-1.5 text-[var(--color-text-secondary)]">
        Payments, subscriptions and refunds, newest first. This is a view only; the one thing you can do here is send a failed refund
        again.
      </p>

      <BillingTabs active={tab} />

      {tab === "payments" && <PaymentsTab key="payments" />}
      {tab === "subscriptions" && <SubscriptionsTab key="subscriptions" />}
      {tab === "refunds" && <RefundsTab key="refunds" />}
    </div>
  );
}
