"use client";

import { BillingTabShell } from "./BillingTabShell";
import { SubscriptionsList } from "./SubscriptionsList";

export function SubscriptionsTab() {
  return (
    <BillingTabShell
      tab="subscriptions"
      what="subscriptions"
      noun="subscription"
      intro={
        <p className="mt-4 text-sm text-[var(--color-text-secondary)]">
          Accounts an admin activated by hand (Users, then Activate Subscription) aren&rsquo;t listed here: they have no payment behind
          them.
        </p>
      }
      renderItems={(items) => <SubscriptionsList items={items} />}
    />
  );
}
