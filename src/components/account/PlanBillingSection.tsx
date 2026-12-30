"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { StatusBadge } from "@/components/ui/StatusBadge";
import { fetchSubscriptionOverview, formatDate, formatKobo, SubscriptionOverview } from "@/lib/subscription-client";

// The account page's door to everything about money: the current plan, and the places where a
// plan is cancelled or downgraded and a refund is followed. Those live on the Plans page, which
// was previously only reachable from the dashboard menu; a person who wants to cancel looks in
// their ACCOUNT first, so it is linked from here, with the answer that matters (can I cancel
// right now, and what would I get back) visible without a click.
export function PlanBillingSection() {
  const [data, setData] = useState<SubscriptionOverview | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    fetchSubscriptionOverview()
      .then((d) => alive && setData(d))
      .catch(() => alive && setFailed(true));
    return () => {
      alive = false;
    };
  }, []);

  const paid = data?.status === "active";
  const c = data?.cancellation ?? null;
  const open = data?.refunds.filter((r) => r.status !== "processed").length ?? 0;
  const link = "text-sm font-bold text-[var(--color-brand-primary)] hover:underline";

  return (
    <section aria-labelledby="plan-billing" className="mt-7" data-testid="plan-billing">
      <h2 id="plan-billing" className="mb-2.5 text-xs font-bold uppercase tracking-wide text-[var(--color-text-secondary)]">Plan &amp; billing</h2>
      <div className="rounded-[var(--radius-card)] border border-[var(--color-border-hairline)] bg-[var(--color-surface-raised)] p-4 shadow-[var(--elevation-xs)]">
        {failed ? (
          <p className="text-sm text-[var(--color-text-secondary)]">
            We couldn’t load your plan just now. <Link href="/dashboard/subscription" className={link}>Open Plans</Link> to try again.
          </p>
        ) : !data ? (
          <p className="text-sm text-[var(--color-text-secondary)]" role="status">Loading your plan…</p>
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="font-bold text-[var(--color-text-primary)]">
                {paid ? `${data.planLabel} plan` : data.access.source === "admin" ? "Included by our team" : "No plan yet"}
              </p>
              <StatusBadge kind={data.access.active ? "verified" : "pending"} dense label={data.access.active ? "Active" : "No plan"} />
            </div>
            <p className="mt-1 text-sm text-[var(--color-text-secondary)]">
              {paid ? `Runs until ${formatDate(data.currentPeriodEnd)}; it doesn’t renew by itself. ` : ""}
              {data.access.active
                ? `${data.allowance.used} of ${data.allowance.slots} listing ${data.allowance.slots === 1 ? "slot" : "slots"} used in the last ${data.allowance.windowDays} days.`
                : "You need a plan (Monthly or Annual) before you can post a listing."}
            </p>
            {paid && c?.allowed && (
              <p className="mt-2 text-sm text-[var(--color-text-secondary)]">
                {c.inWindow
                  ? `You can still cancel for a refund of ${formatKobo(c.refundKobo)} until ${formatDate(c.windowEndsAt, true)}.`
                  : "The 3-day cancellation window has closed, so there’s no refund; your plan will simply end."}
              </p>
            )}
            {paid && c && !c.allowed && c.reason === "annual_not_cancellable" && (
              <p className="mt-2 text-sm text-[var(--color-text-secondary)]">Annual plans can’t be cancelled or downgraded.</p>
            )}
            {open > 0 && <p className="mt-2 text-sm font-semibold text-[var(--color-text-primary)]">{open === 1 ? "A refund is" : `${open} refunds are`} on its way to you.</p>}
            <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1.5">
              <Link href="/dashboard/subscription" className={link}>{data.access.active ? "Manage plan" : "Choose a plan"}</Link>
              {paid && c?.allowed && <Link href="/dashboard/subscription#manage" className={link}>Cancel plan</Link>}
              {data.refunds.length > 0 && <Link href="/dashboard/subscription#refunds" className={link}>Refunds</Link>}
            </div>
          </>
        )}
      </div>
    </section>
  );
}
