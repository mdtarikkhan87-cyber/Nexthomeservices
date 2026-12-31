import Link from "next/link";
import { cn } from "@/lib/utils";
import { BILLING_TABS, BillingTab } from "@/lib/admin-billing-client";

const LABELS: Record<BillingTab, string> = { payments: "Payments", subscriptions: "Subscriptions", refunds: "Refunds" };

// Three real links, one per list (so Back moves between them and each has its own address):
// ?tab=payments|subscriptions|refunds. Not role="tab": each choice is a different URL, so this is
// navigation, and aria-current says which one is showing.
export function BillingTabs({ active }: { active: BillingTab }) {
  return (
    <nav aria-label="Billing sections" className="mt-6 flex gap-1 overflow-x-auto border-b border-[var(--color-border-hairline)]">
      {BILLING_TABS.map((tab) => {
        const isActive = tab === active;
        return (
          <Link
            key={tab}
            href={`/admin/billing?tab=${tab}`}
            scroll={false}
            aria-current={isActive ? "page" : undefined}
            className={cn(
              "-mb-px shrink-0 border-b-2 px-4 py-2.5 text-sm font-bold whitespace-nowrap transition-colors duration-[var(--motion-duration-short)]",
              isActive
                ? "border-[var(--color-brand-primary)] text-[var(--color-brand-primary)]"
                : "border-transparent text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)]"
            )}
          >
            {LABELS[tab]}
          </Link>
        );
      })}
    </nav>
  );
}
